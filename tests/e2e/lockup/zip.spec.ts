/** The campaign build opens zips too. */
import { test, expect } from '../fixtures';
import { sampleZip, ZIP_PAGES } from '../zip-helpers';

test('a zip of PDFs and pictures opens and exports', async ({ page }) => {
	test.setTimeout(120_000);
	await page.goto('/');
	await page.locator('input[type=file]').first().setInputFiles([{ name: 'scans.zip', mimeType: 'application/zip', buffer: await sampleZip() }]);
	await expect(page.getByRole('option')).toHaveCount(ZIP_PAGES, { timeout: 60_000 });
	await expect(page.getByText('Skipped 1 that isn’t a PDF or picture: notes.txt.')).toBeVisible();
	await page.getByRole('button', { name: 'Export', exact: true }).click();
	await page.getByRole('dialog', { name: 'Export PDF' }).getByRole('button', { name: 'Export', exact: true }).click();
	const done = page.getByRole('dialog', { name: 'Your file is ready' });
	await expect(done.getByRole('button', { name: 'Download' })).toBeVisible({ timeout: 60_000 });
});
