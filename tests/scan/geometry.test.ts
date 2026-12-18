import { describe, expect, it } from 'vitest';
import {
	applyHomography,
	homography,
	insetQuad,
	isConvex,
	LETTER_PX,
	orderCorners,
	outputSize,
	pageToPhoto,
	realAspect,
	turnQuad,
	type Point,
	type Quad
} from '../../src/lib/scan/geometry';
import { rng } from './synthetic';

const close = (a: Point, b: Point, tol = 1e-6) => {
	expect(Math.abs(a.x - b.x)).toBeLessThan(tol);
	expect(Math.abs(a.y - b.y)).toBeLessThan(tol);
};

/** A w×h rectangle on a table, turned and seen by a tilted camera (as in synthetic.ts). */
function photographed(w: number, h: number, seed: number, W = 3000, H = 4000): Quad {
	const r = rng(seed);
	const spin = (r() * 2 - 1) * 0.4;
	const tx = (r() * 2 - 1) * 0.45;
	const ty = (r() * 2 - 1) * 0.3;
	const f = Math.hypot(W, H) * (0.8 + r() * 0.3);
	const pts = [
		[-w / 2, -h / 2],
		[w / 2, -h / 2],
		[w / 2, h / 2],
		[-w / 2, h / 2]
	].map(([x, y]) => {
		const cx = x * Math.cos(spin) - y * Math.sin(spin);
		const cy = x * Math.sin(spin) + y * Math.cos(spin);
		const y1 = cy * Math.cos(tx);
		const z1 = cy * Math.sin(tx);
		const x2 = cx * Math.cos(ty) + z1 * Math.sin(ty);
		const z2 = -cx * Math.sin(ty) + z1 * Math.cos(ty);
		const Z = 25;
		return { x: W / 2 + (f * x2) / (Z + z2), y: H / 2 + (f * y1) / (Z + z2) };
	});
	return pts as Quad;
}

describe('homography', () => {
	it('maps the four corners exactly and lines to lines', () => {
		const from: Quad = [
			{ x: 0, y: 0 },
			{ x: 100, y: 0 },
			{ x: 100, y: 200 },
			{ x: 0, y: 200 }
		];
		const to: Quad = [
			{ x: 13, y: 21 },
			{ x: 160, y: 5 },
			{ x: 190, y: 260 },
			{ x: 2, y: 240 }
		];
		const H = homography(from, to)!;
		from.forEach((p, i) => close(applyHomography(H, p), to[i], 1e-6));
		// The midpoint of an edge lands on the image of that edge.
		const m = applyHomography(H, { x: 50, y: 0 });
		const cross = (to[1].x - to[0].x) * (m.y - to[0].y) - (to[1].y - to[0].y) * (m.x - to[0].x);
		expect(Math.abs(cross)).toBeLessThan(1e-6);
	});

	it('is null for corners on one line', () => {
		const line = [0, 1, 2, 3].map((k) => ({ x: k, y: k })) as Quad;
		expect(homography(insetQuad(10, 10), line)).toBeNull();
	});

	it('round-trips through its inverse', () => {
		const q: Quad = [
			{ x: 120, y: 80 },
			{ x: 900, y: 140 },
			{ x: 960, y: 1300 },
			{ x: 60, y: 1250 }
		];
		const H = pageToPhoto(q, 2550, 3300)!;
		const back = homography(q, [
			{ x: 0, y: 0 },
			{ x: 2550, y: 0 },
			{ x: 2550, y: 3300 },
			{ x: 0, y: 3300 }
		])!;
		const r = rng(5);
		for (let i = 0; i < 50; i++) {
			const p = { x: r() * 2550, y: r() * 3300 };
			close(applyHomography(back, applyHomography(H, p)), p, 1e-6);
		}
	});
});

describe('corners', () => {
	it('orders any four corners top-left, top-right, bottom-right, bottom-left', () => {
		const q: Quad = [
			{ x: 10, y: 12 },
			{ x: 200, y: 30 },
			{ x: 190, y: 300 },
			{ x: 5, y: 280 }
		];
		const shuffled = [q[2], q[0], q[3], q[1]];
		expect(orderCorners(shuffled)).toEqual(q);
		expect(isConvex(q)).toBe(true);
		expect(isConvex([q[0], q[2], q[1], q[3]])).toBe(false);
	});

	it('turns a quad a quarter clockwise: the old bottom-left becomes top-left', () => {
		const q = insetQuad(100, 200, 0);
		expect(turnQuad(q, 1)[0]).toEqual(q[3]);
		expect(turnQuad(q, 4)).toEqual(q);
		expect(turnQuad(q, -1)[0]).toEqual(q[1]);
	});
});

describe('page shape', () => {
	it('recovers a photographed rectangle’s real proportions within 3%', () => {
		for (const [w, h] of [
			[8.5, 11],
			[11, 8.5],
			[3, 8],
			[3.4, 2.1]
		]) {
			for (let seed = 1; seed <= 6; seed++) {
				const q = orderCorners(photographed(w, h, seed * 31 + w));
				const r = realAspect(q, 3000, 4000);
				expect(Math.abs(r / (w / h) - 1), `${w}x${h} seed ${seed}`).toBeLessThan(0.03);
			}
		}
	});

	it('makes Letter pages 2550×3300, turned when the page is wider than tall', () => {
		const tall = orderCorners(photographed(8.5, 11, 3));
		const wide = orderCorners(photographed(11, 8.5, 3));
		expect(outputSize(tall, 3000, 4000, 'letter')).toEqual({ width: LETTER_PX.short, height: LETTER_PX.long });
		expect(outputSize(wide, 3000, 4000, 'letter')).toEqual({ width: LETTER_PX.long, height: LETTER_PX.short });
	});

	it('keeps a receipt’s own shape, the long side at most 3300 px', () => {
		const q = orderCorners(photographed(3, 8, 7));
		const s = outputSize(q, 3000, 4000, 'keep');
		expect(Math.abs(s.width / s.height / (3 / 8) - 1)).toBeLessThan(0.03);
		expect(Math.max(s.width, s.height)).toBeLessThanOrEqual(LETTER_PX.long);
		expect(Math.max(s.width, s.height)).toBeGreaterThanOrEqual(1200);
	});
});
