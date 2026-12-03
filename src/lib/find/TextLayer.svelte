<script lang="ts" module>
	/** Width of the layer's own frame, in CSS px; the frame is scaled to the page. */
	const REF = 1000;
	/** Font size the widths are measured at. */
	const MEASURE_PX = 100;
	let ctx: CanvasRenderingContext2D | null | undefined;
	const widths = new Map<string, number>();

	/** Width of `text` at MEASURE_PX in the layer's font (canvas, no layout, no kerning). */
	function measure(text: string): number {
		let w = widths.get(text);
		if (w !== undefined) return w;
		if (ctx === undefined) {
			ctx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
			if (ctx) {
				ctx.font = `${MEASURE_PX}px sans-serif`;
				ctx.fontKerning = 'none';
			}
		}
		w = ctx ? ctx.measureText(text).width : text.length * MEASURE_PX * 0.5;
		if (widths.size > 20_000) widths.clear();
		widths.set(text, w);
		return w;
	}

	/**
	 * A Range over characters start..end of a layer line element (the line's text is split
	 * into several text nodes, one per word, space and mark), or null.
	 */
	export function lineRange(line: Element, start: number, end: number): Range | null {
		const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
		const r = new Range();
		let at = 0;
		let started = false;
		for (let t = walk.nextNode() as Text | null; t; t = walk.nextNode() as Text | null) {
			const len = t.length;
			if (!started && start <= at + len) {
				r.setStart(t, start - at);
				started = true;
			}
			if (started && end <= at + len) {
				r.setEnd(t, end - at);
				return r;
			}
			at += len;
		}
		return null;
	}
</script>

<script lang="ts">
	/**
	 * An invisible copy of a page's text over its picture, so the browser's own Find
	 * (Ctrl/Cmd+F) finds and highlights words on the page, and the Find bar can paint
	 * its matches (CSS Custom Highlight API ranges over these text nodes).
	 *
	 * One element per line (words joined by single spaces, so a phrase within a line
	 * matches and two lines never run together), laid over the line's box: the text is
	 * set at the line's height, turned with the page, and each word and each space gets
	 * the letter spacing that makes it as long as its box or gap on the page (widths
	 * measured on a canvas), so a match is highlighted over the word on the page, not
	 * where an even spread of the line's letters would put it. All of it in a fixed
	 * 1000-px-wide frame scaled to the page, so font sizes stay ordinary (no minimum font
	 * size or phone text autosizing interferes) and range rectangles are exact.
	 *
	 * Transparent, no pointer events, not selectable, hidden from assistive technology
	 * (the page already has its label): it never takes a click, a drag or a selection.
	 */
	import type { PageId } from '../core/types';
	import type { LayerLine } from './lines';
	import { find, highlightApi } from './find.svelte';

	let { lines, aspect, pageId }: { lines: readonly LayerLine[]; aspect: number; pageId: PageId } = $props();

	let w = $state(0);
	const height = $derived(REF / (aspect > 0 ? aspect : 1));
	const scale = $derived(w > 0 ? w / REF : 0.2);

	const thickOf = (l: LayerLine) => (l.angle === 0 || l.angle === 180 ? l.box.h * height : l.box.w * REF);

	function lineStyle(l: LayerLine): string {
		const b = l.box;
		const thick = thickOf(l);
		const cx = (b.x + b.w / 2) * REF;
		const cy = (b.y + b.h / 2) * height;
		return (
			`left:${cx.toFixed(2)}px;top:${cy.toFixed(2)}px;font-size:${thick.toFixed(2)}px;line-height:${thick.toFixed(2)}px;` +
			`transform:rotate(${l.angle}deg) translate(-50%,-50%)`
		);
	}

	/** Start and length of a word box along the line's writing direction, frame px from the line's start. */
	function along(l: LayerLine, w: LayerLine['box']): [number, number] {
		const b = l.box;
		if (l.angle === 0) return [(w.x - b.x) * REF, w.w * REF];
		if (l.angle === 180) return [(b.x + b.w - (w.x + w.w)) * REF, w.w * REF];
		if (l.angle === 90) return [(w.y - b.y) * height, w.h * height];
		return [(b.y + b.h - (w.y + w.h)) * height, w.h * height];
	}

	type Piece = { text: string; ls: number; mark: 0 | 1 | 2 };

	/** The line cut into words and spaces (and match marks), each with the letter spacing (px) that sets it over its place on the page. */
	function pieces(l: LayerLine, hits: readonly { start: number; end: number; current: boolean }[] = []): Piece[] {
		const thick = thickOf(l);
		const nat = (t: string) => (measure(t) * thick) / MEASURE_PX;
		// Runs: [from, to, letter spacing].
		const runs: [number, number, number][] = [];
		const n = l.starts.length;
		for (let k = 0; k < n; k++) {
			const s0 = l.starts[k];
			const e0 = k + 1 < n ? l.starts[k + 1] - 1 : l.text.length;
			const word = l.text.slice(s0, e0);
			const [a0, len] = along(l, l.words[k]);
			runs.push([s0, e0, word.length ? (len - nat(word)) / word.length : 0]);
			if (k + 1 < n) {
				const [a1] = along(l, l.words[k + 1]);
				runs.push([e0, e0 + 1, a1 - (a0 + len) - nat(' ')]);
			}
		}
		const cuts = new Set<number>();
		for (const h of hits) cuts.add(h.start).add(h.end);
		const out: Piece[] = [];
		for (const [from, to, ls] of runs) {
			let at = from;
			const edges = [...cuts].filter((c) => c > from && c < to).sort((x, y) => x - y);
			for (const c of [...edges, to]) {
				const h = hits.find((x) => x.start <= at && at < x.end);
				out.push({ text: l.text.slice(at, c), ls, mark: h ? (h.current ? 2 : 1) : 0 });
				at = c;
			}
		}
		return out;
	}

	/** Without the Custom Highlight API: this page's matches, painted with marks. */
	const own = $derived(highlightApi ? undefined : find.layerHits.get(pageId));
	const byLine = $derived.by(() => {
		const m = new Map<number, { start: number; end: number; current: boolean }[]>();
		for (const h of own ?? []) {
			let list = m.get(h.line);
			if (!list) m.set(h.line, (list = []));
			list.push(h);
		}
		return m;
	});

