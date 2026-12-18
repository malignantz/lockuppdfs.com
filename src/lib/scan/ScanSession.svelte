<script lang="ts">
	/**
	 * A scan session, full screen: the newest photo with its four corners to check, the
	 * pages scanned so far in a strip, then "Take another" or "Done". Each photo is
	 * straightened into a page when the next one is taken (or at Done), in the scan worker.
	 * At Done the pages go to the workspace as one JPEG file each, marked as scans.
	 *
	 * The camera is the phone's own (an <input capture>): full resolution, focus and flash,
	 * no permission prompt. A live viewfinder (getUserMedia) is a possible later step.
	 */
	import { onDestroy, onMount } from 'svelte';
	import Button from '../ui/Button.svelte';
	import Icon from '../ui/Icon.svelte';
	import IconButton from '../ui/IconButton.svelte';
	import Spinner from '../ui/Spinner.svelte';
	import Toggle from '../ui/Toggle.svelte';
	import ConfirmDialog, { type ConfirmAsk } from '../session/ConfirmDialog.svelte';
	import CornerEditor from './CornerEditor.svelte';
	import { createScanClient } from './client';
	import { isConvex, scaleQuad, type PageShape, type Quad } from './geometry';

	interface Props {
		first: File;
		ondone: (files: File[]) => void;
		onclose: () => void;
	}

	let { first, ondone, onclose }: Props = $props();

	interface Page {
		id: number;
		page: Blob;
		thumb: string;
		turns: number;
		width: number;
		height: number;
	}

	interface Shot {
		shot: number;
		preview: string;
		width: number;
		height: number;
		quad: Quad;
		found: boolean;
	}

	const client = createScanClient();
	let dialog: HTMLDialogElement | undefined = $state();
	let camera: HTMLInputElement | undefined = $state();
	let pages = $state<Page[]>([]);
	let current = $state<Shot | null>(null);
	let busy = $state<string | null>(null);
	let problem = $state<string | null>(null);
	let shape = $state<PageShape>('letter');
	let clean = $state(true);
	let selected = $state<number | null>(null);
	let confirm = $state<ConfirmAsk | null>(null);
	let nextShot = 1;
	let nextPage = 1;
	let closed = false;
	/** Work runs one step at a time, in order (a new photo waits for the previous page). */
	let queue: Promise<unknown> = Promise.resolve();
	const urls = new Set<string>();

	const objectUrl = (b: Blob) => {
		const u = URL.createObjectURL(b);
		urls.add(u);
		return u;
	};
	const revoke = (u: string) => {
		URL.revokeObjectURL(u);
		urls.delete(u);
	};

	function serial<T>(job: () => Promise<T>): Promise<T> {
		const run = queue.then(job, job);
		queue = run.catch(() => undefined);
		return run;
	}

	onMount(() => {
		dialog?.showModal();
		void addPhoto(first);
	});

	onDestroy(() => {
		closed = true;
		client.terminate();
		for (const u of [...urls]) revoke(u);
	});

	function addPhoto(file: File) {
		problem = null;
		return serial(async () => {
			busy = 'Finding the page…';
			const shot = nextShot++;
			try {
				const r = await client.call({ op: 'prepare', shot, file });
				if (closed) return;
				current = { shot, preview: objectUrl(r.preview), width: r.width, height: r.height, quad: r.quad, found: r.found };
			} catch {
				problem = 'Could not read that photo. Try taking it again.';
			} finally {
				busy = null;
			}
		});
	}

	/** Straightens the current photo into a page. False if its corners do not make a page. */
	function finishCurrent(): Promise<boolean> {
		const c = current;
		if (!c) return Promise.resolve(true);
		if (!isConvex(scaleQuad(c.quad, c.width, c.height))) {
			problem = 'The corners cross. Move them onto the page’s four corners.';
			return Promise.resolve(false);
		}
		current = null;
		const n = pages.length + 1;
		return serial(async () => {
			busy = `Straightening page ${n}…`;
			try {
				const r = await client.call({ op: 'finish', shot: c.shot, quad: $state.snapshot(c.quad) as Quad, shape, clean, turns: 0 });
				if (closed) return true;
				pages.push({ id: nextPage++, page: r.page, thumb: objectUrl(r.thumb), turns: 0, width: r.width, height: r.height });
				return true;
			} catch {
				problem = 'Could not straighten that page on this device. Try taking it again.';
				return false;
			} finally {
				revoke(c.preview);
				busy = null;
			}
		});
	}

	function takeAnother() {
		if (current && !isConvex(scaleQuad(current.quad, current.width, current.height))) {
			problem = 'The corners cross. Move them onto the page’s four corners.';
			return;
		}
		selected = null;
		// The camera opens now (inside the tap); the page is straightened meanwhile.
		camera?.click();
		void finishCurrent();
	}

	function retake() {
		const c = current;
		if (c) {
			current = null;
			revoke(c.preview);
			void client.call({ op: 'drop', shot: c.shot }).catch(() => undefined);
		}
		camera?.click();
	}

	function oncamera() {
		const file = camera?.files?.[0];
		if (camera) camera.value = '';
		if (file) void addPhoto(file);
	}

	async function done() {
		if (!(await finishCurrent())) return;
		await queue;
		if (closed || !pages.length) return;
		busy = 'Adding the pages…';
		try {
			const stamp = new Date();
			const pad = (n: number) => String(n).padStart(2, '0');
			const name = `Scan ${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ${pad(stamp.getHours())}-${pad(stamp.getMinutes())}.jpg`;
			const files: File[] = [];
			for (const p of pages) {
				const blob = p.turns % 4 ? (await client.call({ op: 'turn', page: p.page, turns: p.turns })).page : p.page;
				files.push(new File([blob], name, { type: 'image/jpeg' }));
			}
			if (closed) return;
			close();
			ondone(files);
		} catch {
			busy = null;
			problem = 'Could not finish the pages on this device. Try again.';
		}
	}

	function close() {
		if (closed) return;
		closed = true;
		dialog?.close();
		onclose();
	}

	function cancel() {
		const n = pages.length + (current ? 1 : 0);
		if (!n) return close();
		confirm = {
			title: 'Stop scanning?',
			body: n === 1 ? 'The page you scanned will not be added.' : `The ${n} pages you scanned will not be added.`,
			ok: 'Stop scanning',
			danger: true
		};
	}

	function setShape(s: PageShape) {
		shape = s;
		// Clean-up suits paper pages; receipts and cards keep their colours.
		clean = s === 'letter';
	}

	function turn(p: Page) {
		p.turns = (p.turns + 1) % 4;
	}

	function remove(p: Page) {
		const i = pages.indexOf(p);
		if (i < 0) return;
		revoke(p.thumb);
		pages.splice(i, 1);
		selected = null;
	}

	const sel = $derived(pages.find((p) => p.id === selected) ?? null);
	const pageNo = $derived(pages.length + 1);
