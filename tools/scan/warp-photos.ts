/**
 * Runs the scanner's whole pipeline on photos in a folder, for review: page finder on a
 * 1000 px copy, warp of the full photo to a Letter page (2550×3300), clean-up, JPEG.
 * Writes <name>-page.jpg (and <name>-raw.jpg without clean-up) to the output folder and
 * prints each page's JPEG size. MuPDF's JPEG encoder at quality 80 stands in for the
 * browser's canvas encoder at 0.8 (sizes are close, not equal).
 *
 *   npm run scan:warp -- IN_DIR OUT_DIR
 *
 * Real photos stay outside the repository.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as m from 'mupdf';
import { detectPage } from '../../src/lib/scan/detect';
import { outputSize, scaleQuad } from '../../src/lib/scan/geometry';
import { cleanUp, warpPerspective, type Rgba } from '../../src/lib/scan/warp';
import { loadScaled } from './load';

const [inDir, outDir] = process.argv.slice(2);
if (!inDir || !outDir) throw new Error('usage: scan:warp IN_DIR OUT_DIR');
fs.mkdirSync(outDir, { recursive: true });

function writeJpeg(img: Rgba, file: string): number {
	const pix = new m.Pixmap(m.ColorSpace.DeviceRGB, [0, 0, img.width, img.height], false);
	const px = pix.getPixels();
	const st = pix.getStride();
	for (let y = 0; y < img.height; y++)
		for (let x = 0; x < img.width; x++) for (let k = 0; k < 3; k++) px[y * st + x * 3 + k] = img.data[(y * img.width + x) * 4 + k];
	const bytes = pix.asJPEG(80, false);
	fs.writeFileSync(file, bytes);
	pix.destroy();
	return bytes.length;
}

let total = 0;
let n = 0;
for (const f of fs.readdirSync(inDir).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort()) {
	const small = loadScaled(path.join(inDir, f), 1000);
	const full = loadScaled(path.join(inDir, f), 1e9);
	const d = detectPage(small);
	const quad = scaleQuad(scaleQuad(d.quad, 1 / small.width, 1 / small.height), full.width, full.height);
	const size = outputSize(quad, full.width, full.height, 'letter');
	const t0 = performance.now();
	const page = warpPerspective(full as Rgba, quad, size.width, size.height);
	const t1 = performance.now();
	const name = path.parse(f).name;
	const raw = writeJpeg(page, path.join(outDir, `${name}-raw.jpg`));
	cleanUp(page);
	const t2 = performance.now();
	const bytes = writeJpeg(page, path.join(outDir, `${name}-page.jpg`));
	total += bytes;
	n++;
	console.log(
		`${f}: found=${d.found} ${size.width}x${size.height} warp ${(t1 - t0).toFixed(0)} ms, clean ${(t2 - t1).toFixed(0)} ms; ` +
			`JPEG ${(bytes / 1024).toFixed(0)} KB cleaned, ${(raw / 1024).toFixed(0)} KB without`
	);
}
console.log(`${n} pages, ${(total / 1024).toFixed(0)} KB, ${(total / 1024 / Math.max(1, n)).toFixed(0)} KB a page`);
