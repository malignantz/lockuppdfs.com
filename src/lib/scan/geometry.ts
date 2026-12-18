/**
 * Phone scanner geometry: corner order, quad checks, the homography that maps an
 * output page onto the photographed quadrilateral, and the page size the warp makes.
 * Plain TypeScript, no DOM: used by the scan worker and by the tests.
 */

export interface Point {
	x: number;
	y: number;
}

/** Corners in order: top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Point, Point, Point, Point];

/** 3×3 matrix, row-major: [a b c; d e f; g h 1]. */
export type Homography = [number, number, number, number, number, number, number, number, number];

/** US Letter at 300 ppi. */
export const LETTER_PX = { short: 2550, long: 3300 } as const;
/** "Keep shape" pages: the long side is at most Letter's long side, at least this. */
export const KEEP_MIN_LONG = 1200;

export const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/** Signed area (positive when the corners run clockwise on screen, y down). */
export function polygonArea(p: readonly Point[]): number {
	let s = 0;
	for (let i = 0; i < p.length; i++) {
		const a = p[i];
		const b = p[(i + 1) % p.length];
		s += a.x * b.y - b.x * a.y;
	}
	return s / 2;
}

/**
 * Puts four points in top-left, top-right, bottom-right, bottom-left order: sorted
 * clockwise around their centre, starting at the corner nearest the top-left.
 */
export function orderCorners(pts: readonly Point[]): Quad {
	if (pts.length !== 4) throw new Error('orderCorners needs four points');
	const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
	const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
	const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
	// atan2 with y down runs clockwise on screen; start at the smallest x + y.
	let start = 0;
	for (let i = 1; i < 4; i++) if (sorted[i].x + sorted[i].y < sorted[start].x + sorted[start].y) start = i;
	return [0, 1, 2, 3].map((k) => ({ ...sorted[(start + k) % 4] })) as Quad;
}

/** True when the quad is convex, clockwise and not degenerate. */
export function isConvex(q: Quad): boolean {
	for (let i = 0; i < 4; i++) {
		if (cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4]) <= 0) return false;
	}
	return true;
}

/** Interior angles in degrees, one per corner. */
export function cornerAngles(q: Quad): number[] {
	return q.map((p, i) => {
		const a = q[(i + 3) % 4];
		const b = q[(i + 1) % 4];
		const v1 = { x: a.x - p.x, y: a.y - p.y };
		const v2 = { x: b.x - p.x, y: b.y - p.y };
		const c = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1);
		return (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
	});
}

/** Solves A x = b (n×n, row-major) by Gaussian elimination with partial pivoting. */
function solve(A: number[][], b: number[]): number[] | null {
	const n = b.length;
	const M = A.map((row, i) => [...row, b[i]]);
	for (let c = 0; c < n; c++) {
		let piv = c;
		for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
		if (Math.abs(M[piv][c]) < 1e-12) return null;
		[M[c], M[piv]] = [M[piv], M[c]];
		for (let r = 0; r < n; r++) {
			if (r === c) continue;
			const f = M[r][c] / M[c][c];
			if (f === 0) continue;
			for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
		}
	}
	return M.map((row, i) => row[n] / row[i]);
}

