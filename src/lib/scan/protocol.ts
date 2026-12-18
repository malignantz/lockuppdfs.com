/** Messages between the scan session and the scan worker (src/lib/scan/worker.ts). */
import type { PageShape, Quad } from './geometry';

export type ScanRequest =
	/** Decode a photo, keep it as `shot`, find the page. */
	| { op: 'prepare'; shot: number; file: Blob }
	/** Straighten shot `shot` along `quad` (0..1 of the photo), turned `turns` quarters clockwise. */
	| { op: 'finish'; shot: number; quad: Quad; shape: PageShape; clean: boolean; turns: number }
	/** Turn a finished page picture. */
	| { op: 'turn'; page: Blob; turns: number }
	/** Forget a shot that will not be finished. */
	| { op: 'drop'; shot: number };

export type ScanResponse =
	| {
			op: 'prepare';
			/** The photo's size as shown (after EXIF orientation). */
			width: number;
			height: number;
			/** Suggested corners, 0..1 of the photo. */
			quad: Quad;
			/** False: the page was not found clearly and `quad` is the whole photo less a margin. */
			found: boolean;
			/** A JPEG of the photo, at most 1600 px on its long side. */
			preview: Blob;
	  }
	| { op: 'finish'; page: Blob; thumb: Blob; width: number; height: number }
	| { op: 'turn'; page: Blob }
	| { op: 'drop' };

export type ResponseOf<O extends ScanRequest['op']> = Extract<ScanResponse, { op: O }>;