</script>

<dialog
	bind:this={dialog}
	class="scan"
	aria-label="Scan a document"
	oncancel={(e) => {
		e.preventDefault();
		cancel();
	}}
>
	<header class="top">
		<span class="end"><IconButton icon="close" label="Stop scanning" tooltip={false} onclick={cancel} /></span>
		<h2 class="title num">
			{#if current}Page {pageNo}{:else if pages.length}{pages.length === 1 ? '1 page' : `${pages.length} pages`}{:else}Scan a document{/if}
		</h2>
		<span class="end right">
			{#if current && !sel}<Button variant="quiet" icon="camera" onclick={retake}>Retake</Button>{/if}
		</span>
	</header>

	<div class="options">
		<div class="seg" role="radiogroup" aria-label="Page shape">
			<button type="button" role="radio" aria-checked={shape === 'letter'} onclick={() => setShape('letter')}>Letter</button>
			<button type="button" role="radio" aria-checked={shape === 'keep'} onclick={() => setShape('keep')}>Keep shape</button>
		</div>
		<div class="clean"><Toggle bind:checked={clean} label="Clean up" /></div>
	</div>

	<div class="view">
		{#if current}
			<CornerEditor src={current.preview} ratio={current.width / current.height} quad={current.quad} onchange={(q) => current && (current.quad = q)} />
		{:else if !busy}
			<div class="empty">
				{#if pages.length}
					<p>Take another photo, or tap Done to add {pages.length === 1 ? 'the page' : `the ${pages.length} pages`}.</p>
				{:else}
					<p>Take a photo of the page.</p>
				{/if}
			</div>
		{/if}
		{#if busy}
			<div class="busy" role="status"><Spinner size={22} /><span>{busy}</span></div>
		{/if}
	</div>

	<p class="line" role="status" aria-live="polite">
		{#if problem}
			<span class="problem"><Icon name="warning" size={18} />{problem}</span>
		{:else if current && !current.found}
			Could not find the page’s edges. Drag the corners onto them.
		{:else if current}
			Check the corners. Drag any that are off.
		{/if}
	</p>

	{#if pages.length}
		<div class="strip-row">
			<ol class="strip" aria-label="Scanned pages">
				{#each pages as p, i (p.id)}
					<li>
						<button
							type="button"
							class="thumb"
							class:on={selected === p.id}
							aria-pressed={selected === p.id}
							aria-label="Page {i + 1}"
							onclick={() => (selected = selected === p.id ? null : p.id)}
						>
							<img src={p.thumb} alt="" style:transform="rotate({p.turns * 90}deg)" />
							<span class="no num">{i + 1}</span>
						</button>
					</li>
				{/each}
			</ol>
		</div>
	{/if}

	<footer class="bar">
		{#if sel}
			<Button variant="quiet" icon="rotate-right" onclick={() => turn(sel)}>Turn page {pages.indexOf(sel) + 1}</Button>
			<Button variant="quiet" icon="trash" onclick={() => remove(sel)}>Delete</Button>
		{:else}
			{#if current}
				<Button variant="secondary" icon="add" class="grow" onclick={takeAnother}>Take another</Button>
			{:else}
				<Button variant="secondary" icon="camera" class="grow" disabled={!!busy} onclick={retake}>Take a photo</Button>
			{/if}
			<Button variant="primary" icon="check" class="grow" disabled={!current && !pages.length} onclick={() => void done()}>Done</Button>
		{/if}
	</footer>

	<input
		bind:this={camera}
		class="visually-hidden"
		type="file"
		accept="image/*"
		capture="environment"
		tabindex="-1"
		aria-hidden="true"
		data-testid="scan-camera"
		onchange={oncamera}
	/>
</dialog>

<ConfirmDialog
	ask={confirm}
	onanswer={(yes) => {
		confirm = null;
		if (yes) close();
	}}
/>

<style>
	dialog.scan {
		position: fixed;
		inset: 0;
		width: 100vw;
		height: 100dvh;
		max-width: none;
		max-height: none;
		margin: 0;
		padding: var(--safe-top) var(--safe-right) var(--safe-bottom) var(--safe-left);
		border: 0;
		background: var(--desk);
		color: var(--ink);
		flex-direction: column;
	}

	dialog.scan[open] {
		display: flex;
	}

	dialog.scan::backdrop {
		background: var(--desk);
	}

	.top {
		display: flex;
		align-items: center;
		gap: var(--s-2);
		min-height: var(--bar-h);
		padding: 0 var(--s-2);
		background: var(--surface);
		border-bottom: 1px solid var(--line);
	}

	.title {
		flex: 1;
		text-align: center;
		font-size: var(--text-base);
		font-weight: 600;
	}

	/* Equal ends keep the title centred. */
	.end {
		display: flex;
		flex: 0 0 7.5rem;
	}

	.end.right {
		justify-content: flex-end;
	}

	.options {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--s-3);
		padding: var(--s-2) var(--s-4);
	}

	.seg {
		display: inline-flex;
		border: 1px solid var(--line-strong);
		border-radius: var(--radius-control);
		overflow: hidden;
	}

	.seg button {
		min-height: 44px;
		padding: 0 var(--s-3);
		font-size: var(--text-control);
		color: var(--ink);
		background: var(--surface);
	}

	.seg button + button {
		border-left: 1px solid var(--line-strong);
	}

	.seg button[aria-checked='true'] {
		background: var(--ink);
		color: var(--surface);
		font-weight: 600;
	}

	.seg button:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -4px;
	}

	.clean :global(.toggle-row) {
		align-items: center;
	}

	.view {
		position: relative;
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		background: var(--desk-deep);
	}

	.empty {
		flex: 1;
		display: grid;
		place-items: center;
		padding: var(--s-5);
		text-align: center;
		color: var(--ink-soft);
	}

	.busy {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: var(--s-2);
		background: color-mix(in srgb, var(--desk-deep) 82%, transparent);
		font-size: var(--text-control);
	}

	.line {
		min-height: 2.6em;
		padding: var(--s-2) var(--s-4) 0;
		font-size: var(--text-caption);
		color: var(--ink-soft);
		text-align: center;
	}

	.problem {
		display: inline-flex;
		gap: var(--s-1);
		align-items: center;
		color: var(--ink);
	}

	.strip-row {
		padding: var(--s-2) var(--s-4) 0;
		overflow-x: auto;
		overscroll-behavior-x: contain;
	}

	.strip {
		display: flex;
		gap: var(--s-2);
		list-style: none;
		margin: 0;
		padding: 0;
	}

	.thumb {
		position: relative;
		display: grid;
		place-items: center;
		width: 56px;
		height: 64px;
		border-radius: var(--radius-control);
		border: 2px solid transparent;
	}

	.thumb.on {
		border-color: var(--accent);
	}

	.thumb img {
		max-width: 44px;
		max-height: 52px;
		background: var(--sheet);
		box-shadow: var(--shadow-page);
		border-radius: var(--radius-page);
		transition: transform var(--dur) var(--ease);
	}

	.no {
		position: absolute;
		right: 0;
		bottom: 0;
		min-width: 18px;
		padding: 0 4px;
		border-radius: 9px;
		background: var(--ink);
		color: var(--surface);
		font-size: 11px;
		line-height: 18px;
	}

	.bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--s-2);
		padding: var(--s-3) var(--s-3) calc(var(--s-3));
	}

	.bar :global(.btn) {
		min-height: 48px;
	}

	.bar :global(.grow) {
		flex: 1 1 0;
		min-width: 0;
	}

	.num {
		font-variant-numeric: tabular-nums;
	}

	@media (prefers-reduced-motion: reduce) {
		.thumb img {
			transition: none;
		}
	}
</style>
