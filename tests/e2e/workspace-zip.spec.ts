/** Zip import: a zip of PDFs and pictures becomes pages, in natural order, and exports. */
import { readFileSync } from 'node:fs';
import { PDFDocument } from '@cantoo/pdf-lib';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { sampleZip, ZIP_ORDER, ZIP_PAGES } from './zip-helpers';

async function sources(page: Page): Promise<string[]> {
	const labels = await page.getByRole('option').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? ''));
	const seen: string[] = [];
	for (const l of labels) {
		const name = /, ([^,]+?\.(?:pdf|png|jpe?g))/i.exec(l)?.[1];
		if (name && seen[seen.length - 1] !== name) seen.push(name);
	}
	return seen;
}

async function exportBytes(page: Page): Promise<Buffer> {
	await page.getByRole('button', { name: 'Export', exact: true }).click();
	const dialog = page.getByRole('dialog');
	await expect(dialog).toBeVisible();
	await dialog.getByRole('button', { name: 'Export', exact: true }).click();
	await expect(dialog.getByRole('button', { name: 'Download' })).toBeVisible({ timeout: 60_000 });
	const [d] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: 'Download' }).click()]);
	return readFileSync((await d.path())!);
}

test('a zip picked on an empty desk: every PDF and picture, natural order, one skip note, exports', async ({ page }) => {
	test.setTimeout(120_000);
	await page.goto('/');
	await page.locator('input[type=file]').first().setInputFiles([{ name: 'scans.zip', mimeType: 'application/zip', buffer: await sampleZip() }]);
	await expect(page.getByRole('option')).toHaveCount(ZIP_PAGES, { timeout: 60_000 });
	expect(await sources(page)).toEqual(ZIP_ORDER);
	await expect(page.getByText('Skipped 1 that isn’t a PDF or picture: notes.txt.')).toBeVisible();
	await expect(page.getByText('Added 4 files from scans.zip.')).toBeVisible();
	const bytes = await exportBytes(page);
	expect((await PDFDocument.load(bytes)).getPageCount()).toBe(ZIP_PAGES);
});

test('a zip dropped on open work is added after what is there', async ({ page }, info) => {
	test.skip(info.project.name === 'phone', 'no file drag on a phone');
	test.setTimeout(120_000);
	await page.goto('/');
	await page.locator('input[type=file]').first().setInputFiles([{ name: 'first.pdf', mimeType: 'application/pdf', buffer: readFileSync(new URL('../corpus/files/multi.pdf', import.meta.url)) }]);
	await expect(page.getByRole('option')).toHaveCount(6, { timeout: 30_000 });
	const zip = [...(await sampleZip())];
	const dt = await page.evaluateHandle((bytes) => {
		const d = new DataTransfer();
		d.items.add(new File([new Uint8Array(bytes)], 'scans.zip', { type: 'application/zip' }));
		return d;
	}, zip);
	await page.dispatchEvent('body', 'dragenter', { dataTransfer: dt });
	await page.dispatchEvent('body', 'drop', { dataTransfer: dt });
	await expect(page.getByRole('option')).toHaveCount(6 + ZIP_PAGES, { timeout: 60_000 });
	expect(await sources(page)).toEqual(['first.pdf', ...ZIP_ORDER]);
});

test('a damaged zip says so once and adds nothing', async ({ page }) => {
	await page.goto('/');
	await page.locator('input[type=file]').first().setInputFiles([{ name: 'broken.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\u0003\u0004 definitely not a real zip file at all') }]);
	await expect(page.getByText('Could not open broken.zip. It looks damaged or is not a zip file. Nothing was added.')).toBeVisible({ timeout: 30_000 });
	await expect(page.getByRole('option')).toHaveCount(0);
});

test('zips from other producers: Deflate64, ZIP64, Windows names; an unreadable method is named', async ({ page }) => {
	test.setTimeout(120_000);
	await page.goto('/');
	const fixture = (n: string) => ({ name: n, mimeType: 'application/zip', buffer: readFileSync(new URL(`../corpus/zips/files/${n}`, import.meta.url)) });
	await page
		.locator('input[type=file]')
		.first()
		.setInputFiles([fixture('7z-deflate64-mixed.zip'), fixture('archiver-zip64.zip'), fixture('win-cp437.zip'), fixture('7z-bzip2.zip')]);
	await expect(page.getByText('Skipped invoice.pdf: it uses bzip2 compression, which can’t be read here yet.')).toBeVisible({ timeout: 60_000 });
	await expect
		.poll(() => sources(page), { timeout: 60_000 })
		.toEqual(['scan.pdf', 'statement.pdf', 'invoice.pdf', 'statement.pdf', 'Rechnung März invoice.pdf', 'Reçu statement.pdf']);
});
