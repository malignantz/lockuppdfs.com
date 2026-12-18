/**
 * Zip compatibility: zips from real producers (tests/corpus/zips/files, made by
 * tests/corpus/zips/generate-zips.py and generate-zips-node.mjs) and hand-built
 * layouts that streaming writers, .NET, self-extractors and Windows produce.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync, strToU8 } from 'fflate';
import { crc32 } from '../../src/lib/workspace/zip';
import { inflate64 } from '../../src/lib/workspace/inflate64';
import { _inflateDeflateForTest, decodeName, expandZip, readDirectory, zipErrorMessage, zipSummary, ZIP_LIMITS } from '../../src/lib/workspace/zip-import';

const dir = (p: string) => fileURLToPath(new URL(`../corpus/zips/files/${p}`, import.meta.url));
const corpusPdf = (p: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`../corpus/files/${p}`, import.meta.url))));

afterEach(() => vi.restoreAllMocks());

describe('zips from real producers', () => {
	const cases: Record<string, { files: string[]; expect: string; producer: string }> = JSON.parse(readFileSync(dir('cases.json'), 'utf8'));
	for (const [name, c] of Object.entries(cases)) {
		it(`${name} (${c.producer})`, async () => {
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			const file = new File([readFileSync(dir(`${name}.zip`))], `${name}.zip`);
			if (c.expect === 'encrypted') {
				await expect(expandZip(file)).rejects.toMatchObject({ kind: 'encrypted' });
				return;
			}
			const x = await expandZip(file);
			if (c.expect === 'ok') {
				expect(x.files.map((f) => f.name).sort()).toEqual([...c.files].sort());
				expect(x.problems).toEqual([]);
				for (const f of x.files) expect(new TextDecoder().decode(new Uint8Array(await f.arrayBuffer()).subarray(0, 5))).toBe('%PDF-');
			} else {
				const method = c.expect.replace('skip:', '');
				expect(x.files).toEqual([]);
				expect(x.problems.map((p) => p.path).sort()).toEqual([...c.files].sort());
				for (const p of x.problems) expect(p.reason.toLowerCase()).toContain(method);
			}
		});
	}

	it('reads both files of a 7-Zip Deflate64 zip where one is stored (the "1 of 2" shape)', async () => {
		const x = await expandZip(new File([readFileSync(dir('7z-deflate64-mixed.zip'))], 'mixed.zip'));
		expect(x.files.map((f) => f.name)).toEqual(['scan.pdf', 'statement.pdf']);
		expect(x.files[1].size).toBeGreaterThan(300_000);
	});
});

// A small zip writer that can lay entries out the ways real producers do.
interface Spec {
	name: string | Uint8Array;
	data: Uint8Array;
	method?: 0 | 8;
	flags?: number;
	/** Data descriptor after the data (sizes zeroed in the local header). */
	dd?: 'sig' | 'nosig' | 'zip64';
	/** ZIP64 extra fields: in the local header, in the directory (with saturated sizes), or both. */
	zip64?: 'local' | 'central' | 'both';
	localExtra?: Uint8Array;
	centralExtra?: Uint8Array;
	/** Lie in the directory. */
	crc?: number;
}

