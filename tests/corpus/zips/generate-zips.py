#!/usr/bin/env python3
"""Zip compatibility matrix: the same two real PDFs packed by many zip producers.

Usage: python3 -I tests/corpus/zips/generate-zips.py OUT_DIR [--large] [--tools DIR]

Writes OUT_DIR/<case>.zip for every producer available on this machine and
OUT_DIR/cases.json describing what each case should yield. Producers that are not
installed are skipped (Info-ZIP `zip`, 7-Zip, a JDK); `--tools DIR` adds DIR/bin
style prefixes to look in (e.g. packages unpacked with `dpkg -x` without root).
`--large` also writes cases with two 3 MB and 6 MB PDFs.

Committed fixtures: tests/corpus/zips/files/ holds the `small-` cases with the
prefix dropped, plus their cases.json (CI has no 7-Zip, Info-ZIP or JDK, so they are
not rebuilt there). Rebuild them with this script, then generate-zips-node.mjs, then
copy small-*.zip over and filter cases.json the same way. The `large-` cases stay
out of the repo; tests/workspace/zip-compat.test.ts builds large zips in memory.
"""

import io
import json
import os
import random
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
CORPUS = os.path.join(HERE, '..', 'files')
SMALL = [('invoice.pdf', 'multi.pdf'), ('statement.pdf', 'sizes.pdf')]


