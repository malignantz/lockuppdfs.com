/**
 * Zip import: turns a dropped, picked or pasted .zip into the files inside it, so
 * intake can open each one exactly like a dropped file. Loaded on demand (the
 * entry bundle never sees fflate's reader). Nothing is written anywhere: names
 * are display text only.
 *
 * Order of work: read the central directory (names, sizes, flags, ZIP64 fields)
 * without inflating anything, apply the limits to those declared numbers, then
 * unpack the PDFs and pictures a few at a time. Each entry is located through its
 * own local header (whose name and extra field lengths may differ from the
 * directory's), so duplicate names, odd name encodings and bytes prepended to the
 * zip cannot mix entries up. Store and deflate (fflate; big entries in a worker)
 * and Deflate64 (`inflate64.ts`) are unpacked; every entry's length and CRC-32 are
 * checked against the directory. An entry that cannot be read is skipped with a
 * reason naming it; the rest are still added. A zip whose directory cannot be read
 * throws a ZipError and adds nothing.
 *
 * Diagnostics: when anything is skipped or fails, one console.warn lists every
 * entry (method, flags, central and local sizes, extra lengths, result), so a
 * report can be diagnosed from DevTools. Nothing is sent anywhere.
 */

import { inflate, inflateSync } from 'fflate';
import { crc32 } from './zip';
import { inflate64 } from './inflate64';
import { logEvent } from '../ui/diag-log';

export const ZIP_LIMITS = {
	/** Sum of the uncompressed sizes of everything inflated (nested zips included): the engine's own 1 GB file limit. */
	maxTotalBytes: 1024 ** 3,
	/** Files that are not junk, counted over the zip and the zips inside it. */
	maxEntries: 500,
	/** Central directory entries read at all (junk included): a sanity bound. */
	maxDirectoryEntries: 10_000,
	/** Bomb guard: an entry or the whole zip this big or bigger must not compress better than `maxRatio`. */
	ratioFloorEntry: 16 * 1024 ** 2,
	ratioFloorTotal: 64 * 1024 ** 2,
	maxRatio: 200,
	/** How many entries are inflated at once (one worker each). */
	parallel: 4,
	/** Zips inside zips: expanded this many levels, deeper ones are skipped with a note. */
	maxDepth: 1
};
export type ZipLimits = typeof ZIP_LIMITS;

export type ZipErrorKind = 'corrupt' | 'too-big' | 'too-many' | 'bomb' | 'encrypted' | 'empty';

export class ZipError extends Error {
	constructor(
		readonly kind: ZipErrorKind,
		message: string,
		/** A specific sentence for the person (names the file and the reason), when known. */
		readonly detail?: string
	) {
		super(message);
		this.name = 'ZipError';
	}
}

/** An entry that is a PDF or picture but could not be read; `reason` follows its name ("uses bzip2 compression, …"). */
export interface ZipProblem {
	path: string;
	reason: string;
}

export interface ZipExpansion {
	/** PDFs and pictures, in natural path order, ready for intake. */
	files: File[];
	/** Entries that are not PDFs or pictures (nested zips deeper than allowed are in `nested`). */
	unsupported: string[];
	/** Entries stored with a password (ZipCrypto or AES). */
	encrypted: string[];
	/** Zips found deeper than the allowed level. */
	nested: string[];
	/** PDFs and pictures that could not be read, each with its reason. */
	problems: ZipProblem[];
}

export interface DirEntry {
	/** Display path, `/`-separated. */
	name: string;
	method: number;
	flags: number;
	/** Compressed and uncompressed sizes, ZIP64 values resolved. */
	comp: number;
	size: number;
	crc: number;
	/** Where the local header starts in the data, corrected for bytes prepended to the zip. */
	offset: number;
	/** WinZip AES (method 99): password-protected whatever bit 0 says. */
	aes: boolean;
	extraLen: number;
}

const SUPPORTED = /\.(pdf|png|jpe?g|webp|gif|bmp|heic|heif|avif)$/i;
const MIME: Record<string, string> = {
	pdf: 'application/pdf',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	webp: 'image/webp',
	gif: 'image/gif',
	bmp: 'image/bmp',
	heic: 'image/heic',
	heif: 'image/heif',
	avif: 'image/avif'
};
const JUNK_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

