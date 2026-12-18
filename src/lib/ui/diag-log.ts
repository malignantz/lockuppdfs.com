/**
 * Diagnostic log: the last 200 events of this tab, kept in memory only, so a
 * person can copy them into a bug report with "Copy log". Nothing is stored or
 * sent anywhere; it leaves the page only when they press the button.
 *
 * What goes in: intake per file (name, type, size, outcome), zip per-entry
 * diagnostics, export checks and failures, OCR timing lines, every console.warn and
 * console.error, and uncaught errors and rejections. Never file contents or text
 * read from pages: entries are short strings built here or by the caller, console
 * arguments are reduced to messages and stack heads, byte arrays and blobs become
 * their size, and every entry is cut to 4,000 characters.
 */

export interface LogEntry {
	at: number;
	kind: string;
	text: string;
}

export const LOG_MAX = 200;
export const ENTRY_MAX = 4000;

const entries: LogEntry[] = [];
let installed = false;
let header: Record<string, string> = {};

/** Adds one event. `text` must already be free of document content. */
export function logEvent(kind: string, text: string): void {
	entries.push({ at: Date.now(), kind, text: text.length > ENTRY_MAX ? text.slice(0, ENTRY_MAX) + '…' : text });
	if (entries.length > LOG_MAX) entries.splice(0, entries.length - LOG_MAX);
}

export function logEntries(): readonly LogEntry[] {
	return entries;
}

export function clearLog(): void {
	entries.length = 0;
}

/**
 * One console or error argument as safe text: messages, not payloads. Strings are
 * kept (they are our own messages), errors give name, message and two stack lines,
 * binary data gives its size, anything else a short JSON with long strings cut.
 */
export function describeArg(a: unknown, depth = 0): string {
	if (a === null || a === undefined) return String(a);
	if (typeof a === 'string') return a;
	if (typeof a === 'number' || typeof a === 'boolean' || typeof a === 'bigint') return String(a);
	if (a instanceof Error) {
		const stack = (a.stack ?? '').split('\n').slice(1, 3).map((s) => s.trim()).join(' | ');
		const cause = a.cause !== undefined && depth < 2 ? ` (cause: ${describeArg(a.cause, depth + 1)})` : '';
		return `${a.name}: ${a.message}${stack ? ` @ ${stack}` : ''}${cause}`;
	}
	if (a instanceof ArrayBuffer) return `[${a.byteLength} bytes]`;
	if (ArrayBuffer.isView(a)) return `[${a.byteLength} bytes]`;
	if (typeof Blob !== 'undefined' && a instanceof Blob) {
		const name = typeof File !== 'undefined' && a instanceof File ? ` ${a.name}` : '';
		return `[file${name}, ${a.type || 'no type'}, ${a.size} bytes]`;
	}
	try {
		return JSON.stringify(a, (_k, v) => {
			if (typeof v === 'string' && v.length > 120) return v.slice(0, 120) + '…';
			if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return `[${(v as ArrayBuffer).byteLength} bytes]`;
			return v;
		}).slice(0, 300);
	} catch {
		return `[${(a as object).constructor?.name ?? 'object'}]`;
	}
}

/** Wraps console.warn/error and listens for uncaught errors. Idempotent. */
export function installDiagnostics(info: { version: string; site: string }): void {
	header = { build: info.version, site: info.site };
	if (installed || typeof window === 'undefined') return;
	installed = true;
	for (const level of ['warn', 'error'] as const) {
		const original = console[level].bind(console);
		console[level] = (...args: unknown[]) => {
			try {
				logEvent(level, args.map((a) => describeArg(a)).join(' '));
			} catch {
				// Logging must never break the caller.
			}
			original(...args);
		};
	}
	window.addEventListener('error', (e) => logEvent('uncaught', e.error ? describeArg(e.error) : `${e.message} @ ${e.filename}:${e.lineno}`));
	window.addEventListener('unhandledrejection', (e) => logEvent('unhandled', describeArg(e.reason)));
}

function device(): string[] {
	if (typeof navigator === 'undefined') return [];
	const nav = navigator as Navigator & { deviceMemory?: number };
	const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
	return [
		`agent: ${nav.userAgent}`,
		`screen: ${typeof innerWidth === 'number' ? `${innerWidth}×${innerHeight} @${devicePixelRatio}x` : '?'}, pointer ${coarse ? 'coarse' : 'fine'}`,
		`memory: ${nav.deviceMemory ?? '?'} GB, cores: ${nav.hardwareConcurrency ?? '?'}`,
		`online: ${nav.onLine}, controlled by service worker: ${!!nav.serviceWorker?.controller}`
	];
}

const pad = (n: number) => String(n).padStart(2, '0');
function clock(t: number): string {
	const d = new Date(t);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

/** The whole log as plain text, newest last. */
export function logText(): string {
	const head = [
		'PDF workspace diagnostic log (kept in memory on this device; no file contents)',
		`build: ${header.build ?? '?'}, site: ${header.site ?? '?'}`,
		`copied: ${new Date().toISOString()}`,
		...device(),
		`events: ${entries.length}${entries.length >= LOG_MAX ? ` (last ${LOG_MAX})` : ''}`,
		''
	];
	return [...head, ...entries.map((e) => `${clock(e.at)} ${e.kind}: ${e.text}`)].join('\n');
}

/** Copies the log. False when the browser blocks the clipboard (the caller then shows the text). */
export async function copyLog(): Promise<boolean> {
	try {
		if (!navigator.clipboard?.writeText) return false;
		await navigator.clipboard.writeText(logText());
		return true;
	} catch {
		return false;
	}
}

/** Checks whose details can quote words from the document (blacked-out or redacted text). */
const QUOTING_CHECKS = new Set(['blackout', 'redaction']);

/** One verify check for the log: name, result and detail, but never a detail that can quote document words. */
export function checkLine(c: { name: string; ok: boolean; detail?: string }): string {
	const detail = QUOTING_CHECKS.has(c.name) ? '' : c.detail ? ` (${c.detail})` : '';
	return `${c.name}=${c.ok ? 'ok' : 'FAILED'}${detail}`;
}

/** True when a failure's message may quote document words (it comes with a failed blackout or redaction check). */
export function quotesDocument(checks: readonly { name: string; ok: boolean }[] | undefined): boolean {
	return !!checks?.some((c) => !c.ok && QUOTING_CHECKS.has(c.name));
}
