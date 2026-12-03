/**
 * Practice files for lining the invisible text up with the printed text: synthetic
 * scans made here (pdf-lib text → MuPDF 300 dpi grey → tools/ocr/lib degrade), plus the
 * same pages born digital. Output to the directory given (never the repo).
 *
 *   node --experimental-transform-types --no-warnings --import ./tools/survey/register.mjs tools/ocr/align/practice.ts <outdir>
 */
import fs from 'node:fs';
import path from 'node:path';
import * as mupdf from 'mupdf';
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { renderGray, encode } from '../lib/truth';
import { degrade, type Degradation } from '../lib/synth';

const out = process.argv[2];
if (!out) throw new Error('usage: practice.ts <outdir>');
fs.mkdirSync(out, { recursive: true });

type Run = {
	t: string;
	font: 'H' | 'HB' | 'T' | 'TI' | 'TB' | 'C';
	size: number;
	x: number;
	y: number;
	right?: boolean;
};

const memo: Run[] = [];
let y = 72;
const line = (t: string, font: Run['font'], size: number, x = 72, gap = 1.35) => {
	memo.push({ t, font, size, x, y });
	y += size * gap;
};
line('NORTHWIND PLUMBING & HEATING', 'HB', 22);
line('1450 Larimer St., Suite 210 · Denver, CO 80202 · (303) 555-0147', 'H', 9, 72, 2.2);
line('Invoice No. 2026-0418', 'TB', 14);
line('Date: November 3, 2026    Due: December 3, 2026', 'T', 11, 72, 2);
line("Bill to: Margaret O'Hara, 88 Juniper Lane, Golden, CO 80401", 'T', 11, 72, 2.2);
line('Thank you for choosing Northwind. Our technician replaced the water heater', 'T', 11);
line('anode rod, flushed the tank, and checked the pressure-relief valve. All work is', 'T', 11);
line("guaranteed for one year; parts carry the manufacturer's warranty.", 'TI', 11, 72, 2.2);
const rows: [string, string, string][] = [
	['Description', 'Qty', 'Amount'],
	['Service call', '1', '$95.00'],
	['Anode rod, magnesium', '1', '$48.50'],
	['Labor (hours)', '2.5', '$312.50'],
	['Valve, T&P 3/4"', '1', '$27.99'],
	['Subtotal', '', '$483.99'],
	['Tax 8.81%', '', '$42.64'],
	['TOTAL DUE', '', '$526.63']
];
for (const [i, r] of rows.entries()) {
	const f: Run['font'] = i === 0 || i === rows.length - 1 ? 'HB' : 'C';
	memo.push({ t: r[0], font: f, size: 10, x: 72, y });
	if (r[1]) memo.push({ t: r[1], font: f, size: 10, x: 380, y, right: true });
	memo.push({ t: r[2], font: f, size: 10, x: 540, y, right: true });
	y += 16;
}
y += 18;
line('Please make checks payable to Northwind Plumbing LLC.', 'T', 11);
line('Questions? Email billing@northwind-example.com or call the office.', 'T', 11, 72, 3);
line('Late payments accrue interest at 1.5% per month (18% APR). See terms on reverse.', 'H', 7);

const book: Run[] = [];
y = 90;
const para = [
	'CHAPTER III',
	'',
	'The Long Road North',
	'',
	'It was nearly dark when the wagon reached the river, and the ferryman',
	'had already pulled his boat up onto the gravel. He looked at the horses,',
	'then at the children asleep in the back, and shook his head slowly. "Not',
	'tonight," he said. "The water\'s too high, and I\'ve no wish to drown for',
	'a dollar." Father argued with him for a while, but in the end we made',
	'camp beneath the cottonwoods and listened to the river all night long.',
	'',
	'In the morning the water had dropped a full foot. The ferryman, who',
	'turned out to be a kinder man than he first seemed, took us across for',
	'half the usual fare and gave my sister an apple from his own pocket.'
];
for (const [i, t] of para.entries()) {
	if (!t) {
		y += 12;
		continue;
	}
	const head = i < 3;
	const size = i === 0 ? 10 : i === 2 ? 18 : 12;
	book.push({
		t,
		font: head ? (i === 0 ? 'H' : 'TB') : 'T',
		size,
		x: head ? 0 : 80,
		y
	});
	y += size * 1.45;
}

async function digital(runs: Run[], centre = false): Promise<Uint8Array> {
	const doc = await PDFDocument.create();
	const fonts = {
		H: await doc.embedFont(StandardFonts.Helvetica),
		HB: await doc.embedFont(StandardFonts.HelveticaBold),
		T: await doc.embedFont(StandardFonts.TimesRoman),
		TI: await doc.embedFont(StandardFonts.TimesRomanItalic),
		TB: await doc.embedFont(StandardFonts.TimesRomanBold),
		C: await doc.embedFont(StandardFonts.Courier)
	};
	const page = doc.addPage([612, 792]);
	for (const r of runs) {
		const f = fonts[r.font];
		const w = f.widthOfTextAtSize(r.t, r.size);
		const x = r.right ? r.x - w : centre && r.x === 0 ? (612 - w) / 2 : r.x;
		page.drawText(r.t, {
			x,
			y: 792 - r.y - r.size,
			size: r.size,
			font: f,
			color: rgb(0, 0, 0)
		});
	}
	return doc.save();
}

async function scan(bytes: Uint8Array, deg: Degradation, seed: number): Promise<Uint8Array> {
	const src = mupdf.Document.openDocument(bytes, 'application/pdf');
	const g = renderGray(mupdf, src, 0, 300);
	const d = degrade(g, deg, 300, seed);
	const img = encode(mupdf, d.img, d.kind, d.q || 75);
	const doc = await PDFDocument.create();
	const page = doc.addPage([612, 792]);
	const pic = d.kind === 'png' ? await doc.embedPng(img) : await doc.embedJpg(img);
	page.drawImage(pic, { x: 0, y: 0, width: 612, height: 792 });
	console.log(deg, seed, JSON.stringify(d.p));
	return doc.save();
}

const memoPdf = await digital(memo);
const bookPdf = await digital(book, true);
fs.writeFileSync(path.join(out, 'memo-digital.pdf'), memoPdf);
fs.writeFileSync(path.join(out, 'book-digital.pdf'), bookPdf);
fs.writeFileSync(path.join(out, 'memo-scan.pdf'), await scan(memoPdf, 'scan', 11));
fs.writeFileSync(path.join(out, 'memo-phone.pdf'), await scan(memoPdf, 'phone', 5));
fs.writeFileSync(path.join(out, 'book-scan.pdf'), await scan(bookPdf, 'scan', 23));
// More invoice scans, each with its own skew, blur and noise (SEEDS=1,2,…).
for (const seed of (process.env.SEEDS ?? '').split(',').filter(Boolean).map(Number)) fs.writeFileSync(path.join(out, `memo-scan-s${seed}.pdf`), await scan(memoPdf, 'scan', seed));