const METHOD_NAMES: Record<number, string> = {
	0: 'store',
	1: 'Shrink',
	2: 'Reduce',
	3: 'Reduce',
	4: 'Reduce',
	5: 'Reduce',
	6: 'Implode',
	8: 'deflate',
	9: 'Deflate64',
	12: 'bzip2',
	14: 'LZMA',
	93: 'Zstandard',
	95: 'XZ',
	96: 'WinZip JPEG',
	97: 'WavPack',
	98: 'PPMd',
	99: 'AES'
};
/** Methods this reader unpacks. */
const READABLE = new Set([0, 8, 9]);

/** Why an entry with this method is skipped (follows the file name). */
export function methodReason(method: number): string {
	const n = METHOD_NAMES[method];
	return n ? `uses ${n} compression, which can’t be read here yet` : `uses an unusual compression method (${method}) that can’t be read here`;
}

const REASON = {
	noHeader: 'is not where the zip’s table of contents says it is, so the zip may be damaged',
	cutOff: 'is cut off, so the zip may not have finished downloading',
	badData: 'has damaged compressed data, so the zip may be damaged',
	checksum: 'didn’t match its checksum, so the zip may be cut short or damaged'
};

/** True for the "PK" local header or the end-of-directory record of an empty zip. */
export function hasZipSignature(head: Uint8Array): boolean {
	return head[0] === 0x50 && head[1] === 0x4b && ((head[2] === 3 && head[3] === 4) || (head[2] === 5 && head[3] === 6));
}

