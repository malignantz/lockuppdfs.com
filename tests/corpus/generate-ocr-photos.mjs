#!/usr/bin/env node
// @ts-nocheck -- plain Node script like generate.mjs (which tsconfig excludes)
/**
 * Corpus for OCR of photographed documents (an image source is a one-page PDF; the
 * phone scanner and "Add pictures" both make them). Everything is made here, no real
 * document: typed English lines drawn with Helvetica by pdf-lib, rendered to grey pixels
 * by MuPDF at 300 ppi on a Letter page, then "photographed": the sheet is turned a little,
 * shrunk so a brown table shows around it, lit unevenly (a gradient and a corner shadow),
 * given sensor noise, and JPEG coded (4:2:0, quality about 75).
 *
 *   photo-doc-1.jpg  2550 × 3300 (Letter at 300 ppi), sheet turned 1.2°, light from the left → readable
 *   photo-doc-2.jpg  the same page turned -0.8°, darker, more noise                          → readable
 *   photo-low.jpg    1275 × 1650 (Letter at 150 ppi), as photo-doc-1                          → not tried (resolution)
 *
 * Called from generate.mjs, or on its own: node tests/corpus/generate-ocr-photos.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import * as mupdf from 'mupdf';
import { QUANT_CHROMA, QUANT_LUMA, JFIF, encodeJpeg } from './jpeg-encode.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export const PHOTO_LINES = [
	'Meeting notes, Tuesday morning',
	'',
	'Dear Sir, thank you for your letter of the first of May.',
	'We have looked at the house on the hill and we would like',
	'to make an offer. The price is fair and the land is good,',
	'but the old water pump in the yard will need some work.',
	'Please tell us if the owner will take the offer, and when',
	'we could come to see the house again with our builder.',
	'We hope to move in before the end of the year.',
	'',
	'The garden wall on the north side is in good order, and',
	'the roof was mended last spring. The kitchen is bright and',
	'the stove works well. There are four bedrooms upstairs and',
	'a small room under the stairs that we could use for books.',
	'',
	'Our lawyer will write to you on Monday about the papers.',
	'He asks that the owner send the map of the land and the',
	'list of what stays in the house when we move in.',
	'',
	'Yours truly, John Smith'
];

function prng(seed) {
	let s = seed;
	return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
}

/** The page as grey pixels at `dpi` (Letter). */
async function typedPage(lines, dpi) {
	const doc = await PDFDocument.create();
	const font = await doc.embedFont(StandardFonts.Helvetica);
	const p = doc.addPage([612, 792]);
	lines.forEach((t, i) => p.drawText(t, { x: 72, y: 792 - 90 - i * 22, size: 11.5, font }));
	const pdf = await doc.save();
	const mdoc = mupdf.Document.openDocument(pdf, 'application/pdf');
	const page = mdoc.loadPage(0);
	const pix = page.toPixmap(mupdf.Matrix.scale(dpi / 72, dpi / 72), mupdf.ColorSpace.DeviceGray, false, true);
	const w = pix.getWidth();
	const h = pix.getHeight();
	const stride = pix.getStride();
	const src = pix.getPixels();
	const px = new Uint8Array(w * h);
	for (let y = 0; y < h; y++) px.set(src.subarray(y * stride, y * stride + w), y * w);
	pix.destroy();
	page.destroy();
	mdoc.destroy();
	return { w, h, px };
}

/**
 * A "photo" of the page: turned by `turn` degrees, scaled to `fit` of the frame, lit from
 * the left with a shadow in one corner (`dark` 0..1), noise `noise` grey levels. JPEG bytes.
 */
