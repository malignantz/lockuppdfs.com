/**
 * The phone scanner's pixel work: straighten a photographed page (perspective warp)
 * and, optionally, clean it up so it looks like a scan. Plain TypeScript on RGBA
 * buffers, run in the scan worker (and in Node by the tests).
 */

import { pageToPhoto, type Quad } from './geometry';

export interface Rgba {
	width: number;
	height: number;
	data: Uint8ClampedArray;
}

/**
 * Maps the quad in `src` onto a `width`×`height` page: every output pixel centre is
 * sent through the homography into the photo and read there with bilinear
 * interpolation (edge pixels repeat beyond the photo's border).
 */
export function warpPerspective(src: Rgba, quad: Quad, width: number, height: number): Rgba {
	const H = pageToPhoto(quad, width, height);
	if (!H) throw new Error('These corners do not make a page.');
	const out = new Uint8ClampedArray(width * height * 4);
	const sw = src.width;
	const sh = src.height;
	const s = src.data;
	const maxX = sw - 1;
	const maxY = sh - 1;
	const [h0, h1, h2, h3, h4, h5, h6, h7, h8] = H;
	let o = 0;
	for (let y = 0; y < height; y++) {
		const py = y + 0.5;
		// Homogeneous coordinates at x = 0.5, stepped by one pixel along the row.
		let X = h0 * 0.5 + h1 * py + h2;
		let Y = h3 * 0.5 + h4 * py + h5;
		let W = h6 * 0.5 + h7 * py + h8;
		for (let x = 0; x < width; x++) {
			let sx = X / W - 0.5;
			let sy = Y / W - 0.5;
			if (sx < 0) sx = 0;
			else if (sx > maxX) sx = maxX;
			if (sy < 0) sy = 0;
			else if (sy > maxY) sy = maxY;
			const x0 = sx | 0;
			const y0 = sy | 0;
			const fx = sx - x0;
			const fy = sy - y0;
			const x1 = x0 < maxX ? x0 + 1 : x0;
			const y1 = y0 < maxY ? y0 + 1 : y0;
			const a = (y0 * sw + x0) * 4;
			const b = (y0 * sw + x1) * 4;
			const c = (y1 * sw + x0) * 4;
			const d = (y1 * sw + x1) * 4;
			const wa = (1 - fx) * (1 - fy);
			const wb = fx * (1 - fy);
			const wc = (1 - fx) * fy;
			const wd = fx * fy;
			out[o] = s[a] * wa + s[b] * wb + s[c] * wc + s[d] * wd;
			out[o + 1] = s[a + 1] * wa + s[b + 1] * wb + s[c + 1] * wc + s[d + 1] * wd;
			out[o + 2] = s[a + 2] * wa + s[b + 2] * wb + s[c + 2] * wc + s[d + 2] * wd;
			out[o + 3] = 255;
			o += 4;
			X += h0;
			Y += h3;
			W += h6;
		}
	}
	return { width, height, data: out };
}

/** Clean-up tunables (exported for the tests). */
export const CLEAN = {
	/** Block size for the paper estimate, in output pixels (64 px ≈ 0.2 in at 300 ppi). */
	block: 64,
	/** Paper level per block: this share of its pixels are at or below it. */
	percentile: 0.9,
	/**
	 * A block darker than this share of its lightest neighbour holds something printed
	 * (a shaded box, a photo) rather than paper in shadow, and takes the neighbour's paper
	 * level, so the shading is kept. Light changes more gently than this across 64 px.
	 */
	step: 0.94,
	/** A block's paper estimate is never taken below this share of the page's typical paper. */
	floor: 0.7,
	/** After evening out the light: at or above this is white, at or below `black` is black. */
	white: 244,
	black: 12,
	/** Midtone curve: above 1 darkens ink and keeps faint marks (no thresholding). */
	gamma: 1.35
};

/**
 * Makes a photographed page look like a scan, in place: the paper's own colour and
 * uneven light are divided out (per channel, from a smooth estimate of the paper
 * under the ink), then a gentle tone curve makes paper white and ink darker. Never
 * thresholds: a faint mark 20 levels below the paper stays visible.
 */
