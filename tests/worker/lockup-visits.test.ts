import { describe, expect, it, vi } from 'vitest';
import worker from '../../workers/lockup-visits';
import { readFileSync } from 'node:fs';
import { USAGE_EVENTS } from '../../src/lib/site/usage-events';
import { fromMachine, GIVE_URL, giveClick, isGiveClick, isPageView, usageOf, languageOf, pageview, referrerOf, send, TIMEOUT_MS, type Env } from '../../workers/visits';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const nav = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'user-agent': UA };

function req(path: string, headers: Record<string, string> = nav, method = 'GET'): Request {
	return new Request(`https://lockuppdfs.com${path}`, { method, headers });
}
const ok = () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } });

function env(assets: (r: Request) => Promise<Response> = async () => ok()): Env {
	return { ASSETS: { fetch: assets }, UMAMI_WEBSITE_ID: 'db6c50b3-aad5-4f1a-ab5a-aa8f5262b520', UMAMI_URL: 'https://stats.example/api/press' };
}

function ctx() {
	const waits: Promise<unknown>[] = [];
	return { waits, waitUntil: (p: Promise<unknown>) => void waits.push(p) };
}

describe('what counts as a page view', () => {
	it('counts a GET navigation to each page', () => {
		for (const p of ['/', '/privacy', '/kit']) expect(isPageView(req(p), ok())).toBe(true);
		expect(isPageView(req('/?utm_source=x'), ok())).toBe(true);
		expect(isPageView(req('/'), new Response(null, { status: 304 }))).toBe(true);
	});

	it('skips HEAD, POST, redirects, errors and other paths', () => {
		expect(isPageView(req('/', nav, 'HEAD'), ok())).toBe(false);
		expect(isPageView(req('/', nav, 'POST'), ok())).toBe(false);
		expect(isPageView(req('/privacy/'), ok())).toBe(false);
		expect(isPageView(req('/privacy'), new Response(null, { status: 307 }))).toBe(false);
		expect(isPageView(req('/'), new Response('x', { status: 404 }))).toBe(false);
		expect(isPageView(req('/_app/immutable/entry/start.js'), ok())).toBe(false);
		expect(isPageView(req('/service-worker.js'), ok())).toBe(false);
	});

	it('skips prefetch, prerender, frames and background fetches (service worker precache)', () => {
		expect(isPageView(req('/', { ...nav, 'sec-purpose': 'prefetch' }), ok())).toBe(false);
		expect(isPageView(req('/', { ...nav, 'sec-purpose': 'prefetch;prerender' }), ok())).toBe(false);
		expect(isPageView(req('/', { ...nav, purpose: 'prefetch' }), ok())).toBe(false);
		expect(isPageView(req('/', { ...nav, 'x-moz': 'prefetch' }), ok())).toBe(false);
		expect(isPageView(req('/', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }), ok())).toBe(false);
		expect(isPageView(req('/', { 'sec-fetch-mode': 'same-origin', 'sec-fetch-dest': 'empty' }), ok())).toBe(false);
		expect(isPageView(req('/', { 'sec-fetch-mode': 'cors' }), ok())).toBe(false);
	});

	it('without fetch metadata, counts only requests that ask for HTML', () => {
		expect(isPageView(req('/', { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }), ok())).toBe(true);
		expect(isPageView(req('/', { accept: '*/*' }), ok())).toBe(false);
		expect(isPageView(req('/', {}), ok())).toBe(false);
	});
});