export function photograph(page, { turn, fit = 0.94, dark = 0.2, noise = 5, seed = 1, quality = 2.2 }) {
	const { w, h, px } = page;
	const rnd = prng(seed);
	const Y = new Uint8Array(w * h);
	const Cb = new Uint8Array(w * h);
	const Cr = new Uint8Array(w * h);
	const th = (turn * Math.PI) / 180;
	const cos = Math.cos(th);
	const sin = Math.sin(th);
	const cx = w / 2;
	const cy = h / 2;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			// Back to the page: undo the shrink and the turn about the centre.
			const dx = (x - cx) / fit;
			const dy = (y - cy) / fit;
			const sx = cx + dx * cos + dy * sin;
			const sy = cy - dx * sin + dy * cos;
			let r;
			let g;
			let b;
			if (sx >= 0 && sy >= 0 && sx < w - 1 && sy < h - 1) {
				const x0 = Math.floor(sx);
				const y0 = Math.floor(sy);
				const fx = sx - x0;
				const fy = sy - y0;
				const i = y0 * w + x0;
				const v = (px[i] * (1 - fx) + px[i + 1] * fx) * (1 - fy) + (px[i + w] * (1 - fx) + px[i + w + 1] * fx) * fy;
				// Paper is slightly warm white.
				r = v * 0.97 + 8;
				g = v * 0.96 + 8;
				b = v * 0.9 + 6;
			} else {
				r = 112;
				g = 84;
				b = 58;
			}
			// Light from the left, a shadow in the lower right corner.
			const light = 1 - dark * (x / w) * 0.8 - dark * Math.max(0, (x / w + y / h - 1.1)) * 1.6;
			const n = (rnd() - 0.5) * 2 * noise;
			r = Math.max(0, Math.min(255, r * light + n));
			g = Math.max(0, Math.min(255, g * light + n));
			b = Math.max(0, Math.min(255, b * light + n));
			const k = y * w + x;
			Y[k] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
			Cb[k] = Math.round(128 - 0.168736 * r - 0.331264 * g + 0.5 * b);
			Cr[k] = Math.round(128 + 0.5 * r - 0.418688 * g - 0.081312 * b);
		}
	}
	const q = (t) => t.map((v) => Math.max(1, Math.min(255, Math.round(v * quality))));
	return encodeJpeg({
		width: w,
		height: h,
		components: [
			{ id: 1, h: 2, v: 2, tq: 0, plane: Y },
			{ id: 2, h: 1, v: 1, tq: 1, plane: Cb },
			{ id: 3, h: 1, v: 1, tq: 1, plane: Cr }
		],
		quant: [q(QUANT_LUMA), q(QUANT_CHROMA)],
		optimize: true,
		segments: [JFIF]
	});
}

export default async function generateOcrPhotos(write) {
	const page = await typedPage(PHOTO_LINES, 300);
	const low = await typedPage(PHOTO_LINES, 150);
	write('photo-doc-1.jpg', photograph(page, { turn: 1.2, dark: 0.25, seed: 11 }), {
		pixels: [page.w, page.h],
		note: 'OCR of photos: typed Letter page "photographed" at 300 ppi (turned 1.2°, uneven light, noise); readable, words in PHOTO_LINES'
	});
	write('photo-doc-2.jpg', photograph(page, { turn: -0.8, dark: 0.35, noise: 8, seed: 12 }), {
		pixels: [page.w, page.h],
		note: 'OCR of photos: the same page turned -0.8°, darker and noisier; readable'
	});
	write('photo-low.jpg', photograph(low, { turn: 1.2, dark: 0.25, seed: 13 }), {
		pixels: [low.w, low.h],
		note: 'OCR of photos: the same page at 150 ppi; not tried (resolution)'
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const outDir = path.join(here, 'files');
	const manifestPath = path.join(outDir, 'manifest.json');
	const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
	await generateOcrPhotos((name, bytes, meta) => {
		fs.writeFileSync(path.join(outDir, name), bytes);
		manifest[name] = meta;
		console.log(`${name}: ${(bytes.length / 1024).toFixed(1)} KiB`);
	});
	fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, '\t') + '\n');
}