function build(entries: Spec[], opts: { prepend?: number; zip64Eocd?: boolean; comment?: string } = {}): Uint8Array {
	const parts: Uint8Array[] = [];
	let at = 0;
	const push = (b: Uint8Array) => {
		parts.push(b);
		at += b.length;
	};
	if (opts.prepend) push(new Uint8Array(opts.prepend).fill(0x4d));
	const base = at;
	const central: Uint8Array[] = [];
	for (const e of entries) {
		const name = typeof e.name === 'string' ? strToU8(e.name) : e.name;
		const method = e.method ?? 8;
		const comp = method === 8 ? deflateSync(e.data) : e.data;
		const crc = e.crc ?? crc32(e.data);
		const flags = (e.flags ?? 0) | (e.dd ? 8 : 0);
		const z64l = e.zip64 === 'local' || e.zip64 === 'both';
		const z64c = e.zip64 === 'central' || e.zip64 === 'both';
		const lx = [...(z64l ? [z64extra([e.data.length, comp.length])] : []), ...(e.localExtra ? [e.localExtra] : [])];
		const localExtra = concat(lx);
		const offset = at - base;
		const lh = new DataView(new ArrayBuffer(30));
		lh.setUint32(0, 0x04034b50, true);
		lh.setUint16(4, z64l ? 45 : 20, true);
		lh.setUint16(6, flags, true);
		lh.setUint16(8, method, true);
		lh.setUint32(14, e.dd ? 0 : crc, true);
		lh.setUint32(18, z64l ? 0xffffffff : e.dd ? 0 : comp.length, true);
		lh.setUint32(22, z64l ? 0xffffffff : e.dd ? 0 : e.data.length, true);
		lh.setUint16(26, name.length, true);
		lh.setUint16(28, localExtra.length, true);
		push(new Uint8Array(lh.buffer));
		push(name);
		push(localExtra);
		push(comp);
		if (e.dd) {
			const d = new DataView(new ArrayBuffer(e.dd === 'zip64' ? 24 : 16));
			let q = 0;
			if (e.dd !== 'nosig') d.setUint32((q += 4) - 4, 0x08074b50, true);
			d.setUint32(q, crc, true);
			q += 4;
			if (e.dd === 'zip64') {
				d.setBigUint64(q, BigInt(comp.length), true);
				d.setBigUint64(q + 8, BigInt(e.data.length), true);
			} else {
				d.setUint32(q, comp.length, true);
				d.setUint32(q + 4, e.data.length, true);
			}
			push(new Uint8Array(d.buffer).subarray(0, e.dd === 'nosig' ? 12 : e.dd === 'zip64' ? 24 : 16));
		}
		const cx = concat([...(z64c ? [z64extra([e.data.length, comp.length, offset])] : []), ...(e.centralExtra ? [e.centralExtra] : [])]);
		const ch = new DataView(new ArrayBuffer(46));
		ch.setUint32(0, 0x02014b50, true);
		ch.setUint16(4, 0x031e, true);
		ch.setUint16(6, z64c ? 45 : 20, true);
		ch.setUint16(8, flags, true);
		ch.setUint16(10, method, true);
		ch.setUint32(16, crc, true);
		ch.setUint32(20, z64c ? 0xffffffff : comp.length, true);
		ch.setUint32(24, z64c ? 0xffffffff : e.data.length, true);
		ch.setUint16(28, name.length, true);
		ch.setUint16(30, cx.length, true);
		ch.setUint32(42, z64c ? 0xffffffff : offset, true);
		central.push(new Uint8Array(ch.buffer), name, cx);
	}
	const dirAt = at - base;
	const cd = concat(central);
	push(cd);
	if (opts.zip64Eocd) {
		const r = new DataView(new ArrayBuffer(56 + 20));
		r.setUint32(0, 0x06064b50, true);
		r.setBigUint64(4, 44n, true);
		r.setUint16(12, 45, true);
		r.setUint16(14, 45, true);
		r.setBigUint64(24, BigInt(entries.length), true);
		r.setBigUint64(32, BigInt(entries.length), true);
		r.setBigUint64(40, BigInt(cd.length), true);
		r.setBigUint64(48, BigInt(dirAt), true);
		r.setUint32(56, 0x07064b50, true);
		r.setBigUint64(56 + 8, BigInt(at - base), true);
		r.setUint32(56 + 16, 1, true);
		push(new Uint8Array(r.buffer));
	}
	const comment = strToU8(opts.comment ?? '');
	const eo = new DataView(new ArrayBuffer(22));
	eo.setUint32(0, 0x06054b50, true);
	eo.setUint16(8, opts.zip64Eocd ? 0xffff : entries.length, true);
	eo.setUint16(10, opts.zip64Eocd ? 0xffff : entries.length, true);
	eo.setUint32(12, opts.zip64Eocd ? 0xffffffff : cd.length, true);
	eo.setUint32(16, opts.zip64Eocd ? 0xffffffff : dirAt, true);
	eo.setUint16(20, comment.length, true);
	push(new Uint8Array(eo.buffer));
	push(comment);
	return concat(parts);
}

