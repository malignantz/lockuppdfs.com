import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import {
	compareNatural,
	expandZip,
	isJunkPath,
	readDirectory,
	zipErrorMessage,
	zipSummary,
	ZIP_LIMITS,
	ZipError
} from '../../src/lib/workspace/zip-import';

const PDF = strToU8('%PDF-1.4\n%%EOF\n');
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

function zipFile(entries: Record<string, Uint8Array>, name = 'scans.zip', level: 0 | 6 = 6): File {
	const input: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
	for (const [k, v] of Object.entries(entries)) input[k] = [v, { level }];
	return new File([zipSync(input) as BlobPart], name, { type: 'application/zip' });
}

async function names(entries: Record<string, Uint8Array>, limits = ZIP_LIMITS) {
	const x = await expandZip(zipFile(entries), { limits });
	return x;
}

describe('natural order', () => {
	it('puts page2 before page10 and keeps folders together', () => {
		const paths = ['b/1.pdf', 'page10.jpg', 'page2.jpg', 'a/page10.pdf', 'a/page2.pdf', 'A2/x.pdf', 'a b.pdf'];
		expect(paths.sort(compareNatural)).toEqual(['a/page2.pdf', 'a/page10.pdf', 'a b.pdf', 'A2/x.pdf', 'b/1.pdf', 'page2.jpg', 'page10.jpg']);
	});
	it('orders the files an expansion returns', async () => {
		const x = await names({ 'p10.jpg': JPG, 'p2.jpg': JPG, 'p1.pdf': PDF });
		expect(x.files.map((f) => f.name)).toEqual(['p1.pdf', 'p2.jpg', 'p10.jpg']);
	});
});

describe('junk', () => {
	it('recognizes system litter and hidden files', () => {
		for (const p of ['__MACOSX/a.pdf', 'a/._a.pdf', '.DS_Store', 'x/Thumbs.db', '.hidden/a.pdf', 'a/.b.jpg']) expect(isJunkPath(p)).toBe(true);
		for (const p of ['a.pdf', 'x/y z.jpg']) expect(isJunkPath(p)).toBe(false);
	});
	it('drops it without a word, and skips unsupported files with a note', async () => {
		const x = await names({
			'__MACOSX/._a.pdf': JPG,
			'.DS_Store': JPG,
			'dir/': new Uint8Array(0),
			'dir/a.pdf': PDF,
			'b.JPG': JPG,
			'notes.docx': PDF,
			'readme.txt': strToU8('hi')
		});
		expect(x.files.map((f) => f.name)).toEqual(['b.JPG', 'a.pdf']);
		expect(x.files[0].type).toBe('image/jpeg');
		expect(x.unsupported).toEqual(['notes.docx', 'readme.txt']);
		expect(zipSummary('scans.zip', x, 2)).toBe(
			'Added 2 files from scans.zip. Skipped 2 that aren’t PDFs or pictures: notes.docx, readme.txt.'
		);
	});
	it('keeps the folder in the name when two files share one', async () => {
		const x = await names({ 'a/1.pdf': PDF, 'b/1.pdf': PDF, 'c.pdf': PDF });
		expect(x.files.map((f) => f.name)).toEqual(['a/1.pdf', 'b/1.pdf', 'c.pdf']);
	});
});

describe('nested zips', () => {
	const inner = (e: Record<string, Uint8Array>) => zipSync(e);
	it('expands one level, in path order', async () => {
		const x = await names({ 'a.pdf': PDF, 'inner.zip': inner({ 'z.jpg': JPG, 'y.pdf': PDF }), 'z.pdf': PDF });
		expect(x.files.map((f) => f.name)).toEqual(['a.pdf', 'y.pdf', 'z.jpg', 'z.pdf']);
		expect(x.nested).toEqual([]);
	});
	it('skips a second level with a note', async () => {
		const deep = inner({ 'd.pdf': PDF });
		const x = await names({ 'a.pdf': PDF, 'inner.zip': inner({ 'y.pdf': PDF, 'deep.zip': deep }) });
		expect(x.files.map((f) => f.name)).toEqual(['a.pdf', 'y.pdf']);
		expect(x.nested).toEqual(['inner.zip/deep.zip']);
		expect(zipSummary('s.zip', x, 2)).toContain('deep.zip');
	});
});

