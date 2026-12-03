/**
 * Writes the invisible OCR text layer of "Make scanned pages searchable" with
 * @cantoo/pdf-lib (the measurement's prototype, tools/ocr/layer/layer.ts, variant
 * gap-tz-0.2, which kept page pixels identical in MuPDF, PDF.js and poppler):
 *
 *  - one glyphless font per file: Type0 / CIDFontType2, Identity-H, every CID drawn
 *    with the blank glyph of Tesseract's pdf.ttf (CIDToGIDMap). Codes are handed out
 *    per (character, width): a word's characters get the width that makes the word's
 *    advance equal its OCR box width (font widths W, in WIDTH_STEP steps), and the
 *    ToUnicode CMap maps each code back to its character. So a line needs no
 *    horizontal scaling (Tz) or character spacing: its text matrix never changes along
 *    it, which PDF.js needs on a tilted line (with a per-word Tz it reads every word as
 *    a line of its own: its same-line test divides by the matrix's x-scale), and
 *    PDFium (Chrome) selects the line as one band instead of word by word;
 *  - per page, the original content wrapped so it runs in its own graphics state
 *    (leading q's for every Q it has too many, then as many Q's as it leaves open:
 *    content.ts `graphicsNesting`, as the stamps stage does), then one new content
 *    stream: per OCR line `BT 3 Tr` (invisible), font size = the line's height about
 *    Tesseract's baseline (tallest ascender to deepest descender), one `Tm` at the
 *    first word on that baseline, turned to its slope (lines within 0.2° of level are
 *    written level), each word in its own width codes, and after it a space glyph as
 *    wide as the gap (MuPDF glues words without one), except that a gap wider than
 *    SPLIT_GAP (table columns) starts a new text run;
 *  - coordinates: Tesseract reads the page turned by its own deskew angle, so each line
 *    is laid out in that turned image, turned back about the image centre, then pixels
 *    of the page as displayed (rendered at `dpi`) → points → PDF user space, honouring
 *    the source's /Rotate and the CropBox ∩ MediaBox origin. The user's extra rotation
 *    is added by assembly as /Rotate only, so it does not move user space.
 *
 * Every word written is returned with where it was put, for the stage's checks.
 */

import { joinParts, markedContent } from '../marked';
import type * as PdfLib from '@cantoo/pdf-lib';
import type { Rotation } from '../../core/types';
import { graphicsNesting } from '../content';
import { displayToPdf, type Box } from '../geometry';
import { readGeometry } from '../stamps';
import { glyphlessTtf } from './glyphless';
import type { OcrRead } from './tess';

/** Lines whose baseline is this close to level (degrees) are written level. */
export const SNAP_DEG = 0.2;
/**
 * A word's height above the baseline counts towards its line's em box up to this many
 * times the line's median (ascenders and capitals are within 1.5× of a line's typical
 * height); below the baseline up to this share of it (descenders reach about a third).
 */
export const MAX_UP = 1.5;
export const MAX_DOWN = 0.6;
/** Smallest gap left between two words of a line, in em. */
export const MIN_GAP = 0.05;
/**
 * Where OCR's box for a word runs over the next word, the word is cut to end before the
 * next one if it keeps at least this share of its box (PDF.js glues two words when the
 * second starts before the first ends, whatever is between them).
 */
export const DEEP_KEEP = 0.4;
/**
 * A gap between two words of a line wider than this many em is taken for a gap between
 * columns (a table, a form): the next word starts a text run of its own, as typed text
 * would, so Chrome does not select the empty gap with the word and readers do not join
 * the columns into one line. A narrower gap is crossed by a space glyph of its width
 * (MuPDF reads a jump much over an em after a space as a new line).
 */
export const SPLIT_GAP = 3;
/** Glyph widths are multiples of this many thousandths of an em (a 10-letter word is then within 0.5% of an em of its box). */
export const WIDTH_STEP = 1;
/** Codes one font can hold (2-byte codes; 0 is not used). */
const MAX_CODES = 0xffff;

export interface LayerPage {
	/** 0-based page of the assembled file. */
	pageIndex: number;
	/** The rotation the user added to this page (assembly put it into /Rotate). */
	userRotation: Rotation;
	read: OcrRead;
	/** Resolution the page was rendered at for OCR. */
	dpi: number;
}

