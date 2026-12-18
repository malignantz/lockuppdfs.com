/**
 * Synthetic phone photos of a sheet of paper, for the page finder (src/lib/scan/detect.ts).
 * Deterministic: a scene is fully described by its background kind and seed.
 *
 * Each scene: a Letter-shaped white sheet with lines of dark "words", a heading and a
 * ruled box, posed in 3D (turned on the table, the camera tilted up to ~28°, projected
 * through a phone-like lens), lying on wood, cloth, grey, dark or light beige; then a
 * light gradient, a vignette, a soft shadow along one side of the sheet and sensor
 * noise. Rendered 2×2 supersampled so the edges are anti-aliased like a real photo.
 * The true corners come back with the picture.
 */

import { applyHomography, homography, type Point, type Quad } from '../../src/lib/scan/geometry';

export type Background = 'wood' | 'grey' | 'dark' | 'beige' | 'cloth' | 'granite' | 'white';

export interface Scene {
	background: Background;
	seed: number;
	width: number;
	height: number;
	/** A close-up: the sheet fills the photo and up to two corners may lie just outside it. */
	close?: boolean;
	/** No sheet at all: just the table (the finder must say it found nothing). */
	empty?: boolean;
}

export interface Photo {
	width: number;
	height: number;
	data: Uint8ClampedArray;
	/** The sheet's true corners, kept inside the photo (as the scanner keeps its handles). */
	corners: Quad;
}

export const BACKGROUNDS: Background[] = ['wood', 'grey', 'dark', 'beige', 'cloth', 'granite', 'white'];

/** The measured set: 7 backgrounds × 12 seeds (2 of them close-ups), portrait and landscape photos alternating. */
export function measuredScenes(): Scene[] {
	const out: Scene[] = [];
	for (const background of BACKGROUNDS) {
		for (let seed = 1; seed <= 12; seed++) {
			const portrait = seed % 3 !== 0;
			out.push({ background, seed, width: portrait ? 750 : 1000, height: portrait ? 1000 : 750, close: portrait && seed >= 10 });
		}
	}
	return out;
}

