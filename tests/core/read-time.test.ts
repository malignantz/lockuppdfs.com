import { describe, expect, it } from 'vitest';
import { formatPerPage, formatReadTime, readSpeedDetail } from '../../src/lib/core/read-time';
import { plainCheck } from '../../src/lib/workspace/logic';
import type { VerifyCheck } from '../../src/lib/core/types';

describe('reading time wording', () => {
	it('formats seconds under a minute, then minutes and seconds', () => {
		expect(formatReadTime(100)).toBe('under 1 s');
		expect(formatReadTime(499)).toBe('under 1 s');
		expect(formatReadTime(28_400)).toBe('28 s');
		expect(formatReadTime(59_400)).toBe('59 s');
		expect(formatReadTime(59_600)).toBe('1 min');
		expect(formatReadTime(100_000)).toBe('1 min 40 s');
		expect(formatReadTime(120_000)).toBe('2 min');
	});

	it('rounds the per-page average to whole seconds', () => {
		expect(formatPerPage(28_000, 5)).toBe('about 6 s a page');
		expect(formatPerPage(2_000, 5)).toBe('under 1 s a page');
		expect(formatPerPage(400_000, 5)).toBe('about 1 min 20 s a page');
	});

	it('words the detail with the pages read, declined ones included', () => {
		expect(readSpeedDetail(28_000, 5)).toBe('Read 5 pages in 28 s (about 6 s a page).');
		expect(readSpeedDetail(6_000, 1)).toBe('Read 1 page in 6 s.');
		expect(readSpeedDetail(100_000, 10)).toBe('Read 10 pages in 1 min 40 s (about 10 s a page).');
	});

	it('adds the time to the plain summary only when this export read pages', () => {
		const base: VerifyCheck = { name: 'text-layer', ok: true, detail: 'PDF.js reads the 693 words written on 4 pages.' };
		expect(plainCheck(base, 5)).toBe('The searchable text reads back on every page that got it.');
		expect(plainCheck({ ...base, ocrTiming: { ms: 28_000, pages: 5 } }, 5)).toBe('The searchable text reads back on every page that got it. Reading took 28 s.');
		expect(plainCheck({ ...base, ok: false, ocrTiming: { ms: 28_000, pages: 5 } }, 5)).toBe('The searchable text did not read back.');
	});
});