/** True for macOS and Windows litter and hidden files; directories are handled by the caller. */
export function isJunkPath(path: string): boolean {
	for (const seg of path.split('/')) {
		if (!seg) continue;
		if (seg === '__MACOSX' || seg.startsWith('.') || JUNK_NAMES.has(seg.toLowerCase())) return true;
	}
	return false;
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** Natural order by full path, folder by folder: page2 before page10, a/ before b/. */
export function compareNatural(a: string, b: string): number {
	const x = a.split('/');
	const y = b.split('/');
	const n = Math.min(x.length, y.length);
	for (let i = 0; i < n; i++) {
		const c = collator.compare(x[i], y[i]);
		if (c !== 0) return c;
	}
	if (x.length !== y.length) return x.length - y.length;
	return a < b ? -1 : a > b ? 1 : 0;
}

/** The upper half of IBM code page 437, the zip format's default name encoding. */
const CP437_HIGH =
	'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

const utf8 = new TextDecoder('utf-8');
const utf8Strict = new TextDecoder('utf-8', { fatal: true });

/**
 * Entry names: UTF-8 when flagged (bit 11) or when an Info-ZIP Unicode path field
 * vouches for it; otherwise UTF-8 if the bytes are valid UTF-8 (Linux, macOS and
 * old Java tools write it unflagged), else CP437 (Windows Explorer and the spec's
 * default). Backslashes (Windows tools) become folder separators.
 */
export function decodeName(raw: Uint8Array, flags: number, unicodePath?: string): string {
	let s: string;
	if (flags & 0x800) s = utf8.decode(raw);
	else if (unicodePath !== undefined) s = unicodePath;
	else if (raw.every((b) => b < 0x80)) s = String.fromCharCode(...raw);
	else {
		try {
			s = utf8Strict.decode(raw);
		} catch {
			s = '';
			for (const b of raw) s += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
		}
	}
	return s.replace(/\\/g, '/');
}

const u64 = (dv: DataView, at: number): number => {
	const hi = dv.getUint32(at + 4, true);
	// Past 2^53 cannot be a real file here; Infinity trips every limit.
	return hi > 0x1fffff ? Infinity : hi * 2 ** 32 + dv.getUint32(at, true);
};

/** Reads the central directory. Throws corrupt when it cannot be found or does not add up. */
export function readDirectory(data: Uint8Array, limits: ZipLimits = ZIP_LIMITS): DirEntry[] {
	const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const bad = (why: string) => new ZipError('corrupt', `The zip is damaged (${why}).`);
	if (data.length < 22) throw bad('too short');
	let eocd = -1;
	for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) {
		if (dv.getUint32(i, true) === 0x06054b50 && i + 22 + dv.getUint16(i + 20, true) <= data.length) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw bad('no end-of-directory record');
	let count = dv.getUint16(eocd + 10, true);
	let dirSize = dv.getUint32(eocd + 12, true);
	let dirAt = dv.getUint32(eocd + 16, true);
	let dirEnd = eocd;
	// ZIP64 end-of-directory: a locator right before the classic record points at it.
	if (eocd >= 20 && dv.getUint32(eocd - 20, true) === 0x07064b50) {
		const at = u64(dv, eocd - 20 + 8);
		// Bytes prepended to the zip shift the record; it normally sits just before the locator.
		const candidates = [at, eocd - 20 - 56];
		const rec = candidates.find((c) => Number.isFinite(c) && c >= 0 && c + 56 <= eocd - 20 && dv.getUint32(c, true) === 0x06064b50);
		if (rec === undefined) throw bad('ZIP64 record missing');
		count = u64(dv, rec + 32);
		dirSize = u64(dv, rec + 40);
		dirAt = u64(dv, rec + 48);
		dirEnd = rec;
	}
	if (!Number.isFinite(count) || count > limits.maxDirectoryEntries) throw new ZipError('too-many', 'The zip holds too many files.');
	if (!Number.isFinite(dirAt + dirSize)) throw bad('directory offset out of range');
	// Bytes in front of the zip (a self-extractor stub) push everything along.
	const shift = dirEnd - (dirAt + dirSize);
	if (shift < 0) throw bad('directory runs past its end');
	let p = dirAt + shift;
	const out: DirEntry[] = [];
	for (let i = 0; i < count; i++) {
		if (p + 46 > data.length || dv.getUint32(p, true) !== 0x02014b50) throw bad(`entry ${i + 1} of ${count} missing`);
		const flags = dv.getUint16(p + 8, true);
		let method = dv.getUint16(p + 10, true);
		const crc = dv.getUint32(p + 16, true);
		let comp = dv.getUint32(p + 20, true);
		let size = dv.getUint32(p + 24, true);
		const nl = dv.getUint16(p + 28, true);
		const el = dv.getUint16(p + 30, true);
		const cl = dv.getUint16(p + 32, true);
		let offset = dv.getUint32(p + 42, true);
		if (p + 46 + nl + el + cl > data.length) throw bad(`entry ${i + 1} runs past the end`);
		const raw = data.subarray(p + 46, p + 46 + nl);
		let unicodePath: string | undefined;
		let aes = false;
		for (let x = p + 46 + nl, end = x + el; x + 4 <= end; ) {
			const id = dv.getUint16(x, true);
			const len = dv.getUint16(x + 2, true);
			const body = x + 4;
			if (body + len > end) break;
			if (id === 0x0001) {
				// ZIP64: only the fields that are saturated in the record, in this order.
				let q = body;
				const take = () => {
					if (q + 8 > body + len) throw bad(`entry ${i + 1} has a short ZIP64 field`);
					const v = u64(dv, q);
					q += 8;
					return v;
				};
				if (size === 0xffffffff) size = take();
				if (comp === 0xffffffff) comp = take();
				if (offset === 0xffffffff) offset = take();
			} else if (id === 0x7075 && len >= 5 && data[body] === 1) {
				// Info-ZIP Unicode path: trusted only while it matches the name it annotates.
				if (dv.getUint32(body + 1, true) === crc32(raw)) unicodePath = utf8.decode(data.subarray(body + 5, body + len));
			} else if (id === 0x9901 && len >= 7) {
				aes = true;
				method = dv.getUint16(body + 5, true);
			}
			x = body + len;
		}
		if (method === 99) aes = true;
		out.push({ name: decodeName(raw, flags, unicodePath), method, flags, comp, size, crc, offset: offset + shift, aes, extraLen: el });
		p += 46 + nl + el + cl;
	}
	return out;
}

/** Shared by a zip and the zips inside it. */
interface Budget {
	entries: number;
	bytes: number;
	compBytes: number;
}

interface DiagRow {
	path: string;
	method: number;
	flags: number;
	central: string;
	local: string;
	extra: string;
	offset: number;
	result: string;
}

export async function expandZip(
	file: File,
	opts: { limits?: ZipLimits; onProgress?: (done: number, total: number) => void } = {}
): Promise<ZipExpansion> {
	const limits = opts.limits ?? ZIP_LIMITS;
	const data = new Uint8Array(await file.arrayBuffer());
	const budget: Budget = { entries: 0, bytes: 0, compBytes: 0 };
	const found: { path: string; bytes: Uint8Array }[] = [];
	const res: ZipExpansion = { files: [], unsupported: [], encrypted: [], nested: [], problems: [] };
	const diag: DiagRow[] = [];
	let done = 0;
	let planned = 0;
	try {
		await walk(data, '', 0, limits, budget, found, res, diag, (n) => {
			done += n;
			opts.onProgress?.(done, planned);
		}, (n) => (planned += n));
	} catch (e) {
		logDiagnostics(file, data, diag, e);
		throw e;
	}

	found.sort((a, b) => compareNatural(a.path, b.path));
	const baseCount = new Map<string, number>();
	for (const f of found) {
		const b = f.path.split('/').pop()!;
		baseCount.set(b, (baseCount.get(b) ?? 0) + 1);
	}
	const used = new Map<string, number>();
	for (const f of found) {
		const base = f.path.split('/').pop()!;
		// Two files with one name: keep the folder in the name so they can be told apart,
		// and number a second entry with the very same path.
		let name = baseCount.get(base)! > 1 ? f.path : base;
		const n = (used.get(name) ?? 0) + 1;
		used.set(name, n);
		if (n > 1) name = name.replace(/(\.[^./]*)?$/, (ext) => ` (${n})${ext}`);
		const ext = base.split('.').pop()!.toLowerCase();
		res.files.push(new File([f.bytes as BlobPart], name, { type: MIME[ext] ?? '' }));
	}
	res.unsupported.sort(compareNatural);
	res.encrypted.sort(compareNatural);
	res.problems.sort((a, b) => compareNatural(a.path, b.path));

	// Every entry goes to the in-memory log; DevTools hears about it only when something was skipped.
	if (res.problems.length || res.encrypted.length) logDiagnostics(file, data, diag);
	else logEvent('zip', diagText(file, data, diag));

	if (res.files.length === 0 && res.encrypted.length > 0 && res.unsupported.length === 0 && res.problems.length === 0) {
		throw new ZipError('encrypted', 'This zip is password-protected.');
	}
	// Nothing usable and every PDF or picture was damaged: say which and why, as a failed zip.
	if (res.files.length === 0 && res.problems.length > 0 && res.problems.every((p) => !p.reason.startsWith('uses '))) {
		const p = res.problems[0];
		const more = res.problems.length > 1 ? ` ${res.problems.length - 1} more had the same trouble.` : '';
		throw new ZipError('corrupt', 'The zip is damaged.', `${p.path.split('/').pop()} ${p.reason}.${more}`);
	}
	return res;
}

function logDiagnostics(file: File, data: Uint8Array, diag: DiagRow[], error?: unknown) {
	// console.warn also reaches the in-memory log (diag-log wraps it).
	console.warn(diagText(file, data, diag, error));
}

function diagText(file: File, data: Uint8Array, diag: DiagRow[], error?: unknown): string {
	const head = `[zip import] ${file.name || 'zip'}: ${data.length} bytes${error ? `, failed: ${error instanceof Error ? error.message : String(error)}` : ''}`;
	const rows = diag.map(
		(d) =>
			`  ${d.path} | method ${d.method} (${METHOD_NAMES[d.method] ?? '?'}) | flags 0x${d.flags.toString(16).padStart(4, '0')} | central comp/size ${d.central} | local ${d.local} | extra c/l ${d.extra} | at ${d.offset} | ${d.result}`
	);
	return [head, ...rows].join('\n');
}

async function walk(
	data: Uint8Array,
	prefix: string,
	depth: number,
	limits: ZipLimits,
	budget: Budget,
	found: { path: string; bytes: Uint8Array }[],
	res: ZipExpansion,
	diag: DiagRow[],
	progress: (n: number) => void,
	plan: (n: number) => void
): Promise<void> {
	const dir = readDirectory(data, limits);
	const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const row = (e: DirEntry, result: string): DiagRow => {
		const lh = e.offset;
		const ok = lh >= 0 && lh + 30 <= data.length && dv.getUint32(lh, true) === 0x04034b50;
		const r: DiagRow = {
			path: prefix + e.name,
			method: e.method,
			flags: e.flags,
			central: `${e.comp}/${e.size}`,
			local: ok ? `${dv.getUint32(lh + 18, true)}/${dv.getUint32(lh + 22, true)}` : 'no header',
			extra: `${e.extraLen}/${ok ? dv.getUint16(lh + 28, true) : '-'}`,
			offset: e.offset,
			result
		};
		diag.push(r);
		return r;
	};
	const wanted: { e: DirEntry; r: DiagRow }[] = [];
	for (const e of dir) {
		if (e.name.endsWith('/')) continue;
		const path = prefix + e.name;
		if (isJunkPath(e.name)) continue;
		budget.entries++;
		if (budget.entries > limits.maxEntries) {
			throw new ZipError('too-many', `The zip holds more than ${limits.maxEntries} files.`);
		}
		const isZip = /\.zip$/i.test(e.name);
		if (!SUPPORTED.test(e.name) && !isZip) {
			res.unsupported.push(path);
			row(e, 'skipped: not a PDF or picture');
			continue;
		}
		if (e.flags & 1 || e.aes) {
			res.encrypted.push(path);
			row(e, `skipped: password-protected (${e.aes ? 'AES' : 'ZipCrypto'})`);
			continue;
		}
		if (isZip && depth >= limits.maxDepth) {
			res.nested.push(path);
			row(e, 'skipped: zip too deep');
			continue;
		}
		if (!READABLE.has(e.method)) {
			res.problems.push({ path, reason: methodReason(e.method) });
			row(e, `skipped: ${METHOD_NAMES[e.method] ?? 'unknown'} compression`);
			continue;
		}
		if (!Number.isFinite(e.size) || !Number.isFinite(e.comp)) throw new ZipError('too-big', 'The zip is too large to open here.');
		if (e.size >= limits.ratioFloorEntry && e.size / Math.max(1, e.comp) > limits.maxRatio) {
			throw new ZipError('bomb', 'The zip expands far more than a real set of PDFs and pictures would.');
		}
		budget.bytes += e.size;
		budget.compBytes += e.comp;
		if (budget.bytes > limits.maxTotalBytes) {
			throw new ZipError('too-big', 'The files in the zip add up to more than this device can open at once.');
		}
		wanted.push({ e, r: row(e, 'waiting') });
	}
	if (budget.bytes >= limits.ratioFloorTotal && budget.bytes / Math.max(1, budget.compBytes) > limits.maxRatio) {
		throw new ZipError('bomb', 'The zip expands far more than a real set of PDFs and pictures would.');
	}
	plan(wanted.length);

	for (let i = 0; i < wanted.length; i += limits.parallel) {
		const group = wanted.slice(i, i + limits.parallel);
		const outs = await Promise.all(group.map(({ e }) => extract(data, dv, e)));
		for (let k = 0; k < group.length; k++) {
			const { e, r } = group[k];
			const out = outs[k];
			const path = prefix + e.name;
			if ('reason' in out) {
				res.problems.push({ path, reason: out.reason });
				r.result = `failed: ${out.why}`;
				continue;
			}
			r.result = 'ok';
			if (/\.zip$/i.test(e.name)) {
				await walk(out.bytes, path + '/', depth + 1, limits, budget, found, res, diag, progress, plan);
			} else {
				found.push({ path, bytes: out.bytes });
			}
		}
		progress(group.length);
	}
}

type Extracted = { bytes: Uint8Array } | { reason: string; why: string };

/** Unpacks one entry through its own local header, then checks its length and CRC-32. */
async function extract(data: Uint8Array, dv: DataView, e: DirEntry): Promise<Extracted> {
	const lh = e.offset;
	if (lh < 0 || lh + 30 > data.length || dv.getUint32(lh, true) !== 0x04034b50) return { reason: REASON.noHeader, why: 'no local header' };
	// The local header's own name and extra lengths: they often differ from the directory's.
	const start = lh + 30 + dv.getUint16(lh + 26, true) + dv.getUint16(lh + 28, true);
	if (start + e.comp > data.length) return { reason: REASON.cutOff, why: `data ends ${start + e.comp - data.length} bytes early` };
	const src = data.subarray(start, start + e.comp);
	let bytes: Uint8Array;
	try {
		if (e.method === 0) bytes = src.slice();
		else if (e.method === 9) bytes = inflate64(src, e.size);
		else bytes = await inflateDeflate(src, e.size);
	} catch (err) {
		return { reason: REASON.badData, why: `${METHOD_NAMES[e.method]}: ${err instanceof Error ? err.message : String(err)}` };
	}
	if (bytes.length !== e.size) return { reason: REASON.checksum, why: `unpacked ${bytes.length} bytes, directory says ${e.size}` };
	const c = crc32(bytes);
	if (c !== e.crc) return { reason: REASON.checksum, why: `CRC ${c.toString(16)}, directory says ${e.crc.toString(16)}` };
	return { bytes };
}

/**
 * Raw deflate into at most `size` bytes: small or barely-compressed entries inline,
 * big ones in a worker. A worker that cannot start or dies (memory pressure on a
 * phone, a blocked blob: worker) is not the zip's fault: that entry is retried
 * inline before it is called unreadable, and the fallback is logged.
 */
async function inflateDeflate(src: Uint8Array, size: number, worker = inflateInWorker): Promise<Uint8Array> {
	if (size < 524288 || src.length > 0.8 * size) return inflateSync(src, { out: new Uint8Array(size) });
	try {
		return await worker(src, size);
	} catch (err) {
		console.warn(`[zip import] worker inflate failed (${err instanceof Error ? err.message : String(err)}); retrying inline`);
		return inflateSync(src, { out: new Uint8Array(size) });
	}
}

function inflateInWorker(src: Uint8Array, size: number): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		try {
			inflate(src, { size }, (err, out) => (err ? reject(err) : resolve(out)));
		} catch (err) {
			reject(err);
		}
	});
}