/** One written word: its text and its em box as four corners in PDF user space. */
export interface WrittenWord {
	text: string;
	line: number;
	quad: [number, number][];
}

export interface LayerResult {
	bytes: Uint8Array;
	/** Words written, by page index. */
	written: Map<number, WrittenWord[]>;
	/** Pages left without a layer, by page index, with the reason (for debugging). */
	skipped: Map<number, string>;
}

const n = (v: number) => {
	const s = (Math.round(v * 1000) / 1000).toString();
	return s === '-0' ? '0' : s;
};

/** Text that the font can carry: BMP characters only, no control codes or U+FFFD. */
export function cleanText(text: string): string {
	let out = '';
	for (const ch of text) {
		const k = ch.codePointAt(0) ?? 0;
		if (k > 0xffff || k < 0x20 || (k >= 0x7f && k < 0xa0) || k === 0xfffd || (k >= 0xd800 && k <= 0xdfff)) continue;
		out += ch;
	}
	return out.trim();
}

interface LaidWord {
	text: string;
	/** Start along the line from the line origin, and advance, points. */
	at: number;
	adv: number;
	/** Gap to the next word, points (may be negative), or null for the last word. */
	gap: number | null;
}

interface LaidLine {
	/** Origin (bottom of the em box, at the first word's left edge), display points of the source page. */
	ox: number;
	oy: number;
	/** Direction along the baseline in display space (y down). */
	cos: number;
	sin: number;
	size: number;
	words: LaidWord[];
}

const NUMBER_HEAD = /^[^\d\s]{0,2}\d[\d,']*[.,]$/;
const CENTS = /^\d{2}$/;
const WHOLE = /^[^\d\s]{0,2}\d[\d,']*$/;
const DOT_CENTS = /^[.,]\d{2}$/;

/**
 * Tesseract's column finding splits a column of amounts at the decimal mark on some
 * scans (right-aligned money columns: "$95." and "00" come back as two OCR lines, the
 * second alone; on 5 of 8 synthetic invoice scans, flipping with a fraction of a degree
 * of skew), so "95.00" could not be found or copied. Such a pair is written as one word:
 * a number ending in its decimal mark followed by two digits that are a line of their
 * own (or a whole number followed by a lone ".50"), on the same baseline, of similar
 * height, touching (gap under 0.8 of their height). Nothing else is joined.
 */
export function joinSplitNumbers(read: OcrRead): OcrRead {
	const lines = read.lines.map((l) => ({ baseline: l.baseline, words: [...l.words] }));
	const gone = new Set<number>();
	for (let i = 0; i < lines.length; i++) {
		const li = lines[i];
		const a = li.words[li.words.length - 1];
		if (!a) continue;
		const head = NUMBER_HEAD.test(a[0]);
		if (!head && !WHOLE.test(a[0])) continue;
		let best = -1;
		let bestGap = Infinity;
		for (let j = 0; j < lines.length; j++) {
			if (j === i || gone.has(j) || lines[j].words.length !== 1) continue;
			const b = lines[j].words[0];
			if (!(head ? CENTS : DOT_CENTS).test(b[0])) continue;
			const ha = a[4] - a[2];
			const hb = b[4] - b[2];
			const h = Math.max(ha, hb);
			const gap = b[1] - a[3];
			if (hb < 0.6 * ha || hb > 1.6 * ha || gap < -0.1 * h || gap >= 0.8 * h || Math.abs(b[4] - a[4]) > 0.3 * h) continue;
			if (gap < bestGap) [best, bestGap] = [j, gap];
		}
		if (best < 0) continue;
		const b = lines[best].words[0];
		li.words[li.words.length - 1] = [a[0] + b[0], Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3]), Math.max(a[4], b[4]), Math.min(a[5], b[5])];
		const bb = lines[best].baseline;
		if (li.baseline && bb) li.baseline = [li.baseline[0], li.baseline[1], bb[2], bb[3]];
		gone.add(best);
	}
	return gone.size ? { ...read, lines: lines.filter((_, k) => !gone.has(k)) } : read;
}

