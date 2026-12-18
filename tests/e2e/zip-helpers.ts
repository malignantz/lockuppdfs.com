/** A zip of 6 + 2 PDF pages and 2 JPGs, plus litter and a text file, made in memory. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { zipSync, strToU8 } from 'fflate';
import { PDFDocument } from '@cantoo/pdf-lib';

const corpus = (name: string) => fileURLToPath(new URL(`../corpus/files/${name}`, import.meta.url));

export const ZIP_PAGES = 10;
/** Natural path order: page2 before page10, folders with their files. */
export const ZIP_ORDER = ['a-multi.pdf', 'b-two.pdf', 'page2.jpg', 'page10.jpg'];

export async function sampleZip(): Promise<Buffer> {
	const two = await PDFDocument.create({ updateMetadata: false });
	two.addPage([612, 792]);
	two.addPage([612, 792]);
	const entries: Record<string, Uint8Array> = {
		'scans/page10.jpg': readFileSync(corpus('photo-exif6.jpg')),
		'scans/page2.jpg': readFileSync(corpus('photo-plain.jpg')),
		'scans/b-two.pdf': await two.save(),
		'a-multi.pdf': readFileSync(corpus('multi.pdf')),
		'notes.txt': strToU8('not a pdf'),
		'__MACOSX/scans/._page2.jpg': strToU8('junk'),
		'.DS_Store': strToU8('junk')
	};
	return Buffer.from(zipSync(entries));
}