def big_pdf(n_bytes: int, seed: int, compressible, w: int = 1000) -> bytes:
	"""A valid one-page PDF carrying an image of about n_bytes: random, a smooth ramp, or
	'repeats' (a 33 KB random block three times, then zeros: matches farther back than
	32 KiB and longer than 258 bytes, which only Deflate64 can express)."""
	rnd = random.Random(seed)
	h = max(1, n_bytes // (w * 3))
	if compressible == 'repeats':
		blk = rnd.randbytes(33_000)
		raw = (blk * 3 + bytes(w * h * 3))[: w * h * 3]
	elif compressible:
		raw = bytes(((x // 4 + y // 3) & 255) for y in range(h) for x in range(w * 3))
	else:
		raw = rnd.randbytes(w * h * 3)
	objs = [
		b'<< /Type /Catalog /Pages 2 0 R >>',
		b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
		b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>',
		b'<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length %d >>\nstream\n' % (w, h, len(raw)) + raw + b'\nendstream',
	]
	content = b'q 612 0 0 792 0 0 cm /Im0 Do Q'
	objs.append(b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream')
	out = bytearray(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')
	offs = []
	for i, o in enumerate(objs, 1):
		offs.append(len(out))
		out += b'%d 0 obj\n' % i + o + b'\nendobj\n'
	x = len(out)
	out += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1)
	for o in offs:
		out += b'%010d 00000 n \n' % o
	out += b'trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, x)
	return bytes(out)


class Unseekable(io.RawIOBase):
	"""A write-only stream that cannot seek: Python's zipfile then writes data descriptors."""

	def __init__(self):
		self.buf = bytearray()

	def writable(self):
		return True

	def write(self, b):
		self.buf += b
		return len(b)


def find_tool(name, tool_dirs):
	for d in tool_dirs:
		for sub in ('usr/lib/7zip', 'usr/bin', 'bin', ''):
			p = os.path.join(d, sub, name)
			if os.path.isfile(p) and os.access(p, os.X_OK):
				return p
	for d in tool_dirs:
		for root, _dirs, files in os.walk(os.path.join(d, 'usr/lib/jvm')):
			if name in files and root.endswith('/bin'):
				return os.path.join(root, name)
	return shutil.which(name)


def main():
	args = sys.argv[1:]
	if not args:
		print(__doc__)
		sys.exit(2)
	out = os.path.abspath(args[0])
	large = '--large' in args
	tool_dirs = []
	if '--tools' in args:
		tool_dirs.append(args[args.index('--tools') + 1])
	os.makedirs(out, exist_ok=True)
	cases = {}

	sets = {'small': [(n, open(os.path.join(CORPUS, src), 'rb').read()) for n, src in SMALL]}
	if large:
		sets['large'] = [('report-3mb.pdf', big_pdf(3_000_000, 1, False)), ('scan-6mb.pdf', big_pdf(6_000_000, 2, True))]

	work = tempfile.mkdtemp(prefix='zipmatrix-')

	def note(case, files, expect='ok', producer=''):
		cases[case] = {'files': files, 'expect': expect, 'producer': producer}

	for size, pdfs in sets.items():
		names = [n for n, _ in pdfs]
		src = os.path.join(work, size)
		os.makedirs(src, exist_ok=True)
		for n, b in pdfs:
			open(os.path.join(src, n), 'wb').write(b)

		def py(case, method=zipfile.ZIP_DEFLATED, stream=False, force64=False, extra=None, rename=None, producer='python zipfile'):
			sink = Unseekable() if stream else open(os.path.join(out, f'{case}.zip'), 'wb')
			with zipfile.ZipFile(sink, 'w', compression=method) as z:
				for n, b in pdfs:
					zi = zipfile.ZipInfo(rename(n) if rename else n, date_time=(2026, 12, 1, 9, 30, 0))
					zi.compress_type = method
					if extra:
						zi.extra = extra
					with z.open(zi, 'w', force_zip64=force64) as w:
						w.write(b)
			if stream:
				open(os.path.join(out, f'{case}.zip'), 'wb').write(sink.buf)
			else:
				sink.close()
			note(case, [rename(n) if rename else n for n in names], producer=producer)

		p = f'{size}-'
		py(p + 'py-deflate')
		py(p + 'py-stored', method=zipfile.ZIP_STORED)
		py(p + 'py-zip64', force64=True, producer='python zipfile force_zip64 (ZIP64 extra in local headers only)')
		py(p + 'py-stream', stream=True, producer='python zipfile to a pipe (data descriptors with signature)')
		py(p + 'py-stream-stored', method=zipfile.ZIP_STORED, stream=True, producer='python zipfile stored to a pipe')
		py(p + 'py-stream-zip64', stream=True, force64=True, producer='python zipfile to a pipe, force_zip64 (64-bit data descriptors)')
		if size == 'small':
			py(p + 'py-bzip2', method=zipfile.ZIP_BZIP2)
			cases[p + 'py-bzip2']['expect'] = 'skip:bzip2'
			py(p + 'py-lzma', method=zipfile.ZIP_LZMA)
			cases[p + 'py-lzma']['expect'] = 'skip:lzma'
			py(p + 'py-utf8', rename=lambda n: 'Factura año 2026 – ' + n, producer='python zipfile, UTF-8 names (flag 11)')
			# NTFS times (0x000a) and a Unix uid/gid (0x7875) in both headers.
			ntfs = struct.pack('<HHIHH3Q', 0x000A, 32, 0, 1, 24, 133000000000000000, 133000000000000000, 133000000000000000)
			ux = struct.pack('<HHBB I B I', 0x7875, 11, 1, 4, 1000, 4, 1000)
			py(p + 'py-ntfs-extra', extra=ntfs + ux, producer='python zipfile with NTFS + Unix extra fields')
			py(p + 'py-backslash', rename=lambda n: 'Docs\\' + n, producer='Windows-style backslash paths')
			cases[p + 'py-backslash']['files'] = names
			# Prepended bytes (a self-extractor stub) without and with offset adjustment.
			raw = open(os.path.join(out, p + 'py-deflate.zip'), 'rb').read()
			open(os.path.join(out, p + 'sfx-unadjusted.zip'), 'wb').write(b'MZ' + bytes(4094) + raw)
			note(p + 'sfx-unadjusted', names, producer='4 KB stub prepended, offsets not adjusted')
			# Windows Explorer ("Send to > Compressed folder"): names in the OEM code page
			# (CP437 here) without the UTF-8 flag. Written with same-length ASCII stand-ins, then patched.
			cp = {'Rechnung M_rz ': 'Rechnung März ', 'Re_u ': 'Reçu '}
			stand = ['Rechnung M_rz ' + names[0], 'Re_u ' + names[1]]
			with zipfile.ZipFile(os.path.join(out, p + 'win-cp437.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
				for s, (_n, b) in zip(stand, pdfs):
					z.writestr(s, b)
			raw = open(os.path.join(out, p + 'win-cp437.zip'), 'rb').read()
			for a, b in cp.items():
				raw = raw.replace(a.encode('ascii'), b.encode('cp437'))
			open(os.path.join(out, p + 'win-cp437.zip'), 'wb').write(raw)
			note(p + 'win-cp437', ['Rechnung März ' + names[0], 'Reçu ' + names[1]], producer='Windows Explorer style: CP437 names, no UTF-8 flag')
			# A zip comment.
			with zipfile.ZipFile(os.path.join(out, p + 'py-comment.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
				z.comment = b'Sent by the billing system. Questions? Call us.'
				for n, b in pdfs:
					z.writestr(n, b)
			note(p + 'py-comment', names)
			# macOS Archive Utility style: folder entry, __MACOSX resource forks, descriptors.
			sink = Unseekable()
			with zipfile.ZipFile(sink, 'w', zipfile.ZIP_DEFLATED) as z:
				z.writestr(zipfile.ZipInfo('Statements/'), b'')
				for n, b in pdfs:
					with z.open('Statements/' + n, 'w') as w:
						w.write(b)
					with z.open('__MACOSX/Statements/._' + n, 'w') as w:
						w.write(b'\x00\x05\x16\x07' + bytes(60))
			open(os.path.join(out, p + 'mac-archive-utility.zip'), 'wb').write(sink.buf)
			note(p + 'mac-archive-utility', names, producer='macOS-like: folder entry, __MACOSX, data descriptors')
			# Two entries with the same name (a billing system zipping "document.pdf" twice).
			with zipfile.ZipFile(os.path.join(out, p + 'py-duplicate-names.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
				import warnings

				warnings.simplefilter('ignore')
				for _n, b in pdfs:
					z.writestr('document.pdf', b)
			note(p + 'py-duplicate-names', ['document.pdf', 'document (2).pdf'], producer='two entries with one name')

		zipbin = find_tool('zip', tool_dirs)
		if zipbin:

			def iz(case, flags, producer):
				dst = os.path.join(out, f'{case}.zip')
				if os.path.exists(dst):
					os.remove(dst)
				subprocess.run([zipbin, '-q', '-X', *flags, dst, *names], cwd=src, check=True)
				note(case, names, producer=producer)

			iz(p + 'infozip', [], 'Info-ZIP zip 3.0')
			iz(p + 'infozip-fd', ['-fd'], 'Info-ZIP zip -fd (data descriptors)')
			iz(p + 'infozip-fz', ['-fz'], 'Info-ZIP zip -fz (ZIP64 everywhere)')
			iz(p + 'infozip-stored-fd', ['-0', '-fd'], 'Info-ZIP zip -0 -fd (stored + data descriptors)')
			# Streaming to stdout: `zip - files > out`.
			with open(os.path.join(out, p + 'infozip-stdout.zip'), 'wb') as f:
				subprocess.run([zipbin, '-q', '-', *names], cwd=src, check=True, stdout=f)
			note(p + 'infozip-stdout', names, producer='Info-ZIP zip - files > out (streamed)')
			if size == 'small':
				iz(p + 'infozip-zipcrypto', ['-P', 'secret'], 'Info-ZIP zip -P (ZipCrypto)')
				cases[p + 'infozip-zipcrypto']['expect'] = 'encrypted'
				raw = open(os.path.join(out, p + 'infozip.zip'), 'rb').read()
				dst = os.path.join(out, p + 'sfx-adjusted.zip')
				open(dst, 'wb').write(b'MZ' + bytes(4094) + raw)
				subprocess.run([zipbin, '-q', '-A', dst], check=True)
				note(p + 'sfx-adjusted', names, producer='stub prepended, zip -A adjusted offsets')

		sz = find_tool('7z', tool_dirs) or find_tool('7za', tool_dirs) or find_tool('7zz', tool_dirs)
		if sz:

			def seven(case, flags, producer, expect='ok'):
				dst = os.path.join(out, f'{case}.zip')
				if os.path.exists(dst):
					os.remove(dst)
				subprocess.run([sz, 'a', '-tzip', '-bso0', '-bsp0', *flags, dst, *names], cwd=src, check=True)
				note(case, names, expect=expect, producer=producer)

			seven(p + '7z-deflate', ['-mm=Deflate'], '7-Zip deflate')
			seven(p + '7z-deflate-ultra', ['-mm=Deflate', '-mx=9'], '7-Zip deflate -mx9')
			seven(p + '7z-stored', ['-mm=Copy'], '7-Zip store')
			seven(p + '7z-deflate64', ['-mm=Deflate64'], '7-Zip Deflate64')
			if size == 'small':
				seven(p + '7z-bzip2', ['-mm=BZip2'], '7-Zip bzip2', 'skip:bzip2')
				seven(p + '7z-lzma', ['-mm=LZMA'], '7-Zip LZMA', 'skip:lzma')
				seven(p + '7z-aes', ['-psecret', '-mem=AES256'], '7-Zip AES-256', 'encrypted')
				seven(p + '7z-zipcrypto', ['-psecret', '-mem=ZipCrypto'], '7-Zip ZipCrypto', 'encrypted')
				seven(p + '7z-utf8', ['-mcu=on'], '7-Zip UTF-8 names')
				# The likely "1 of 2" shape: 7-Zip (and WinZip "Enhanced Deflate") store a file
				# that does not compress and use Deflate64 for one that does.
				mixed = os.path.join(work, 'mixed')
				os.makedirs(mixed, exist_ok=True)
				open(os.path.join(mixed, 'scan.pdf'), 'wb').write(big_pdf(15_000, 3, False, w=100))
				open(os.path.join(mixed, 'statement.pdf'), 'wb').write(big_pdf(400_000, 4, 'repeats', w=100))
				dst = os.path.join(out, p + '7z-deflate64-mixed.zip')
				if os.path.exists(dst):
					os.remove(dst)
				# (A small file still shrinks a little, so the stored one is added on its own.)
				subprocess.run([sz, 'a', '-tzip', '-bso0', '-bsp0', '-mm=Copy', dst, 'scan.pdf'], cwd=mixed, check=True)
				subprocess.run([sz, 'a', '-tzip', '-bso0', '-bsp0', '-mm=Deflate64', dst, 'statement.pdf'], cwd=mixed, check=True)
				note(p + '7z-deflate64-mixed', ['scan.pdf', 'statement.pdf'], producer='7-Zip Deflate64: one stored, one Deflate64 with far matches')

		javac = find_tool('javac', tool_dirs)
		jar = find_tool('jar', tool_dirs)
		if javac:
			java = os.path.join(os.path.dirname(javac), 'java')
			jsrc = os.path.join(work, 'Z.java')
			open(jsrc, 'w').write(
				'import java.io.*; import java.nio.file.*; import java.util.zip.*;\n'
				'public class Z { public static void main(String[] a) throws Exception {\n'
				'  boolean stored = a[1].equals("stored");\n'
				'  try (ZipOutputStream z = new ZipOutputStream(new FileOutputStream(a[0]))) {\n'
				'    for (int i = 2; i < a.length; i++) { byte[] b = Files.readAllBytes(Paths.get(a[i]));\n'
				'      ZipEntry e = new ZipEntry(Paths.get(a[i]).getFileName().toString());\n'
				'      if (stored) { CRC32 c = new CRC32(); c.update(b); e.setMethod(ZipEntry.STORED); e.setSize(b.length); e.setCompressedSize(b.length); e.setCrc(c.getValue()); }\n'
				'      z.putNextEntry(e); z.write(b); z.closeEntry(); } } } }\n'
			)
			subprocess.run([javac, '-d', work, jsrc], check=True)
			for mode in ('deflate', 'stored'):
				dst = os.path.join(out, f'{p}java-{mode}.zip')
				subprocess.run([java, '-cp', work, 'Z', dst, mode, *[os.path.join(src, n) for n in names]], check=True)
				note(f'{p}java-{mode}', names, producer=f'Java ZipOutputStream ({mode})')
		if jar:
			dst = os.path.join(out, f'{p}jar.zip')
			if os.path.exists(dst):
				os.remove(dst)
			subprocess.run([jar, '--create', '--no-manifest', '--file', dst, *names], cwd=src, check=True)
			note(p + 'jar', names, producer='jar --create --no-manifest')

	json.dump(cases, open(os.path.join(out, 'cases.json'), 'w'), indent=1, sort_keys=True)
	shutil.rmtree(work)
	print(f'{len(cases)} cases in {out}')


if __name__ == '__main__':
	main()
