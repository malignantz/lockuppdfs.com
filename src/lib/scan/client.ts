/** Main-thread side of the scan worker: one request at a time per call, answered in order. */
import type { ResponseOf, ScanRequest } from './protocol';

export interface ScanClient {
	call<R extends ScanRequest>(req: R): Promise<ResponseOf<R['op']>>;
	terminate(): void;
}

export function createScanClient(): ScanClient {
	const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'pdf-scan' });
	let nextId = 1;
	const pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
	worker.addEventListener('message', (e: MessageEvent<{ id: number; ok: boolean; res?: unknown; message?: string }>) => {
		const p = pending.get(e.data.id);
		if (!p) return;
		pending.delete(e.data.id);
		if (e.data.ok) p.resolve(e.data.res as never);
		else p.reject(new Error(e.data.message ?? 'The scanner stopped.'));
	});
	const fail = () => {
		for (const p of pending.values()) p.reject(new Error('The scanner stopped. The page may be too large for this device.'));
		pending.clear();
	};
	worker.addEventListener('error', fail);
	worker.addEventListener('messageerror', fail);
	return {
		call(req) {
			const id = nextId++;
			return new Promise((resolve, reject) => {
				pending.set(id, { resolve: resolve as (v: never) => void, reject });
				worker.postMessage({ id, req });
			});
		},
		terminate() {
			fail();
			worker.terminate();
		}
	};
}
