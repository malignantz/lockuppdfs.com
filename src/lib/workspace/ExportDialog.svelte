<script lang="ts">
	import type { EngineErrorShape, ExportProgress, ExportResult, PageId, PageRef, VerifyCheck } from '../core/types';
	import type { DocStore } from '../doc/store';
	import type { EngineClient } from '../engine/client';
	import { isEngineErrorShape } from '../engine/errors';
	import Button from '../ui/Button.svelte';
	import Dialog from '../ui/Dialog.svelte';
	import Field from '../ui/Field.svelte';
	import Icon from '../ui/Icon.svelte';
	import Progress from '../ui/Progress.svelte';
	import Select from '../ui/Select.svelte';
	import Toggle from '../ui/Toggle.svelte';
	import CopyLog from '../ui/CopyLog.svelte';
	import { checkLine, logEvent, quotesDocument } from '../ui/diag-log';
	import { focusables } from '../ui/focus';
	import CampaignAsk from '../site/CampaignAsk.svelte';
	import { exportEvents, exported } from '../site/usage';
	import OptionPicker from './OptionPicker.svelte';
	import WatermarkPreview from './WatermarkPreview.svelte';
	import BlackoutTerms from './BlackoutTerms.svelte';
	import { exportForm } from './export-form.svelte';
	import { OCR_HINT, OCR_LABEL, OCR_PAGE_CAP, isDesktop, ocrCapNotice, ocrKeepOpen, ocrPageLimit, ocrPhoneHint, ocrReading, ocrSummary, offerReadAll, pagesToRead, photoCount, readAllHint, readAllLabel, scannedRefs } from './ocr-option';
	import { ocrCache } from './ocr-cache';
	import { scanReader } from '../editor/scan-reader.svelte';
	import { BILEVEL_HINT, BILEVEL_LABEL, bilevelCandidates, bilevelSummary, firstPreview, type PreviewImages } from './bilevel-option';
	import { PRINT_CAP_LABEL, countOversized, printCapHint, printCapLine } from './print-cap-option';
	import { progressFraction, progressSample, progressText } from './export-progress';
	import { TimeLeft } from './time-left';
	import { exportPictures, exportSplit, partIds, splitNotes } from './multi-export';
	import { limitWords, removedLine, unionLimits } from '../engine/limits';
	import {
		OUTPUT_CHOICES,
		QUALITY_CHOICES,
		deviceBudget,
		estimatePictures,
		pictureExportOptions,
		pictureName,
		picturesLine,
		qualityDpi,
		reducedLine,
		tooManyPictures
	} from './pictures-plan';
	import { SPLIT_RULES, openedFileCount, partName, partNumbering, planSplit, splitSummary } from './split-plan';
	import { tick, untrack } from 'svelte';
	import {
		FIT_CHOICES,
		NUMBER_POSITIONS,
		NUMBER_SIZES,
		NUMBER_STYLES,
		buildExportOptions,
		blankFieldsLine,
		buildNumbering,
		buildWatermark,
		defaultFilename,
		filledBlankCount,
		formatBytes,
		formatMB,
		keepBlanksBlocked,
		nameBase,
		keepBlanksHint,
		moreOptionsOn,
		normalizeFilename,
		numberingPreview,
		parseMegabytes,
		passwordProblem,
		plainCheck,
		plural,
		redactionCount,
		shrinkSummary,
		tagsLine,
		outlineLines,
		targetBytesFor,
		WATERMARK_COLORS,
		WATERMARK_LOOKS,
		WATERMARK_MAX,
		WATERMARK_PICKS,
		WATERMARK_STRENGTHS
	} from './logic';

	interface Props {
		open: boolean;
		/** 'extract': only `ids` (in document order). */
		mode: 'all' | 'extract';
		ids: readonly PageId[];
		/** Open at this option (already switched on by the caller): its switch is scrolled into view and focused. */
		reveal?: 'watermark' | 'number' | null;
		/** The project's own name (a zip's), which the default file name starts from. */
		projectTitle?: string | null;
		store: DocStore;
		engine: EngineClient;
		/** The user saved or shared the file. `kind`: one PDF, a zip of split PDFs, or pictures. */
		onsaved: (info: { filename: string; mode: 'all' | 'extract'; kind: 'pdf' | 'split' | 'pictures' }) => void;
		onclose: () => void;
	}

	let { open = $bindable(false), mode, ids, reveal = null, projectTitle = null, store, engine, onsaved, onclose }: Props = $props();

	type Phase =
		| { kind: 'form' }
		| { kind: 'working'; fitting: string | null }
		| {
				kind: 'done';
				filename: string;
				inputBytes: number;
				url: string;
				blob: Blob;
				/** What was made: one PDF, a zip of PDFs, or pictures (one, or a zip). */
				made: 'pdf' | 'split' | 'pictures';
				checks: VerifyCheck[];
				pageCount: number;
				warnings: string[];
				/** The single PDF's result (made 'pdf' only). */
				result: ExportResult | null;
				headline: string;
				/** "12 pictures in one zip, 3.4 MB"; null for one PDF. */
				line: string | null;
				notes: string[];
				/** Split: one line per file made ("name-part-01.pdf: pages 1–2, 120 KB"). */
				files: string[];
			}
		| { kind: 'failed'; error: EngineErrorShape };

	let phase = $state<Phase>({ kind: 'form' });
	let filename = $state('');
	// Options stay as set when the dialog is reopened (and are saved with the session);
	// only the file name and password start fresh.
	const f = exportForm;
	let usePassword = $state(false);
	let password = $state('');
	let confirm = $state('');
	let showPassword = $state(false);
	let touched = $state(false);
	let saved = $state(false);

	const plan = $derived.by(() => {
		const s = store.state;
		const set = new Set(ids);
		const pages = mode === 'extract' ? s.pages.filter((p) => set.has(p.id)) : s.pages;
		const used = new Set(pages.map((p) => p.sourceId));
		const sources = s.sources.filter((x) => used.has(x.id));
		const names = pages
			.map((p) => s.sources.find((x) => x.id === p.sourceId))
			.filter((x) => x && x.kind !== 'blank')
			.map((x) => x!.name);
		return {
			pages,
			sources,
			openedFiles: openedFileCount(pages, s.sources),
			count: pages.length,
			inputBytes: sources.reduce((n, x) => n + x.originalSize, 0),
			names,
			encryptedInput: sources.some((x) => x.wasEncrypted),
			/** A source needed a password to open (sources from before Source.limits count as needing one). */
			passwordInput: sources.some((x) => x.wasEncrypted && (x.limits?.password ?? true)),
			/** What the encrypted originals limited, together ("Remove printing and copying limits"). */
			limits: unionLimits(sources.map((x) => x.limits)),
			hasForm: sources.some((x) => x.hasForm),
			redactions: redactionCount(pages),
			blanks: filledBlankCount(pages)
		};
	});

	// Options that depend on what the pages hold, counted by the engine (cached per source):
	// "Make scanned pages searchable" (desktops only, when a page qualifies), "Make scanned
	// pages black and white" (when a page could qualify) and "Reduce oversized pictures"
	// (when a page shows a picture with more pixels than a print needs).
	// They are counted shortly after the pages change, so they are usually known before the
	// dialog opens; an open dialog shows its form only once they are known (or after
	// FORM_WAIT), so no row appears between controls the person is already reaching for.
	// A phone reads too (2026-12-18), with its own limits and an honest time (ocr-option.ts).
	const phone = !isDesktop();
	// For the "Read all" time estimate: readers run as the engine picks them (ocr/stage.ts readerSlots).
	const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
	const FORM_WAIT = 2000;
	let scanned = $state(0);
	// Of those, the pages that came from pictures (photos of documents): the option is on for them unless turned off.
	let photos = $state(0);
	// The person's own choice for this opening of the dialog (null: not touched, so photos turn it on).
	let ocrChoice = $state<boolean | null>(null);
	const ocrOn = $derived(ocrChoice ?? (photos > 0 || f.ocr));
	// The scanned pages in order, and those read before (the OCR cache): "Read all" counts only the rest.
	let scannedList = $state.raw<PageRef[]>([]);
	let keptScans = $state.raw<ReadonlySet<string>>(new Set());
	let keptSeq = 0;
	function findKept() {
		const seq = ++keptSeq;
		const list = scannedList;
		const byId = new Map(store.state.sources.map((x) => [x.id, x]));
		const keys = [...new Set(list.map((p) => `${p.sourceId}:${p.pageIndex}`))];
		void Promise.all(
			keys.map(async (k) => {
				const p = list.find((r) => `${r.sourceId}:${r.pageIndex}` === k)!;
				const src = byId.get(p.sourceId);
				return src && (await ocrCache().get(src, p.pageIndex)) ? k : null;
			})
		).then((hits) => {
			if (seq === keptSeq) keptScans = new Set(hits.filter((k): k is string => k !== null));
		});
	}
	$effect(() => ocrCache().onChange(() => findKept()));
	// "Make scanned pages black and white": only when a page could qualify (phones too).
	let bilevelCount = $state(0);
	let bilevelRefs = $state.raw<PageRef[]>([]);
	// Its preview: a before/after crop of the first page that will convert, made only when the switch is on.
	let bilevelPreview = $state<PreviewImages | null | 'none'>(null);
	let previewSeq = 0;
	$effect(() => {
		const on = open && f.bilevel && bilevelCount > 0 && f.output === 'pdf';
		const refs = bilevelRefs;
		const sources = store.state.sources;
		const seq = ++previewSeq;
		if (!on) return;
		untrack(() => (bilevelPreview = null));
		firstPreview(engine, refs, sources).then((r) => {
			if (seq === previewSeq) bilevelPreview = r ?? 'none';
		});
	});
	let oversized = $state(0);
	let counted = $state(false);
	let countSeq = 0;
	let countNow: (() => void) | null = null;
	$effect(() => {
		const pages = plan.pages;
		const sources = store.state.sources;
		const seq = ++countSeq;
		counted = false;
		let started = false;
		const run = () => {
			if (started) return;
			started = true;
			Promise.all([
				scannedRefs(engine, pages, sources),
				countOversized(engine, pages, sources),
				bilevelCandidates(engine, pages, sources)
			]).then(([s, o, refs]) => {
				if (seq !== countSeq) return;
				scannedList = s;
				scanned = s.length;
				photos = photoCount(s, sources);
				findKept();
				oversized = o;
				bilevelRefs = refs;
				bilevelCount = refs.length;
				counted = true;
			});
		};
		countNow = run;
		const t = setTimeout(run, 1000);
		return () => clearTimeout(t);
	});
	// Opened before the delayed count ran: count now, and show the form when known.
	let waited = $state(false);
	let shown = $state(false);
	const formReady = $derived(shown || counted || waited);
	$effect(() => {
		if (!open) {
			shown = false;
			waited = false;
			return;
		}
		untrack(() => countNow?.());
		const t = setTimeout(() => (waited = true), FORM_WAIT);
		return () => clearTimeout(t);
	});
	$effect(() => {
		if (open && formReady && !untrack(() => shown)) shown = true;
	});
	let progress = $state<ExportProgress | null>(null);
	/** Split only: the engine's progress within the file being made (progress counts the files). */
	let step = $state<ExportProgress | null>(null);
	const stepText = $derived(progressText(progress));
	const innerText = $derived(progressText(step));
	// The remaining-time line ("About 30 seconds left"), from the progress the engine measures.
	let timeLeft: TimeLeft | null = null;
	let clock = $state(0);
	const leftText = $derived.by(() => {
		void progress;
		return phase.kind === 'working' && timeLeft ? timeLeft.text(clock) : null;
	});
	$effect(() => {
		if (phase.kind !== 'working') return;
		const id = setInterval(() => (clock = performance.now()), 1000);
		return () => clearInterval(id);
	});
	let abort = $state<AbortController | null>(null);
	let cancelled = $state(false);
	// "Export without text" while the text is being read: stop reading, then export again with the option off.
	let skipText = false;
	function exportWithoutText() {
		skipText = true;
		abort?.abort();
	}
	/** After a stop: with "Export without text" pressed, run again with the option off. */
	function afterStop(): boolean {
		if (!skipText) return false;
		skipText = false;
		cancelled = false;
		ocrChoice = false;
		f.ocr = false;
		setTimeout(() => void run(), 0);
		return true;
	}

	// Fresh defaults every time the dialog opens.
	let wasOpen = false;
	$effect(() => {
		if (open && !wasOpen) {
			cancelled = false;
			ocrChoice = null;
			skipText = false;
			filename = defaultFilename(plan.names, mode, projectTitle);
			phase = { kind: 'form' };
			password = '';
			confirm = '';
			usePassword = false;
			showPassword = false;
			touched = false;
			saved = false;
		}
		if (!open && wasOpen) revoke();
		wasOpen = open;
	});
	// Open the section when an option inside it is (or comes into view) switched on.
	let lastOn: string[] | null = null;
	$effect(() => {
		const on = moreOn;
		if (!open) {
			lastOn = null;
			return;
		}
		const before = lastOn;
		lastOn = on;
		untrack(() => {
			if (before === null) moreOpen = readMore() || on.length > 0;
			else if (!moreOpen && on.some((n) => !before.includes(n))) moreOpen = true;
		});
	});
	// Opened at one option (the Watermark tool, "Number the pages"): show it and put the keyboard on its switch.
	$effect(() => {
		if (!open || !reveal || !formReady) return;
		const what = reveal;
		untrack(() => (moreOpen = true));
		void tick().then(() => {
			const row = document.querySelector<HTMLElement>(`[data-reveal="${what}"]`);
			row?.scrollIntoView({ block: 'start' });
			row?.querySelector<HTMLElement>('[role="switch"]')?.focus({ preventScroll: true });
		});
	});
	// A problem to fix inside the section opens it.
	$effect(() => {
		if (open && moreProblem) untrack(() => (moreOpen = true));
	});
	// The file name's extension follows what will be saved (.pdf, .zip, .jpg, .png).
	let shownExt = '';
	$effect(() => {
		const ext = targetExt;
		if (!open) {
			shownExt = '';
			return;
		}
		if (ext === shownExt) return;
		shownExt = ext;
		filename = `${nameBase(untrack(() => filename))}.${ext}`;
	});

	const pwError = $derived(usePassword && touched ? passwordProblem(password) : null);
	const confirmError = $derived(
		usePassword && touched && !pwError && confirm !== password ? 'The two passwords do not match.' : null
	);
	const redacting = $derived(plan.redactions > 0);
	const blanksBlocked = $derived(keepBlanksBlocked(f, plan));
	const fitOk = $derived(!f.fit || targetBytesFor(f.fitChoice, f.fitOther) !== null);
	const fitError = $derived(f.fit && f.fitChoice === 'other' && !fitOk ? 'Enter a size from 0.1 to 500 MB.' : undefined);

	// Characters the stamp font cannot draw in the Bates prefix, checked by the engine.
	let badChars = $state('');
	let checkSeq = 0;
	$effect(() => {
		const prefix = f.number && f.style === 'bates' ? f.prefix : '';
		const seq = ++checkSeq;
		if (!prefix) {
			badChars = '';
			return;
		}
		engine
			.unsupportedChars(prefix)
			.catch(() => '')
			.then((bad) => {
				if (seq === checkSeq) badChars = bad;
			});
	});

	const numResult = $derived(f.number ? buildNumbering({ ...f, filename: '' }, plan.count) : null);
	const numProblem = $derived.by(() => {
		if (!numResult) return null;
		if ('problem' in numResult) return numResult.problem;
		if (badChars) return `The prefix has characters that cannot be printed: ${[...badChars].join(' ')}. Remove them.`;
		return null;
	});
	const numPreview = $derived(numResult && 'numbering' in numResult ? numberingPreview(numResult.numbering, plan.count) : '');

	// Watermark: the text is checked like the Bates prefix (characters the stamp font cannot draw).
	const wmResult = $derived(f.watermark ? buildWatermark(f) : null);
	let wmBad = $state('');
	let wmSeq = 0;
	$effect(() => {
		const text = wmResult && 'watermark' in wmResult ? wmResult.watermark.text : '';
		const seq = ++wmSeq;
		if (!text) {
			wmBad = '';
			return;
		}
		engine
			.unsupportedChars(text)
			.catch(() => '')
			.then((bad) => {
				if (seq === wmSeq) wmBad = bad;
			});
	});
	const wmProblem = $derived.by(() => {
		if (!wmResult) return null;
		if ('problem' in wmResult) return wmResult.problem;
		if (wmBad) return `The watermark has characters that cannot be printed: ${[...wmBad].join(' ')}. Remove them.`;
		return null;
	});
	/** The first exported page, for the preview. */
	const firstPage = $derived((plan.pages[0] && store.displayedSize(plan.pages[0])) ?? { width: 612, height: 792 });

	// What to save: a PDF (maybe split into several), or the pages as pictures.
	const pictures = $derived(f.output !== 'pdf');
	const pictureKind = $derived(f.output === 'png' ? 'png' : 'jpg');
	const dpi = $derived(qualityDpi(f.pictureQuality));
	const budget = deviceBudget();
	const estimate = $derived(pictures ? estimatePictures(plan.pages, plan.sources, pictureKind, dpi, budget) : null);
	const picturesProblem = $derived(estimate ? tooManyPictures(plan.count, estimate, budget, pictureKind, dpi) : null);
	const canSplit = $derived(!pictures && plan.count > 1);
	const splitRules = $derived(SPLIT_RULES.filter((r) => r.value !== 'files' || plan.openedFiles > 1));
	const splitRule = $derived(splitRules.some((r) => r.value === f.splitRule) ? f.splitRule : 'each');
	const splitting = $derived(canSplit && f.split);
	const split = $derived(splitting ? planSplit(plan.pages, plan.sources, splitRule, f.splitEvery, f.splitAt) : null);
	const splitProblem = $derived(split && !split.ok ? split.problem : null);
	const splitLine = $derived.by(() => {
		if (!split?.ok) return '';
		if (splitRule !== 'files') return splitSummary(split.parts);
		const kinds = new Map(plan.sources.map((x) => [x.id, x]));
		const names = split.parts.map((part) => {
			const own = part.find((i) => kinds.get(plan.pages[i].sourceId)?.kind !== 'blank') ?? part[0];
			return kinds.get(plan.pages[own].sourceId)?.name ?? 'pages';
		});
		return splitSummary(split.parts, names);
	});
	/** The extension the file name field shows. */
	const targetExt = $derived(pictures ? (plan.count === 1 ? pictureKind : 'zip') : splitting ? 'zip' : 'pdf');
	const zipLine = (what: 'pictures' | 'parts', base: string, n: number) =>
		what === 'pictures'
			? `A zip of ${pictureName(base, 0, n, pictureKind)} to ${pictureName(base, n - 1, n, pictureKind)}, in page order.`
			: `A zip of ${partName(base, 0, n)} to ${partName(base, n - 1, n)}.`;
	const zipContents = $derived.by(() => {
		const base = nameBase(filename);
		if (pictures && plan.count > 1) return zipLine('pictures', base, plan.count);
		if (split?.ok) return zipLine('parts', base, split.parts.length);
		return null;
	});
	/** Split's zip line comes and goes from below the file name: its space is kept (as many parts as pages, the longest). */
	const zipHints = $derived(canSplit ? [zipLine('parts', nameBase(filename), plan.count)] : []);

	// Optimize's hint follows Fit under a size and Reduce oversized pictures; space is kept for the longest.
	const OPTIMIZE_FIT = 'On while Fit under a size is on.';
	const OPTIMIZE_CAP = 'Makes the file smaller. Text and drawings are untouched; oversized pictures are reduced.';
	const OPTIMIZE_PLAIN = 'Makes the file smaller with no loss of quality.';
	const optimizeHint = $derived(f.fit ? OPTIMIZE_FIT : f.printCap && oversized > 0 ? OPTIMIZE_CAP : OPTIMIZE_PLAIN);
	const optimizeHints = $derived(oversized > 0 ? [OPTIMIZE_CAP, OPTIMIZE_PLAIN, OPTIMIZE_FIT] : [OPTIMIZE_PLAIN, OPTIMIZE_FIT]);

	// "More options": the less used options, folded away. Nothing switched on is hidden: the
	// section opens when the dialog opens with any of them on, and again when one comes into
	// view switched on (scanned pages found, Save as back to PDF) or one needs fixing. Folded
	// by the person while something is on, the button names what is on. Open or folded is
	// remembered on this device.
	/**
	 * Keeps the form at least as tall as the part of it scrolled into view, so when a
	 * section folds away below, the body does not scroll back and nothing in view moves.
	 * The extra space goes away as the person scrolls up.
	 */
	function keepPlace(form: HTMLElement) {
		const body = form.closest<HTMLElement>('.body');
		if (!body) return;
		const update = () => {
			const pad = parseFloat(getComputedStyle(body).paddingBottom) || 0;
			form.style.minHeight = `${Math.max(0, body.scrollTop + body.clientHeight - form.offsetTop - pad)}px`;
		};
		update();
		body.addEventListener('scroll', update, { passive: true });
		const ro = new ResizeObserver(update);
		ro.observe(body);
		return {
			destroy() {
				body.removeEventListener('scroll', update);
				ro.disconnect();
			}
		};
	}

	/** The form is shown once its rows are known: focus its first control then, as the dialog would have. */
	function focusWhenShown(form: HTMLElement, ready: boolean) {
		let was = ready;
		return {
			update(now: boolean) {
				if (now && !was) {
					requestAnimationFrame(() => {
						if (!form.contains(document.activeElement)) focusables(form)[0]?.focus();
					});
				}
				was = now;
			}
		};
	}

	const MORE_KEY = 'pdf-workspace.export-more';
	let moreOpen = $state(false);
	const moreOn = $derived(moreOptionsOn({ ...f, ocr: ocrOn }, { pictures, canSplit, redacting, scanned, bilevel: bilevelCount }));
	const moreProblem = $derived(!!(numProblem || wmProblem || fitError || splitProblem));

	function readMore(): boolean {
		try {
			return localStorage.getItem(MORE_KEY) === '1';
		} catch {
			return false;
		}
	}

	function toggleMore() {
		moreOpen = !moreOpen;
		try {
			localStorage.setItem(MORE_KEY, moreOpen ? '1' : '0');
		} catch {
			// Not remembered; storage is probably blocked.
		}
	}

	const canExport = $derived(
		plan.count > 0 &&
			!numProblem &&
			!wmProblem &&
			(pictures
				? !picturesProblem
				: fitOk && !splitProblem && (!usePassword || (!passwordProblem(password) && confirm === password)))
	);

	function revoke() {
		if (phase.kind === 'done') URL.revokeObjectURL(phase.url);
	}

	/** Looking up pages read before, between Export and the work starting. */
	let starting = false;

	async function run(e?: Event) {
		e?.preventDefault();
		touched = true;
		if (moreProblem) moreOpen = true;
		if (!canExport || phase.kind === 'working' || starting) return;
		const mkPictures = pictures;
		const mkSplit = !mkPictures && split?.ok ? split.parts : null;
		const name = mkPictures || mkSplit ? `${nameBase(filename)}.${targetExt}` : normalizeFilename(filename);
		filename = name;
		const built = buildExportOptions(
			{ ...f, ocr: ocrOn, filename: name, password: usePassword && !mkPictures ? password : undefined },
			{ pageCount: plan.count, redactions: plan.redactions, hasForm: plan.hasForm, blanks: plan.blanks, scanned, bilevel: bilevelCount, phone }
		);
		if (!built.ok) return;
		// Words marked for blackout from Find: the engine checks the finished file for them.
		if (store.state.blackout.length) built.options.blackoutTerms = [...store.state.blackout];
		const options = mkPictures ? pictureExportOptions(built.options) : built.options;
		// Pages the editor already read in the background are not read again (same reading, same checks after).
		if (options.ocr) {
			// Pages read before (the OCR cache: in the editor, by an earlier export, or kept with saved work).
			starting = true;
			const kept = await ocrCache()
				.knownFor(store.state.sources, plan.pages)
				.catch(() => [])
				.finally(() => (starting = false));
			const known = [...scanReader().known(), ...kept];
			if (known.length) options.ocrKnown = known;
		}
		const inputBytes = plan.inputBytes;
		// Said on the result of a PDF or split export: the limits of the files its pages came from are gone.
		const limitsLine = removedLine(plan.limits);
		const target = options.targetBytes;
		phase = {
			kind: 'working',
			fitting: target ? `Fitting ${mkSplit ? 'each file' : ''} under ${formatMB(target)}. Large scans can take a minute.`.replace('  ', ' ') : null
		};
		progress = null;
		step = null;
		timeLeft = new TimeLeft(performance.now());
		clock = performance.now();
		cancelled = false;
		const control = mkPictures || mkSplit || options.ocr || options.printCap || options.bilevel ? new AbortController() : null;
		abort = control;
		const report = (p: ExportProgress) => {
			clock = performance.now();
			const sample = progressSample(p);
			// The PDF the pictures are drawn from is not the end of the job.
			if (sample && mkPictures && p.stage !== 'picture') sample.final = false;
			timeLeft?.update(clock, sample);
			progress = p;
		};
		// The background reading of scans waits while the export runs.
		scanReader().hold('export', true);
		// A long reading ("Read all"): keep the screen awake while it runs (no network; ignored where unsupported).
		const awake = options.ocr && (phone || (options.ocrPages ?? 0) > OCR_PAGE_CAP) ? stayAwake() : null;
		try {
			const s = store.state;
			const sources = [...s.sources];
			const assets = [...s.assets];
			// Every page an export reads is kept (the OCR cache), also for a split or pictures.
			const exportPlan: typeof engine.exportPlan = async (...a) => {
				const r = await engine.exportPlan(...a);
				void ocrCache().addAll(sources, r.ocrRead);
				return r;
			};
			let done: Extract<Phase, { kind: 'done' }>;
			if (mkPictures) {
				const out = await exportPictures({
					exportPlan,
					plan: store.toExportPlan(options, mode === 'extract' ? ids : undefined),
					sources,
					assets,
					base: nameBase(name),
					kind: pictureKind,
					dpi,
					budget,
					signal: control?.signal,
					onProgress: report
				});
				const line = picturesLine(out.count, out.blob.size);
				const reduced = reducedLine(out.reduced, dpi);
				done = {
					kind: 'done',
					filename: out.filename,
					inputBytes,
					url: '',
					blob: out.blob,
					made: 'pictures',
					// The PDF behind the pictures never has a password: that line would only confuse.
					checks: out.checks.filter((c) => c.name !== 'encryption'),
					pageCount: out.pageCount,
					warnings: out.warnings,
					result: null,
					files: [],
					headline: headline(out.checks, out.pageCount),
					line,
					notes: [
						`Drawn at ${dpi} dpi from the checked PDF, so they show exactly what it shows.`,
						...(reduced ? [reduced] : [])
					]
				};
			} else if (mkSplit) {
				const numbering = options.numbering ? partNumbering(options.numbering, mkSplit) : null;
				const groups = partIds(plan.pages, mkSplit);
				const plans = groups.map((g, i) => {
					const o = { ...options, numbering: numbering ? numbering[i] : undefined };
					if (!o.numbering) delete o.numbering;
					return store.toExportPlan(o, g);
				});
				const out = await exportSplit({
					exportPlan,
					plans,
					parts: mkSplit,
					sources,
					assets,
					base: nameBase(name),
					signal: control?.signal,
					onProgress: report,
					onStep: (p) => (step = p)
				});
				done = {
					kind: 'done',
					filename: out.filename,
					inputBytes,
					url: '',
					blob: out.blob,
					made: 'split',
					checks: out.checks,
					pageCount: out.pageCount,
					warnings: out.warnings,
					result: null,
					headline: `Checked: ${plural(out.parts.length, 'file')}, ${plural(out.pageCount, 'page')} in all, each opens cleanly.`,
					line: `${out.parts.length} files in one zip, ${formatBytes(out.blob.size)}`,
					notes: [...splitNotes(out), ...(limitsLine ? [limitsLine] : [])],
					files: out.parts.map((p) => `${p.name}: ${p.pages}, ${formatBytes(p.bytes)}`)
				};
			} else {
				const result = await exportPlan(store.toExportPlan(options, mode === 'extract' ? ids : undefined), sources, assets, {
					signal: control?.signal,
					onProgress: report
				});
				done = {
					kind: 'done',
					filename: name,
					inputBytes,
					url: '',
					blob: new Blob([result.bytes as BlobPart], { type: 'application/pdf' }),
					made: 'pdf',
					checks: result.checks,
					pageCount: result.pageCount,
					warnings: result.warnings,
					result,
					headline: headline(result.checks, result.pageCount),
					line: null,
					notes: [...bilevelSummary(result.bilevel), ...(tagsLine(result) ? [tagsLine(result)!] : []), ...outlineLines(result), ...(limitsLine ? [limitsLine] : [])],
					files: []
				};
			}
			if (control?.signal.aborted) {
				// Finished as Cancel was pressed: the user asked for nothing, so nothing is offered.
				phase = { kind: 'form' };
				cancelled = true;
				afterStop();
				return;
			}
			done.url = URL.createObjectURL(done.blob);
			phase = done;
			logEvent(
				'export',
				`done: ${done.made}, ${done.pageCount} pages, ${done.blob.size} bytes; checks: ${done.checks.map(checkLine).join('; ')}${done.result?.ocr ? `; ${ocrSummary(done.result.ocr).join(' ')}` : ''}`
			);
			exported(exportEvents(options, { made: done.made, pictureKind, extract: mode === 'extract', redacting: plan.redactions > 0, oversized, limits: plan.limits.length > 0, readCap: OCR_PAGE_CAP }));
		} catch (err) {
			if (isEngineErrorShape(err) && err.code === 'cancelled') {
				phase = { kind: 'form' };
				cancelled = true;
				afterStop();
				return;
			}
			phase = {
				kind: 'failed',
				error: isEngineErrorShape(err)
					? err
					: { code: 'internal', message: 'Something went wrong while building the file. Nothing was saved.' }
			};
			{
				const e = phase.error;
				const why = quotesDocument(e.checks) ? '(message withheld: it names blacked-out words)' : e.message;
				logEvent('export', `failed: ${e.code}: ${why}${e.checks?.length ? `; checks: ${e.checks.map(checkLine).join('; ')}` : ''}${isEngineErrorShape(err) ? '' : `; ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`}`);
			}
		} finally {
			abort = null;
			progress = null;
			step = null;
			timeLeft = null;
			scanReader().hold('export', false);
			void awake?.then((lock) => lock?.release()).catch(() => undefined);
		}
	}

	/** A screen wake lock, or null where the browser has none or refuses. */
	async function stayAwake(): Promise<WakeLockSentinel | null> {
		try {
			return (await navigator.wakeLock?.request('screen')) ?? null;
		} catch {
			return null;
		}
	}

	function markSaved() {
		if (phase.kind !== 'done') return;
		saved = true;
		onsaved({ filename: phase.filename, mode, kind: phase.made });
	}

	function download() {
		if (phase.kind !== 'done') return;
		const a = document.createElement('a');
		a.href = phase.url;
		a.download = phase.filename;
		a.rel = 'noopener';
		document.body.append(a);
		a.click();
		a.remove();
		markSaved();
	}

	type SavePicker = (o: {
		suggestedName: string;
		types: { description: string; accept: Record<string, string[]> }[];
	}) => Promise<{ createWritable(): Promise<{ write(d: Blob): Promise<void>; close(): Promise<void> }> }>;

	const picker = typeof window !== 'undefined' ? (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker : undefined;
	const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

	async function saveAs() {
		if (phase.kind !== 'done' || !picker) return;
		const p = phase;
		const ext = p.filename.slice(p.filename.lastIndexOf('.'));
		try {
			const handle = await picker({
				suggestedName: p.filename,
				types: [{ description: SAVE_TYPES[ext]?.[0] ?? 'File', accept: { [p.blob.type || 'application/octet-stream']: [ext] } }]
			});
			const w = await handle.createWritable();
			await w.write(p.blob);
			await w.close();
			markSaved();
		} catch (e) {
			if ((e as Error)?.name !== 'AbortError') download();
		}
	}

	const shareFile = $derived.by(() => {
		if (phase.kind !== 'done' || !coarse || typeof navigator.canShare !== 'function') return null;
		const file = new File([phase.blob], phase.filename, { type: phase.blob.type });
		try {
			return navigator.canShare({ files: [file] }) ? file : null;
		} catch {
			return null;
		}
	});

	async function share() {
		if (!shareFile) return;
		try {
			await navigator.share({ files: [shareFile], title: shareFile.name });
			markSaved();
		} catch {
			// Cancelled; the download button is still there.
		}
	}

	const TITLES: Record<VerifyCheck['name'], string> = {
		structure: 'File structure',
		'page-count': 'Page count',
		'page-sizes': 'Page sizes',
		reopen: 'Opens cleanly',
		encryption: 'Password',
		redaction: 'Redaction',
		forms: 'Form answers',
		numbering: 'Page numbers',
		visual: 'Pages look the same',
		'target-size': 'File size',
		'blank-fields': 'Filled blanks',
		'text-layer': 'Searchable text',
		tags: 'Accessibility tags',
		watermark: 'Watermark',
		crop: 'Crop',
		outline: 'Title and bookmarks',
		bilevel: 'Black and white pages',
		blackout: 'Blacked-out words'
	};

	function headline(checks: VerifyCheck[], pageCount: number): string {
		const opens = checks.some((c) => c.name === 'reopen' && c.ok);
		return `Checked: ${plural(pageCount, 'page')}${opens ? ', opens cleanly' : ''}.`;
	}

	const SAVE_TYPES: Record<string, [string]> = {
		'.pdf': ['PDF document'],
		'.zip': ['ZIP archive'],
		'.jpg': ['JPEG picture'],
		'.png': ['PNG picture']
	};

	const title = $derived(
		phase.kind === 'done'
			? phase.made === 'pdf'
				? 'Your file is ready'
				: phase.made === 'split'
					? 'Your files are ready'
					: phase.pageCount === 1
						? 'Your picture is ready'
						: 'Your pictures are ready'
			: phase.kind === 'failed'
				? 'Export stopped'
				: mode === 'extract'
					? `Export ${plural(plan.count, 'selected page')}`
					: pictures
						? 'Export pictures'
						: 'Export PDF'
	);
</script>

{#snippet checkList(checks: VerifyCheck[], pageCount: number)}
	<ul class="checks">
		<!-- Kept accessibility tags, title and bookmarks are said under Details only. -->
		{#each checks.filter((c) => (c.name !== 'tags' && c.name !== 'outline') || !c.ok) as c, i (i)}
			<li class:bad={!c.ok}>
				<Icon name={c.ok ? 'check' : 'cross'} size={18} />
				<span>{plainCheck(c, pageCount)}</span>
			</li>
		{/each}
	</ul>
	<details class="details">
		<summary>Details</summary>
		<ul>
			{#each checks as c, i (i)}
				<li><strong>{TITLES[c.name] ?? c.name}:</strong> {c.ok ? 'passed' : 'failed'}. {c.detail}</li>
			{/each}
		</ul>
		{#if phase.kind === 'done'}<CopyLog />{/if}
	</details>
{/snippet}

<Dialog bind:open {title} width="480px" steady dismissable={phase.kind !== 'working'} {onclose}>
	{#if phase.kind === 'form'}
		<form
			id="export-form"
			class="form"
			class:waiting={!formReady}
			inert={!formReady}
			onsubmit={run}
			novalidate
			use:keepPlace
			use:focusWhenShown={formReady}
		>
			<OptionPicker label="Save as" bind:value={f.output} options={OUTPUT_CHOICES} />
			<Field label="File name" bind:value={filename} autocomplete="off" spellcheck="false" hint={zipContents ?? undefined} hints={zipHints} />
			{#if pictures}
				<div class="section">
					<OptionPicker label="Quality" bind:value={f.pictureQuality} options={QUALITY_CHOICES} />
					<p class="caption preview">
						{pictureKind === 'jpg' ? 'JPG: smaller files, for sharing and the web.' : 'PNG: exact colours, larger files.'}
						{plan.count === 1 ? 'One picture of the page.' : `One picture per page, ${plan.count} in all.`}
					</p>
					{#if picturesProblem}
						<p class="problem" role="alert">{picturesProblem}</p>
					{:else if estimate && estimate.reduced > 0}
						<p class="caption preview">
							{estimate.reduced === 1 ? 'One very large page is' : `${estimate.reduced} very large pages are`} saved at a lower resolution so this device can draw {estimate.reduced === 1 ? 'it' : 'them'}.
						</p>
					{/if}
				</div>
			{/if}

			{#if redacting}
				<p class="notice" role="note">
					<Icon name="lock" size={18} />
					<span>
						{plural(plan.redactions, 'area')} will be redacted. What is under {plan.redactions === 1 ? 'it is' : 'them is'} removed from the file{pictures ? ' before the pictures are drawn' : ''}.
					</span>
				</p>
			{/if}
			<BlackoutTerms {store} />

			{#if !pictures}
				<div class="toggles">
					<Toggle
						checked={f.compress || f.fit}
						onchange={(v) => (f.compress = v)}
						disabled={f.fit}
						label="Optimize"
						hint={optimizeHint}
						hints={optimizeHints}
					/>
					{#if oversized > 0 && (f.compress || f.fit)}
						<Toggle bind:checked={f.printCap} label={PRINT_CAP_LABEL} hint={printCapHint(oversized)} />
					{/if}
					{#if plan.hasForm}
						<Toggle
							checked={f.lockForms || redacting}
							onchange={(v) => (f.lockForms = v)}
							disabled={redacting}
							label="Lock form answers"
							hint={redacting ? 'Always on when redacting.' : 'Turns the form into plain page content so answers cannot be changed.'}
						/>
					{/if}
					{#if plan.blanks > 0}
						<Toggle
							checked={f.keepBlanks && !blanksBlocked}
							onchange={(v) => (f.keepBlanks = v)}
							disabled={!!blanksBlocked}
							label="Keep filled blanks editable"
							hint={blanksBlocked ?? keepBlanksHint(plan.blanks)}
						/>
					{/if}
					<Toggle bind:checked={usePassword} label="Add a password" hint="Needed to open the file. AES-256." />
					{#if usePassword}
						<div class="password">
							<Field
								label="Password"
								type={showPassword ? 'text' : 'password'}
								bind:value={password}
								autocomplete="new-password"
								error={pwError ?? undefined}
								errorSpace
								oninput={() => (touched = touched || password.length > 0)}
								onblur={() => (touched = true)}
							/>
							<Field
								label="Confirm password"
								type={showPassword ? 'text' : 'password'}
								bind:value={confirm}
								autocomplete="new-password"
								error={confirmError ?? undefined}
								errorSpace
								onblur={() => (touched = true)}
							/>
							<label class="show">
								<input type="checkbox" bind:checked={showPassword} />
								Show passwords
							</label>
							<p class="caption">There is no way to recover a forgotten password. Keep it somewhere safe.</p>
						</div>
					{/if}
				</div>

				<!-- Password, metadata and file options belong to a PDF; pictures carry none of them. -->
				{#if usePassword}
					<!-- The password fields say it all. -->
				{:else if plan.passwordInput}
					<p class="note"><Icon name="lock" size={18} />A file you opened had a password. This export will have none unless you add one.</p>
				{:else if plan.limits.length}
					<p class="note" data-testid="limits-note"><Icon name="lock" size={18} />A file you opened limited {limitWords(plan.limits)}. This export will not.</p>
				{:else if plan.encryptedInput}
					<p class="note"><Icon name="lock" size={18} />A file you opened was locked. This export will not be, unless you add a password.</p>
				{/if}
			{/if}

			<!-- Less used options. Nothing switched on is ever hidden: see moreOptionsOn. -->
			<div class="more" class:open={moreOpen}>
				<button
					type="button"
					class="more-button"
					aria-expanded={moreOpen}
					aria-controls="export-more"
					onclick={toggleMore}
				>
					<Icon name="chevron-right" size={18} class="chev" />
					<span class="more-text">
						<span class="more-label">More options</span>
						{#if !moreOpen && moreOn.length}<span class="more-on"> · {moreOn.join(', ')} on</span>{/if}
						{#if !moreOpen && moreProblem}<span class="more-fix"> · Needs a fix</span>{/if}
					</span>
				</button>
				{#if moreOpen}
					<div id="export-more" class="more-body">
						{#if canSplit}
							<Toggle
								bind:checked={f.split}
								label="Split into several files"
								hint={usePassword ? 'Each file is checked like any export and gets the password. You get one zip.' : 'Each file is checked like any export. You get one zip.'}
							/>
							{#if f.split}
								<div class="section">
									<Select label="How to split" bind:value={f.splitRule} options={splitRules} />
									{#if splitRule === 'every'}
										<Field label="Pages per file" bind:value={f.splitEvery} inputmode="numeric" autocomplete="off" />
									{:else if splitRule === 'at'}
										<Field
											label="New file starts at pages"
											bind:value={f.splitAt}
											inputmode="numeric"
											autocomplete="off"
											placeholder="5, 12"
										/>
									{:else if splitRule === 'files'}
										<p class="caption preview">Pages go with the file they came from, in their current order. Added blank pages go with the page before them.</p>
									{/if}
									{#if splitProblem}
										<p class="problem" role="alert">{splitProblem}</p>
									{:else if splitLine}
										<p class="preview caption">{splitLine}</p>
									{/if}
								</div>
							{/if}
						{/if}

						{#if !pictures}
							<Toggle
								bind:checked={f.fit}
								label="Fit under a size"
								hint={splitting ? 'Lowers the quality of photos and scans until each file fits. Text stays sharp.' : 'Lowers the quality of photos and scans until the file fits. Text stays sharp.'}
							/>
							{#if f.fit}
								<div class="section">
									<OptionPicker
										label="Largest size"
										bind:value={f.fitChoice}
										options={FIT_CHOICES.map((c) => ({ value: c, label: c === 'other' ? 'Other' : `${c} MB` }))}
									/>
									{#if f.fitChoice === 'other'}
										<Field
											label="Size in MB"
											bind:value={f.fitOther}
											inputmode="decimal"
											autocomplete="off"
											placeholder="0.1 to 500"
											error={fitError}
										/>
									{/if}
								</div>
							{/if}
						{/if}

						<div data-reveal="number"><Toggle checked={f.number} onchange={(v) => (f.number = v)} label="Number the pages" /></div>
						{#if f.number}
							<div class="section">
								<Select label="Style" bind:value={f.style} options={NUMBER_STYLES} />
								<OptionPicker label="Position" layout="corners" bind:value={f.position} options={NUMBER_POSITIONS} />
								{#if f.style === 'bates'}
									<div class="pair">
										<Field label="Prefix" bind:value={f.prefix} maxlength={20} autocomplete="off" spellcheck="false" />
										<Field label="Digits" bind:value={f.digits} inputmode="numeric" autocomplete="off" />
									</div>
								{/if}
								<div class="pair">
									<Field label="Start at" bind:value={f.start} inputmode="numeric" autocomplete="off" />
									<Field label="Skip first pages" bind:value={f.skip} inputmode="numeric" autocomplete="off" />
								</div>
								<OptionPicker label="Size" bind:value={f.size} options={NUMBER_SIZES} />
								{#if numProblem}
									<p class="problem" role="alert">{numProblem}</p>
								{:else if numPreview}
									<p class="preview num caption">{numPreview}</p>
								{/if}
								{#if splitting}<p class="preview caption">Numbers continue from one file to the next.</p>{/if}
							</div>
						{/if}

						<div data-reveal="watermark"><Toggle checked={f.watermark} onchange={(v) => (f.watermark = v)} label="Add a watermark" hint="Text such as DRAFT across every page." /></div>
						{#if f.watermark}
							<div class="section" data-testid="watermark-section">
								<OptionPicker label="Text" bind:value={f.wmPick} options={WATERMARK_PICKS} />
								{#if f.wmPick === 'other'}
									<Field label="Watermark text" bind:value={f.wmText} maxlength={WATERMARK_MAX} autocomplete="off" spellcheck="false" />
								{/if}
								<OptionPicker label="Look" bind:value={f.wmLook} options={WATERMARK_LOOKS} />
								<div class="wm-pair">
									<OptionPicker label="Strength" bind:value={f.wmStrength} options={WATERMARK_STRENGTHS} />
									<OptionPicker label="Colour" bind:value={f.wmColor} options={WATERMARK_COLORS} />
								</div>
								{#if wmProblem}
									<p class="problem" role="alert">{wmProblem}</p>
								{:else if wmResult && 'watermark' in wmResult}
									<div class="wm-row">
										<WatermarkPreview watermark={wmResult.watermark} page={firstPage} />
										<p class="caption preview">
											A watermark is a visible mark, not protection: anyone with a PDF editor can remove it.
										</p>
									</div>
								{/if}
							</div>
						{/if}

						{#if !pictures}
							<Toggle
								checked={f.stripMetadata || redacting}
								onchange={(v) => (f.stripMetadata = v)}
								disabled={redacting}
								label="Remove metadata"
								hint={redacting ? 'Always on when redacting.' : 'Author, title, dates and editing software.'}
							/>
							{#if scanned > 0}
								<Toggle
									checked={ocrOn}
									onchange={(v) => {
										ocrChoice = v;
										f.ocr = v;
									}}
									label={OCR_LABEL}
									hint={phone ? ocrPhoneHint(pagesToRead(scannedList, ocrPageLimit(f.ocrAll && offerReadAll(scanned, true), true), keptScans), cores) : OCR_HINT}
								/>
								{#if ocrOn && ocrCapNotice(scanned, f.ocrAll && offerReadAll(scanned, phone), phone)}<p class="caption ocr-note">{ocrCapNotice(scanned, f.ocrAll && offerReadAll(scanned, phone), phone)}</p>{/if}
								{#if ocrOn && offerReadAll(scanned, phone)}
									<div class="ocr-all"><Toggle bind:checked={f.ocrAll} label={readAllLabel(scanned, phone)} hint={readAllHint(pagesToRead(scannedList, ocrPageLimit(true, phone), keptScans), cores, phone)} /></div>
								{/if}
							{/if}
							{#if bilevelCount > 0}
								<Toggle bind:checked={f.bilevel} label={BILEVEL_LABEL} hint={BILEVEL_HINT} />
								{#if f.bilevel}
									<div class="bw-preview" data-testid="bilevel-preview" aria-live="polite">
										{#if bilevelPreview === null}
											<!-- Boxes the size of the usual preview, so it lands without pushing anything. -->
											<figure>
												<span class="bw-slot caption">Making a preview…</span>
												<figcaption class="caption">Before</figcaption>
											</figure>
											<figure aria-hidden="true">
												<span class="bw-slot"></span>
												<figcaption class="caption">After (like a photocopy)</figcaption>
											</figure>
										{:else if bilevelPreview === 'none'}
											<p class="caption">The first scanned pages have colour, photos or faint marks, so they would be left as they are. Other pages are checked when you export.</p>
										{:else}
											<figure>
												<img src={bilevelPreview.before} width={bilevelPreview.width} height={bilevelPreview.height} alt="Part of a scanned page as it is now" />
												<figcaption class="caption">Before</figcaption>
											</figure>
											<figure>
												<img src={bilevelPreview.after} width={bilevelPreview.width} height={bilevelPreview.height} alt="The same part in black and white, like a photocopy" />
												<figcaption class="caption">After (like a photocopy)</figcaption>
											</figure>
										{/if}
									</div>
								{/if}
							{/if}
						{/if}
					</div>
				{/if}
			</div>

			<p class="summary num">
				{`${plural(plan.count, 'page')}, ${formatBytes(plan.inputBytes)} in`}
			</p>
			{#if cancelled}<p class="caption" role="status">Export cancelled. Nothing was saved.</p>{/if}
		</form>
	{:else if phase.kind === 'working'}
		<div class="working" role="status">
			<Progress label="Building and checking your file" value={progressFraction(progress)} />
			<p>{phase.fitting ?? stepText ?? `Building and checking ${plural(plan.count, 'page')}…`}</p>
			{#if phase.fitting && stepText}<p class="step">{stepText}</p>{/if}
			{#if innerText}<p class="step">{innerText}</p>{/if}
			{#if leftText}<p class="left num">{leftText}</p>{/if}
			{#if ocrKeepOpen(progress, phone) || ocrKeepOpen(step, phone)}<p class="caption">Keep this tab open until it finishes.</p>{/if}
			<p class="caption">Every export is re-opened and checked before you can save it.</p>
		</div>
	{:else if phase.kind === 'done'}
		{@const r = phase.result}
		<div class="result" role="status">
			<p class="verified"><span class="seal"><Icon name="check" size={18} /></span>{phase.headline}</p>
			<p class="sizes num">
				{phase.filename}<br />
				{#if phase.line}
					<span class="caption io">{phase.line}</span>
				{:else}
					<span class="caption io">{formatBytes(phase.inputBytes)} in → {formatBytes(phase.blob.size)} out</span>
				{/if}
			</p>
			{#if phase.notes.length}
				<div class="shrink made">
					{#each phase.notes as line, i (i)}<p class="caption">{line}</p>{/each}
				</div>
			{/if}
			{#if phase.files.length}
				<ul class="files caption num">
					{#each phase.files.length > 8 ? [...phase.files.slice(0, 6), `…and ${phase.files.length - 6} more`] : phase.files as line, i (i)}
						<li>{line}</li>
					{/each}
				</ul>
			{/if}
			{#if r}
				{#if shrinkSummary(r)}
					{@const sh = shrinkSummary(r)!}
					<div class="shrink">
						<p>{sh.size}</p>
						{#if sh.changed}<p class="caption">{sh.changed}</p>{/if}
					</div>
				{/if}
				{#if printCapLine(r)}<p class="blanks">{printCapLine(r)}</p>{/if}
				{#if blankFieldsLine(r)}<p class="blanks">{blankFieldsLine(r)}</p>{/if}
				{#if ocrSummary(r.ocr).length}
					<div class="shrink ocr-result">
						{#each ocrSummary(r.ocr) as line, i (i)}<p>{line}</p>{/each}
					</div>
				{/if}
			{/if}
			{@render checkList(phase.checks, phase.pageCount)}
			{#if phase.warnings.length}
				<ul class="warnings">
					{#each phase.warnings as w, i (i)}<li><Icon name="warning" size={18} /><span>{w}</span></li>{/each}
				</ul>
			{/if}
			{#if saved}<p class="caption saved">Saved. You can keep working; nothing here has changed.</p>{/if}
			{#if saved}<CampaignAsk />{/if}
		</div>
	{:else}
		{@const err = phase.error}
		<div class="failed" role="alert">
			<p class="why"><Icon name="warning" />{err.message}</p>
			{#if err.checks?.length}
				{@render checkList(err.checks, plan.count)}
			{/if}
			<p class="caption">No file was made. Your pages are unchanged; you can try again or change the options.</p>
			<CopyLog />
		</div>
	{/if}

	{#snippet actions()}
		{#if phase.kind === 'form'}
			<Button variant="quiet" onclick={() => (open = false)}>Cancel</Button>
			<Button
				variant="primary"
				icon="download"
				type="submit"
				form="export-form"
				disabled={!formReady ||
					plan.count === 0 || !!numProblem || !!wmProblem || (pictures ? !!picturesProblem : !fitOk || !!splitProblem)}>Export</Button
			>
		{:else if phase.kind === 'working'}
			{#if abort}<Button variant="quiet" onclick={() => abort?.abort()}>Cancel</Button>{/if}
			{#if abort && (ocrReading(progress) || ocrReading(step))}<Button variant="quiet" onclick={exportWithoutText}>Export without text</Button>{/if}
			<Button variant="primary" loading>{progress?.stage === 'picture' ? 'Saving…' : 'Checking…'}</Button>
		{:else if phase.kind === 'done'}
			<Button variant="quiet" onclick={() => (open = false)}>{saved ? 'Done' : 'Close'}</Button>
			{#if picker && !coarse}<Button variant="secondary" onclick={saveAs}>Save as…</Button>{/if}
			{#if shareFile}<Button variant="secondary" onclick={share}>Share</Button>{/if}
			<Button variant="primary" icon="download" onclick={download}>Download</Button>
		{:else}
			<Button variant="quiet" onclick={() => (open = false)}>Close</Button>
			<Button variant="primary" onclick={() => (phase = { kind: 'form' })}>Change options</Button>
		{/if}
	{/snippet}
</Dialog>

<style>
	.form,
	.result,
	.failed,
	.working {
		display: grid;
		gap: var(--s-4);
	}

	.form {
		align-content: start;
	}

	/* Until the rows that depend on the pages are known (a moment, at most FORM_WAIT). */
	.form.waiting {
		visibility: hidden;
	}

	.toggles {
		display: grid;
		gap: var(--s-3);
		padding: var(--s-3) 0;
		border-block: 1px solid var(--line);
	}

	.section {
		display: grid;
		gap: var(--s-3);
		padding: var(--s-3);
		border-radius: var(--radius-control);
		background: var(--hover);
	}

	.pair {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: var(--s-3);
	}

	.wm-pair {
		display: flex;
		flex-wrap: wrap;
		gap: var(--s-3) var(--s-5, 24px);
	}

	.wm-row {
		display: flex;
		align-items: center;
		gap: var(--s-3);
	}

	.problem {
		color: var(--danger);
		font-size: var(--text-caption);
		font-weight: 550;
	}

	.preview {
		color: var(--ink-soft);
	}

	.notice {
		display: flex;
		gap: var(--s-2);
		padding: var(--s-3);
		border-radius: var(--radius-control);
		border: 1px solid var(--line-strong);
		font-size: var(--text-control);
	}

	.notice :global(.icon) {
		flex: none;
		margin-top: 2px;
	}

	.shrink {
		display: grid;
		gap: var(--s-1);
	}

	.shrink > p:first-child,
	.blanks {
		font-weight: 550;
	}

	.shrink.made > p {
		font-weight: 400;
		color: var(--ink-soft);
	}

	.files {
		list-style: none;
		padding: 0;
		display: grid;
		gap: 2px;
		color: var(--ink-soft);
		overflow-wrap: anywhere;
	}

	.more {
		display: grid;
		border-bottom: 1px solid var(--line);
	}

	.more-button {
		display: flex;
		align-items: flex-start;
		gap: var(--s-2);
		width: 100%;
		min-height: 44px;
		padding: var(--s-2) 0;
		text-align: left;
		font-size: var(--text-control);
		color: var(--ink);
		border-radius: 4px;
	}

	.more-button :global(.chev) {
		flex: none;
		margin-top: 2px;
		color: var(--ink-soft);
		transition: transform var(--dur) var(--ease);
	}

	.open .more-button :global(.chev) {
		transform: rotate(90deg);
	}

	.more-label {
		font-weight: 550;
	}

	.more-on {
		color: var(--ink-soft);
	}

	.more-fix {
		color: var(--danger);
		font-weight: 550;
	}

	.more-body {
		display: grid;
		gap: var(--s-3);
		padding: var(--s-2) 0 var(--s-4);
	}

	.password {
		display: grid;
		gap: var(--s-3);
	}

	.show {
		display: inline-flex;
		align-items: center;
		gap: var(--s-2);
		font-size: var(--text-caption);
		color: var(--ink-soft);
		width: fit-content;
	}

	.show input {
		width: 16px;
		height: 16px;
		accent-color: var(--ink);
	}

	.note {
		display: flex;
		gap: var(--s-2);
		font-size: var(--text-caption);
		color: var(--ink-soft);
	}

	.note :global(.icon) {
		flex: none;
		margin-top: 1px;
	}

	.summary {
		font-size: var(--text-caption);
		color: var(--ink-soft);
	}

	.ocr-note {
		color: var(--ink-soft);
		padding-left: var(--s-2);
	}

	.ocr-all {
		padding-left: var(--s-2);
	}

	.bw-preview {
		display: flex;
		flex-wrap: wrap;
		gap: var(--s-3);
		padding-left: var(--s-2);
		color: var(--ink-soft);
	}

	.bw-preview figure {
		margin: 0;
		display: grid;
		gap: var(--s-1);
		max-width: 100%;
	}

	/* The preview's usual size (Engine.bilevelPreview: a 300 x 150 crop), held while it is made. */
	.bw-slot {
		display: grid;
		place-items: center;
		width: 300px;
		max-width: 100%;
		aspect-ratio: 300 / 150;
		border: 1px solid var(--line);
		border-radius: var(--radius-control);
		background: var(--hover);
	}

	.bw-preview img {
		display: block;
		max-width: 100%;
		height: auto;
		border: 1px solid var(--line);
		border-radius: var(--radius-control);
	}

	.working {
		padding: var(--s-3) 0;
		/* Centred in the steady frame rather than leaving it empty below. */
		min-height: 100%;
		align-content: center;
	}

	.working .step,
	.working .left {
		color: var(--ink-soft);
	}

	.verified {
		display: flex;
		align-items: center;
		gap: var(--s-3);
		font-family: var(--font-serif);
		font-size: 1.25rem;
		line-height: 1.3;
		color: var(--ink);
	}

	.seal {
		display: grid;
		place-items: center;
		flex: none;
		width: 32px;
		height: 32px;
		border-radius: 50%;
		background: var(--ok);
		color: var(--surface);
	}

	.sizes {
		overflow-wrap: anywhere;
		font-weight: 550;
	}

	.checks,
	.warnings {
		list-style: none;
		padding: 0;
		display: grid;
		gap: var(--s-2);
		font-size: var(--text-caption);
		color: var(--ink-soft);
	}

	.checks {
		padding: var(--s-3);
		border-radius: var(--radius-control);
		background: color-mix(in srgb, var(--ok) 7%, transparent);
	}

	.failed .checks {
		background: var(--hover);
	}

	.checks li,
	.warnings li {
		display: flex;
		gap: var(--s-2);
		align-items: flex-start;
	}

	.checks :global(.icon) {
		color: var(--ok);
		margin-top: 0;
	}

	.checks .bad :global(.icon) {
		color: var(--danger);
	}


	.warnings :global(.icon) {
		color: var(--ink-soft);
	}

	.why {
		display: flex;
		gap: var(--s-2);
		font-weight: 550;
	}

	.why :global(.icon) {
		color: var(--danger);
		flex: none;
	}

	.io {
		font-weight: 400;
	}

	.details {
		font-size: var(--text-caption);
		color: var(--ink-soft);
	}

	.details summary {
		width: fit-content;
		cursor: pointer;
		border-radius: 4px;
	}

	.details ul {
		margin-top: var(--s-2);
		padding-left: var(--s-4);
		display: grid;
		gap: var(--s-1);
	}

	.details strong {
		color: var(--ink);
		font-weight: 600;
	}

	.saved {
		color: var(--ok);
	}
</style>