function z64extra(values: number[]): Uint8Array {
	const d = new DataView(new ArrayBuffer(4 + 8 * values.length));
	d.setUint16(0, 1, true);
	d.setUint16(2, 8 * values.length, true);
	values.forEach((v, i) => d.setBigUint64(4 + 8 * i, BigInt(v), true));
	return new Uint8Array(d.buffer);
}

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

const A = corpusPdf('multi.pdf');
const B = corpusPdf('sizes.pdf');
/** About 3 MB that does not compress, and 6 MB that does (worker inflate path). */
const BIG_A = (() => {
	const b = new Uint8Array(3_000_000);
	let s = 1;
	for (let i = 0; i < b.length; i++) b[i] = (s = (s * 1103515245 + 12345) >>> 0) >>> 24;
	b.set(strToU8('%PDF-1.4\n'));
	return b;
})();
const BIG_B = (() => {
	const b = new Uint8Array(6_000_000);
	for (let i = 0; i < b.length; i++) b[i] = (i % 1000) ^ (i >> 12);
	b.set(strToU8('%PDF-1.4\n'));
	return b;
})();

async function open(bytes: Uint8Array, name = 'x.zip') {
	return expandZip(new File([bytes as BlobPart], name));
}
async function same(f: File, want: Uint8Array) {
	const got = new Uint8Array(await f.arrayBuffer());
	expect(got.length).toBe(want.length);
	expect(crc32(got)).toBe(crc32(want));
}

