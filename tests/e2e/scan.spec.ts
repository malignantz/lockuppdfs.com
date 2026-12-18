/**
 * "Scan a document" (phones only): photo, corners, another photo, Done, export. The
 * photos are synthetic (tools/scan/make-photos.ts); the second one is stored sideways
 * with EXIF orientation 6, as phones save portrait shots.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as mupdf from 'mupdf';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures';

const corpus = (name: string) => fileURLToPath(new URL(`../corpus/files/${name}`, import.meta.url));
const truth = JSON.parse(readFileSync(corpus('scan-photo-corners.json'), 'utf8')) as Record<string, [number, number][]>;
/** Screenshots for review go here when SCAN_SHOTS names a folder (never the repository). */
const shots = process.env.SCAN_SHOTS;

async function shoot(page: Page, name: string) {
	if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
}

/** Opens the camera through `button` and hands it `file`. */
async function takePhoto(page: Page, button: Locator, file: string) {
	const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
	expect(chooser.isMultiple()).toBe(false);
	await chooser.setFiles(corpus(file));
}

/** The four handles' centres as fractions of the photo. */
async function handles(dialog: Locator): Promise<[number, number][]> {
	const img = await dialog.getByRole('img', { name: 'The page as photographed' }).boundingBox();
	const out: [number, number][] = [];
	for (const h of await dialog.getByTestId('scan-corner').all()) {
		const b = (await h.boundingBox())!;
		out.push([(b.x + b.width / 2 - img!.x) / img!.width, (b.y + b.height / 2 - img!.y) / img!.height]);
	}
	return out;
}

function expectNear(got: [number, number][], want: [number, number][], tol = 0.02) {
	got.forEach(([x, y], i) => {
		expect(Math.abs(x - want[i][0]), `corner ${i} x`).toBeLessThan(tol);
		expect(Math.abs(y - want[i][1]), `corner ${i} y`).toBeLessThan(tol);
	});
}

/** Page sizes (pt), picture sizes (px) and the brightness near each page's corners, read by MuPDF. */
function readPages(bytes: Uint8Array) {
	const doc = mupdf.Document.openDocument(bytes.slice(), 'application/pdf') as mupdf.PDFDocument;
	try {
		const out: { w: number; h: number; pic: [number, number] | null; corners: number[] }[] = [];
		for (let i = 0; i < doc.countPages(); i++) {
			const page = doc.loadPage(i);
			const [x0, y0, x1, y1] = page.getBounds();
			let pic: [number, number] | null = null;
			const xo = doc.findPage(i).getInheritable('Resources').get('XObject');
			if (xo.isDictionary())
				xo.forEach((v) => {
					if (!pic && v.isStream() && v.get('Subtype').asName() === 'Image') pic = [v.get('Width').asNumber(), v.get('Height').asNumber()];
				});
			const pix = page.toPixmap(mupdf.Matrix.scale(0.5, 0.5), mupdf.ColorSpace.DeviceGray, false, true);
			const W = pix.getWidth();
			const H = pix.getHeight();
			const px = pix.getPixels();
			const st = pix.getStride();
			const at = (u: number, v: number) => px[Math.floor(v * H) * st + Math.floor(u * W)];
			out.push({ w: x1 - x0, h: y1 - y0, pic, corners: [at(0.03, 0.03), at(0.97, 0.03), at(0.97, 0.97), at(0.03, 0.97)] });
			pix.destroy();
		}
		return out;
	} finally {
		doc.destroy();
	}
}

