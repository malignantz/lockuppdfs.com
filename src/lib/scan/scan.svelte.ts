/**
 * "Scan a document": who sees it, and the one camera input every entry point uses.
 * Light on purpose (it is in the entry bundle); the scan session itself, the page
 * finder and the warp load on the first photo.
 */

/**
 * Phones and tablets: a touch screen as the main pointer, and the browser features the
 * scan worker needs (OffscreenCanvas with JPEG output, createImageBitmap, workers).
 * Desktops never see the action.
 */
export function canScan(): boolean {
	if (typeof window === 'undefined' || typeof matchMedia !== 'function') return false;
	if (!matchMedia('(pointer: coarse)').matches) return false;
	return (
		typeof Worker === 'function' &&
		typeof createImageBitmap === 'function' &&
		typeof OffscreenCanvas === 'function' &&
		'convertToBlob' in OffscreenCanvas.prototype
	);
}

let capture: HTMLInputElement | null = null;

/** ScanHost registers its camera input here (null when it unmounts). */
export function registerCapture(el: HTMLInputElement | null) {
	capture = el;
}

/** Opens the camera. Must run inside the tap's handler (browsers allow file pickers only then). */
export function startScan() {
	capture?.click();
}

export const SCAN_LABEL = 'Scan a document';
export const SCAN_LINE = 'Photograph paper pages; each one is straightened into a page.';