describe('layouts real producers write', () => {
	const shapes: [string, Partial<Spec>, Parameters<typeof build>[1]?][] = [
		['data descriptors with signature (macOS, Java, streaming)', { dd: 'sig' }],
		['data descriptors without signature', { dd: 'nosig' }],
		['stored entries with data descriptors', { method: 0, dd: 'sig' }],
		['64-bit data descriptors', { dd: 'zip64', zip64: 'local' }],
		['ZIP64 fields in the directory on small files (.NET, PHP ZipStream)', { zip64: 'central' }, { zip64Eocd: true }],
		['ZIP64 fields everywhere', { zip64: 'both', dd: 'zip64' }, { zip64Eocd: true }],
		['a local extra field longer than the directory one', { localExtra: new Uint8Array([0x55, 0x54, 9, 0, 3, 1, 2, 3, 4, 5, 6, 7, 8]) }],
		['NTFS and Unix extra fields', { centralExtra: new Uint8Array([0x0a, 0, 4, 0, 0, 0, 0, 0, 0x75, 0x78, 3, 0, 1, 0, 0]) }],
		['bytes prepended without adjusting offsets (self-extractor)', {}, { prepend: 5000 }],
		['ZIP64 and prepended bytes', { zip64: 'central' }, { prepend: 777, zip64Eocd: true }],
		['a comment', {}, { comment: 'Generated by Billing 4.2' }]
	];
	for (const [label, spec, opts] of shapes) {
		it(label, async () => {
			const x = await open(build([{ name: 'invoice.pdf', data: A, ...spec }, { name: 'statement.pdf', data: B, ...spec }], opts));
			expect(x.files.map((f) => f.name)).toEqual(['invoice.pdf', 'statement.pdf']);
			expect(x.problems).toEqual([]);
			await same(x.files[0], A);
			await same(x.files[1], B);
		});
	}
	it('two large PDFs (3 MB stored-like, 6 MB inflated in a worker), with data descriptors', async () => {
		const x = await open(build([{ name: 'a.pdf', data: BIG_A, dd: 'sig' }, { name: 'b.pdf', data: BIG_B, dd: 'sig' }]));
		expect(x.files.map((f) => f.name)).toEqual(['a.pdf', 'b.pdf']);
		await same(x.files[0], BIG_A);
		await same(x.files[1], BIG_B);
	});
	it('two entries with the same name', async () => {
		const x = await open(build([{ name: 'document.pdf', data: A }, { name: 'document.pdf', data: B }]));
		expect(x.files.map((f) => f.name)).toEqual(['document.pdf', 'document (2).pdf']);
		await same(x.files[0], A);
		await same(x.files[1], B);
	});
	it('Windows names: CP437 bytes and backslashes', async () => {
		const name = new Uint8Array([...strToU8('Docs\\Rechnung M'), 0x84, ...strToU8('rz.pdf')]);
		const x = await open(build([{ name, data: A }, { name: 'Docs\\b.pdf', data: B }]));
		expect(x.files.map((f) => f.name)).toEqual(['b.pdf', 'Rechnung März.pdf']);
	});
	it('the Info-ZIP Unicode path field wins over the raw name', () => {
		const raw = strToU8('caf?.pdf');
		const u = strToU8('café.pdf');
		const ex = new Uint8Array(4 + 5 + u.length);
		const d = new DataView(ex.buffer);
		d.setUint16(0, 0x7075, true);
		d.setUint16(2, 5 + u.length, true);
		ex[4] = 1;
		d.setUint32(5, crc32(raw), true);
		ex.set(u, 9);
		expect(readDirectory(build([{ name: raw, data: A, centralExtra: ex }])).map((e) => e.name)).toEqual(['café.pdf']);
	});
	it('decodes names', () => {
		expect(decodeName(new Uint8Array([0x52, 0x82, 0x87, 0x75]), 0)).toBe('Réçu');
		expect(decodeName(strToU8('año – x.pdf'), 0)).toBe('año – x.pdf');
		expect(decodeName(strToU8('a\\b.pdf'), 0x800)).toBe('a/b.pdf');
	});
});

