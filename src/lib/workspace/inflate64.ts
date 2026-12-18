/**
 * Deflate64 ("Enhanced Deflate", zip method 9) decoder, also used for nothing else.
 * Written here because no small, browser-safe, AGPL-compatible decoder exists.
 *
 * Deflate64 is deflate (RFC 1951) with three changes: a 64 KiB window, length code
 * 285 meaning 3 + a 16-bit extra (instead of a fixed 258), and distance codes 30 and
 * 31 (bases 32769 and 49153, 14 extra bits). The output size comes from the zip's
 * directory; the caller still checks the length and CRC-32 of what comes back.
 */

const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 3];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 16];
const DBASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
	32769, 49153
];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14];
const CLORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

export class Inflate64Error extends Error {}

interface Huff {
	/** Indexed by the next `bits` input bits (LSB first): symbol << 4 | code length, 0 = no code. */
	table: Int32Array;
	bits: number;
}

function build(lens: ArrayLike<number>, n: number): Huff {
	let max = 0;
	const count = new Uint16Array(16);
	for (let i = 0; i < n; i++) {
		count[lens[i]]++;
		if (lens[i] > max) max = lens[i];
	}
	const bits = Math.max(1, max);
	const table = new Int32Array(1 << bits);
	if (max === 0) return { table, bits }; // no codes (a block of literals only)
	count[0] = 0;
	const next = new Uint32Array(16);
	let code = 0;
	for (let l = 1; l <= 15; l++) {
		code = (code + count[l - 1]) << 1;
		next[l] = code;
		if (count[l] > 1 << l) throw new Inflate64Error('over-subscribed code');
	}
	for (let sym = 0; sym < n; sym++) {
		const l = lens[sym];
		if (!l) continue;
		const c = next[l]++;
		if (c >= 1 << l) throw new Inflate64Error('over-subscribed code');
		let rev = 0;
		for (let i = 0; i < l; i++) rev |= ((c >> i) & 1) << (l - 1 - i);
		for (let i = rev; i < table.length; i += 1 << l) table[i] = (sym << 4) | l;
	}
	return { table, bits };
}

let fixedLit: Huff | null = null;
let fixedDist: Huff | null = null;
function fixed(): [Huff, Huff] {
	if (!fixedLit || !fixedDist) {
		const l = new Uint8Array(288);
		l.fill(8, 0, 144);
		l.fill(9, 144, 256);
		l.fill(7, 256, 280);
		l.fill(8, 280, 288);
		fixedLit = build(l, 288);
		fixedDist = build(new Uint8Array(32).fill(5), 32);
	}
	return [fixedLit, fixedDist];
}

/**
 * Decodes a raw Deflate64 stream into at most `size` bytes (fewer if the stream ends
 * early). `plain` decodes ordinary deflate instead (for tests against fflate).
 */
export function inflate64(src: Uint8Array, size: number, plain = false): Uint8Array {
	const lbase28 = plain ? 258 : 3;
	const lext28 = plain ? 0 : 16;
	const ndistMax = plain ? 30 : 32;
	const out = new Uint8Array(size);
	const end = src.length;
	let op = 0;
	let pos = 0; // may run past `end` by a few zero bytes while peeking
	let buf = 0;
	let cnt = 0;

	const fill = (n: number) => {
		while (cnt < n) {
			if (pos > end + 4) throw new Inflate64Error('compressed data ends early');
			buf |= (pos < end ? src[pos] : 0) << cnt;
			pos++;
			cnt += 8;
		}
	};
	const bits = (n: number): number => {
		if (n === 0) return 0;
		fill(n);
		const v = buf & ((1 << n) - 1);
		buf >>>= n;
		cnt -= n;
		return v;
	};
	const decode = (h: Huff): number => {
		fill(h.bits);
		const e = h.table[buf & ((1 << h.bits) - 1)];
		const l = e & 15;
		if (!l) throw new Inflate64Error('invalid code');
		buf >>>= l;
		cnt -= l;
		return e >> 4;
	};

	let last = 0;
	do {
		last = bits(1);
		const type = bits(2);
		if (type === 0) {
			// Stored block: back up whole bytes still in the bit buffer, then align.
			buf >>>= cnt & 7;
			cnt -= cnt & 7;
			pos -= cnt >> 3;
			buf = 0;
			cnt = 0;
			if (pos + 4 > end) throw new Inflate64Error('compressed data ends early');
			const len = src[pos] | (src[pos + 1] << 8);
			const nlen = src[pos + 2] | (src[pos + 3] << 8);
			if ((len ^ 0xffff) !== nlen) throw new Inflate64Error('bad stored block');
			pos += 4;
			if (pos + len > end) throw new Inflate64Error('compressed data ends early');
			if (op + len > size) throw new Inflate64Error('more data than declared');
			out.set(src.subarray(pos, pos + len), op);
			op += len;
			pos += len;
			continue;
		}
		let lit: Huff;
		let dist: Huff;
		if (type === 1) [lit, dist] = fixed();
		else if (type === 2) {
			const nlen = bits(5) + 257;
			const ndist = bits(5) + 1;
			const ncode = bits(4) + 4;
			const cl = new Uint8Array(19);
			for (let i = 0; i < ncode; i++) cl[CLORDER[i]] = bits(3);
			const clh = build(cl, 19);
			const lens = new Uint8Array(nlen + ndist);
			for (let i = 0; i < nlen + ndist; ) {
				const sym = decode(clh);
				if (sym < 16) lens[i++] = sym;
				else {
					let rep = 0;
					let val = 0;
					if (sym === 16) {
						if (i === 0) throw new Inflate64Error('repeat with no previous length');
						val = lens[i - 1];
						rep = 3 + bits(2);
					} else if (sym === 17) rep = 3 + bits(3);
					else rep = 11 + bits(7);
					if (i + rep > nlen + ndist) throw new Inflate64Error('too many lengths');
					lens.fill(val, i, i + rep);
					i += rep;
				}
			}
			if (!lens[256]) throw new Inflate64Error('no end-of-block code');
			lit = build(lens.subarray(0, nlen), nlen);
			dist = build(lens.subarray(nlen), ndist);
		} else throw new Inflate64Error('invalid block type');

		for (;;) {
			let sym = decode(lit);
			if (sym < 256) {
				if (op >= size) throw new Inflate64Error('more data than declared');
				out[op++] = sym;
				continue;
			}
			if (sym === 256) break;
			sym -= 257;
			if (sym >= 29) throw new Inflate64Error('invalid length code');
			const len = sym === 28 ? lbase28 + bits(lext28) : LBASE[sym] + bits(LEXT[sym]);
			const ds = decode(dist);
			if (ds >= ndistMax) throw new Inflate64Error('invalid distance code');
			const d = DBASE[ds] + bits(DEXT[ds]);
			if (d > op) throw new Inflate64Error('distance too far back');
			if (op + len > size) throw new Inflate64Error('more data than declared');
			for (let i = 0; i < len; i++, op++) out[op] = out[op - d];
		}
	} while (!last);
	return op === size ? out : out.subarray(0, op);
}