</script>

<div class="text-layer" aria-hidden="true" data-find-page={pageId} bind:clientWidth={w}>
	<div class="frame" style:width="{REF}px" style:height="{height}px" style:transform="scale({scale})">
		{#each lines as l, i (l)}
			{@const hits = byLine.get(i)}
			<div class="ln" data-l={i} style={lineStyle(l)}>{#each pieces(l, hits) as p, k (k)}{#if p.mark}<mark class:current={p.mark === 2} style:letter-spacing="{p.ls.toFixed(3)}px">{p.text}</mark>{:else}<span style:letter-spacing="{p.ls.toFixed(3)}px">{p.text}</span>{/if}{/each}</div>
		{/each}
	</div>
</div>

<style>
	.text-layer {
		position: absolute;
		inset: 0;
		overflow: hidden;
		pointer-events: none;
		user-select: none;
		-webkit-user-select: none;
		-webkit-touch-callout: none;
		contain: strict;
		/* Kept invisible in forced-colours (high contrast) mode too. */
		forced-color-adjust: none;
		color: transparent;
	}

	.frame {
		position: absolute;
		top: 0;
		left: 0;
		transform-origin: 0 0;
	}

	.ln {
		position: absolute;
		transform-origin: 0 0;
		white-space: pre;
		font-family: sans-serif;
		font-weight: 400;
		font-style: normal;
		word-spacing: 0;
		font-kerning: none;
		font-variant-ligatures: none;
		text-transform: none;
		-webkit-text-size-adjust: none;
		text-size-adjust: none;
		color: transparent;
		cursor: default;
	}

	mark {
		color: transparent;
		background: var(--find-match);
	}

	mark.current {
		background: var(--find-current);
	}
</style>
