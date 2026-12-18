// @ts-nocheck -- a dev tool; archiver and yazl are installed in a scratch folder, not here.
// Node zip producers for the zip compatibility matrix (see generate-zips.py, run it first).
//
// Usage, from a scratch folder holding `npm i archiver@7 yazl@3 fflate@0.8.3`:
//   node /path/to/generate-zips-node.mjs OUT_DIR tests/corpus/files [DIR_WITH_LARGE_PDFS]
// Adds OUT_DIR/<size>-{archiver,yazl,fflate-stream}*.zip and their rows in OUT_DIR/cases.json.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(path.join(process.cwd(), 'noop.js'));
const archiver = require('archiver');
const yazl = require('yazl');
const { Zip, ZipDeflate, ZipPassThrough } = require('fflate');

const [, , out, corpus, big] = process.argv;
const cases = JSON.parse(fs.readFileSync(path.join(out, 'cases.json'), 'utf8'));
const sets = {
	small: [
		['invoice.pdf', fs.readFileSync(path.join(corpus, 'multi.pdf'))],
		['statement.pdf', fs.readFileSync(path.join(corpus, 'sizes.pdf'))]
	]
};
if (big) {
	sets.large = [
		['report-3mb.pdf', fs.readFileSync(path.join(big, 'report-3mb.pdf'))],
		['scan-6mb.pdf', fs.readFileSync(path.join(big, 'scan-6mb.pdf'))]
	];
}
const note = (name, files, producer) => (cases[name] = { files, expect: 'ok', producer });

for (const [size, pdfs] of Object.entries(sets)) {
	const names = pdfs.map((p) => p[0]);
	for (const [tag, o] of [['archiver', {}], ['archiver-zip64', { forceZip64: true }], ['archiver-stored', { store: true }]]) {
		const f = path.join(out, `${size}-${tag}.zip`);
		await new Promise((res, rej) => {
			const a = archiver('zip', o);
			const w = fs.createWriteStream(f);
			w.on('close', res);
			a.on('error', rej);
			a.pipe(w);
			for (const [n, b] of pdfs) a.append(b, { name: n });
			a.finalize();
		});
		note(`${size}-${tag}`, names, `node archiver 7 ${JSON.stringify(o)}`);
	}
	for (const [tag, o] of [['yazl', {}], ['yazl-stream', 'stream'], ['yazl-zip64', { forceZip64Format: true }]]) {
		const f = path.join(out, `${size}-${tag}.zip`);
		await new Promise((res) => {
			const z = new yazl.ZipFile();
			for (const [n, b] of pdfs) {
				if (o === 'stream') z.addReadStream(Readable.from([b]), n);
				else z.addBuffer(b, n, o);
			}
			z.outputStream.pipe(fs.createWriteStream(f)).on('close', res);
			z.end();
		});
		note(`${size}-${tag}`, names, `node yazl 3 ${tag}`);
	}
	for (const [tag, C] of [['fflate-stream', ZipDeflate], ['fflate-stream-stored', ZipPassThrough]]) {
		const chunks = [];
		const z = new Zip((err, d) => {
			if (err) throw err;
			chunks.push(d);
		});
		for (const [n, b] of pdfs) {
			const e = new C(n, { level: 6 });
			z.add(e);
			e.push(b, true);
		}
		z.end();
		fs.writeFileSync(path.join(out, `${size}-${tag}.zip`), Buffer.concat(chunks));
		note(`${size}-${tag}`, names, `fflate Zip streaming (${tag})`);
	}
}
fs.writeFileSync(path.join(out, 'cases.json'), JSON.stringify(cases, null, 1) + '\n');
console.log(`${Object.keys(cases).length} cases`);
