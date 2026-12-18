/**
 * Finds the page in a photo: the four corners of a sheet of paper lying on a table.
 * Plain TypeScript on an RGBA buffer (no OpenCV), meant for a photo already scaled
 * down to about 1000 px on its long side.
 *
 * The result is only a suggestion: the user always sees four corner handles and moves
 * them if needed. When the finding is weak (low contrast, a small or odd shape) it says
 * so and suggests the whole photo with a small margin instead.
 *
 * How:
 *  1. "Paperness" per pixel: brightness less colourfulness (paper is light and grey;
 *     wood, cloth and skin are darker or more coloured). Blurred a little.
 *  2. Candidates, on a half-size copy: the paperness is cut at several levels; each cut
 *     is opened (removes thin bridges), split into connected regions, and each large
 *     region's convex hull is reduced to the four-sided shape that encloses it with
 *     the least added area.
 *  3. Each candidate is scored by how much brighter the paper is just inside its four
 *     edges than just outside, and by how fully the region fills it.
 *  4. The best one's edges are refined at full size: along each edge the strongest
 *     light-to-dark step across it is found, a line is fitted (outliers dropped) and
 *     neighbouring lines are intersected into corners.
 */

import {
	cornerAngles,
	dist,
	insetQuad,
	intersect,
	isConvex,
	lineThrough,
	orderCorners,
	polygonArea,
	type Line,
	type Point,
	type Quad
} from './geometry';

export interface Rgba {
	width: number;
	height: number;
	data: Uint8ClampedArray | Uint8Array;
}

export interface Detection {
	/** Corners in the given image's pixels (top-left, top-right, bottom-right, bottom-left). */
	quad: Quad;
	/** False when this is the fallback (the whole image less a small margin). */
	found: boolean;
	/** 0..1, how clearly the page stands out at its edges. */
	score: number;
	/** Why the fallback was used. */
	reason?: 'no-page' | 'low-contrast' | 'too-small' | 'odd-shape';
}

interface Plane {
	w: number;
	h: number;
	d: Float32Array;
}

/** Tunables, exported for the measurement tool. */
export const DETECT = {
	/** Colourfulness weight in "paperness". */
	chroma: 0.9,
	blur: 2,
	/** Smallest region considered, as a share of the image. */
	minRegion: 0.04,
	/** Smallest page accepted, as a share of the image. */
	minArea: 0.12,
	/** Brightness step (0..255) that counts as an edge. */
	edgeStep: 7,
	/**
	 * Share of edge samples that must show the step (mean over the edges in view).
	 * Measured: empty tables reach at most 0.18, synthetic pages 1.0, the real photos
	 * 0.5–1.0 (a page filling the frame leaves thin strips of table at its edges).
	 */
	minSupport: 0.4,
	/** Least share for any one edge in view. */
	minEdge: 0.3,
	minAngle: 38,
	maxAngle: 142
};

export function detectPage(img: Rgba): Detection {
	const full = paperness(img);
	const blurred = boxBlur(boxBlur(full, DETECT.blur), DETECT.blur);
	const half = halve(blurred);

	const cands = candidates(half);
	let best: { quad: Quad; score: number } | null = null;
	for (const q of cands) {
		const s = scoreQuad(half, q.quad, q.fill);
		if (!best || s > best.score) best = { quad: q.quad, score: s };
	}
	const fallback = (reason: Detection['reason'], score = 0): Detection => ({
		quad: insetQuad(img.width, img.height),
		found: false,
		score,
		reason
	});
	if (!best) return fallback('no-page');

	let quad = best.quad.map((p) => ({ x: p.x * 2, y: p.y * 2 })) as Quad;
	quad = refine(blurred, quad);
	// Judged as found (a corner may lie beyond the photo's edge), then kept inside the photo.
	const support = edgeSupport(blurred, quad, 4);
	const angles = cornerAngles(quad);
	const shown = clampQuad(quad, img.width, img.height);
	const area = polygonArea(shown) / (img.width * img.height);
	if (!isConvex(quad) || !isConvex(shown) || angles.some((a) => a < DETECT.minAngle || a > DETECT.maxAngle)) return fallback('odd-shape', support.mean);
	if (area < DETECT.minArea) return fallback('too-small', support.mean);
	// Every edge in view must show the step somewhere: a page edge with none is a guess.
	const weakest = Math.min(...support.perEdge.filter((v) => !Number.isNaN(v)));
	if (support.known < 2 || support.mean < DETECT.minSupport || weakest < DETECT.minEdge) return fallback('low-contrast', support.mean);
	return { quad: shown, found: true, score: support.mean };
}