export function rng(seed: number) {
	let a = seed >>> 0 || 1;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function gauss(r: () => number) {
	return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

/** The sheet's corners in the photo: Letter, posed in 3D and projected. */
function pose(scene: Scene, r: () => number): Quad {
	const { width: W, height: H } = scene;
	for (let attempt = 0; attempt < 200; attempt++) {
		const pw = 8.5;
		const ph = 11;
		const spin = ((r() * 2 - 1) * 28 * Math.PI) / 180; // turned on the table
		const tiltX = ((r() * 2 - 1) * 28 * Math.PI) / 180; // camera pitch
		const tiltY = ((r() * 2 - 1) * 18 * Math.PI) / 180; // camera roll-ish
		const f = Math.hypot(W, H) * (0.75 + r() * 0.35); // phone main camera
		// The sheet's diagonal as a share of the photo's long side.
		const fill = scene.close ? 1.02 + r() * 0.12 : 0.62 + r() * 0.4;
		const local = [
			[-pw / 2, -ph / 2],
			[pw / 2, -ph / 2],
			[pw / 2, ph / 2],
			[-pw / 2, ph / 2]
		].map(([x, y]) => {
			const cx = x * Math.cos(spin) - y * Math.sin(spin);
			const cy = x * Math.sin(spin) + y * Math.cos(spin);
			// tilt: rotate about the x axis then the y axis
			const y1 = cy * Math.cos(tiltX);
			const z1 = cy * Math.sin(tiltX);
			const x2 = cx * Math.cos(tiltY) + z1 * Math.sin(tiltY);
			const z2 = -cx * Math.sin(tiltY) + z1 * Math.cos(tiltY);
			return { x: x2, y: y1, z: z2 };
		});
		// Distance so the sheet spans `fill` of the short side.
		const span = Math.max(...local.map((p) => Math.hypot(p.x, p.y))) * 2;
		const Z = (f * span) / (fill * Math.max(W, H));
		const ox = (r() * 2 - 1) * W * 0.12;
		const oy = (r() * 2 - 1) * H * 0.12;
		const q = local.map((p) => ({ x: W / 2 + ox + (f * p.x) / (Z + p.z), y: H / 2 + oy + (f * p.y) / (Z + p.z) })) as Quad;
		const m = 0.015 * Math.min(W, H);
		if (q.every((p) => p.x > m && p.y > m && p.x < W - m && p.y < H - m)) return q;
		if (scene.close) {
			// At most two corners outside, by at most 3% of the long side; every edge partly in view.
			const o = 0.03 * Math.max(W, H);
			const outside = q.filter((p) => p.x < 0 || p.y < 0 || p.x > W || p.y > H);
			const near = q.every((p) => p.x > -o && p.y > -o && p.x < W + o && p.y < H + o);
			if (outside.length <= 2 && near) return q;
		}
	}
	throw new Error('no pose fits');
}

interface Words {
	rows: { y: number; h: number; words: [number, number][] }[];
	box: [number, number, number, number] | null;
}

function layout(r: () => number): Words {
	const rows: Words['rows'] = [];
	let y = 0.08 + r() * 0.04;
	const heading = { y, h: 0.022, words: [[0.12, 0.12 + 0.25 + r() * 0.25]] as [number, number][] };
	rows.push(heading);
	y += 0.05;
	const boxAt = r() < 0.6 ? 0.45 + r() * 0.2 : -1;
	let box: Words['box'] = null;
	while (y < 0.9) {
		if (boxAt > 0 && !box && y > boxAt) {
			box = [0.1, y, 0.9, y + 0.12];
			y += 0.15;
			continue;
		}
		const words: [number, number][] = [];
		let x = 0.1 + (r() < 0.15 ? 0.05 : 0);
		const end = r() < 0.12 ? 0.3 + r() * 0.5 : 0.88;
		while (x < end) {
			const w = 0.02 + r() * 0.07;
			words.push([x, Math.min(end, x + w)]);
			x += w + 0.012;
		}
		rows.push({ y, h: 0.009 + r() * 0.003, words });
		y += 0.022 + (r() < 0.1 ? 0.03 : 0);
	}
	return { rows, box };
}

function inkAt(u: number, v: number, L: Words): number {
	// 0 paper .. 1 full ink
	if (L.box) {
		const [x0, y0, x1, y1] = L.box;
		const t = 0.0025;
		const inX = u >= x0 && u <= x1;
		const inY = v >= y0 && v <= y1;
		if ((inX && (Math.abs(v - y0) < t || Math.abs(v - y1) < t)) || (inY && (Math.abs(u - x0) < t || Math.abs(u - x1) < t))) return 0.85;
	}
	for (const row of L.rows) {
		if (v < row.y || v > row.y + row.h) continue;
		for (const [a, b] of row.words) if (u >= a && u <= b) return 0.8;
	}
	return 0;
}

function background(kind: Background, r: () => number): (x: number, y: number) => [number, number, number] {
	switch (kind) {
		case 'wood': {
			const base = [150 + r() * 40, 95 + r() * 30, 55 + r() * 20];
			const ang = r() * Math.PI;
			const ca = Math.cos(ang);
			const sa = Math.sin(ang);
			const f1 = 0.04 + r() * 0.04;
			return (x, y) => {
				const s = x * ca + y * sa;
				const t = -x * sa + y * ca;
				const g = Math.sin(s * f1 + Math.sin(t * 0.01) * 3) * 0.5 + Math.sin(s * f1 * 3.1) * 0.25;
				const k = 1 + g * 0.18;
				return [base[0] * k, base[1] * k, base[2] * k];
			};
		}
		case 'grey': {
			const v = 105 + r() * 50;
			return () => [v, v + 2, v + 4];
		}
		case 'dark': {
			const v = 25 + r() * 40;
			return () => [v, v, v + 3];
		}
		case 'beige': {
			// The hard case: a light table, only a little darker and warmer than paper.
			const v = 188 + r() * 22;
			return () => [v, v - 8, v - 22];
		}
		case 'granite': {
			// Speckled light stone, like a kitchen counter.
			const v = 170 + r() * 30;
			const sr = rng(Math.floor(r() * 1e9));
			const specks = new Map<number, number>();
			return (x, y) => {
				const key = Math.floor(x / 3) * 100003 + Math.floor(y / 3);
				let k = specks.get(key);
				if (k === undefined) {
					const u = sr();
					k = u < 0.12 ? 0.35 + sr() * 0.3 : u < 0.3 ? 0.8 : 1;
					specks.set(key, k);
				}
				return [v * k, (v - 10) * k, (v - 28) * k];
			};
		}
		case 'white': {
			// The hardest case: a white table, barely darker than the sheet.
			const v = 212 + r() * 14;
			return () => [v, v - 2, v - 6];
		}
		case 'cloth': {
			const c = [60 + r() * 120, 60 + r() * 120, 60 + r() * 120];
			const p = 6 + r() * 6;
			return (x, y) => {
				const k = 1 + 0.12 * Math.sign(Math.sin(x / p) * Math.sin(y / p));
				return [c[0] * k, c[1] * k, c[2] * k];
			};
		}
	}
}

export function renderScene(scene: Scene): Photo {
	const r = rng(scene.seed * 7919 + scene.background.length * 104729 + scene.background.charCodeAt(0));
	const corners = pose(scene, r);
	const words = layout(r);
	const bg = background(scene.background, r);
	const { width: W, height: H } = scene;
	// Photo pixel -> page (0..1).
	const toPage = homography(corners, [
		{ x: 0, y: 0 },
		{ x: 1, y: 0 },
		{ x: 1, y: 1 },
		{ x: 0, y: 1 }
	])!;
	const paper = [238 + r() * 14, 238 + r() * 12, 232 + r() * 14];
	const gradAng = r() * Math.PI * 2;
	const gradAmt = 0.1 + r() * 0.3;
	const noise = 2 + r() * 6;
	const shadowSide = Math.floor(r() * 4);
	const shadowW = 0.01 + r() * 0.03;
	const diag = Math.hypot(W, H);
	const data = new Uint8ClampedArray(W * H * 4);
	const sub = [0.25, 0.75];
	const nr = rng(scene.seed + 99);
	// Shadow: distance outside the sheet's chosen edge.
	const ea = corners[shadowSide];
	const eb = corners[(shadowSide + 1) % 4];
	const elen = Math.hypot(eb.x - ea.x, eb.y - ea.y);
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) {
			let acc0 = 0;
			let acc1 = 0;
			let acc2 = 0;
			for (const sy of sub) {
				for (const sx of sub) {
					const px = x + sx;
					const py = y + sy;
					const p: Point = applyHomography(toPage, { x: px, y: py });
					let c: [number, number, number];
					if (!scene.empty && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) {
						const ink = inkAt(p.x, p.y, words);
						c = [paper[0] * (1 - ink) + 20 * ink, paper[1] * (1 - ink) + 22 * ink, paper[2] * (1 - ink) + 30 * ink];
					} else {
						c = bg(px, py);
						// soft shadow beside one edge
						const d = ((eb.y - ea.y) * (px - ea.x) - (eb.x - ea.x) * (py - ea.y)) / elen; // >0 outside
						const along = ((px - ea.x) * (eb.x - ea.x) + (py - ea.y) * (eb.y - ea.y)) / (elen * elen);
						if (!scene.empty && d > 0 && d < shadowW * diag && along > 0 && along < 1) c = c.map((v) => v * (0.75 + 0.25 * (d / (shadowW * diag)))) as typeof c;
					}
					acc0 += c[0];
					acc1 += c[1];
					acc2 += c[2];
				}
			}
			const gx = (x / W - 0.5) * Math.cos(gradAng) + (y / H - 0.5) * Math.sin(gradAng);
			const vig = 1 - 0.18 * (((x - W / 2) ** 2 + (y - H / 2) ** 2) / (diag / 2) ** 2);
			const light = (1 - gradAmt * (gx + 0.5)) * vig;
			const i = (y * W + x) * 4;
			data[i] = (acc0 / 4) * light + gauss(nr) * noise;
			data[i + 1] = (acc1 / 4) * light + gauss(nr) * noise;
			data[i + 2] = (acc2 / 4) * light + gauss(nr) * noise;
			data[i + 3] = 255;
		}
	}
	const inside = corners.map((p) => ({ x: Math.max(0, Math.min(W, p.x)), y: Math.max(0, Math.min(H, p.y)) })) as Quad;
	return { width: W, height: H, data, corners: inside };
}
