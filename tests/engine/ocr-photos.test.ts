/**
 * OCR of photographed documents: an image source (Engine.openImage) is a one-page PDF and
 * qualifies on the same terms as a scanned PDF page (300 ppi picture, no text), so the export
 * reads it, the layer is written, and the editor's background reader (readScanPage) gives
 * the same words. Corpus: tests/corpus/generate-ocr-photos.mjs (synthetic photos, no real document).
 */
import { describe, expect, it } from 'vitest';
import { createCoreEngine } from '../../src/lib/engine/core';
import { mupdf } from '../../src/lib/engine/mupdf';
import { pageTextOf } from '../../src/lib/engine/page-text';
import type { PageRef } from '../../src/lib/core/types';
import { corpus, nodeAssets } from './helpers';
import { nodeOcr } from './ocr-node';

const jpeg = (name: string) => corpus(name);

describe('photos of documents are read like scans', () => {
	it('offers a 300 ppi photo, not a 150 ppi one; reads it; the export has the text', { timeout: 240_000 }, async () => {
		const eng = createCoreEngine({ ...nodeAssets(), ocr: nodeOcr({ slots: 1 }) });
		const a = await eng.openImage(jpeg('photo-doc-1.jpg'), 'image/jpeg', 'photo-doc-1.jpg');
		const low = await eng.openImage(jpeg('photo-low.jpg'), 'image/jpeg', 'photo-low.jpg');
		expect(a.kind).toBe('image');
		expect(await eng.scannedPages(a)).toEqual([0]);
		expect(await eng.scannedPages(low)).toEqual([]);

		const read = await eng.readScanPage(a, 0);
		expect((read.reuse.outcome as { ok: boolean }).ok).toBe(true);
		const text = read.text.words.map((w) => w.text).join(' ');
		for (const w of ['Dear', 'house', 'builder.', 'Smith', 'garden']) expect(text).toContain(w);
		expect((await eng.readScanPage(low, 0)).text.words).toEqual([]);

		const pages: PageRef[] = [
			{ id: 'p0', sourceId: a.id, pageIndex: 0, rotation: 0, stamps: [] },
			{ id: 'p1', sourceId: low.id, pageIndex: 0, rotation: 0, stamps: [] }
		];
		const res = await eng.exportPlan({ pages, options: { filename: 'o.pdf', compress: false, stripMetadata: false, ocr: true, ocrKnown: [read.reuse] } }, [a, low], []);
		expect(res.ocr).toEqual({ eligible: 1, cap: 20, searchable: [1], declined: [] });
		expect(res.checks.every((c) => c.ok)).toBe(true);
		const m = await mupdf();
		const out = m.Document.openDocument(res.bytes, 'application/pdf');
		try {
			const words = pageTextOf(out, 0, { m }).words.map((w) => w.text).join(' ');
			for (const w of ['Dear', 'house', 'builder.', 'Smith']) expect(words).toContain(w);
			expect(pageTextOf(out, 1, { m }).words).toEqual([]);
		} finally {
			out.destroy();
		}
	});

	it('a second photo (darker, noisier) is read too, and a photo with a redaction box is not offered to OCR', { timeout: 240_000 }, async () => {
		const eng = createCoreEngine({ ...nodeAssets(), ocr: nodeOcr({ slots: 1 }) });
		const b = await eng.openImage(jpeg('photo-doc-2.jpg'), 'image/jpeg', 'photo-doc-2.jpg');
		const pages: PageRef[] = [
			{ id: 'p0', sourceId: b.id, pageIndex: 0, rotation: 0, stamps: [] },
			{ id: 'p1', sourceId: b.id, pageIndex: 0, rotation: 0, stamps: [{ id: 'r', kind: 'redact', box: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 } }] }
		];
		const res = await eng.exportPlan({ pages, options: { filename: 'o.pdf', compress: false, stripMetadata: false, ocr: true } }, [b], []);
		expect(res.ocr?.eligible).toBe(1);
		expect(res.ocr?.searchable).toEqual([1]);
	});
});