// ------------------------------------------------------------------ planes

function paperness(img: Rgba): Plane {
	const { width: w, height: h, data } = img;
	const d = new Float32Array(w * h);
	const k = DETECT.chroma;
	for (let i = 0, j = 0; i < d.length; i++, j += 4) {
		const r = data[j];
		const g = data[j + 1];
		const b = data[j + 2];
		const max = r > g ? (r > b ? r : b) : g > b ? g : b;
		const min = r < g ? (r < b ? r : b) : g < b ? g : b;
		d[i] = 0.299 * r + 0.587 * g + 0.114 * b - k * (max - min);
	}
	return { w, h, d };
}

/** Separable box blur with edge clamping. */
export function boxBlur(p: Plane, r: number): Plane {
	if (r <= 0) return p;
	const { w, h } = p;
	const tmp = new Float32Array(w * h);
	const out = new Float32Array(w * h);
	const n = 2 * r + 1;
	for (let y = 0; y < h; y++) {
		const row = y * w;
		let s = 0;
		for (let k = -r; k <= r; k++) s += p.d[row + Math.min(w - 1, Math.max(0, k))];
		for (let x = 0; x < w; x++) {
			tmp[row + x] = s / n;
			s += p.d[row + Math.min(w - 1, x + r + 1)] - p.d[row + Math.max(0, x - r)];
		}
	}
	for (let x = 0; x < w; x++) {
		let s = 0;
		for (let k = -r; k <= r; k++) s += tmp[Math.min(h - 1, Math.max(0, k)) * w + x];
		for (let y = 0; y < h; y++) {
			out[y * w + x] = s / n;
			s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
		}
	}
	return { w, h, d: out };
}

function halve(p: Plane): Plane {
	const w = p.w >> 1;
	const h = p.h >> 1;
	const d = new Float32Array(w * h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const a = 2 * y * p.w + 2 * x;
			d[y * w + x] = (p.d[a] + p.d[a + 1] + p.d[a + p.w] + p.d[a + p.w + 1]) / 4;
		}
	}
	return { w, h, d };
}

function sample(p: Plane, x: number, y: number): number {
	if (x < 0 || y < 0 || x > p.w - 1 || y > p.h - 1) return NaN;
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const x1 = Math.min(p.w - 1, x0 + 1);
	const y1 = Math.min(p.h - 1, y0 + 1);
	const fx = x - x0;
	const fy = y - y0;
	const a = p.d[y0 * p.w + x0];
	const b = p.d[y0 * p.w + x1];
	const c = p.d[y1 * p.w + x0];
	const d = p.d[y1 * p.w + x1];
	return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

// ------------------------------------------------------------------ candidates

function otsu(hist: Uint32Array, total: number): number {
	let sum = 0;
	for (let i = 0; i < 256; i++) sum += i * hist[i];
	let sumB = 0;
	let wB = 0;
	let best = 0;
	let t = 128;
	for (let i = 0; i < 256; i++) {
		wB += hist[i];
		if (!wB) continue;
		const wF = total - wB;
		if (!wF) break;
		sumB += i * hist[i];
		const mB = sumB / wB;
		const mF = (sum - sumB) / wF;
		const v = wB * wF * (mB - mF) * (mB - mF);
		if (v > best) {
			best = v;
			t = i;
		}
	}
	return t;
}

function thresholds(p: Plane): number[] {
	const hist = new Uint32Array(256);
	for (let i = 0; i < p.d.length; i++) hist[Math.max(0, Math.min(255, Math.round(p.d[i])))]++;
	const n = p.d.length;
	const pct = (q: number) => {
		let acc = 0;
		for (let i = 0; i < 256; i++) {
			acc += hist[i];
			if (acc >= q * n) return i;
		}
		return 255;
	};
	const out = new Set<number>([otsu(hist, n)]);
	for (const q of [0.2, 0.35, 0.5, 0.65, 0.8]) out.add(pct(q));
	// Bright cuts close to the paper's own level separate white paper on a light table.
	const top = pct(0.97);
	for (const k of [8, 16]) out.add(top - k);
	return [...out].filter((t) => t > 0 && t < 255);
}

/** Min (erode) or max (dilate) over a (2r+1)² square, separable. */
function morph(src: Uint8Array, w: number, h: number, r: number, dilate: boolean): Uint8Array {
	const tmp = new Uint8Array(w * h);
	const out = new Uint8Array(w * h);
	const pick = dilate ? 1 : 0;
	for (let y = 0; y < h; y++) {
		const row = y * w;
		for (let x = 0; x < w; x++) {
			let v = dilate ? 0 : 1;
			for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) {
				if (src[row + k] === pick) {
					v = pick;
					break;
				}
			}
			tmp[row + x] = v;
		}
	}
	for (let x = 0; x < w; x++) {
		for (let y = 0; y < h; y++) {
			let v = dilate ? 0 : 1;
			for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) {
				if (tmp[k * w + x] === pick) {
					v = pick;
					break;
				}
			}
			out[y * w + x] = v;
		}
	}
	return out;
}

