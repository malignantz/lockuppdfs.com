import { describe, expect, it } from 'vitest';
import { applyHomography, homography, outputSize, type Quad } from '../../src/lib/scan/geometry';
import { cleanUp, turnImage, warpPerspective, type Rgba } from '../../src/lib/scan/warp';
import { renderScene } from './synthetic';

/** A photo of a page whose (u, v) in 0..1 is painted by `paint`, seen as quad `q` on a grey table. */
function photo(W: number, H: number, q: Quad, paint: (u: number, v: number) => number): Rgba {
	const toPage = homography(q, [
		{ x: 0, y: 0 },
		{ x: 1, y: 0 },
		{ x: 1, y: 1 },
		{ x: 0, y: 1 }
	])!;
	const data = new Uint8ClampedArray(W * H * 4);
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++) {
			const p = applyHomography(toPage, { x: x + 0.5, y: y + 0.5 });
			const v = p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 ? paint(p.x, p.y) : 90;
			const i = (y * W + x) * 4;
			data[i] = data[i + 1] = data[i + 2] = v;
			data[i + 3] = 255;
		}
	return { width: W, height: H, data };
}

const at = (img: Rgba, x: number, y: number) => img.data[(Math.floor(y) * img.width + Math.floor(x)) * 4];

const skew: Quad = [
	{ x: 140, y: 90 },
	{ x: 620, y: 150 },
	{ x: 660, y: 930 },
	{ x: 80, y: 860 }
];

describe('warpPerspective', () => {
	it('straightens the page: a mark placed on the page lands at the same place on the output', () => {
		// Dark squares at four known page positions on white paper.
		const marks = [
			[0.2, 0.15],
			[0.8, 0.15],
			[0.8, 0.85],
			[0.25, 0.7]
		];
		const src = photo(760, 1000, skew, (u, v) => (marks.some(([a, b]) => Math.abs(u - a) < 0.03 && Math.abs(v - b) < 0.03) ? 20 : 240));
		const out = warpPerspective(src, skew, 255, 330);
		expect(out.width).toBe(255);
		expect(out.height).toBe(330);
		for (const [u, v] of marks) expect(at(out, u * 255, v * 330)).toBeLessThan(60);
		// Paper everywhere else, right up to the edges: none of the table came along.
		for (const [u, v] of [
			[0.02, 0.02],
			[0.98, 0.02],
			[0.98, 0.98],
			[0.02, 0.98],
			[0.5, 0.5]
		])
			expect(at(out, u * 255, v * 330)).toBeGreaterThan(200);
	});

	it('makes a Letter page of 2550×3300 from a synthetic photo, the heading at the top', () => {
		const scene = renderScene({ background: 'wood', seed: 3, width: 750, height: 1000 });
		const size = outputSize(scene.corners, scene.width, scene.height, 'letter');
		expect(size).toEqual({ width: 2550, height: 3300 });
		const out = warpPerspective(scene, scene.corners, size.width, size.height);
		expect(out.data.length).toBe(2550 * 3300 * 4);
		// The heading bar starts about 8–12% down at 12% across (synthetic.ts layout).
		let darkest = 255;
		for (let v = 0.07; v < 0.14; v += 0.002) darkest = Math.min(darkest, at(out, 0.15 * 2550, v * 3300));
		expect(darkest).toBeLessThan(120);
		// Margins are paper.
		expect(at(out, 0.04 * 2550, 0.5 * 3300)).toBeGreaterThan(150);
	});
});

describe('cleanUp', () => {
	it('evens out the light, makes paper white, darkens ink and keeps a faint mark', () => {
		const W = 640;
		const H = 640;
		const data = new Uint8ClampedArray(W * H * 4);
		const light = (x: number) => 1 - 0.3 * (x / W); // a third darker on the right
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++) {
				let v = 225; // greyish paper
				if (y > 100 && y < 112 && x > 40 && x < 600) v = 60; // a line of ink
				if (y > 300 && y < 310 && x > 40 && x < 600) v = 205; // a faint pencil line, 20 below the paper
				const i = (y * W + x) * 4;
				data[i] = v * light(x);
				data[i + 1] = v * light(x);
				data[i + 2] = v * light(x) * 0.93; // warm light
				data[i + 3] = 255;
			}
		const img = { width: W, height: H, data };
		cleanUp(img);
		const px = (x: number, y: number) => [...img.data.subarray((y * W + x) * 4, (y * W + x) * 4 + 3)];
		// Paper is white on both sides, and neutral.
		for (const x of [20, 320, 620]) for (const c of px(x, 200)) expect(c).toBeGreaterThanOrEqual(250);
		// Ink got darker than it was (60 on the left).
		expect(px(100, 106)[0]).toBeLessThan(50);
		// The pencil line is still there, on both sides.
		for (const x of [60, 580]) {
			expect(px(x, 305)[0]).toBeLessThan(238);
			expect(px(x, 305)[0]).toBeGreaterThan(150);
		}
	});

	it('does not wash out a large dark area', () => {
		const W = 512;
		const H = 512;
		const data = new Uint8ClampedArray(W * H * 4);
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++) {
				const v = x > 128 && x < 384 && y > 128 && y < 384 ? 70 : 230; // a 256 px dark box (nearly an inch)
				data.set([v, v, v, 255], (y * W + x) * 4);
			}
		const img = { width: W, height: H, data };
		cleanUp(img);
		expect(img.data[(256 * W + 256) * 4]).toBeLessThan(110);
	});
});

describe('turnImage', () => {
	it('turns clockwise: the top-left pixel goes to the top-right', () => {
		const data = new Uint8ClampedArray(3 * 2 * 4);
		data[0] = 200; // (0,0)
		const t = turnImage({ width: 3, height: 2, data }, 1);
		expect([t.width, t.height]).toEqual([2, 3]);
		expect(t.data[(0 * 2 + 1) * 4]).toBe(200);
		const back = turnImage(turnImage(t, 1), 2);
		expect(back.data[0]).toBe(200);
	});
});