/** Lays out the lines of one page in display points of the source page (as it was rendered). */
export function layoutLines(read: OcrRead, dpi: number): LaidLine[] {
	read = joinSplitNumbers(read);
	const k = 72 / dpi;
	const a = read.rotate;
	const cx = read.width / 2;
	const cy = read.height / 2;
	const ca = Math.cos(-a);
	const sa = Math.sin(-a);
	// From Tesseract's turned image back to the image as rendered.
	const back = (x: number, y: number): [number, number] => [ca * (x - cx) - sa * (y - cy) + cx, sa * (x - cx) + ca * (y - cy) + cy];
	const out: LaidLine[] = [];
	for (const line of read.lines) {
		const words = line.words.map((w) => [cleanText(w[0]), w[1], w[2], w[3], w[4]] as const).filter((w) => w[0] !== '' && [w[1], w[2], w[3], w[4]].every(Number.isFinite) && w[3] > w[1] && w[4] > w[2]);
		if (!words.length) continue;
		const bl = line.baseline;
		const baseAt = (x: number) => {
			if (!bl) return Math.max(...words.map((w) => w[4]));
			const t = bl[2] === bl[0] ? 0 : (x - bl[0]) / (bl[2] - bl[0]);
			return bl[1] + t * (bl[3] - bl[1]);
		};
		// Slope in the turned image, where lines are close to level.
		const slope = bl && bl[2] !== bl[0] ? (bl[3] - bl[1]) / (bl[2] - bl[0]) : 0;
		if (!Number.isFinite(slope) || Math.abs(slope) > 0.2) continue;
		const th = Math.atan(slope);
		const c = Math.cos(th);
		const s = Math.sin(th);
		// The em box (ascent 1 em, descent 0) spans the line's deepest descender to its
		// tallest ascender, measured across the baseline. Word boxes that stick far out of
		// the line (OCR merged a word with ink above or below it) do not count: they would
		// give every word of the line a band reaching into the lines around it.
		const ups: number[] = [];
		const downs: number[] = [];
		for (const w of words) {
			const b = baseAt((w[1] + w[3]) / 2);
			const rise = (Math.abs(slope) * (w[3] - w[1])) / 2;
			ups.push(b - w[2] - rise);
			downs.push(w[4] - b - rise);
		}
		const scale = Math.max(1, [...ups].sort((x, y) => x - y)[Math.floor(ups.length / 2)]);
		let asc = 1;
		let desc = 0;
		for (let i = 0; i < words.length; i++) {
			if (ups[i] <= MAX_UP * scale) asc = Math.max(asc, ups[i]);
			if (downs[i] <= MAX_DOWN * scale) desc = Math.max(desc, downs[i]);
		}
		const size = Math.max(1, (asc + desc) * k);
		// Origin in the turned image: the first word's left edge on the baseline, moved down by desc.
		const w0 = words[0];
		const [tx, ty] = [w0[1] - s * desc, baseAt(w0[1]) + c * desc];
		const [ix, iy] = back(tx, ty);
		// Direction in the image as rendered: the line's slope less Tesseract's turn.
		let ang = th - a;
		if (Math.abs(ang) <= (SNAP_DEG * Math.PI) / 180) ang = 0;
		const laid: LaidWord[] = words.map((w, i) => ({
			text: w[0],
			at: ((w[1] - w0[1]) * k) / c,
			adv: Math.max(0.1, ((w[3] - w[1]) * k) / c),
			gap: words[i + 1] ? ((words[i + 1][1] - w[3]) * k) / c : null
		}));
		// PDF.js joins two words when the second starts at, or a little before, the end of
		// the first, whatever space glyph is between them: where two OCR boxes touch or
		// overlap slightly, both words are narrowed at the facing ends to leave a gap of
		// MIN_GAP em.
		for (let i = 0; i + 1 < laid.length; i++) {
			const a = laid[i];
			const b = laid[i + 1];
			if (a.gap === null || a.gap >= MIN_GAP * size) continue;
			const need = MIN_GAP * size - a.gap;
			const left = Math.min(need / 2, a.adv / 2);
			const right = Math.min(need - left, b.adv / 2);
			if (left + right < need - 1e-9) {
				// A deep overlap: OCR's box for the first word runs over the second (it took in
				// ink of the words after it). The first word ends MIN_GAP em before the second
				// when that leaves it most of its box; otherwise both are left as OCR gave them.
				const cut = b.at - MIN_GAP * size - a.at;
				if (cut >= DEEP_KEEP * a.adv) {
					a.gap = b.at - a.at - cut;
					a.adv = cut;
				}
				continue;
			}
			a.adv -= left;
			a.gap += left + right;
			b.at += right;
			b.adv -= right;
		}
		out.push({ ox: ix * k, oy: iy * k, cos: Math.cos(ang), sin: Math.sin(ang), size, words: laid });
	}
	// Tesseract may split one printed line into two OCR lines on the same baseline: where
	// the second starts less than MIN_GAP em after the first ends, the first one's last
	// word is cut back to leave that gap (as between words of a line).
	for (let i = 0; i + 1 < out.length; i++) {
		const a = out[i];
		const b = out[i + 1];
		if (Math.abs(a.cos - b.cos) > 1e-6 || Math.abs(a.sin - b.sin) > 1e-6) continue;
		const dx = b.ox - a.ox;
		const dy = b.oy - a.oy;
		const across = -a.sin * dx + a.cos * dy;
		if (Math.abs(across) > 0.25 * Math.min(a.size, b.size)) continue;
		const last = a.words[a.words.length - 1];
		const gap = a.cos * dx + a.sin * dy - (last.at + last.adv);
		const need = MIN_GAP * Math.max(a.size, b.size) - gap;
		if (need > 0 && last.adv - need >= DEEP_KEEP * last.adv) last.adv -= need;
	}
	return out;
}