test.describe('on a phone', () => {
	test.skip(({ isMobile }) => !isMobile, 'phones only');

	test('scan two pages, adjust a corner, export one PDF of two Letter pages', async ({ page, guard }) => {
		test.setTimeout(180_000);
		await page.goto('/');
		const scanButton = page.getByRole('button', { name: 'Scan a document' });
		await expect(scanButton).toBeVisible();
		await takePhoto(page, scanButton, 'scan-photo-1.jpg');

		const dialog = page.getByRole('dialog', { name: 'Scan a document' });
		await expect(dialog).toBeVisible();
		await expect(dialog.getByTestId('scan-corner')).toHaveCount(4, { timeout: 30_000 });
		await expect(dialog.getByText('Check the corners. Drag any that are off.')).toBeVisible();
		await expect(dialog.getByRole('heading', { name: 'Page 1' })).toBeVisible();
		await expect(dialog.getByRole('radio', { name: 'Letter' })).toHaveAttribute('aria-checked', 'true');
		await expect(dialog.getByRole('switch', { name: 'Clean up' })).toBeChecked();
		// The page finder's suggestion is on the sheet's corners.
		expectNear(await handles(dialog), truth['scan-photo-1.jpg']);
		await shoot(page, '1-corners-found');

		// Second photo (stored sideways with EXIF orientation 6).
		await takePhoto(page, dialog.getByRole('button', { name: 'Take another' }), 'scan-photo-2.jpg');
		await expect(dialog.getByRole('heading', { name: 'Page 2' })).toBeVisible({ timeout: 30_000 });
		await expect(dialog.getByRole('list', { name: 'Scanned pages' }).getByRole('listitem')).toHaveCount(1, { timeout: 30_000 });
		await expect(dialog.getByTestId('scan-corner')).toHaveCount(4);
		await expect(dialog.getByText('Check the corners. Drag any that are off.')).toBeVisible({ timeout: 30_000 });
		const found = await handles(dialog);
		expectNear(found, truth['scan-photo-2.jpg']);

		// Move the top-left corner off and back: the loupe shows while dragging.
		const tl = (await dialog.getByTestId('scan-corner').first().boundingBox())!;
		const cx = tl.x + tl.width / 2;
		const cy = tl.y + tl.height / 2;
		await page.mouse.move(cx, cy);
		await page.mouse.down();
		await page.mouse.move(cx + 30, cy + 20, { steps: 4 });
		await expect(dialog.getByTestId('scan-loupe')).toBeVisible();
		await shoot(page, '2-corner-drag-loupe');
		const moved = await handles(dialog);
		expect(moved[0][0]).toBeGreaterThan(found[0][0] + 0.03);
		await page.mouse.move(cx, cy, { steps: 4 });
		await page.mouse.up();
		await expect(dialog.getByTestId('scan-loupe')).toHaveCount(0);
		expectNear(await handles(dialog), truth['scan-photo-2.jpg']);
		// Keyboard path: one step right and back.
		await dialog.getByRole('button', { name: 'Top-left corner' }).press('ArrowRight');
		await dialog.getByRole('button', { name: 'Top-left corner' }).press('ArrowLeft');
		await shoot(page, '3-strip-and-second-photo');

		await dialog.getByRole('button', { name: 'Done' }).click();
		await expect(dialog).toHaveCount(0, { timeout: 60_000 });
		await expect(page.getByRole('option')).toHaveCount(2, { timeout: 30_000 });
		if (shots) await page.waitForTimeout(2500); // let the thumbnails draw
		await shoot(page, '4-pages-in-workspace');

		await page.getByRole('button', { name: 'Export', exact: true }).click();
		const exp = page.getByRole('dialog', { name: 'Export PDF' });
		await exp.getByRole('button', { name: 'Export', exact: true }).click();
		const done = page.getByRole('dialog', { name: 'Your file is ready' });
		await expect(done.getByText('Checked: 2 pages, opens cleanly.')).toBeVisible({ timeout: 90_000 });
		const [download] = await Promise.all([page.waitForEvent('download'), done.getByRole('button', { name: 'Download' }).click()]);
		const bytes = new Uint8Array(readFileSync((await download.path())!));
		const pages = readPages(bytes);
		expect(pages).toHaveLength(2);
		for (const p of pages) {
			expect(p.w).toBeCloseTo(612, 0);
			expect(p.h).toBeCloseTo(792, 0);
			expect(p.pic).toEqual([2550, 3300]);
			// Straightened and cleaned: paper right into every corner, none of the table.
			for (const v of p.corners) expect(v).toBeGreaterThan(235);
		}
		// Well under 1 MB a page.
		expect(bytes.length / 2).toBeLessThan(700_000);
		console.log(`scan export: ${bytes.length} bytes for 2 pages`);
		// Photos are read by default now (ocr-photos), and these synthetic pages carry no text:
		// Tesseract says so on the console and the export skips the pages. Nothing else may be logged.
		guard.consoleErrors.splice(0, guard.consoleErrors.length, ...guard.consoleErrors.filter((e) => e !== 'Too few characters. Skipping this page'));
	});

	test('pages from a scan can be turned or deleted before Done; stopping asks first', async ({ page }) => {
		test.setTimeout(120_000);
		await page.goto('/');
		await takePhoto(page, page.getByRole('button', { name: 'Scan a document' }), 'scan-photo-1.jpg');
		const dialog = page.getByRole('dialog', { name: 'Scan a document' });
		await expect(dialog.getByTestId('scan-corner')).toHaveCount(4, { timeout: 30_000 });
		await takePhoto(page, dialog.getByRole('button', { name: 'Take another' }), 'scan-photo-2.jpg');
		await expect(dialog.getByTestId('scan-corner')).toHaveCount(4, { timeout: 30_000 });
		const strip = dialog.getByRole('list', { name: 'Scanned pages' });
		await expect(strip.getByRole('listitem')).toHaveCount(1, { timeout: 30_000 });
		await strip.getByRole('button', { name: 'Page 1' }).click();
		await dialog.getByRole('button', { name: 'Turn page 1' }).click();
		await shoot(page, '5-page-selected-in-strip');
		await strip.getByRole('button', { name: 'Page 1' }).click();

		// Stop: asked first, Cancel keeps the session.
		await dialog.getByRole('button', { name: 'Stop scanning' }).click();
		const ask = page.getByRole('dialog', { name: 'Stop scanning?' });
		await expect(ask.getByText('The 2 pages you scanned will not be added.')).toBeVisible();
		await ask.getByRole('button', { name: 'Cancel' }).click();
		await expect(dialog.getByTestId('scan-corner')).toHaveCount(4);

		// Keep shape switches clean-up off (receipts keep their colours); Done adds both pages.
		await dialog.getByRole('radio', { name: 'Keep shape' }).click();
		await expect(dialog.getByRole('switch', { name: 'Clean up' })).not.toBeChecked();
		await dialog.getByRole('button', { name: 'Done' }).click();
		await expect(page.getByRole('option')).toHaveCount(2, { timeout: 60_000 });

		// Page 1 was turned once: it is now wider than tall. Page 2 keeps its own shape.
		const tiles = page.getByRole('option');
		const a = (await tiles.nth(0).locator('canvas, img').first().boundingBox())!;
		expect(a.width).toBeGreaterThan(a.height);

		// The workspace's own menu offers another scan, into this work.
		await page.getByRole('button', { name: 'More actions' }).click();
		await takePhoto(page, page.getByRole('menuitem', { name: 'Scan a document' }), 'scan-photo-1.jpg');
		await expect(dialog.getByTestId('scan-corner')).toHaveCount(4, { timeout: 30_000 });
		await dialog.getByRole('button', { name: 'Done' }).click();
		await expect(page.getByRole('option')).toHaveCount(3, { timeout: 60_000 });
	});
});

test.describe('on a computer', () => {
	test.skip(({ isMobile }) => !!isMobile, 'computers only');

	test('no "Scan a document" anywhere', async ({ page }) => {
		await page.goto('/');
		await expect(page.getByRole('button', { name: 'Choose files' })).toBeVisible();
		await expect(page.getByRole('button', { name: 'Scan a document' })).toHaveCount(0);
		await expect(page.getByTestId('scan-capture')).toHaveCount(0);
		await page.locator('input[type=file]').first().setInputFiles([corpus('scan-photo-1.jpg')]);
		await expect(page.getByRole('option')).toHaveCount(1, { timeout: 30_000 });
		await page.getByRole('button', { name: 'More actions' }).click();
		await expect(page.getByRole('menuitem', { name: 'Select all' })).toBeVisible();
		await expect(page.getByRole('menuitem', { name: 'Scan a document' })).toHaveCount(0);
	});
});
