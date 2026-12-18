<script lang="ts">
	/**
	 * The newest photo, full size in the space it has, with four corner handles over it.
	 * Drag a handle (it keeps its distance from the finger, so the finger never covers the
	 * corner) and a loupe in the opposite top corner shows the photo under it, magnified,
	 * with crosshairs. Each handle is also a keyboard control (arrows: 0.5%, Shift: 2.5%).
	 * `quad` is in fractions (0..1) of the photo.
	 */
	import type { Point, Quad } from './geometry';

	interface Props {
		src: string;
		/** The photo's width / height. */
		ratio: number;
		quad: Quad;
		onchange: (quad: Quad) => void;
	}

	let { src, ratio, quad, onchange }: Props = $props();

	const NAMES = ['Top-left corner', 'Top-right corner', 'Bottom-right corner', 'Bottom-left corner'];
	const ZOOM = 3;
	/** The loupe's inner size in CSS pixels (matches .loupe). */
	const LOUPE = 110;

	let photo: HTMLDivElement | undefined = $state();
	let drag = $state<{ i: number; id: number; dx: number; dy: number; w: number; h: number; left: number; top: number } | null>(null);

	const clamp = (v: number) => Math.max(0, Math.min(1, v));
	const pct = (v: number) => `${v * 100}%`;

	function set(i: number, p: Point) {
		const next = quad.map((c, k) => (k === i ? { x: clamp(p.x), y: clamp(p.y) } : c)) as Quad;
		onchange(next);
	}

	function down(e: PointerEvent, i: number) {
		if (e.pointerType === 'mouse' && e.button !== 0) return;
		const r = photo?.getBoundingClientRect();
		if (!r || r.width <= 0) return;
		e.preventDefault();
		(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
		const c = quad[i];
		drag = {
			i,
			id: e.pointerId,
			// Offset between the finger and the corner, kept for the whole drag.
			dx: c.x - (e.clientX - r.left) / r.width,
			dy: c.y - (e.clientY - r.top) / r.height,
			w: r.width,
			h: r.height,
			left: r.left,
			top: r.top
		};
	}

	function move(e: PointerEvent) {
		if (!drag || e.pointerId !== drag.id) return;
		e.preventDefault();
		set(drag.i, { x: (e.clientX - drag.left) / drag.w + drag.dx, y: (e.clientY - drag.top) / drag.h + drag.dy });
	}

	function up(e: PointerEvent) {
		if (drag && e.pointerId === drag.id) drag = null;
	}

	function key(e: KeyboardEvent, i: number) {
		const step = e.shiftKey ? 0.025 : 0.005;
		const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
		if (!d) return;
		e.preventDefault();
		set(i, { x: quad[i].x + d[0], y: quad[i].y + d[1] });
	}

	const shape = $derived(quad.map((p) => `${p.x},${p.y}`).join(' '));
	// The dimmed photo outside the page: the whole box, then the page cut out (even-odd).
	const dim = $derived(`M0,0H1V1H0Z M${quad.map((p) => `${p.x},${p.y}`).join('L')}Z`);
	const active = $derived(drag ? quad[drag.i] : null);
	/** The loupe sits in the top corner away from the corner being moved. */
	const loupeLeft = $derived(active ? active.x > 0.5 : false);
</script>

<div class="stage">
	<div class="photo" bind:this={photo} style:--ratio={ratio}>
		<img {src} alt="The page as photographed" draggable="false" />
		<svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
			<path d={dim} class="dim" fill-rule="evenodd" />
			<polygon points={shape} class="edge" />
		</svg>
		{#each quad as c, i (i)}
			<button
				type="button"
				class="handle"
				class:moving={drag?.i === i}
				style:left={pct(c.x)}
				style:top={pct(c.y)}
				aria-label={NAMES[i]}
				aria-roledescription="draggable corner"
				onpointerdown={(e) => down(e, i)}
				onpointermove={move}
				onpointerup={up}
				onpointercancel={up}
				onkeydown={(e) => key(e, i)}
				data-testid="scan-corner"
			>
				<span class="ring"></span>
			</button>
		{/each}
		{#if active && drag}
			<div class="loupe" class:left={loupeLeft} aria-hidden="true" data-testid="scan-loupe">
				<div
					class="lens"
					style:background-image="url({src})"
					style:background-size="{ZOOM * drag.w}px {ZOOM * drag.h}px"
					style:background-position="{LOUPE / 2 - active.x * ZOOM * drag.w}px {LOUPE / 2 - active.y * ZOOM * drag.h}px"
				></div>
				<span class="cross"></span>
			</div>
		{/if}
	</div>
</div>

<style>
	.stage {
		flex: 1;
		min-height: 0;
		display: grid;
		place-items: center;
		container-type: size;
		padding: var(--s-4);
	}

	.photo {
		position: relative;
		/* As large as fits, keeping the photo's shape. */
		width: min(100cqw - 2 * var(--s-4), (100cqh - 2 * var(--s-4)) * var(--ratio));
		aspect-ratio: var(--ratio);
		touch-action: none;
		user-select: none;
		-webkit-user-select: none;
	}

	img {
		display: block;
		width: 100%;
		height: 100%;
		border-radius: 2px;
		-webkit-touch-callout: none;
	}

	svg {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		overflow: visible;
		pointer-events: none;
	}

	.dim {
		fill: rgb(0 0 0 / 0.42);
	}

	.edge {
		fill: none;
		stroke: var(--accent);
		stroke-width: 2.5px;
		vector-effect: non-scaling-stroke;
	}

	/* 48 px to touch, a 24 px ring to see. */
	.handle {
		position: absolute;
		width: 48px;
		height: 48px;
		margin: -24px 0 0 -24px;
		display: grid;
		place-items: center;
		border-radius: 50%;
		touch-action: none;
		cursor: grab;
	}

	.ring {
		width: 24px;
		height: 24px;
		border-radius: 50%;
		border: 3px solid var(--accent);
		background: rgb(255 255 255 / 0.55);
		box-shadow: 0 1px 4px rgb(0 0 0 / 0.35);
		transition: transform var(--dur-fast) var(--ease);
	}

	.handle.moving .ring {
		transform: scale(0.6);
	}

	.handle:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}

	.loupe {
		position: absolute;
		top: var(--s-2);
		right: var(--s-2);
		width: 110px;
		height: 110px;
		box-sizing: content-box;
		border-radius: 50%;
		overflow: hidden;
		border: 3px solid var(--surface);
		box-shadow: var(--shadow-float);
		background: var(--desk-deep);
		pointer-events: none;
	}

	.loupe.left {
		right: auto;
		left: var(--s-2);
	}

	/* The photo three times its shown size, the point under the corner at the centre. */
	.lens {
		position: absolute;
		inset: 0;
		background-repeat: no-repeat;
	}

	.cross {
		position: absolute;
		inset: 0;
		background:
			linear-gradient(var(--accent), var(--accent)) center / 1.5px 40% no-repeat,
			linear-gradient(var(--accent), var(--accent)) center / 40% 1.5px no-repeat;
	}
</style>
