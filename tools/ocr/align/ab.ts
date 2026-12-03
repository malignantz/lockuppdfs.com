/**
 * A/B of the OCR text layer: the layer as on main (layer-main.ts, per-word Tz) against
 * the working tree's (src/lib/engine/ocr/layer.ts), written from the same OCR reading of
 * each survey page in /home/garrett/pdf-survey/out-ocr/layer/pages.json (or synthetic
 * files given). Text read back by MuPDF, PDF.js and pdftotext is scored against the OCR
 * words: word-sequence ratio, glued word pairs, and "same line" (two words OCR put on one
 * line that the reader keeps on one line). Output files go to <outdir>, never the repo.
 *
 *   node --experimental-transform-types --no-warnings --import ./tools/survey/register.mjs tools/ocr/align/ab.ts <outdir> [file.pdf:N ...]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as mupdf from 'mupdf';
import * as PL from '@cantoo/pdf-lib';
import type { PageRef } from '../../../src/lib/core/types';
import type { OcrRead } from '../../../src/lib/engine/ocr/tess';
import { cleanText, writeLayers } from '../../../src/lib/engine/ocr/layer';
import { writeLayers as writeMain } from './layer-main';
import { loadPdfjs } from '../../../tests/engine/helpers';
import { wiredEngine } from '../wired/common';

const out = process.argv[2];
fs.mkdirSync(out, { recursive: true });
let picks: { path: string; page: number }[] = process.argv.slice(3).map((a) => {
	const m = /^(.*?)(?::(\d+))?$/.exec(a)!;
	return { path: m[1], page: m[2] ? Number(m[2]) - 1 : 0 };
});
if (!picks.length) picks = JSON.parse(fs.readFileSync('/home/garrett/pdf-survey/out-ocr/layer/pages.json', 'utf8'));
const only = process.env.ONLY ? new Set(process.env.ONLY.split(',').map(Number)) : null;

let read: OcrRead | null = null;
const eng = wiredEngine((t) => {
	read = t.outcome.ok ? t.outcome.read : null;
}, 2);
const pdfjs = await loadPdfjs();

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function lcs(a: string[], b: string[]): number {
	const prev = new Array(b.length + 1).fill(0);
	for (let i = 1; i <= a.length; i++) {
		let diag = 0;
		for (let j = 1; j <= b.length; j++) {
			const t = prev[j];
			prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : Math.max(prev[j], prev[j - 1]);
			diag = t;
		}
	}
	return prev[b.length];
}
function score(truth: string[][], text: string) {
	const tw = truth.flat().map(norm).filter(Boolean);
	const lines = text.split(/\r?\n/).map((l) => l.split(/\s+/).map(norm).filter(Boolean));
	const xw = lines.flat();
	const ratio = (2 * lcs(tw, xw)) / (tw.length + xw.length || 1);
	const tokens = new Set(xw);
	const pairs = new Set<string>();
	for (const l of lines) for (let i = 0; i + 1 < l.length; i++) pairs.add(`${l[i]} ${l[i + 1]}`);
	let glued = 0;
	let same = 0;
	let total = 0;
	for (const l of truth) {
		const ws = l.map(norm).filter(Boolean);
		for (let i = 0; i + 1 < ws.length; i++) {
			total++;
			if (tokens.has(ws[i] + ws[i + 1]) && !tokens.has(ws[i])) glued++;
			if (pairs.has(`${ws[i]} ${ws[i + 1]}`)) same++;
		}
	}
	return { ratio, glued, same: total ? same / total : 1 };
}

async function texts(bytes: Uint8Array, file: string) {
	const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
	const mu = doc.loadPage(0).toStructuredText('preserve-whitespace').asText();
	const pd = await pdfjs.getDocument({ data: bytes.slice() }).promise;
	const tc = await (await pd.getPage(1)).getTextContent();
	const pj = tc.items.map((it) => ('str' in it ? it.str + (it.hasEOL ? '\n' : '') : '')).join('');
	fs.writeFileSync(file, bytes);
	const pt = execFileSync('pdftotext', [file, '-']).toString();
	return { mu, pj, pt };
}

const rows: string[] = [];
const sums: Record<string, number[]> = {};
for (const [i, p] of picks.entries()) {
	if (only && !only.has(i)) continue;
	const src = await PL.PDFDocument.load(fs.readFileSync(p.path), {
		ignoreEncryption: true,
		updateMetadata: false
	});
	const one = await PL.PDFDocument.create();
	const [pg] = await one.copyPages(src, [p.page]);
	one.addPage(pg);
	const bytes = await one.save();
	const cached = path.join(out, `${i}.read.json`);
	if (fs.existsSync(cached)) read = JSON.parse(fs.readFileSync(cached, 'utf8'));
	else {
		const s = await eng.openPdf(bytes, 'x.pdf');
		const pages: PageRef[] = [{ id: 'p', sourceId: s.id, pageIndex: 0, rotation: 0, stamps: [] }];
		read = null;
		try {
			await eng.exportPlan(
				{
					pages,
					options: {
						filename: 'x.pdf',
						compress: false,
						stripMetadata: false,
						ocr: true
					}
				},
				[s],
				[],
				{}
			);
		} catch (e) {
			console.log(i, 'export failed', (e as Error).message);
		}
		fs.writeFileSync(cached, JSON.stringify(read));
	}
	if (!read) {
		console.log(i, 'no reading');
		continue;
	}
	const r = read as OcrRead;
	const truth = r.lines.map((l) => l.words.map((w) => cleanText(w[0])).filter(Boolean)).filter((l) => l.length);
	const job = [{ pageIndex: 0, userRotation: 0 as const, read: r, dpi: 300 }];
	const a = await writeMain(PL, bytes, job);
	const b = await writeLayers(PL, bytes, job);
	const ta = await texts(a.bytes, path.join(out, `${i}-main.pdf`));
	const tb = await texts(b.bytes, path.join(out, `${i}-new.pdf`));
	const tilt = (r.rotate * 180) / Math.PI;
	const cells: string[] = [];
	for (const k of ['mu', 'pj', 'pt'] as const) {
		const sa = score(truth, ta[k]);
		const sb = score(truth, tb[k]);
		for (const [m, va, vb] of [
			['ratio', sa.ratio, sb.ratio],
			['same', sa.same, sb.same],
			['glued', sa.glued, sb.glued]
		] as const) {
			(sums[`${k}.${m}.main`] ??= []).push(va);
			(sums[`${k}.${m}.new`] ??= []).push(vb);
			cells.push(`${k}.${m} ${typeof va === 'number' && m !== 'glued' ? va.toFixed(2) : va}→${m !== 'glued' ? vb.toFixed(2) : vb}`);
		}
	}
	const line = `${i} ${path.basename(p.path).slice(0, 28)} p${p.page + 1} words ${truth.flat().length} tilt ${tilt.toFixed(2)}° | ${cells.join(' | ')}`;
	console.log(line);
	rows.push(line);
}
const med = (v: number[]) => [...v].sort((x, y) => x - y)[Math.floor(v.length / 2)];
const sum = (v: number[]) => v.reduce((x, y) => x + y, 0);
console.log('\nmedian ratio/same, total glued (main → new):');
for (const k of ['mu', 'pj', 'pt'])
	console.log(
		`${k}: ratio ${med(sums[`${k}.ratio.main`]).toFixed(3)}→${med(sums[`${k}.ratio.new`]).toFixed(3)}  same-line ${med(sums[`${k}.same.main`]).toFixed(3)}→${med(sums[`${k}.same.new`]).toFixed(3)} (min ${Math.min(...sums[`${k}.same.main`]).toFixed(2)}→${Math.min(...sums[`${k}.same.new`]).toFixed(2)})  glued ${sum(sums[`${k}.glued.main`])}→${sum(sums[`${k}.glued.new`])}`
	);
fs.writeFileSync(path.join(out, 'ab.txt'), rows.join('\n'));
process.exit(0);
