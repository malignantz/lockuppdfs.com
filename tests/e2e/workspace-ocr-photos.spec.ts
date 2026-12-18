/**
 * Photos of documents become searchable PDFs on every device: a picture added to the
 * workspace is a one-page PDF, so "Make scanned pages searchable" reads it on the same
 * terms as a scan (300 ppi floor, gate), is ON by default for photo pages, and is offered
 * on phones with their own limits and time. Corpus: tests/corpus/generate-ocr-photos.mjs
 * (synthetic photographed pages; photo-low.jpg is 150 ppi and is not tried).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { openMore } from './export-helpers';

const corpus = (name: string) => fileURLToPath(new URL(`../corpus/files/${name}`, import.meta.url));
const OPTION = 'Make scanned pages searchable';
const exportButton = (d: Locator) => d.getByRole('button', { name: 'Export', exact: true });

async function pageTexts(bytes: Uint8Array): Promise<string[]> {
	await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
	const lib = await import('pdfjs-dist/legacy/build/pdf.mjs');
	const task = lib.getDocument({ data: new Uint8Array(bytes), verbosity: 0, useWasm: false });
	const doc = await task.promise;
	try {
		const out: string[] = [];
		for (let i = 1; i <= doc.numPages; i++) {
			const tc = await (await doc.getPage(i)).getTextContent();
			out.push(tc.items.map((it) => ('str' in it ? it.str : '')).join(' ').replace(/\s+/g, ' ').trim());
		}
		return out;
	} finally {
		await task.destroy();
	}
}

async function addPhotos(page: Page, files: string[]): Promise<Locator> {
	await page.goto('/');
	await page.locator('input[type=file]').first().setInputFiles(files.map(corpus));
	await expect(page.getByRole('option')).toHaveCount(files.length, { timeout: 30_000 });
	await page.getByRole('button', { name: 'Export', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'Export PDF' });
	await expect(dialog).toBeVisible();
	return dialog;
}

test('photos: the option is on by default, the export has a text layer a search finds, the 150 ppi photo is left alone', async ({ page }, info) => {
	test.setTimeout(240_000);
	const phone = info.project.name === 'phone';
	const dialog = await addPhotos(page, ['photo-doc-1.jpg', 'photo-doc-2.jpg', 'photo-low.jpg']);
	const option = dialog.getByRole('switch', { name: OPTION });
	await expect(option).toBeVisible({ timeout: 30_000 });
	// On without a click, and its section open so nothing switched on is hidden.
	await expect(option).toBeChecked();
	if (phone) await expect(dialog.getByText(/on this phone/)).toBeVisible();
	await openMore(dialog).catch(() => undefined);
	await exportButton(dialog).click();
	const done = page.getByRole('dialog', { name: 'Your file is ready' });
	await expect(done.getByText('Checked: 3 pages, opens cleanly.')).toBeVisible({ timeout: 220_000 });
	await expect(done.getByText('2 pages made searchable.')).toBeVisible();
	const [download] = await Promise.all([page.waitForEvent('download'), done.getByRole('button', { name: 'Download' }).click()]);
	const out = new Uint8Array(readFileSync((await download.path())!));
	const texts = await pageTexts(out);
	for (const w of ['Dear', 'house', 'builder.', 'Smith', 'garden']) {
		expect(texts[0]).toContain(w);
		expect(texts[1]).toContain(w);
	}
	expect(texts[2]).toBe('');
});

test('photos: turned off by the person, the export has no text, and the choice holds while the dialog is open', async ({ page }) => {
	test.setTimeout(120_000);
	const dialog = await addPhotos(page, ['photo-doc-1.jpg']);
	const option = dialog.getByRole('switch', { name: OPTION });
	await expect(option).toBeChecked({ timeout: 30_000 });
	await option.click();
	await expect(option).not.toBeChecked();
	await exportButton(dialog).click();
	const done = page.getByRole('dialog', { name: 'Your file is ready' });
	await expect(done.getByText('Checked: 1 page, opens cleanly.')).toBeVisible({ timeout: 60_000 });
	await expect(done.getByText(/made searchable/)).toHaveCount(0);
});

test('phone: "Export without text" while reading stops it and exports the photos as they are', async ({ page }, info) => {
	test.skip(info.project.name !== 'phone', 'phone only');
	test.setTimeout(120_000);
	const dialog = await addPhotos(page, ['photo-doc-1.jpg', 'photo-doc-2.jpg']);
	await expect(dialog.getByRole('switch', { name: OPTION })).toBeChecked({ timeout: 30_000 });
	await exportButton(dialog).click();
	await page.getByRole('button', { name: 'Export without text' }).click();
	const done = page.getByRole('dialog', { name: 'Your file is ready' });
	await expect(done.getByText('Checked: 2 pages, opens cleanly.')).toBeVisible({ timeout: 90_000 });
	await expect(done.getByText(/made searchable/)).toHaveCount(0);
	const [download] = await Promise.all([page.waitForEvent('download'), done.getByRole('button', { name: 'Download' }).click()]);
	expect(await pageTexts(new Uint8Array(readFileSync((await download.path())!)))).toEqual(['', '']);
});

test('desktop: a photo is read in the background once added, like a scan', async ({ page }, info) => {
	test.skip(info.project.name !== 'desktop-chrome', 'desktop only');
	test.setTimeout(120_000);
	await page.goto('/');
	await page.locator('input[type=file]').first().setInputFiles([corpus('photo-doc-1.jpg')]);
	await expect(page.getByRole('option')).toHaveCount(1, { timeout: 30_000 });
	await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Text in this scan can now be selected.')).toBeVisible({ timeout: 90_000 });
});