/** For tests: the deflate path with a stand-in worker. */
export const _inflateDeflateForTest = inflateDeflate;

function listNames(names: string[]): string {
	const shown = names.slice(0, 3).map((n) => n.split('/').pop()!);
	return names.length > 3 ? `${shown.join(', ')} and ${names.length - 3} more` : shown.join(', ');
}

/** One calm line for a finished zip: what was added and what was left out. `added` is how many files opened. */
export function zipSummary(zipName: string, x: ZipExpansion, added: number): string {
	const parts: string[] = [];
	if (added > 0) parts.push(`Added ${added === 1 ? '1 file' : `${added} files`} from ${zipName}.`);
	else parts.push(`Nothing was added from ${zipName}.`);
	if (x.unsupported.length) {
		const n = x.unsupported.length;
		parts.push(`Skipped ${n} that ${n === 1 ? 'isn’t a PDF or picture' : 'aren’t PDFs or pictures'}: ${listNames(x.unsupported)}.`);
	}
	if (x.encrypted.length) {
		parts.push(`Skipped ${x.encrypted.length} that ${x.encrypted.length === 1 ? 'is' : 'are'} password-protected: ${listNames(x.encrypted)}.`);
	}
	if (x.nested.length) {
		parts.push(`Skipped ${x.nested.length} zip${x.nested.length === 1 ? '' : 's'} inside zips inside this one: ${listNames(x.nested)}.`);
	}
	for (const p of x.problems.slice(0, 3)) parts.push(`Skipped ${p.path.split('/').pop()}: it ${p.reason}.`);
	if (x.problems.length > 3) parts.push(`Skipped ${x.problems.length - 3} more that couldn’t be read.`);
	return parts.join(' ');
}

