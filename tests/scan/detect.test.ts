/**
 * The page finder on synthetic photos (tests/scan/synthetic.ts). The full measured set
 * (84 photos) runs with `npm run scan:measure`; here a sample of every background,
 * including close-ups with corners outside the photo.
 */
import { describe, expect, it } from 'vitest';
import { cornerError, detectPage, enclosingQuad, convexHull } from '../../src/lib/scan/detect';
import { BACKGROUNDS, renderScene, measuredScenes } from './synthetic';

describe('detectPage', () => {
	const sample = measuredScenes().filter((s) => s.seed === 6 || s.seed === 10);

	for (const scene of sample) {
		it(`finds the page on ${scene.background} #${scene.seed}${scene.close ? ' (close-up)' : ''}`, () => {
			const photo = renderScene(scene);
			const d = detectPage(photo);
			expect(d.found).toBe(true);
			expect(cornerError(d.quad, photo.corners, photo.width, photo.height)).toBeLessThan(0.02);
		});
	}

	it('says so when there is no page, and suggests the whole photo less a margin', () => {
		for (const background of BACKGROUNDS) {
			const d = detectPage(renderScene({ background, seed: 4, width: 600, height: 800, empty: true }));
			expect(d.found, background).toBe(false);
			expect(d.quad[0].x).toBeCloseTo(18, 5);
			expect(d.quad[2].y).toBeCloseTo(776, 5);
		}
	});
});

describe('enclosingQuad', () => {
	it('turns a page with clipped corners back into its four corners', () => {
		// A 100×140 rectangle with each corner cut by 6 px, plus noise points inside.
		const pts = [
			{ x: 6, y: 0 },
			{ x: 94, y: 0 },
			{ x: 100, y: 6 },
			{ x: 100, y: 134 },
			{ x: 94, y: 140 },
			{ x: 6, y: 140 },
			{ x: 0, y: 134 },
			{ x: 0, y: 6 },
			{ x: 50, y: 70 }
		];
		const q = enclosingQuad(convexHull(pts))!;
		expect(q.map((p) => [Math.round(p.x) + 0, Math.round(p.y) + 0])).toEqual([
			[0, 0],
			[100, 0],
			[100, 140],
			[0, 140]
		]);
	});
});