interface Candidate {
	quad: Quad;
	/** Region area / quad area, holes filled row by row. */
	fill: number;
}

function candidates(p: Plane): Candidate[] {
	const { w, h } = p;
	const out: Candidate[] = [];
	const labels = new Int32Array(w * h);
	const take = (raw: Uint8Array) => {
		const mask = morph(morph(raw, w, h, 2, false), w, h, 2, true);
		const regions = label(mask, w, h, labels);
		const big = regions.filter((r) => r.area >= DETECT.minRegion * w * h).sort((a, b) => b.area - a.area).slice(0, 3);
		for (const r of big) {
			const ext = rowExtents(labels, w, h, r.id);
			const hull = convexHull(ext.pts);
			if (hull.length < 3) continue;
			const quad = enclosingQuad(hull);
			if (!quad) continue;
			const qa = polygonArea(quad);
			if (!(qa > 0)) continue;
			out.push({ quad, fill: Math.min(1, ext.rowArea / qa) });
		}
	};
	// Brightness cuts: paper lighter than the table everywhere.
	for (const t of thresholds(p)) {
		const mask = new Uint8Array(w * h);
		for (let i = 0; i < mask.length; i++) mask[i] = p.d[i] > t ? 1 : 0;
		take(mask);
	}
	// Flat areas bounded by steps: survives uneven light, where the far end of the
	// paper is darker than the near end of the table.
	const grad = new Float32Array(w * h);
	for (let y = 1; y < h - 1; y++) {
		for (let x = 1; x < w - 1; x++) {
			const i = y * w + x;
			grad[i] = (Math.abs(p.d[i + 1] - p.d[i - 1]) + Math.abs(p.d[i + w] - p.d[i - w])) / 2;
		}
	}
	for (const g of [1.2, 2, 3.2]) {
		const mask = new Uint8Array(w * h);
		for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) mask[y * w + x] = grad[y * w + x] < g ? 1 : 0;
		take(mask);
	}
	return out;
}

interface Region {
	id: number;
	area: number;
}

/** 4-connected labelling with an explicit stack. */
function label(mask: Uint8Array, w: number, h: number, labels: Int32Array): Region[] {
	labels.fill(0);
	const regions: Region[] = [];
	const stack = new Int32Array(w * h);
	let next = 1;
	for (let start = 0; start < mask.length; start++) {
		if (!mask[start] || labels[start]) continue;
		const id = next++;
		let sp = 0;
		stack[sp++] = start;
		labels[start] = id;
		let area = 0;
		while (sp) {
			const i = stack[--sp];
			area++;
			const x = i % w;
			if (x > 0 && mask[i - 1] && !labels[i - 1]) (labels[i - 1] = id), (stack[sp++] = i - 1);
			if (x < w - 1 && mask[i + 1] && !labels[i + 1]) (labels[i + 1] = id), (stack[sp++] = i + 1);
			if (i >= w && mask[i - w] && !labels[i - w]) (labels[i - w] = id), (stack[sp++] = i - w);
			if (i < mask.length - w && mask[i + w] && !labels[i + w]) (labels[i + w] = id), (stack[sp++] = i + w);
		}
		regions.push({ id, area });
	}
	return regions;
}

/** The left and right ends of region `id` on every row, as points on pixel edges. */
function rowExtents(labels: Int32Array, w: number, h: number, id: number): { pts: Point[]; rowArea: number } {
	const pts: Point[] = [];
	let rowArea = 0;
	for (let y = 0; y < h; y++) {
		const row = y * w;
		let a = -1;
		let b = -1;
		for (let x = 0; x < w; x++) {
			if (labels[row + x] === id) {
				if (a < 0) a = x;
				b = x;
			}
		}
		if (a >= 0) {
			pts.push({ x: a, y }, { x: a, y: y + 1 }, { x: b + 1, y }, { x: b + 1, y: y + 1 });
			rowArea += b - a + 1;
		}
	}
	return { pts, rowArea };
}

