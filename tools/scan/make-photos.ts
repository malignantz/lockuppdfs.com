/**
 * Writes the synthetic phone photos the scanner's end-to-end test feeds to the camera
 * input (tests/e2e/scan.spec.ts):
 *
 *   tests/corpus/files/scan-photo-1.jpg   a sheet on wood, 1200×1600, upright
 *   tests/corpus/files/scan-photo-2.jpg   a sheet on cloth, stored sideways
 *                                          (1600×1200) with EXIF orientation 6, as
 *                                          phones save a portrait shot
 *   tests/corpus/files/scan-photo-corners.json   the true corners (0..1 of the photo as shown)
 *
 *   npm run scan:photos
 */
import * as fs from 'node:fs';
import * as m from 'mupdf';
import { renderScene, type Scene } from '../../tests/scan/synthetic';

const out = new URL('../../tests/corpus/files/', import.meta.url);

function jpeg(width: number, height: number, rgba: Uint8ClampedArray, turnLeft: boolean): Uint8Array {
	const W = turnLeft ? height : width;
	const H = turnLeft ? width : height;
	const pix = new m.Pixmap(m.ColorSpace.DeviceRGB, [0, 0, W, H], false);
	const px = pix.getPixels();
	const st = pix.getStride();
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			// Stored turned a quarter left, so EXIF orientation 6 (turn right to show) restores it.
			const X = turnLeft ? y : x;
			const Y = turnLeft ? width - 1 - x : y;
			for (let k = 0; k < 3; k++) px[Y * st + X * 3 + k] = rgba[(y * width + x) * 4 + k];
		}
	const bytes = pix.asJPEG(85, false).slice();
	pix.destroy();
	return bytes;
}

/** An APP1 Exif segment holding only Orientation (big-endian TIFF). */
function exifOrientation(o: number): number[] {
	const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0, 0, 0];
	const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
	const len = body.length + 2;
	return [0xff, 0xe1, len >> 8, len & 255, ...body];
}

const scenes: { file: string; scene: Scene; orientation?: number }[] = [
	{ file: 'scan-photo-1.jpg', scene: { background: 'wood', seed: 21, width: 1200, height: 1600 } },
	{ file: 'scan-photo-2.jpg', scene: { background: 'cloth', seed: 22, width: 1200, height: 1600 }, orientation: 6 }
];

const corners: Record<string, [number, number][]> = {};
for (const { file, scene, orientation } of scenes) {
	const photo = renderScene(scene);
	let bytes = jpeg(photo.width, photo.height, photo.data, orientation === 6);
	if (orientation) bytes = new Uint8Array([0xff, 0xd8, ...exifOrientation(orientation), ...bytes.subarray(2)]);
	fs.writeFileSync(new URL(file, out), bytes);
	corners[file] = photo.corners.map((p) => [+(p.x / photo.width).toFixed(4), +(p.y / photo.height).toFixed(4)]);
	console.log(`${file}: ${bytes.length} bytes`);
}
fs.writeFileSync(new URL('scan-photo-corners.json', out), JSON.stringify(corners, null, '\t') + '\n');
