/// <reference lib="webworker" />
/**
 * The phone scanner's Web Worker: decodes each photo (EXIF orientation applied), finds
 * the page on a copy scaled to 1000 px, and on request straightens it into a page
 * picture (JPEG) with the optional clean-up. One photo is held in memory per shot until
 * it is finished or dropped. Nothing here touches the network.
 */

import { detectPage } from './detect';
import { outputSize, scaleQuad, turnQuad } from './geometry';
import type { ScanRequest, ScanResponse } from './protocol';
import { cleanUp, warpPerspective } from './warp';

/** The longest side the page finder looks at. */
const DETECT_LONG = 1000;
/** The longest side of the preview the corners are adjusted on (and the loupe reads). */
const PREVIEW_LONG = 1600;
/** Most pixels decoded per photo (iOS canvases stop at 16.7 MP). */
const MAX_PIXELS = 16_000_000;
/** JPEG quality of a finished page. */
export const PAGE_QUALITY = 0.8;
const THUMB_LONG = 240;

const shots = new Map<number, ImageBitmap>();

function canvas(w: number, h: number) {
	const c = new OffscreenCanvas(w, h);
	const ctx = c.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | null;
	if (!ctx) throw new Error('This browser cannot draw pictures off screen.');
	ctx.imageSmoothingQuality = 'high';
	return { c, ctx };
}

function scaled(src: CanvasImageSource & { width: number; height: number }, long: number) {
	const s = Math.min(1, long / Math.max(src.width, src.height));
	const w = Math.max(1, Math.round(src.width * s));
	const h = Math.max(1, Math.round(src.height * s));
	const { c, ctx } = canvas(w, h);
	ctx.drawImage(src, 0, 0, w, h);
	return { c, ctx, w, h };
}

async function decode(file: Blob): Promise<ImageBitmap> {
	let bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
	if (bmp.width * bmp.height > MAX_PIXELS) {
		const s = Math.sqrt(MAX_PIXELS / (bmp.width * bmp.height));
		const smaller = await createImageBitmap(bmp, {
			resizeWidth: Math.floor(bmp.width * s),
			resizeHeight: Math.floor(bmp.height * s),
			resizeQuality: 'high'
		});
		bmp.close();
		bmp = smaller;
	}
	return bmp;
}

async function handle(req: ScanRequest): Promise<{ res: ScanResponse; transfer?: Transferable[] }> {
	switch (req.op) {
		case 'prepare': {
			const bmp = await decode(req.file);
			shots.get(req.shot)?.close();
			shots.set(req.shot, bmp);
			const d = scaled(bmp, DETECT_LONG);
			const found = detectPage(d.ctx.getImageData(0, 0, d.w, d.h));
			const preview = scaled(bmp, PREVIEW_LONG);
			const blob = await preview.c.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
			return {
				res: {
					op: 'prepare',
					width: bmp.width,
					height: bmp.height,
					quad: scaleQuad(found.quad, 1 / d.w, 1 / d.h),
					found: found.found,
					preview: blob
				}
			};
		}
		case 'finish': {
			const bmp = shots.get(req.shot);
			if (!bmp) throw new Error('This photo is no longer open.');
			const W = bmp.width;
			const H = bmp.height;
			const quad = turnQuad(scaleQuad(req.quad, W, H), req.turns);
			const size = outputSize(quad, W, H, req.shape);
			const src = canvas(W, H);
			src.ctx.drawImage(bmp, 0, 0);
			const pixels = src.ctx.getImageData(0, 0, W, H);
			bmp.close();
			shots.delete(req.shot);
			const page = warpPerspective(pixels, quad, size.width, size.height);
			if (req.clean) cleanUp(page);
			const out = canvas(size.width, size.height);
			out.ctx.putImageData(new ImageData(page.data as Uint8ClampedArray<ArrayBuffer>, size.width, size.height), 0, 0);
			const jpeg = await out.c.convertToBlob({ type: 'image/jpeg', quality: PAGE_QUALITY });
			const thumb = await scaled(out.c, THUMB_LONG).c.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
			return { res: { op: 'finish', page: jpeg, thumb, width: size.width, height: size.height } };
		}
		case 'turn': {
			// A finished page turned a quarter clockwise `turns` times (re-encoded once, at the end).
			const bmp = await createImageBitmap(req.page);
			const k = ((req.turns % 4) + 4) % 4;
			const w = k % 2 ? bmp.height : bmp.width;
			const h = k % 2 ? bmp.width : bmp.height;
			const { c, ctx } = canvas(w, h);
			ctx.translate(w / 2, h / 2);
			ctx.rotate((k * Math.PI) / 2);
			ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
			bmp.close();
			const page = await c.convertToBlob({ type: 'image/jpeg', quality: PAGE_QUALITY });
			return { res: { op: 'turn', page } };
		}
		case 'drop': {
			shots.get(req.shot)?.close();
			shots.delete(req.shot);
			return { res: { op: 'drop' } };
		}
	}
}

self.onmessage = async (e: MessageEvent<{ id: number; req: ScanRequest }>) => {
	const { id, req } = e.data;
	try {
		const { res, transfer } = await handle(req);
		(self as unknown as Worker).postMessage({ id, ok: true, res }, transfer ?? []);
	} catch (err) {
		(self as unknown as Worker).postMessage({ id, ok: false, message: err instanceof Error ? err.message : String(err) });
	}
};