/** The homography that maps each `from[i]` to `to[i]`, or null for a degenerate set. */
export function homography(from: readonly Point[], to: readonly Point[]): Homography | null {
	const A: number[][] = [];
	const b: number[] = [];
	for (let i = 0; i < 4; i++) {
		const { x, y } = from[i];
		const { x: u, y: v } = to[i];
		A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
		b.push(u);
		A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
		b.push(v);
	}
	const h = solve(A, b);
	if (!h || h.some((v) => !Number.isFinite(v))) return null;
	return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

export function applyHomography(H: Homography, p: Point): Point {
	const w = H[6] * p.x + H[7] * p.y + H[8];
	return { x: (H[0] * p.x + H[1] * p.y + H[2]) / w, y: (H[3] * p.x + H[4] * p.y + H[5]) / w };
}

/**
 * Width-to-height ratio of the real rectangle that was photographed as `q` (pixels),
 * the image centre taken as the camera's principal point (Zhang and He, "Whiteboard
 * scanning and image enhancement", 2007). Falls back to the ratio of the mean opposite
 * sides when the focal length cannot be recovered (a page photographed head-on, or a
 * quad that no rectangle could make).
 */
export function realAspect(q: Quad, imageWidth: number, imageHeight: number): number {
	const [tl, tr, br, bl] = q;
	const sides = ((dist(tl, tr) + dist(bl, br)) / 2) / Math.max(1e-9, (dist(tl, bl) + dist(tr, br)) / 2);
	const u0 = imageWidth / 2;
	const v0 = imageHeight / 2;
	// Zhang's numbering: m1 top-left, m2 top-right, m3 bottom-left, m4 bottom-right.
	const m = [tl, tr, bl, br].map((p) => [p.x - u0, p.y - v0, 1]);
	const cr = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
	const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
	const [m1, m2, m3, m4] = m;
	const d2 = dot(cr(m2, m4), m3);
	const d3 = dot(cr(m3, m4), m2);
	if (Math.abs(d2) < 1e-9 || Math.abs(d3) < 1e-9) return sides;
	const k2 = dot(cr(m1, m4), m3) / d2;
	const k3 = dot(cr(m1, m4), m2) / d3;
	const n2 = m2.map((v, i) => k2 * v - m1[i]);
	const n3 = m3.map((v, i) => k3 * v - m1[i]);
	// The focal length, when both pairs of sides converge enough to show it; otherwise
	// (a pair is parallel: the page was square to the camera that way) a phone's typical.
	const diag = Math.hypot(imageWidth, imageHeight);
	const den = n2[2] * n3[2];
	let f2 = Math.abs(den) > 1e-12 ? -(n2[0] * n3[0] + n2[1] * n3[1]) / den : NaN;
	if (!(f2 > (0.3 * diag) ** 2 && f2 < (5 * diag) ** 2)) f2 = (TYPICAL_FOCAL * diag) ** 2;
	const norm = (n: number[]) => (n[0] * n[0] + n[1] * n[1]) / f2 + n[2] * n[2];
	const r = Math.sqrt(norm(n2) / norm(n3));
	// Trust the estimate only near the simple one: wild values come from noisy corners.
	return Number.isFinite(r) && r / sides > 0.6 && r / sides < 1.6 ? r : sides;
}

/** A phone's main camera: focal length about 0.8 of the image diagonal (≈ 26–28 mm equivalent, cropped a little). */
export const TYPICAL_FOCAL = 0.8;

export type PageShape = 'letter' | 'keep';

/**
 * Output pixel size for a quad. Letter: 2550×3300 (portrait) or 3300×2550 when the page
 * is wider than tall. Keep shape: the measured ratio, the long side as many pixels as
 * the photo holds along it (between 1200 and 3300).
 */
export function outputSize(q: Quad, imageWidth: number, imageHeight: number, shape: PageShape): { width: number; height: number } {
	const ratio = realAspect(q, imageWidth, imageHeight);
	if (shape === 'letter') {
		return ratio > 1 ? { width: LETTER_PX.long, height: LETTER_PX.short } : { width: LETTER_PX.short, height: LETTER_PX.long };
	}
	const [tl, tr, br, bl] = q;
	const measured = Math.max(dist(tl, tr), dist(bl, br), dist(tl, bl), dist(tr, br));
	const long = Math.round(Math.min(LETTER_PX.long, Math.max(KEEP_MIN_LONG, measured)));
	const clampRatio = Math.min(8, Math.max(1 / 8, ratio));
	return clampRatio >= 1
		? { width: long, height: Math.max(1, Math.round(long / clampRatio)) }
		: { width: Math.max(1, Math.round(long * clampRatio)), height: long };
}

/** Homography from output pixel centres (0..w, 0..h) to photo pixels inside `q`. */
export function pageToPhoto(q: Quad, width: number, height: number): Homography | null {
	return homography(
		[
			{ x: 0, y: 0 },
			{ x: width, y: 0 },
			{ x: width, y: height },
			{ x: 0, y: height }
		],
		q
	);
}

/** The quad turned a quarter clockwise `turns` times: the corner that becomes top-left moves. */
export function turnQuad(q: Quad, turns: number): Quad {
	const k = ((turns % 4) + 4) % 4;
	// Turning the page clockwise makes the old bottom-left the new top-left.
	return [0, 1, 2, 3].map((i) => ({ ...q[(i - k + 4) % 4] })) as Quad;
}

/** Scales a quad between pixel and 0..1 coordinates. */
export function scaleQuad(q: readonly Point[], sx: number, sy: number): Quad {
	return q.map((p) => ({ x: p.x * sx, y: p.y * sy })) as Quad;
}

/** The whole image less an inset on every side (a fraction of each side). */
export function insetQuad(width: number, height: number, inset = 0.03): Quad {
	const x0 = width * inset;
	const y0 = height * inset;
	return [
		{ x: x0, y: y0 },
		{ x: width - x0, y: y0 },
		{ x: width - x0, y: height - y0 },
		{ x: x0, y: height - y0 }
	];
}

/** Line through a and b as (nx, ny, c) with nx·x + ny·y = c and |n| = 1. */
export interface Line {
	nx: number;
	ny: number;
	c: number;
}

export function lineThrough(a: Point, b: Point): Line {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const len = Math.hypot(dx, dy) || 1;
	const nx = -dy / len;
	const ny = dx / len;
	return { nx, ny, c: nx * a.x + ny * a.y };
}

export function intersect(l1: Line, l2: Line): Point | null {
	const det = l1.nx * l2.ny - l1.ny * l2.nx;
	if (Math.abs(det) < 1e-9) return null;
	return { x: (l1.c * l2.ny - l1.ny * l2.c) / det, y: (l1.nx * l2.c - l1.c * l2.nx) / det };
}