export function cleanUp(img: Rgba): void {
	const { width: w, height: h, data } = img;
	const B = CLEAN.block;
	const gw = Math.max(1, Math.ceil(w / B));
	const gh = Math.max(1, Math.ceil(h / B));
	const grid: Float32Array[] = [new Float32Array(gw * gh), new Float32Array(gw * gh), new Float32Array(gw * gh)];
	const hist = new Uint32Array(256 * 3);
	for (let by = 0; by < gh; by++) {
		for (let bx = 0; bx < gw; bx++) {
			hist.fill(0);
			const x0 = bx * B;
			const y0 = by * B;
			const x1 = Math.min(w, x0 + B);
			const y1 = Math.min(h, y0 + B);
			for (let y = y0; y < y1; y++) {
				let i = (y * w + x0) * 4;
				for (let x = x0; x < x1; x++, i += 4) {
					hist[data[i]]++;
					hist[256 + data[i + 1]]++;
					hist[512 + data[i + 2]]++;
				}
			}
			const n = (x1 - x0) * (y1 - y0);
			for (let c = 0; c < 3; c++) {
				let acc = 0;
				let v = 255;
				for (let k = 0; k < 256; k++) {
					acc += hist[c * 256 + k];
					if (acc >= CLEAN.percentile * n) {
						v = k;
						break;
					}
				}
				grid[c][by * gw + bx] = v;
			}
		}
	}
	for (let c = 0; c < 3; c++) {
		// Blocks that are mostly ink (a heading, a dark box) take their lightest neighbour's
		// paper; gradual light changes stay as they are.
		let g = fillDark(grid[c], gw, gh);
		const typical = median(g);
		const floor = Math.max(1, typical * CLEAN.floor);
		for (let i = 0; i < g.length; i++) if (g[i] < floor) g[i] = floor;
		g = boxFilter(g, gw, gh);
		grid[c] = g;
	}
	// Tone curve as a table: normalised value (0..255*2) -> output.
	const lut = new Uint8ClampedArray(512);
	for (let v = 0; v < 512; v++) {
		const t = Math.max(0, Math.min(1, (v - CLEAN.black) / (CLEAN.white - CLEAN.black)));
		lut[v] = Math.round(255 * Math.pow(t, CLEAN.gamma));
	}
	// Per pixel: bilinear paper estimate between block centres, as a gain (255 / paper).
	// Interpolated along x once per block row, then per pixel row between two of those.
	const xs = new Float32Array(w);
	const x0s = new Int32Array(w);
	const x1s = new Int32Array(w);
	for (let x = 0; x < w; x++) {
		const gx = Math.max(0, Math.min(gw - 1, (x + 0.5) / B - 0.5));
		x0s[x] = Math.floor(gx);
		x1s[x] = Math.min(gw - 1, x0s[x] + 1);
		xs[x] = gx - x0s[x];
	}
	const rows = grid.map((g) => {
		const out: Float32Array[] = [];
		for (let gy = 0; gy < gh; gy++) {
			const r = new Float32Array(w);
			for (let x = 0; x < w; x++) r[x] = g[gy * gw + x0s[x]] * (1 - xs[x]) + g[gy * gw + x1s[x]] * xs[x];
			out.push(r);
		}
		return out;
	});
	const gain = [new Float32Array(w), new Float32Array(w), new Float32Array(w)];
	for (let y = 0; y < h; y++) {
		const gy = Math.max(0, Math.min(gh - 1, (y + 0.5) / B - 0.5));
		const y0 = Math.floor(gy);
		const y1 = Math.min(gh - 1, y0 + 1);
		const fy = gy - y0;
		for (let c = 0; c < 3; c++) {
			const top = rows[c][y0];
			const bot = rows[c][y1];
			const g = gain[c];
			for (let x = 0; x < w; x++) g[x] = 255 / (top[x] + (bot[x] - top[x]) * fy);
		}
		const g0 = gain[0];
		const g1 = gain[1];
		const g2 = gain[2];
		let i = y * w * 4;
		for (let x = 0; x < w; x++, i += 4) {
			let v = (data[i] * g0[x]) | 0;
			data[i] = lut[v > 511 ? 511 : v];
			v = (data[i + 1] * g1[x]) | 0;
			data[i + 1] = lut[v > 511 ? 511 : v];
			v = (data[i + 2] * g2[x]) | 0;
			data[i + 2] = lut[v > 511 ? 511 : v];
		}
	}
}

function fillDark(src: Float32Array, w: number, h: number): Float32Array {
	let g = src;
	for (let pass = 0; pass < 8; pass++) {
		const out = new Float32Array(g);
		let changed = false;
		for (let y = 0; y < h; y++)
			for (let x = 0; x < w; x++) {
				let m = 0;
				for (let dy = -1; dy <= 1; dy++)
					for (let dx = -1; dx <= 1; dx++) {
						const X = x + dx;
						const Y = y + dy;
						if ((dx || dy) && X >= 0 && Y >= 0 && X < w && Y < h) m = Math.max(m, g[Y * w + X]);
					}
				if (g[y * w + x] < CLEAN.step * m) {
					out[y * w + x] = m;
					changed = true;
				}
			}
		g = out;
		if (!changed) break;
	}
	return g;
}

function boxFilter(g: Float32Array, w: number, h: number): Float32Array {
	const out = new Float32Array(g.length);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			let s = 0;
			let n = 0;
			for (let dy = -1; dy <= 1; dy++)
				for (let dx = -1; dx <= 1; dx++) {
					const X = x + dx;
					const Y = y + dy;
					if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
					s += g[Y * w + X];
					n++;
				}
			out[y * w + x] = s / n;
		}
	return out;
}

function median(a: Float32Array): number {
	const s = Array.from(a).sort((x, y) => x - y);
	return s[s.length >> 1] ?? 255;
}

/** Turns an RGBA image a quarter clockwise `turns` times. */
export function turnImage(img: Rgba, turns: number): Rgba {
	const k = ((turns % 4) + 4) % 4;
	if (k === 0) return img;
	const { width: w, height: h, data } = img;
	const W = k === 2 ? w : h;
	const H = k === 2 ? h : w;
	const out = new Uint8ClampedArray(w * h * 4);
	const src = new Uint32Array(data.buffer, data.byteOffset, w * h);
	const dst = new Uint32Array(out.buffer);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			let X: number;
			let Y: number;
			if (k === 1) {
				X = h - 1 - y;
				Y = x;
			} else if (k === 2) {
				X = w - 1 - x;
				Y = h - 1 - y;
			} else {
				X = y;
				Y = w - 1 - x;
			}
			dst[Y * W + X] = src[y * w + x];
		}
	return { width: W, height: H, data: out };
}