describe('encrypted entries', () => {
	function encrypt(file: File): Promise<File> {
		return file.arrayBuffer().then((b) => {
			const bytes = new Uint8Array(b);
			const dv = new DataView(bytes.buffer);
			// Set general-purpose bit 0 in the central directory entries.
			for (let i = 0; i + 46 < bytes.length; i++) {
				if (dv.getUint32(i, true) === 0x02014b50) dv.setUint16(i + 8, dv.getUint16(i + 8, true) | 1, true);
			}
			return new File([bytes], file.name, { type: file.type });
		});
	}
	it('says the zip is password-protected when every entry is', async () => {
		const f = await encrypt(zipFile({ 'a.pdf': PDF, 'b.jpg': JPG }));
		await expect(expandZip(f)).rejects.toMatchObject({ kind: 'encrypted' });
		expect(zipErrorMessage('s.zip', new ZipError('encrypted', ''))).toContain('This zip is password-protected');
	});
	it('skips only the encrypted ones when others are fine', async () => {
		const raw = new Uint8Array(await zipFile({ 'a.pdf': PDF, 'b.jpg': JPG }).arrayBuffer());
		const dv = new DataView(raw.buffer);
		let n = 0;
		for (let i = 0; i + 46 < raw.length; i++) {
			if (dv.getUint32(i, true) === 0x02014b50 && n++ === 1) dv.setUint16(i + 8, dv.getUint16(i + 8, true) | 1, true);
		}
		const x = await expandZip(new File([raw], 's.zip'));
		expect(x.files.map((f) => f.name)).toEqual(['a.pdf']);
		expect(x.encrypted).toEqual(['b.jpg']);
		expect(zipSummary('s.zip', x, 1)).toContain('password-protected: b.jpg');
	});
});

describe('limits', () => {
	it('refuses too many files before inflating anything', async () => {
		const e: Record<string, Uint8Array> = {};
		for (let i = 0; i < 6; i++) e[`f${i}.pdf`] = PDF;
		await expect(names(e, { ...ZIP_LIMITS, maxEntries: 5 })).rejects.toMatchObject({ kind: 'too-many' });
	});
	it('refuses a total size over the cap, from the directory sizes', async () => {
		await expect(names({ 'a.pdf': new Uint8Array(1000), 'b.pdf': new Uint8Array(1000) }, { ...ZIP_LIMITS, maxTotalBytes: 1500 })).rejects.toMatchObject({
			kind: 'too-big'
		});
	});
	it('refuses a compression-ratio bomb', async () => {
		const big = new Uint8Array(4 * 1024 ** 2); // zeros: ~1000:1
		await expect(names({ 'a.pdf': big }, { ...ZIP_LIMITS, ratioFloorEntry: 1024 ** 2 })).rejects.toMatchObject({ kind: 'bomb' });
	});
	it('counts the zips inside against the same caps', async () => {
		const inner = zipSync({ 'a.pdf': PDF, 'b.pdf': PDF, 'c.pdf': PDF });
		await expect(names({ 'x.pdf': PDF, 'i.zip': inner }, { ...ZIP_LIMITS, maxEntries: 4 })).rejects.toMatchObject({ kind: 'too-many' });
	});
	it('notices a directory that understates an entry', async () => {
		const raw = new Uint8Array(await zipFile({ 'a.pdf': new Uint8Array(5000).map((_, i) => (i * 31) & 255) }).arrayBuffer());
		const dv = new DataView(raw.buffer);
		for (let i = 0; i + 46 < raw.length; i++) if (dv.getUint32(i, true) === 0x02014b50) dv.setUint32(i + 24, 100, true);
		await expect(expandZip(new File([raw], 's.zip'))).rejects.toBeInstanceOf(ZipError);
	});
});

describe('corrupt zips', () => {
	it('rejects text, truncation and a bad directory with one kind of error', async () => {
		const good = new Uint8Array(await zipFile({ 'a.pdf': PDF }).arrayBuffer());
		const cases = [strToU8('not a zip at all, just words, long enough to look at'), good.subarray(0, good.length - 30), new Uint8Array(0)];
		for (const c of cases) {
			await expect(expandZip(new File([c as BlobPart], 'x.zip'))).rejects.toMatchObject({ kind: 'corrupt' });
		}
		const bent = good.slice();
		new DataView(bent.buffer).setUint16(bent.length - 22 + 10, 5, true); // claims 5 entries
		await expect(expandZip(new File([bent], 'x.zip'))).rejects.toMatchObject({ kind: 'corrupt' });
		expect(zipErrorMessage('x.zip', new ZipError('corrupt', ''))).toContain('Nothing was added');
	});
	it('rejects damaged compressed data', async () => {
		const raw = new Uint8Array(await zipFile({ 'a.pdf': new Uint8Array(4000).map((_, i) => (i * 7) & 255) }).arrayBuffer());
		for (let i = 40; i < 120; i++) raw[i] ^= 0xff; // inside the deflate stream
		await expect(expandZip(new File([raw], 'x.zip'))).rejects.toMatchObject({ kind: 'corrupt' });
	});
	it('reads a directory with a comment after it', () => {
		const z = new Uint8Array(zipSync({ 'a.pdf': PDF }));
		const withComment = new Uint8Array(z.length + 5);
		withComment.set(z);
		new DataView(withComment.buffer).setUint16(z.length - 2, 5, true);
		expect(readDirectory(withComment).map((e) => e.name)).toEqual(['a.pdf']);
	});
});
