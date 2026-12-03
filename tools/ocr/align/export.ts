/**
 * Runs the app's own export with "Make scanned pages searchable" on each file given
 * (createCoreEngine → exportPlan, Node OCR backend) and writes <name>-ocr.pdf beside it.
 * An optional `file.pdf:N` exports page N (1-based) alone.
 *
 *   node --experimental-transform-types --no-warnings --import ./tools/survey/register.mjs tools/ocr/align/export.ts <file.pdf[:N]>...
 */
import fs from 'node:fs';
import path from 'node:path';
import type { PageRef } from '../../../src/lib/core/types';
import { wiredEngine } from '../wired/common';

const reads: unknown[] = [];
const eng = wiredEngine((t) => {
	reads.push({
		page: t.pageIndex,
		outcome: t.outcome,
		raw: (t as { raw?: unknown }).raw
	});
	console.log(`  page ${t.pageIndex + 1}: ${t.outcome.ok ? 'read' : `declined (${t.outcome.why})`}`);
}, 2);
for (const arg of process.argv.slice(2)) {
	const m = /^(.*?)(?::(\d+))?$/.exec(arg)!;
	const file = m[1];
	const only = m[2] ? Number(m[2]) - 1 : null;
	const src = await eng.openPdf(new Uint8Array(fs.readFileSync(file)), path.basename(file));
	const idx = only === null ? src.pages.map((_, i) => i) : [only];
	const pages: PageRef[] = idx.map((i) => ({
		id: `p${i}`,
		sourceId: src.id,
		pageIndex: i,
		rotation: 0,
		stamps: []
	}));
	console.log(path.basename(file), only === null ? '' : `page ${only + 1}`);
	const res = await eng.exportPlan(
		{
			pages,
			options: {
				filename: 'x.pdf',
				compress: false,
				stripMetadata: false,
				ocr: true
			}
		},
		[src],
		[],
		{}
	);
	const name = file.replace(/\.pdf$/i, '') + (only === null ? '' : `-p${only + 1}`) + '-ocr.pdf';
	fs.writeFileSync(name, res.bytes);
	fs.writeFileSync(name.replace(/\.pdf$/, '.read.json'), JSON.stringify(reads.splice(0)));
	console.log('  →', path.basename(name), JSON.stringify(res.ocr ?? {}).slice(0, 200));
}
process.exit(0);