describe('hosting networks and crawlers', () => {
	const at = (cf: Record<string, unknown>, path = '/', headers: Record<string, string> = nav, method = 'GET') =>
		Object.assign(req(path, headers, method), { cf }) as Request;

	it('skips requests from cloud and hosting networks and verified crawlers', () => {
		for (const asn of [16509, 15169, 8075, 45102, 132203, 14061, 24940, 16276]) {
			expect(fromMachine(at({ asn }))).toBe(true);
			expect(isPageView(at({ asn }), ok())).toBe(false);
		}
		expect(isPageView(at({ asn: 7922, verifiedBotCategory: 'Search Engine Crawler' }), ok())).toBe(false);
		expect(isGiveClick(at({ asn: 16509 }, '/give'))).toBe(false);
	});

	it('still counts home and phone networks and Private Relay (Cloudflare, Akamai, Fastly)', () => {
		for (const asn of [7922, 21928, 7018, 13335, 36183, 54113]) expect(isPageView(at({ asn }), ok())).toBe(true);
		expect(isPageView(at({ asn: 7922, verifiedBotCategory: '' }), ok())).toBe(true);
		expect(isPageView(req('/'), ok())).toBe(true);
	});

	it('does not count tool use from a hosting network', async () => {
		const r = Object.assign(
			new Request('https://lockuppdfs.com/use', { method: 'POST', headers: { origin: 'https://lockuppdfs.com', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'open-pdf' }) }),
			{ cf: { asn: 16509 } }
		) as Request;
		expect(await usageOf(r)).toBeNull();
	});
});

describe('the pageview payload', () => {
	it('has the expected shape, with query strings dropped', () => {
		const r = req('/privacy?secret=1#x', {
			...nav,
			referer: 'https://news.example.org/story/1?utm_source=feed&id=9',
			'accept-language': 'fr-CA,fr;q=0.9,en;q=0.8',
			'cf-connecting-ip': '81.2.69.142'
		});
		expect(pageview(r, 'site-id')).toEqual({
			type: 'event',
			payload: {
				website: 'site-id',
				hostname: 'lockuppdfs.com',
				url: '/privacy',
				referrer: 'https://news.example.org/story/1',
				language: 'fr-CA',
				title: '',
				ip: '81.2.69.142',
				userAgent: UA
			}
		});
	});

	it('keeps the campaign tags of the link and nothing else from the query', () => {
		const url = (path: string) => pageview(req(path, nav), 'id').payload.url;
		expect(url('/?utm_source=Facebook&utm_medium=social&utm_campaign=launch&utm_content=post-1&fbclid=abc&secret=1')).toBe(
			'/?utm_source=facebook&utm_medium=social&utm_campaign=launch&utm_content=post-1'
		);
		expect(url('/kit?fbclid=abc')).toBe('/kit');
		expect(url('/?utm_source=a%20b&utm_campaign=' + 'x'.repeat(41))).toBe('/');
		expect(url('/?utm_term=shoes&utm_source=linkedin')).toBe('/?utm_source=linkedin');
	});

	it('leaves out what the request does not have', () => {
		expect(pageview(req('/', { 'sec-fetch-mode': 'navigate' }), 'id').payload).toEqual({
			website: 'id',
			hostname: 'lockuppdfs.com',
			url: '/',
			title: ''
		});
	});

	it('reduces referrers and languages safely', () => {
		expect(referrerOf('android-app://com.google.android.gm/')).toBeUndefined();
		expect(referrerOf('not a url')).toBeUndefined();
		expect(referrerOf(null)).toBeUndefined();
		expect(referrerOf('https://a.example/')).toBe('https://a.example/');
		expect(languageOf('*')).toBeUndefined();
		expect(languageOf('en')).toBe('en');
		expect(languageOf(' de-DE ;q=1')).toBe('de-DE');
		expect(languageOf('<script>')).toBeUndefined();
	});
});