/** Monotone chain; returns the hull clockwise on screen (y down). */
export function convexHull(points: Point[]): Point[] {
	const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
	if (pts.length < 3) return pts;
	const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
	const lower: Point[] = [];
	for (const p of pts) {
		while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
		lower.push(p);
	}
	const upper: Point[] = [];
	for (let i = pts.length - 1; i >= 0; i--) {
		const p = pts[i];
		while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
		upper.push(p);
	}
	upper.pop();
	lower.pop();
	const hull = lower.concat(upper);
	return polygonArea(hull) < 0 ? hull.reverse() : hull;
}

/**
 * Reduces a convex polygon to four sides by repeatedly dropping the side whose removal
 * (extending its two neighbours until they meet) adds the least area. The result
 * encloses the polygon, so a page with slightly rounded or frayed corners still gets
 * its true corners where the straight edges meet.
 */
export function enclosingQuad(hull: Point[]): Quad | null {
	let poly = simplify(hull);
	while (poly.length > 4) {
		const n = poly.length;
		let bestI = -1;
		let bestArea = Infinity;
		let bestPt: Point | null = null;
		for (let i = 0; i < n; i++) {
			const a = poly[(i - 1 + n) % n];
			const b = poly[i];
			const c = poly[(i + 1) % n];
			const d = poly[(i + 2) % n];
			// Drop side b→c: extend a→b and d→c.
			const x = intersect(lineThrough(a, b), lineThrough(d, c));
			if (!x) continue;
			// The new point must lie beyond b along a→b and beyond c along d→c.
			if ((x.x - b.x) * (b.x - a.x) + (x.y - b.y) * (b.y - a.y) < 0) continue;
			if ((x.x - c.x) * (c.x - d.x) + (x.y - c.y) * (c.y - d.y) < 0) continue;
			const added = Math.abs(polygonArea([b, x, c]));
			if (added < bestArea) {
				bestArea = added;
				bestI = i;
				bestPt = x;
			}
		}
		if (bestI < 0 || !bestPt) {
			// No side can go without diverging neighbours: drop the vertex that costs least instead.
			let vi = 0;
			let va = Infinity;
			for (let i = 0; i < n; i++) {
				const t = Math.abs(polygonArea([poly[(i - 1 + n) % n], poly[i], poly[(i + 1) % n]]));
				if (t < va) {
					va = t;
					vi = i;
				}
			}
			poly.splice(vi, 1);
			continue;
		}
		const next: Point[] = [];
		for (let k = 0; k < n; k++) {
			if (k === bestI) next.push(bestPt);
			else if (k === (bestI + 1) % n) continue;
			else next.push(poly[k]);
		}
		poly = next;
	}
	if (poly.length !== 4) return null;
	return orderCorners(poly);
}

/** Drops nearly collinear vertices (keeps the hull's shape, speeds up the reduction). */
function simplify(hull: Point[]): Point[] {
	const poly = [...hull];
	let i = 0;
	while (poly.length > 4 && i < poly.length) {
		const n = poly.length;
		const area = Math.abs(polygonArea([poly[(i - 1 + n) % n], poly[i], poly[(i + 1) % n]]));
		if (area < 0.5) poly.splice(i, 1);
		else i++;
	}
	return poly;
}

// ------------------------------------------------------------------ scoring

/**
 * Share of samples along each edge where the inside is brighter than the outside by
 * at least DETECT.edgeStep. Edges that lie on or beyond the image border are unknown.
 */
function edgeSupport(p: Plane, q: Quad, d: number): { mean: number; known: number; perEdge: number[] } {
	const perEdge: number[] = [];
	let sum = 0;
	let known = 0;
	for (let e = 0; e < 4; e++) {
		const a = q[e];
		const b = q[(e + 1) % 4];
		const len = dist(a, b) || 1;
		// Outward normal for a clockwise quad on screen.
		const nx = (b.y - a.y) / len;
		const ny = -(b.x - a.x) / len;
		let ok = 0;
		let seen = 0;
		const N = 40;
		for (let k = 0; k < N; k++) {
			const t = 0.08 + (0.84 * k) / (N - 1);
			const x = a.x + (b.x - a.x) * t;
			const y = a.y + (b.y - a.y) * t;
			// A real edge has paper on one side and table on the other at every distance;
			// a line of text only darkens a thin band.
			// Near the photo's border only the nearer distances can be looked at.
			let step = NaN;
			for (const k of [1, 2, 3.5]) {
				const vin = sample(p, x - nx * d * k, y - ny * d * k);
				const vout = sample(p, x + nx * d * k, y + ny * d * k);
				if (Number.isNaN(vin) || Number.isNaN(vout)) break;
				step = Number.isNaN(step) ? vin - vout : Math.min(step, vin - vout);
			}
			if (Number.isNaN(step)) continue;
			seen++;
			if (step >= DETECT.edgeStep) ok++;
		}
		if (seen < N * 0.4) {
			perEdge.push(NaN);
			continue;
		}
		const s = ok / seen;
		perEdge.push(s);
		sum += s;
		known++;
	}
	return { mean: known ? sum / known : 0, known, perEdge };
}