export { looksLikeZipName } from './logic';

export function hasSkips(x: ZipExpansion): boolean {
	return x.unsupported.length + x.encrypted.length + x.nested.length + x.problems.length > 0;
}

/** Plain-language message for a failed zip. Always says nothing was added. */
export function zipErrorMessage(zipName: string, e: unknown): string {
	const k = e instanceof ZipError ? e.kind : 'corrupt';
	switch (k) {
		case 'encrypted':
			return `This zip is password-protected (${zipName}). Unzip it with its password, then add the files. Nothing was added.`;
		case 'too-big':
			return `Could not open ${zipName}. The files in it are too large to open at once on this device. Nothing was added; try a smaller zip.`;
		case 'too-many':
			return `Could not open ${zipName}. It holds too many files (the limit is ${ZIP_LIMITS.maxEntries}). Nothing was added; split it into smaller zips.`;
		case 'bomb':
			return `Could not open ${zipName}. It expands to far more than a normal set of PDFs and pictures, so it was not unpacked. Nothing was added.`;
		case 'empty':
			return `${zipName} has no PDFs or pictures in it. Nothing was added.`;
		default:
			if (e instanceof ZipError && e.detail) return `Could not open ${zipName}. ${e.detail} Nothing was added.`;
			return `Could not open ${zipName}. It looks damaged or is not a zip file. Nothing was added.`;
	}
}
