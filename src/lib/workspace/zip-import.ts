/**
 * Zip import: turns a dropped, picked or pasted .zip into the files inside it, so
 * intake can open each one exactly like a dropped file. Loaded on demand (the
 * entry bundle never sees fflate's reader). Nothing is written anywhere: names
 * are display text only.
 *
 * Order of work: read the central directory (names, sizes, flags) without
 * inflating anything, apply the limits to those declared numbers, then inflate
 * the PDFs and pictures a few at a time with fflate's async `unzip` (workers, so
 * the page stays responsive). Any failure throws a ZipError and returns no files:
 * a zip is added whole or not at all.
 */

import { unzip } from 'fflate';
import { crc32 } from './zip';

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
		message: string
	) {
		super(message);
		this.name = 'ZipError';
	}
}

export interface ZipExpansion {
	/** PDFs and pictures, in natural path order, ready for intake. */
	files: File[];
	/** Entries that are not PDFs or pictures (nested zips deeper than allowed are in `nested`). */
	unsupported: string[];
	/** Entries stored with a password. */
	encrypted: string[];
	/** Zips found deeper than the allowed level. */
	nested: string[];
	/** Entries that use a compression method this reader cannot undo. */
	unreadable: string[];
}

interface Entry {
	name: string;
	method: number;
	flags: number;
	comp: number;
	size: number;
	crc: number;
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

/** Reads the central directory. Throws corrupt when it cannot be found or does not add up. */
export function readDirectory(data: Uint8Array, limits: ZipLimits = ZIP_LIMITS): Entry[] {
	const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const bad = () => new ZipError('corrupt', 'The zip is damaged.');
	if (data.length < 22) throw bad();
	let eocd = -1;
	for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) {
		if (dv.getUint32(i, true) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw bad();
	const count = dv.getUint16(eocd + 10, true);
	const dirSize = dv.getUint32(eocd + 12, true);
	const dirAt = dv.getUint32(eocd + 16, true);
	if (count === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff) {
		// ZIP64: more than 65,534 entries or 4 GB. Far past every limit here.
		throw new ZipError('too-many', 'The zip is too large to open here.');
	}
	if (count > limits.maxDirectoryEntries) throw new ZipError('too-many', 'The zip holds too many files.');
	if (dirAt + dirSize > eocd) throw bad();
	const utf8 = new TextDecoder('utf-8');
	const latin1 = new TextDecoder('latin1');
	const out: Entry[] = [];
	let p = dirAt;
	for (let i = 0; i < count; i++) {
		if (p + 46 > data.length || dv.getUint32(p, true) !== 0x02014b50) throw bad();
		const flags = dv.getUint16(p + 8, true);
		const method = dv.getUint16(p + 10, true);
		const crc = dv.getUint32(p + 16, true);
		const comp = dv.getUint32(p + 20, true);
		const size = dv.getUint32(p + 24, true);
		const nl = dv.getUint16(p + 28, true);
		const el = dv.getUint16(p + 30, true);
		const cl = dv.getUint16(p + 32, true);
		if (p + 46 + nl + el + cl > data.length) throw bad();
		// The same decoding fflate uses, so names match its filter.
		const raw = data.subarray(p + 46, p + 46 + nl);
		const name = (flags & 2048 ? utf8 : latin1).decode(raw);
		out.push({ name, method, flags, comp, size, crc });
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

export async function expandZip(
	file: File,
	opts: { limits?: ZipLimits; onProgress?: (done: number, total: number) => void } = {}
): Promise<ZipExpansion> {
	const limits = opts.limits ?? ZIP_LIMITS;
	const data = new Uint8Array(await file.arrayBuffer());
	const budget: Budget = { entries: 0, bytes: 0, compBytes: 0 };
	const found: { path: string; bytes: Uint8Array }[] = [];
	const res: ZipExpansion = { files: [], unsupported: [], encrypted: [], nested: [], unreadable: [] };
	let done = 0;
	let planned = 0;
	await walk(data, '', 0, limits, budget, found, res, (n) => {
		done += n;
		opts.onProgress?.(done, planned);
	}, (n) => (planned += n));

	found.sort((a, b) => compareNatural(a.path, b.path));
	const baseCount = new Map<string, number>();
	for (const f of found) {
		const b = f.path.split('/').pop()!;
		baseCount.set(b, (baseCount.get(b) ?? 0) + 1);
	}
	for (const f of found) {
		const base = f.path.split('/').pop()!;
		// Two files with one name: keep the folder in the name so they can be told apart.
		const name = baseCount.get(base)! > 1 ? f.path : base;
		const ext = base.split('.').pop()!.toLowerCase();
		res.files.push(new File([f.bytes as BlobPart], name, { type: MIME[ext] ?? '' }));
	}
	res.unsupported.sort(compareNatural);
	res.encrypted.sort(compareNatural);

	if (res.files.length === 0 && res.encrypted.length > 0 && res.unsupported.length === 0) {
		throw new ZipError('encrypted', 'This zip is password-protected.');
	}
	return res;
}

async function walk(
	data: Uint8Array,
	prefix: string,
	depth: number,
	limits: ZipLimits,
	budget: Budget,
	found: { path: string; bytes: Uint8Array }[],
	res: ZipExpansion,
	progress: (n: number) => void,
	plan: (n: number) => void
): Promise<void> {
	const dir = readDirectory(data, limits);
	const wanted: Entry[] = [];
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
			continue;
		}
		if (e.flags & 1) {
			res.encrypted.push(path);
			continue;
		}
		if (isZip && depth >= limits.maxDepth) {
			res.nested.push(path);
			continue;
		}
		if (e.method !== 0 && e.method !== 8) {
			res.unreadable.push(path);
			continue;
		}
		if (e.size === 0xffffffff || e.comp === 0xffffffff) throw new ZipError('too-big', 'The zip is too large to open here.');
		if (e.size >= limits.ratioFloorEntry && e.size / Math.max(1, e.comp) > limits.maxRatio) {
			throw new ZipError('bomb', 'The zip expands far more than a real set of PDFs and pictures would.');
		}
		budget.bytes += e.size;
		budget.compBytes += e.comp;
		if (budget.bytes > limits.maxTotalBytes) {
			throw new ZipError('too-big', 'The files in the zip add up to more than this device can open at once.');
		}
		wanted.push({ ...e, name: e.name });
	}
	if (budget.bytes >= limits.ratioFloorTotal && budget.bytes / Math.max(1, budget.compBytes) > limits.maxRatio) {
		throw new ZipError('bomb', 'The zip expands far more than a real set of PDFs and pictures would.');
	}
	plan(wanted.length);

	for (let i = 0; i < wanted.length; i += limits.parallel) {
		const group = wanted.slice(i, i + limits.parallel);
		const names = new Set(group.map((g) => g.name));
		const out = await inflateGroup(data, names);
		for (const g of group) {
			const bytes = out[g.name];
			// fflate cuts output at the declared size and checks no CRC: check both here.
			if (!bytes || bytes.length !== g.size || crc32(bytes) !== g.crc) throw new ZipError('corrupt', 'The zip is damaged.');
			if (/\.zip$/i.test(g.name)) {
				await walk(bytes, prefix + g.name + '/', depth + 1, limits, budget, found, res, progress, plan);
			} else {
				found.push({ path: prefix + g.name, bytes });
			}
		}
		progress(group.length);
	}
}

function inflateGroup(data: Uint8Array, names: Set<string>): Promise<Record<string, Uint8Array>> {
	return new Promise((resolve, reject) => {
		try {
			unzip(data, { filter: (f) => names.has(f.name) }, (err, out) => {
				if (err) reject(new ZipError('corrupt', 'The zip is damaged.'));
				else resolve(out);
			});
		} catch {
			reject(new ZipError('corrupt', 'The zip is damaged.'));
		}
	});
}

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
	if (x.unreadable.length) {
		parts.push(`Skipped ${x.unreadable.length} this zip packs in a way that can’t be read here: ${listNames(x.unreadable)}.`);
	}
	return parts.join(' ');
}

export { looksLikeZipName } from './logic';

export function hasSkips(x: ZipExpansion): boolean {
	return x.unsupported.length + x.encrypted.length + x.nested.length + x.unreadable.length > 0;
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
			return `Could not open ${zipName}. It looks damaged or is not a zip file. Nothing was added.`;
	}
}
