import { beforeEach, describe, expect, it, vi } from 'vitest';
import { strToU8 } from 'fflate';
import { checkLine, clearLog, describeArg, ENTRY_MAX, logEntries, logEvent, LOG_MAX, logText, quotesDocument } from '../../src/lib/ui/diag-log';
import { expandZip } from '../../src/lib/workspace/zip-import';

beforeEach(() => clearLog());

describe('diagnostic log', () => {
	it('keeps the last 200 events and cuts long ones', () => {
		for (let i = 0; i < LOG_MAX + 50; i++) logEvent('t', `event ${i}`);
		expect(logEntries()).toHaveLength(LOG_MAX);
		expect(logEntries()[0].text).toBe('event 50');
		logEvent('t', 'x'.repeat(ENTRY_MAX + 500));
		expect(logEntries().at(-1)!.text.length).toBe(ENTRY_MAX + 1);
	});
	it('reduces payloads to their size, errors to message and stack head', () => {
		const secret = 'CONFIDENTIAL account 1234';
		expect(describeArg(strToU8(secret))).toBe(`[${secret.length} bytes]`);
		expect(describeArg(strToU8(secret).buffer)).toBe(`[${secret.length} bytes]`);
		expect(describeArg(new File([secret], 'bank.pdf', { type: 'application/pdf' }))).toBe('[file bank.pdf, application/pdf, 25 bytes]');
		expect(describeArg({ bytes: strToU8(secret), note: 'n' })).not.toContain('CONFIDENTIAL');
		expect(describeArg({ text: 'a'.repeat(500) }).length).toBeLessThanOrEqual(300);
		const e = new Error('boom', { cause: new TypeError('inner') });
		expect(describeArg(e)).toMatch(/^Error: boom @ .*\(cause: TypeError: inner/);
	});
	it('never logs check details that can quote blacked-out words', () => {
		expect(checkLine({ name: 'blackout', ok: false, detail: 'Still in the file: “Jane Roe”' })).toBe('blackout=FAILED');
		expect(checkLine({ name: 'redaction', ok: true, detail: 'removed “555-0100”' })).toBe('redaction=ok');
		expect(checkLine({ name: 'pages', ok: true, detail: '3 of 3' })).toBe('pages=ok (3 of 3)');
		expect(quotesDocument([{ name: 'blackout', ok: false }])).toBe(true);
		expect(quotesDocument([{ name: 'pages', ok: false }])).toBe(false);
	});
	it('records zip entries without their contents', async () => {
		const body = strToU8('%PDF-1.4 TOP SECRET MERGER TERMS %%EOF');
		const { zipSync } = await import('fflate');
		const zip = zipSync({ 'terms.pdf': [body, { level: 0 }] });
		await expandZip(new File([zip as BlobPart], 'deal.zip'));
		const text = logText();
		expect(text).toContain('[zip import] deal.zip');
		expect(text).toMatch(/terms\.pdf \| method 0 \(store\) .*\| ok/);
		expect(text).not.toContain('SECRET');
	});
	it('starts with build, site and device lines', () => {
		vi.stubGlobal('navigator', { userAgent: 'TestAgent/1', hardwareConcurrency: 8, onLine: true });
		logEvent('intake', 'a.pdf (application/pdf, 10 bytes): opened, 1 pages');
		const text = logText();
		vi.unstubAllGlobals();
		expect(text).toContain('agent: TestAgent/1');
		expect(text).toContain('cores: 8');
		expect(text).toMatch(/\d\d:\d\d:\d\d\.\d{3} intake: a\.pdf/);
	});
});
