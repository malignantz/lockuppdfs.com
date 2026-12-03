/** The page picture exactly as the app hands it to OCR (stage.ts renderForOcr), as a PNG. usage: render-ocr.ts in.pdf out.png [page] */
import fs from 'node:fs';
import { mupdf } from '../../../src/lib/engine/mupdf';
import { renderForOcr } from '../../../src/lib/engine/ocr/stage';
const m = await mupdf();
const doc = m.Document.openDocument(new Uint8Array(fs.readFileSync(process.argv[2])), 'application/pdf');
const r = renderForOcr(m, doc, Number(process.argv[4] ?? 1) - 1);
fs.writeFileSync(process.argv[3], r.png);
console.log(r.w, r.h);