function scoreQuad(p: Plane, q: Quad, fill: number): number {
	if (!isConvex(q)) return -1;
	const angles = cornerAngles(q);
	if (angles.some((a) => a < 25 || a > 155)) return -1;
	const s = edgeSupport(p, q, 3);
	if (s.known < 2) return -1;
	const area = polygonArea(q) / (p.w * p.h);
	// Corners far outside the photo are unlikely.
	const out = q.reduce((n, c) => n + Math.max(0, -c.x, -c.y, c.x - p.w, c.y - p.h), 0) / Math.hypot(p.w, p.h);
	return s.mean * Math.min(1, fill / 0.9) ** 2 * Math.min(1, area / 0.6) ** 0.5 * (1 - Math.min(1, out * 4)) * (0.85 + 0.15 * (s.known / 4));
}

// ------------------------------------------------------------------ refinement

function refine(p: Plane, q: Quad): Quad {
	const diag = Math.hypot(p.w, p.h);
	const reach = Math.max(4, diag * 0.012);
	const lines: (Line | null)[] = [];
	for (let e = 0; e < 4; e++) {
		const a = q[e];
		const b = q[(e + 1) % 4];
		const len = dist(a, b) || 1;
		const nx = (b.y - a.y) / len;
		const ny = -(b.x - a.x) / len;
		const pts: Point[] = [];
		const N = 60;
		for (let k = 0; k < N; k++) {
			const t = 0.06 + (0.88 * k) / (N - 1);
			const x = a.x + (b.x - a.x) * t;
			const y = a.y + (b.y - a.y) * t;
			let best = 0;
			let at = NaN;
			for (let s = -reach; s <= reach; s += 0.5) {
				const vin = sample(p, x + nx * (s - 1.5), y + ny * (s - 1.5));
				const vout = sample(p, x + nx * (s + 1.5), y + ny * (s + 1.5));
				const g = vin - vout;
				if (g > best) {
					best = g;
					at = s;
				}
			}
			if (best >= DETECT.edgeStep * 0.8) pts.push({ x: x + nx * at, y: y + ny * at });
		}
		lines.push(pts.length >= 12 ? fitLine(pts) : null);
	}
	const keep = (e: number) => lines[e] ?? lineThrough(q[e], q[(e + 1) % 4]);
	const out: Point[] = [];
	for (let c = 0; c < 4; c++) {
		// Corner c joins edge c-1 (into it) and edge c (out of it).
		const x = intersect(keep((c + 3) % 4), keep(c));
		if (!x || dist(x, q[c]) > diag * 0.04) return q;
		out.push(x);
	}
	const r = out as Quad;
	return isConvex(r) ? r : q;
}

/** Total least squares line through points, twice dropping points more than 1.5 px (then 1 px) off. */
function fitLine(pts: Point[]): Line | null {
	let use = pts;
	let line: Line | null = null;
	for (const tol of [Infinity, 3, 1.5]) {
		if (line) {
			const l: Line = line;
			const kept = use.filter((p) => Math.abs(l.nx * p.x + l.ny * p.y - l.c) <= tol);
			if (kept.length < 8) break;
			use = kept;
		}
		// Median-start for robustness: fit, then trim.
		const n = use.length;
		const mx = use.reduce((s, p) => s + p.x, 0) / n;
		const my = use.reduce((s, p) => s + p.y, 0) / n;
		let sxx = 0;
		let syy = 0;
		let sxy = 0;
		for (const p of use) {
			sxx += (p.x - mx) ** 2;
			syy += (p.y - my) ** 2;
			sxy += (p.x - mx) * (p.y - my);
		}
		// Direction = principal eigenvector.
		const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
		const dx = Math.cos(theta);
		const dy = Math.sin(theta);
		line = { nx: -dy, ny: dx, c: -dy * mx + dx * my };
	}
	return line;
}

function clampQuad(q: Quad, w: number, h: number): Quad {
	return q.map((p) => ({ x: Math.max(0, Math.min(w, p.x)), y: Math.max(0, Math.min(h, p.y)) })) as Quad;
}

/** The largest distance between matching corners, as a share of the image diagonal. */
export function cornerError(a: Quad, b: Quad, width: number, height: number): number {
	const diag = Math.hypot(width, height);
	return Math.max(...a.map((p, i) => dist(p, b[i]))) / diag;
}
