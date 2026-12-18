/** "Scan a document" on the campaign build: a tool chip on phones, absent on computers. */
import { fileURLToPath } from 'node:url';
import { devices } from '@playwright/test';
import { test, expect } from '../fixtures';

const photo = fileURLToPath(new URL('../../corpus/files/scan-photo-1.jpg', import.meta.url));

test('on a phone the first chip scans a page into new work', async ({ browser, baseURL }) => {
	test.setTimeout(120_000);
	const { defaultBrowserType: _, ...pixel } = devices['Pixel 7'];
	const ctx = await browser.newContext({ ...pixel, baseURL });
	const page = await ctx.newPage();
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));
	await page.goto('/');
	const chips = page.getByRole('list', { name: 'Popular tools' });
	const scan = chips.getByRole('button', { name: 'Scan a document' });
	await expect(scan).toBeVisible();
	await expect(chips.getByRole('listitem').first()).toContainText('Scan a document');
	const [chooser] = await Promise.all([page.waitForEvent('filechooser'), scan.click()]);
	await chooser.setFiles(photo);
	const dialog = page.getByRole('dialog', { name: 'Scan a document' });
	await expect(dialog.getByTestId('scan-corner')).toHaveCount(4, { timeout: 30_000 });
	await dialog.getByRole('button', { name: 'Done' }).click();
	await expect(page.getByRole('option')).toHaveCount(1, { timeout: 60_000 });
	expect(errors).toEqual([]);
	await ctx.close();
});

test('on a computer there is no scan chip', async ({ page }) => {
	await page.goto('/');
	const chips = page.getByRole('list', { name: 'Popular tools' });
	await expect(chips.getByRole('button', { name: 'Combine' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Scan a document' })).toHaveCount(0);
});