describe('entries that cannot be read', () => {
	it('skips one with a bad checksum by name and keeps the other, with a diagnostic', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const x = await open(build([{ name: 'invoice.pdf', data: A, crc: 1234 }, { name: 'statement.pdf', data: B, dd: 'sig' }]), 'bills.zip');
		expect(x.files.map((f) => f.name)).toEqual(['statement.pdf']);
		expect(x.problems).toEqual([{ path: 'invoice.pdf', reason: 'didn’t match its checksum, so the zip may be cut short or damaged' }]);
		expect(zipSummary('bills.zip', x, 1)).toBe(
			'Added 1 file from bills.zip. Skipped invoice.pdf: it didn’t match its checksum, so the zip may be cut short or damaged.'
		);
		const log = warn.mock.calls.map((c) => String(c[0])).join('\n');
		expect(log).toContain('[zip import] bills.zip');
		expect(log).toMatch(/invoice\.pdf \| method 8 \(deflate\) \| flags 0x0000 \| central comp\/size \d+\/\d+ \| local \d+\/\d+ \| extra c\/l 0\/0 .*failed: CRC/);
		expect(log).toMatch(/statement\.pdf \| method 8 \(deflate\) \| flags 0x0008 .*local 0\/0 .*\| ok/);
	});
	it('names the method it cannot unpack', async () => {
		const z = build([{ name: 'a.pdf', data: A }, { name: 'b.pdf', data: B }]);
		const dv = new DataView(z.buffer);
		for (let i = 0; i + 4 < z.length; i++) if (dv.getUint32(i, true) === 0x02014b50 && z[i + 46] === 0x62) dv.setUint16(i + 10, 98, true);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const x = await open(z, 's.zip');
		expect(x.files.map((f) => f.name)).toEqual(['a.pdf']);
		expect(zipSummary('s.zip', x, 1)).toBe('Added 1 file from s.zip. Skipped b.pdf: it uses PPMd compression, which can’t be read here yet.');
	});
	it('says which file is cut off when the zip ends early', async () => {
		const z = build([{ name: 'a.pdf', data: A, method: 0 }]);
		const dv = new DataView(z.buffer);
		for (let i = 0; i + 4 < z.length; i++) if (dv.getUint32(i, true) === 0x02014b50) dv.setUint32(i + 20, A.length + 100_000, true);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const e = await open(z, 's.zip').catch((err) => err);
		expect(e).toMatchObject({ kind: 'corrupt' });
		expect(zipErrorMessage('s.zip', e)).toBe(
			'Could not open s.zip. a.pdf is cut off, so the zip may not have finished downloading. Nothing was added.'
		);
	});
	it('applies the size caps to the real 64-bit sizes', async () => {
		const z = build([{ name: 'a.pdf', data: A, zip64: 'central' }], { zip64Eocd: true });
		// Rewrite the ZIP64 sizes to 5 GB uncompressed, 3 GB compressed (no bomb, just too big).
		const dv = new DataView(z.buffer);
		for (let i = 0; i + 4 < z.length; i++) {
			if (dv.getUint32(i, true) === 0x02014b50) {
				dv.setBigUint64(i + 46 + 5 + 4, 5n * 1024n ** 3n, true);
				dv.setBigUint64(i + 46 + 5 + 12, 3n * 1024n ** 3n, true);
			}
		}
		await expect(open(z)).rejects.toMatchObject({ kind: 'too-big' });
		await expect(open(build([{ name: 'a.pdf', data: A, zip64: 'both' }]), 'x.zip')).resolves.toBeTruthy();
		const small = { ...ZIP_LIMITS, maxTotalBytes: 100 };
		await expect(expandZip(new File([build([{ name: 'a.pdf', data: A, zip64: 'central' }], { zip64Eocd: true }) as BlobPart], 'x.zip'), { limits: small })).rejects.toMatchObject({
			kind: 'too-big'
		});
	});
});

describe('worker fallback', () => {
	it('retries an entry inline when its worker fails', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const out = await _inflateDeflateForTest(deflateSync(BIG_B), BIG_B.length, () => Promise.reject(new Error('Worker could not start')));
		expect(crc32(out)).toBe(crc32(BIG_B));
		expect(String(warn.mock.calls[0][0])).toContain('worker inflate failed (Worker could not start); retrying inline');
	});
});

describe('Deflate64 decoder', () => {
	it('shares its Huffman and block decoding with deflate (checked in plain mode against fflate)', () => {
		const words = 'invoice statement total due paid account balance date amount tax'.split(' ');
		let s = '';
		let r = 7;
		for (let i = 0; i < 20000; i++) {
			r = (r * 1103515245 + 12345) >>> 0;
			s += words[(r >>> 16) % 10] + ((r >>> 8) % 13 === 0 ? '\n' : ' ');
		}
		const raw = strToU8(s + '\0'.repeat(70_000));
		for (const level of [0, 1, 6, 9] as const) {
			const out = inflate64(deflateSync(raw, { level }), raw.length, true);
			expect(crc32(out)).toBe(crc32(raw));
		}
		// Real Deflate64 (length code 285 = 16 extra bits, distances past 32 KiB) is
		// covered by the 7-Zip fixtures above, checked by CRC.
	});
	it('stops at the declared size instead of growing', () => {
		const raw = strToU8('abcdefghij'.repeat(10));
		expect(() => inflate64(deflateSync(raw), 50, true)).toThrow();
	});
	it('rejects garbage', () => {
		expect(() => inflate64(new Uint8Array([0xff, 0xff, 0xff, 0xff]), 100)).toThrow();
	});
});
