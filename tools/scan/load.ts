/** Loads a photo for the scanner measurements (MuPDF decodes; no browser). */
import * as fs from 'node:fs';
import * as m from 'mupdf';
import type { Rgba } from '../../src/lib/scan/detect';

/** Decodes a JPEG/PNG with MuPDF and scales it (box filter) to `long` px on the long side. */
export function loadScaled(file: string, long = 1000): Rgba {
	const img = new m.Image(fs.readFileSync(file));
	const pix = img.toPixmap();
	const conv = pix.getColorSpace()?.isRGB() ? pix : pix.convertToColorSpace(m.ColorSpace.DeviceRGB);
	const W = conv.getWidth();
	const H = conv.getHeight();
	const n = conv.getNumberOfComponents() + (conv.getAlpha() ? 1 : 0);
	const st = conv.getStride();
	const src = conv.getPixels();
	const s = Math.min(1, long / Math.max(W, H));
	const w = Math.round(W * s);
	const h = Math.round(H * s);
	const data = new Uint8ClampedArray(w * h * 4);
	for (let y = 0; y < h; y++) {
		const y0 = Math.floor(y / s);
		const y1 = Math.max(y0 + 1, Math.floor((y + 1) / s));
		for (let x = 0; x < w; x++) {
			const x0 = Math.floor(x / s);
			const x1 = Math.max(x0 + 1, Math.floor((x + 1) / s));
			let r = 0;
			let g = 0;
			let b = 0;
			let c = 0;
			for (let yy = y0; yy < Math.min(H, y1); yy++)
				for (let xx = x0; xx < Math.min(W, x1); xx++) {
					const i = yy * st + xx * n;
					r += src[i];
					g += src[i + 1];
					b += src[i + 2];
					c++;
				}
			const o = (y * w + x) * 4;
			data[o] = r / c;
			data[o + 1] = g / c;
			data[o + 2] = b / c;
			data[o + 3] = 255;
		}
	}
	return { width: w, height: h, data };
}