/**
 * Adds the layer to each page in `pages`; pages whose content cannot be wrapped safely are skipped.
 * `artifacts` (the export keeps accessibility tags, tags.ts): the layer is `/Artifact` marked
 * content, after closing any marked-content sequence the page leaves open.
 */
export async function writeLayers(lib: typeof PdfLib, bytes: Uint8Array, pages: LayerPage[], artifacts = false): Promise<LayerResult> {
	const { PDFDocument, PDFName, PDFArray, PDFRef, PDFRawStream, PDFContentStream, PDFString, ParseSpeeds } = lib;
	const doc = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true, parseSpeed: ParseSpeeds.Fastest });
	const ctx = doc.context;
	const all = doc.getPages();
	const written = new Map<number, WrittenWord[]>();
	const skipped = new Map<number, string>();
	/** Codes handed out, in order (code = index + 1): the character and its width. */
	const codes: { unit: number; width: number }[] = [];
	const codeOf = new Map<number, number>();
	const fontRef = ctx.nextRef();
	const seen = new Set<string>();

	for (const job of pages) {
		const page = all[job.pageIndex];
		if (!page) {
			skipped.set(job.pageIndex, 'page missing');
			continue;
		}
		const leaf = page.node;
		if (seen.has(page.ref.toString())) {
			skipped.set(job.pageIndex, 'page object shared with another output page');
			continue;
		}
		seen.add(page.ref.toString());
		const geom = readGeometry(lib, leaf);
		if (geom.userUnit !== 1) {
			skipped.set(job.pageIndex, 'UserUnit');
			continue;
		}
		const rotation = (((geom.rotation - job.userRotation) % 360) + 360) % 360 as Rotation;

		// Original content and its q/Q nesting (as stamps.ts reads it).
		let raw = leaf.get(PDFName.of('Contents'));
		if (raw instanceof PDFRef) {
			const target = ctx.lookup(raw);
			if (target instanceof PDFArray) raw = target;
		}
		const refs: PdfLib.PDFObject[] = [];
		if (raw instanceof PDFArray) for (let i = 0; i < raw.size(); i++) refs.push(raw.get(i));
		else if (raw) refs.push(raw);
		const decoded: Uint8Array[] = [];
		const kept: PdfLib.PDFObject[] = [];
		let bad: string | null = null;
		for (let i = 0; i < refs.length && !bad; i++) {
			let ref = refs[i];
			if (!(ref instanceof PDFRef)) ref = ctx.register(ref);
			const obj = ctx.lookup(ref);
			if (obj instanceof PDFRawStream) {
				if (obj.getContentsSize() === 0) continue;
				try {
					decoded.push(lib.decodePDFRawStream(obj).decode());
				} catch {
					bad = 'content cannot be decoded';
				}
				kept.push(ref);
			} else if (obj instanceof PDFContentStream) {
				decoded.push(obj.getUnencodedContents());
				kept.push(ref);
			} else if (obj !== undefined && obj !== lib.PDFNull) bad = 'content is not a stream';
		}
		const nest = bad ? null : graphicsNesting(decoded);
		if (bad || !nest || nest.unterminated) {
			skipped.set(job.pageIndex, bad ?? `content ends inside ${nest?.unterminated}`);
			continue;
		}

		const lines = layoutLines(job.read, job.dpi);
		const ops: string[] = [];
		const words: WrittenWord[] = [];
		const box: Box = geom.box;
		// Display-space vector (y down) → user-space vector.
		const [ux0, uy0] = displayToPdf(box, rotation, 0, 0);
		const vec = (dx: number, dy: number): [number, number] => {
			const [x, y] = displayToPdf(box, rotation, dx, dy);
			return [x - ux0, y - uy0];
		};
		const fontName = 'OCRGlyphless';
		let full = false;
		/** The codes of `text` with each character `width` thousandths of an em wide. */
		const hex = (text: string, width: number) => {
			const wq = Math.max(WIDTH_STEP, Math.round(width / WIDTH_STEP) * WIDTH_STEP);
			let h = '';
			for (let i = 0; i < text.length; i++) {
				const u = text.charCodeAt(i);
				const key = u * 0x100000 + wq;
				let code = codeOf.get(key);
				if (code === undefined) {
					if (codes.length >= MAX_CODES) {
						full = true;
						return '';
					}
					codes.push({ unit: u, width: wq });
					code = codes.length;
					codeOf.set(key, code);
				}
				h += code.toString(16).padStart(4, '0');
			}
			return h;
		};
		const mark = codes.length;
		lines.forEach((l, li) => {
			const fs = l.size;
			const [a, b] = vec(l.cos, l.sin);
			const [c, d] = vec(l.sin, -l.cos);
			const [ox, oy] = displayToPdf(box, rotation, l.ox, l.oy);
			if (![fs, a, b, c, d, ox, oy].every(Number.isFinite)) return;
			ops.push(`BT 3 Tr /${fontName} ${n(fs)} Tf`);
			let parts: string[] = [];
			const em = (pt: number) => (pt * 1000) / fs;
			const at = (t: number) => displayToPdf(box, rotation, l.ox + t * l.cos, l.oy + t * l.sin);
			const run = (t: number) => {
				const [x, y] = at(t);
				ops.push(`${n(a)} ${n(b)} ${n(c)} ${n(d)} ${n(x)} ${n(y)} Tm [${parts.join(' ')}] TJ`);
				parts = [];
			};
			let from = 0;
			for (const [wi, w] of l.words.entries()) {
				parts.push(`<${hex(w.text, em(w.adv) / w.text.length)}>`);
				const corner = (t: number, h: number): [number, number] => displayToPdf(box, rotation, l.ox + t * l.cos + h * l.sin, l.oy + t * l.sin - h * l.cos);
				words.push({ text: w.text, line: li, quad: [corner(w.at, fs), corner(w.at + w.adv, fs), corner(w.at, 0), corner(w.at + w.adv, 0)] });
				// The word's own codes may round its advance off its box: the space and the
				// offset after it take that back, so the next word starts where OCR saw it.
				const drawn = (Math.max(WIDTH_STEP, Math.round(em(w.adv) / w.text.length / WIDTH_STEP) * WIDTH_STEP) * w.text.length * fs) / 1000;
				if (w.gap === null) {
					// A space after the line's last word too: Tesseract may split one printed line
					// into two OCR lines on the same baseline, and readers would join the word
					// before the split to the word after it.
					parts.push(`<${hex(' ', MIN_GAP * 1000)}>`);
				} else {
					const gap = w.adv + w.gap - drawn;
					if (gap > SPLIT_GAP * fs || w.gap < 0) {
						// Between columns, or a deep overlap OCR left (the next word starts before
						// this one does): the next word starts a run of its own.
						parts.push(`<${hex(' ', MIN_GAP * 1000)}>`);
						run(l.words[from].at);
						from = wi + 1;
					} else {
						// The space spans the gap, at least MIN_GAP em; an offset takes back any excess.
						const sw = Math.max(WIDTH_STEP, Math.round(em(Math.max(MIN_GAP * fs, gap)) / WIDTH_STEP) * WIDTH_STEP);
						parts.push(`<${hex(' ', sw)}>`);
						const rest = em(gap) - sw;
						if (Math.abs(rest) > 0.5) parts.push(n(-rest));
					}
				}
			}
			run(l.words[from].at);
			ops.push('ET');
		});
		if (full) {
			// Out of codes: this page is left without a layer (and its codes are not kept).
			for (const k of codes.splice(mark)) codeOf.delete(k.unit * 0x100000 + k.width);
			skipped.set(job.pageIndex, 'font codes used up');
			continue;
		}
		if (!words.length) {
			skipped.set(job.pageIndex, 'no words to write');
			continue;
		}

		// Page-local copies of the resource dictionaries, so shared ones are not changed.
		const inherited = leaf.Resources();
		const resources = inherited ? inherited.clone(ctx) : ctx.obj({});
		const fonts = resources.lookupMaybe(PDFName.of('Font'), lib.PDFDict);
		const fontsCopy = fonts ? fonts.clone(ctx) : ctx.obj({});
		if (fontsCopy.has(PDFName.of(fontName))) {
			skipped.set(job.pageIndex, 'font name taken');
			continue;
		}
		fontsCopy.set(PDFName.of(fontName), fontRef);
		resources.set(PDFName.of('Font'), fontsCopy);
		leaf.set(PDFName.of('Resources'), resources);

		const pushes = 1 - nest.minDepth;
		const pops = pushes + nest.finalDepth;
		const pre = ctx.register(ctx.flateStream('q\n'.repeat(pushes)));
		const open = artifacts ? markedContent(joinParts(decoded)).open : 0;
		const body = artifacts ? `/Artifact BMC\n${ops.join('\n')}\nEMC` : ops.join('\n');
		const tail = ctx.register(ctx.flateStream(`${nest.inText ? 'ET\n' : ''}${'EMC\n'.repeat(open)}${'Q\n'.repeat(pops)}q\n${body}\nQ\n`));
		leaf.set(PDFName.of('Contents'), ctx.obj([pre, ...kept, tail]));
		written.set(job.pageIndex, words);
	}

	if (written.size) {
		const ttf = glyphlessTtf();
		const file = ctx.register(ctx.flateStream(ttf, { Length1: ttf.length }));
		const desc = ctx.register(
			ctx.obj({
				Type: 'FontDescriptor',
				FontName: 'GlyphLessFont',
				Flags: 5,
				FontBBox: [0, 0, 500, 1000],
				ItalicAngle: 0,
				Ascent: 1000,
				Descent: -1,
				CapHeight: 1000,
				StemV: 80,
				FontFile2: file
			})
		);
		const map = new Uint8Array(65536 * 2);
		for (let i = 0; i < 65536; i++) map[i * 2 + 1] = 1; // every CID → glyph 1 (blank)
		const cidToGid = ctx.register(ctx.flateStream(map));
		const cid = ctx.register(
			ctx.obj({
				Type: 'Font',
				Subtype: 'CIDFontType2',
				BaseFont: 'GlyphLessFont',
				CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
				FontDescriptor: desc,
				DW: 500,
				W: ctx.obj([1, codes.map((c) => c.width)]),
				CIDToGIDMap: cidToGid
			})
		);
		const h4 = (c: number) => c.toString(16).padStart(4, '0').toUpperCase();
		let body = '';
		for (let i = 0; i < codes.length; i += 100) {
			const chunk = codes.slice(i, i + 100);
			body += `${chunk.length} beginbfchar\n${chunk.map((c, k) => `<${h4(i + k + 1)}> <${h4(c.unit)}>`).join('\n')}\nendbfchar\n`;
		}
		const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${body}endcmap
CMapName currentdict /CMap defineresource pop
end
end
`;
		const toUni = ctx.register(ctx.flateStream(cmap));
		ctx.assign(fontRef, ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'GlyphLessFont', Encoding: 'Identity-H', DescendantFonts: [cid], ToUnicode: toUni }));
	}

	const out = written.size ? await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false, objectsPerTick: Infinity }) : bytes;
	return { bytes: out, written, skipped };
}
