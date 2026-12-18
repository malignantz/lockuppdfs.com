/**
 * Measures the phone scanner's page finder (src/lib/scan/detect.ts).
 *
 *   npm run scan:measure                      synthetic set (tests/scan/synthetic.ts)
 *   npm run scan:measure -- --out DIR         also writes an overlay PNG per scene
 *   npm run scan:measure -- --real DIR        photos in DIR with DIR/labels.json:
 *                                             { "file.jpg": [[x,y] ×4 tl,tr,br,bl in 0..1] }
 *
 * A hit: every found corner within 2% of the image diagonal of the true one, and the
 * finder says it found the page (the fallback never counts as a hit). Real photos are
 * scaled to 1000 px on the long side first, as the app does. Real photos are never
 * kept in the repository.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as m from 'mupdf';
import { cornerError, detectPage, type Rgba } from '../../src/lib/scan/detect';
import { scaleQuad, type Quad } from '../../src/lib/scan/geometry';
import { measuredScenes, renderScene } from '../../tests/scan/synthetic';
import { loadScaled } from './load';

const args = process.argv.slice(2);
const opt = (k: string) => {
	const i = args.indexOf(k);
	return i >= 0 ? args[i + 1] : undefined;
};
const outDir = opt('--out');
const realDir = opt('--real');
const HIT = 0.02;

function overlay(img: Rgba, quads: { q: Quad; rgb: [number, number, number] }[], file: string) {
	const { width: W, height: H } = img;
	const pix = new m.Pixmap(m.ColorSpace.DeviceRGB, [0, 0, W, H], false);
	const px = pix.getPixels();
	const st = pix.getStride();
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++) for (let k = 0; k < 3; k++) px[y * st + x * 3 + k] = img.data[(y * W + x) * 4 + k];
	for (const { q, rgb } of quads) {
		for (let e = 0; e < 4; e++) {
			const a = q[e];
			const b = q[(e + 1) % 4];
			const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y));
			for (let t = 0; t <= n; t++) {
				const x = Math.round(a.x + ((b.x - a.x) * t) / n);
				const y = Math.round(a.y + ((b.y - a.y) * t) / n);
				for (let dy = -1; dy <= 1; dy++)
					for (let dx = -1; dx <= 1; dx++) {
						const X = x + dx;
						const Y = y + dy;
						if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
						for (let k = 0; k < 3; k++) px[Y * st + X * 3 + k] = rgb[k];
					}
			}
		}
	}
	fs.writeFileSync(file, pix.asPNG());
	pix.destroy();
}

if (outDir) fs.mkdirSync(outDir, { recursive: true });

if (realDir) {
	const labels = JSON.parse(fs.readFileSync(path.join(realDir, 'labels.json'), 'utf8')) as Record<string, [number, number][]>;
	let hits = 0;
	let n = 0;
	for (const [file, pts] of Object.entries(labels)) {
		const img = loadScaled(path.join(realDir, file));
		const truth = scaleQuad(
			pts.map(([x, y]) => ({ x, y })),
			img.width,
			img.height
		);
		const t0 = performance.now();
		const d = detectPage(img);
		const ms = performance.now() - t0;
		const err = cornerError(d.quad, truth, img.width, img.height);
		const hit = d.found && err <= HIT;
		hits += hit ? 1 : 0;
		n++;
		console.log(`${file}: ${hit ? 'hit ' : 'miss'} err ${(err * 100).toFixed(2)}% found=${d.found} ${d.reason ?? ''} score ${d.score.toFixed(2)} ${ms.toFixed(0)} ms`);
		if (outDir) overlay(img, [{ q: truth, rgb: [0, 200, 0] }, { q: d.quad, rgb: d.found ? [220, 0, 0] : [0, 0, 255] }], path.join(outDir, `${path.parse(file).name}-detect.png`));
	}
	console.log(`real: ${hits}/${n} hits (corners within ${HIT * 100}% of the diagonal)`);
} else {
	const by = new Map<string, { hits: number; n: number; fallback: number }>();
	let total = 0;
	let hitsAll = 0;
	let wrongConfident = 0;
	let ms = 0;
	for (const scene of measuredScenes()) {
		const photo = renderScene(scene);
		const t0 = performance.now();
		const d = detectPage(photo);
		ms += performance.now() - t0;
		const err = cornerError(d.quad, photo.corners, photo.width, photo.height);
		const hit = d.found && err <= HIT;
		if (d.found && !hit) wrongConfident++;
		const b = by.get(scene.background) ?? { hits: 0, n: 0, fallback: 0 };
		b.n++;
		b.hits += hit ? 1 : 0;
		b.fallback += d.found ? 0 : 1;
		by.set(scene.background, b);
		total++;
		hitsAll += hit ? 1 : 0;
		if (args.includes('-v') || !hit)
			console.log(`${scene.background}#${scene.seed} ${photo.width}x${photo.height}: ${hit ? 'hit ' : 'miss'} err ${(err * 100).toFixed(2)}% found=${d.found} ${d.reason ?? ''} score ${d.score.toFixed(2)}`);
		if (outDir) overlay(photo, [{ q: photo.corners, rgb: [0, 200, 0] }, { q: d.quad, rgb: d.found ? [220, 0, 0] : [0, 0, 255] }], path.join(outDir, `${scene.background}-${scene.seed}.png`));
	}
	for (const [k, v] of by) console.log(`${k.padEnd(6)} ${v.hits}/${v.n} hits, ${v.fallback} fell back`);
	console.log(`synthetic: ${hitsAll}/${total} hits (${((100 * hitsAll) / total).toFixed(1)}%), ${wrongConfident} found-but-wrong, ${(ms / total).toFixed(0)} ms per photo`);
}
