/**
 * How long reading scanned pages took, worded for the done screen (VerifyCheck.ocrTiming).
 * Pure, shared by the engine (the check's detail) and the workspace (the plain summary).
 */

/** "under 1 s", "28 s", "1 min 40 s", "2 min": whole seconds, minutes from 60 s. */
export function formatReadTime(ms: number): string {
	const total = Math.round(Math.max(0, ms) / 1000);
	if (total < 1) return 'under 1 s';
	if (total < 60) return `${total} s`;
	const min = Math.floor(total / 60);
	const s = total % 60;
	return s === 0 ? `${min} min` : `${min} min ${s} s`;
}

/** The average per page, whole seconds: "about 6 s a page", "under 1 s a page". */
export function formatPerPage(ms: number, pages: number): string {
	const each = Math.round(Math.max(0, ms) / Math.max(1, pages) / 1000);
	return each < 1 ? 'under 1 s a page' : `about ${formatReadTime(each * 1000)} a page`;
}

/**
 * The detail sentence: "Read 5 pages in 28 s (about 6 s a page)." `pages` counts every page
 * the reader worked on in this export, including pages it then declined.
 */
export function readSpeedDetail(ms: number, pages: number): string {
	const time = formatReadTime(ms);
	if (pages <= 1) return `Read 1 page in ${time}.`;
	return `Read ${pages} pages in ${time} (${formatPerPage(ms, pages)}).`;
}