describe('sending', () => {
	it('posts JSON with the visitor User-Agent', async () => {
		const fetcher = vi.fn(async () => new Response('{}'));
		await send(env(), req('/', { ...nav, 'cf-connecting-ip': '8.8.8.8' }), fetcher as unknown as typeof fetch);
		expect(fetcher).toHaveBeenCalledOnce();
		const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('https://stats.example/api/press');
		expect(init.method).toBe('POST');
		expect((init.headers as Record<string, string>)['user-agent']).toBe(UA);
		expect(JSON.parse(init.body as string).payload.ip).toBe('8.8.8.8');
	});

	it('swallows network errors', async () => {
		const fetcher = vi.fn(async () => {
			throw new TypeError('network down');
		});
		await expect(send(env(), req('/'), fetcher as unknown as typeof fetch)).resolves.toBeUndefined();
	});

	it('gives up after the timeout', async () => {
		vi.useFakeTimers();
		try {
			const fetcher = (_u: unknown, init?: RequestInit) =>
				new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
			const done = send(env(), req('/'), fetcher as unknown as typeof fetch);
			await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 1);
			await expect(done).resolves.toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('the donation link', () => {
	it('forwards to the fundraiser and counts the click in the background', async () => {
		const c = ctx();
		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
		try {
			const assets = vi.fn(async () => ok());
			const res = await worker.fetch(req('/give?from=splash&utm_source=facebook&x=1'), env(assets), c);
			expect(res.status).toBe(302);
			expect(res.headers.get('location')).toBe(GIVE_URL);
			expect(res.headers.get('cache-control')).toBe('no-store');
			expect(assets).not.toHaveBeenCalled();
			await Promise.all(c.waits);
			expect(fetchSpy).toHaveBeenCalledOnce();
			const sent = JSON.parse(fetchSpy.mock.calls[0][1]!.body as string);
			expect(sent.payload).toMatchObject({ url: '/?utm_source=facebook', name: 'give-click', data: { place: 'splash' } });
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it('still forwards when it does not count', async () => {
		for (const r of [req('/give', nav, 'HEAD'), req('/give', { ...nav, 'sec-purpose': 'prefetch' })]) {
			const c = ctx();
			const res = await worker.fetch(r, env(), c);
			expect(res.headers.get('location')).toBe(GIVE_URL);
			expect(c.waits).toHaveLength(0);
		}
	});

	it('names the place and drops the referrer', () => {
		const p = giveClick(req('/give?from=elsewhere', { ...nav, referer: 'https://lockuppdfs.com/' }), 'id').payload;
		expect(p).toMatchObject({ url: '/', name: 'give-click', data: { place: 'other' } });
		expect(p.referrer).toBeUndefined();
		expect(giveClick(req('/give?from=done'), 'id').payload.data).toEqual({ place: 'done' });
	});

	it('goes where the link in site.ts says', () => {
		expect(readFileSync('src/lib/site/site.ts', 'utf8')).toContain(`href: '${GIVE_URL}', via: '/give'`);
	});
});

describe('the Worker', () => {
	it('returns the assets response itself, untouched, and counts in the background', async () => {
		const original = new Response('<!doctype html>', {
			status: 200,
			headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'; connect-src 'self'" }
		});
		const c = ctx();
		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
		try {
			const res = await worker.fetch(req('/'), env(async () => original), c);
			expect(res).toBe(original);
			expect(c.waits).toHaveLength(1);
			await Promise.all(c.waits);
			expect(fetchSpy).toHaveBeenCalledOnce();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it('does not count redirects, 404s or non-navigations, and passes them through', async () => {
		for (const [r, res] of [
			[req('/privacy/'), new Response(null, { status: 307, headers: { location: '/privacy' } })],
			[req('/'), new Response('gone', { status: 404 })],
			[req('/', { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty' }), ok()]
		] as const) {
			const c = ctx();
			expect(await worker.fetch(r, env(async () => res), c)).toBe(res);
			expect(c.waits).toHaveLength(0);
		}
	});

	it('a dead counter never breaks the page', async () => {
		const c = ctx();
		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
		try {
			const res = await worker.fetch(req('/kit'), env(), c);
			expect(res.status).toBe(200);
			await expect(Promise.all(c.waits)).resolves.toBeDefined();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it('without configuration it only serves', async () => {
		const c = ctx();
		const e = { ...env(), UMAMI_URL: '' };
		expect((await worker.fetch(req('/'), e, c)).status).toBe(200);
		expect(c.waits).toHaveLength(0);
	});
});

describe('tool use (/use)', () => {
	const ORIGIN = 'https://lockuppdfs.com';
	function use(body: string, headers: Record<string, string> = { origin: ORIGIN }, method = 'POST'): Request {
		return new Request(`${ORIGIN}/use`, {
			method,
			headers: { 'content-type': 'text/plain;charset=UTF-8', 'user-agent': UA, ...headers },
			body: method === 'GET' || method === 'HEAD' ? undefined : body
		});
	}

	async function run(r: Request, e: Env = env()) {
		const c = ctx();
		const assets = vi.fn(async () => ok());
		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
		try {
			const res = await worker.fetch(r, { ...e, ASSETS: { fetch: assets } }, c);
			await Promise.all(c.waits);
			return { res, waits: c.waits.length, sent: fetchSpy.mock.calls.map((x) => JSON.parse(x[1]!.body as string)), assets };
		} finally {
			fetchSpy.mockRestore();
		}
	}

	it('counts a listed name from this site as one named event, and answers 204 with nothing', async () => {
		const { res, sent, assets } = await run(use('{"name":"tool-signature"}', { origin: ORIGIN, referer: `${ORIGIN}/`, 'cf-connecting-ip': '8.8.8.8' }));
		expect(res.status).toBe(204);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await res.text()).toBe('');
		expect(assets).not.toHaveBeenCalled();
		expect(sent).toHaveLength(1);
		expect(sent[0].payload).toEqual({
			website: 'db6c50b3-aad5-4f1a-ab5a-aa8f5262b520',
			hostname: 'lockuppdfs.com',
			url: '/',
			title: '',
			ip: '8.8.8.8',
			userAgent: UA,
			name: 'tool-signature'
		});
	});

	it('also counts with Sec-Fetch-Site same-origin and no Origin header', async () => {
		const { sent } = await run(use('{"name":"export-done"}', { 'sec-fetch-site': 'same-origin' }));
		expect(sent.map((s) => s.payload.name)).toEqual(['export-done']);
	});

	it('answers 204 and counts nothing for an unknown name, another origin, a large body or bad JSON', async () => {
		for (const r of [
			use('{"name":"report.pdf"}'),
			use('{"name":["open-pdf"]}'),
			use('{"name":"open-pdf"}', { origin: 'https://evil.example' }),
			use('{"name":"open-pdf"}', { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }),
			use('{"name":"open-pdf"}', { 'sec-fetch-site': 'cross-site' }),
			use('{"name":"open-pdf"}', {}),
			use(`{"name":"open-pdf","pad":"${'x'.repeat(200)}"}`),
			use('{"name":"open-pdf"'),
			use('open-pdf'),
			use('')
		]) {
			const { res, waits } = await run(r);
			expect(res.status).toBe(204);
			expect(res.headers.get('cache-control')).toBe('no-store');
			expect(waits).toBe(0);
		}
	});

	it('answers GET and HEAD with 204 and counts nothing', async () => {
		for (const method of ['GET', 'HEAD']) {
			const { res, waits } = await run(use('', { origin: ORIGIN }, method));
			expect(res.status).toBe(204);
			expect(waits).toBe(0);
		}
	});

	it('a dead counter, or none configured, still answers 204', async () => {
		const c = ctx();
		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
		try {
			const res = await worker.fetch(use('{"name":"find-used"}'), env(), c);
			expect(res.status).toBe(204);
			await expect(Promise.all(c.waits)).resolves.toBeDefined();
		} finally {
			fetchSpy.mockRestore();
		}
		const { res, waits } = await run(use('{"name":"find-used"}'), { ...env(), UMAMI_WEBSITE_ID: '' });
		expect(res.status).toBe(204);
		expect(waits).toBe(0);
	});

	it('names only what the app may send, and the plain site has no Worker', () => {
		expect(USAGE_EVENTS.length).toBeGreaterThan(10);
		for (const name of USAGE_EVENTS) expect(name).toMatch(/^[a-z]+(-[a-z]+)+$/);
		expect(new Set(USAGE_EVENTS).size).toBe(USAGE_EVENTS.length);
		expect(readFileSync('wrangler.lockup.jsonc', 'utf8')).toContain('"/use"');
		expect(readFileSync('wrangler.jsonc', 'utf8')).not.toContain('"main"');
	});
});
