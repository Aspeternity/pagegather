import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import {
  EngineError,
  checkFlare,
  collectionEngines,
  engineDefaults,
  normalizeSettings,
  resolveCdpWebSocketUrl,
  validateSettings,
} from '../src/collection-engines.mjs';
import { create99csw } from '../src/sources/99csw.mjs';
import { openLibrary } from '../src/library.mjs';

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

test('engine choices, fallbacks and FlareSolverr options are validated and persist across library restarts', async t => {
  const ids = ['hetushu', '99csw'];
  const input = {
    ...engineDefaults,
    cdp: 'http://browser:9222/',
    flare: 'http://flare:8191/v1/',
    flareTimeoutSeconds: 45,
    flareConcurrency: 2,
    flareSession: true,
    flareSessionTtlMinutes: 20,
    flareReuseCookies: true,
    sources: { hetushu: 'cdp', '99csw': 'flare' },
    fallbacks: { hetushu: 'flare', '99csw': 'cdp' },
  };
  const saved = validateSettings(input, ids);
  assert.equal(saved.flare, 'http://flare:8191');
  assert.equal(saved.cdp, 'http://browser:9222');
  assert.deepEqual(saved.sources, { hetushu: 'cdp', '99csw': 'flare' });
  assert.deepEqual(saved.fallbacks, { hetushu: 'flare', '99csw': 'cdp' });

  const normalized = normalizeSettings({ cdp: 'http://browser:9222', sources: { hetushu: 'cdp' } });
  assert.equal(normalized.flareSession, true);
  assert.equal(normalized.flareTimeoutSeconds, 60);
  assert.deepEqual(normalized.fallbacks, {});

  for (const change of [
    { cdp: '' },
    { flare: '' },
    { connectSeconds: 25, totalSeconds: 10 },
    { concurrency: 0 },
    { flareTimeoutSeconds: 10 },
    { flareConcurrency: 6 },
    { flareSessionTtlMinutes: 1 },
    { geoip: 'true' },
    { flareSession: 'yes' },
    { flareReuseCookies: 1 },
    { cdp: 'http://user:pass@browser:9222' },
    { cdp: 'ws://example.test/' },
    { sources: { other: 'cdp' } },
    { sources: { hetushu: 'cdp' }, fallbacks: { hetushu: 'cdp' } },
    { sources: { hetushu: 'native' }, fallbacks: { hetushu: 'native' } },
    { sources: { hetushu: 'native', '99csw': 'native' }, fallbacks: { hetushu: 'flare' }, flare: '' },
    { sources: { hetushu: 'native', '99csw': 'native' }, fallbacks: { hetushu: 'cdp' }, cdp: '' },
  ]) {
    assert.throws(() => validateSettings({ ...input, ...change }, ids), `Expected validation error for ${JSON.stringify(change)}`);
  }

  const dir = await mkdtemp(join(tmpdir(), 'pagegather-engines-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = openLibrary(dir);
  assert.equal(first.engineSettings(), null);
  first.saveEngineSettings(saved);
  first.close();
  const second = openLibrary(dir);
  try { assert.deepEqual(second.engineSettings(), saved); } finally { second.close(); }
});

test('resolveCdpWebSocketUrl rewrites loopback WebSocket URLs for remote CDP hosts', () => {
  assert.equal(
    resolveCdpWebSocketUrl('http://cloakbrowser:9222', 'ws://127.0.0.1:9222/devtools/browser/abc'),
    'ws://cloakbrowser:9222/devtools/browser/abc',
  );
  assert.equal(
    resolveCdpWebSocketUrl('https://proxy.example.test/cdp', 'ws://localhost:9222/devtools/browser/abc'),
    'wss://proxy.example.test/cdp/devtools/browser/abc',
  );
  assert.equal(
    resolveCdpWebSocketUrl('http://127.0.0.1:12345', 'ws://127.0.0.1:54321/devtools/browser/abc'),
    'ws://127.0.0.1:54321/devtools/browser/abc',
  );
  assert.equal(
    resolveCdpWebSocketUrl('http://cloakbrowser:9222', 'ws://10.0.0.5:9222/fingerprint/7/devtools/browser/abc'),
    'ws://10.0.0.5:9222/fingerprint/7/devtools/browser/abc',
  );
  assert.throws(() => resolveCdpWebSocketUrl('http://cloakbrowser:9222', 'http://127.0.0.1:9222/bad'));
  assert.throws(() => resolveCdpWebSocketUrl('http://cloakbrowser:9222', 'ws://user:pass@cloakbrowser:9222/bad'));
});

test('FlareSolverr reports readiness only for its service status response', async t => {
  const base = await serve(t, (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/' ? { msg: 'FlareSolverr is ready!', version: '3.4' } : { ok: true }));
  });
  assert.deepEqual(await checkFlare(base, AbortSignal.timeout(2000)), { version: '3.4' });
  await assert.rejects(checkFlare(base + '/other', AbortSignal.timeout(2000)), /FlareSolverr/u);
});

test('FlareSolverr manages sessions, fetches pages, reuses cookies for subresources and handles proxy mode', async t => {
  const siteHits = [];
  const site = await serve(t, (req, res) => {
    siteHits.push({ url: req.url, cookie: req.headers.cookie, ua: req.headers['user-agent'], referer: req.headers.referer, xrw: req.headers['x-requested-with'] });
    const hasClearance = (req.headers.cookie ?? '').includes('cf_clearance=ok123');
    if (!hasClearance) {
      res.writeHead(403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }).end('<title>Just a moment...</title>');
      return;
    }
    if (req.url === '/book/r1.json') {
      res.writeHead(204, { token: 'order-token' }).end();
    } else if (req.url === '/cover.png') {
      res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from([137, 80, 78, 71]));
    } else {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<p>direct:${req.url}:${req.headers.referer ?? ''}</p>`);
    }
  });

  const sessions = new Set();
  const flareCalls = [];
  let expireSessionOnce = false;

  const flare = await serve(t, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/') {
      res.end(JSON.stringify({ msg: 'FlareSolverr is ready!', version: '3.4.1' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1') {
      const body = await readJson(req);
      flareCalls.push(body);
      assert.equal(body.headers, undefined, 'FlareSolverr v3 must not receive custom headers');
      assert.equal(body.userAgent, undefined, 'FlareSolverr v3 must not receive userAgent');

      if (body.cmd === 'sessions.list') {
        res.end(JSON.stringify({ status: 'ok', message: '', sessions: [...sessions], version: '3.4.1' }));
        return;
      }
      if (body.cmd === 'sessions.create') {
        sessions.add(body.session);
        res.end(JSON.stringify({ status: 'ok', message: 'Session created successfully.', session: body.session }));
        return;
      }
      if (body.cmd === 'sessions.destroy') {
        sessions.delete(body.session);
        res.end(JSON.stringify({ status: 'ok', message: 'The session has been removed.' }));
        return;
      }
      if (body.cmd === 'request.get') {
        if (body.session && expireSessionOnce) {
          expireSessionOnce = false;
          sessions.delete(body.session);
          res.statusCode = 500;
          res.end(JSON.stringify({ status: 'error', message: `Error: The session '${body.session}' does not exist.` }));
          return;
        }
        if (body.session && !sessions.has(body.session)) {
          res.statusCode = 500;
          res.end(JSON.stringify({ status: 'error', message: `Error: The session '${body.session}' does not exist.` }));
          return;
        }
        if (body.url.endsWith('/cross-redirect')) {
          res.end(JSON.stringify({
            status: 'ok',
            solution: { url: 'https://other.example.test/evil', status: 200, headers: {}, response: 'bad', cookies: [], userAgent: 'FlareUA/1.0' },
          }));
          return;
        }
        const solution = {
          url: body.url,
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' },
          cookies: [{ name: 'cf_clearance', value: 'ok123', domain: '127.0.0.1', path: '/', expiry: Math.floor(Date.now() / 1000) + 3600 }],
          userAgent: 'FlareUA/1.0',
        };
        if (!body.returnOnlyCookies) solution.response = `<p>flaresolverr:${new URL(body.url).pathname}</p>`;
        res.end(JSON.stringify({ status: 'ok', message: 'Challenge solved!', solution }));
        return;
      }
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ status: 'error', message: 'not found' }));
  });

  let config = { ...engineDefaults, flare, sources: { hetushu: 'flare', '99csw': 'flare' } };
  const engines = collectionEngines(() => config);
  t.after(() => engines.close());

  const probed = await engines.testFlare(config);
  assert.deepEqual(probed, { version: '3.4.1', sessions: 0 });

  // First HTML request goes through FlareSolverr and creates persistent session + caches cookies
  const first = await engines.fetcher('hetushu')(`${site}/book/1.html`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(await first.text(), '<p>flaresolverr:/book/1.html</p>');
  assert.equal(sessions.size, 1);

  // Second HTML request reuses cached cookies directly (fast path, preserves referer)
  const second = await engines.fetcher('hetushu')(`${site}/book/2.html`, {
    headers: { referer: `${site}/book/index.html` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(await second.text(), `<p>direct:/book/2.html:${site}/book/index.html</p>`);
  assert.equal(flareCalls.filter(c => c.cmd === 'request.get').length, 1);

  // Subresources (204 XHR + binary image) reuse cookies and UA seamlessly
  const tokenRes = await engines.fetcher('hetushu')(`${site}/book/r1.json`, {
    headers: { 'x-requested-with': 'XMLHttpRequest', referer: `${site}/book/1.html` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(tokenRes.status, 204);
  assert.equal(tokenRes.headers.get('token'), 'order-token');

  const imgRes = await engines.fetcher('hetushu')(`${site}/cover.png`, {
    binary: true,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), Buffer.from([137, 80, 78, 71]));
  assert.equal(siteHits.at(-1).ua, 'FlareUA/1.0');

  // When flareReuseCookies is false, HTML requests always go to FlareSolverr and auto-recover expired sessions
  config = { ...config, flareReuseCookies: false };
  expireSessionOnce = true;
  const third = await engines.fetcher('hetushu')(`${site}/book/3.html`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(await third.text(), '<p>flaresolverr:/book/3.html</p>');

  // Cross-origin redirect in solution.url is rejected when redirect === 'error'
  await assert.rejects(
    engines.fetcher('hetushu')(`${site}/cross-redirect`, { redirect: 'error', signal: AbortSignal.timeout(5000) }),
    /跨域重定向/u,
  );

  // Reset destroys persistent FlareSolverr sessions
  await engines.reset();
  assert.equal(sessions.size, 0);
});

test('auto-fallback switches from blocked native fetch to FlareSolverr and activates sticky lease', async t => {
  let nativeBlockedHits = 0;
  const site = await serve(t, (req, res) => {
    if (req.url === '/challenge-200') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html><head><title>Just a moment...</title></head></html>');
      return;
    }
    nativeBlockedHits++;
    res.writeHead(403, { 'cf-mitigated': 'challenge', 'cf-ray': '1234567890abcdef-HKG' }).end('blocked');
  });

  let flareRequests = 0;
  const flare = await serve(t, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/v1') {
      const body = await readJson(req);
      if (body.cmd === 'sessions.create' || body.cmd === 'sessions.destroy') {
        res.end(JSON.stringify({ status: 'ok', message: 'ok' }));
        return;
      }
      if (body.cmd === 'request.get') {
        flareRequests++;
        res.end(JSON.stringify({
          status: 'ok',
          solution: {
            url: body.url,
            status: 200,
            headers: { 'content-type': 'text/html' },
            response: `<p>solved:${new URL(body.url).pathname}</p>`,
            cookies: [],
            userAgent: 'FlareUA/2.0',
          },
        }));
        return;
      }
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ status: 'error' }));
  });

  const config = {
    ...engineDefaults,
    flare,
    flareReuseCookies: false,
    sources: { '99csw': 'native', hetushu: 'native' },
    fallbacks: { '99csw': 'flare', hetushu: 'flare' },
  };
  const engines = collectionEngines(() => config);
  t.after(() => engines.close());

  const initialTimeout = engines.timeout('99csw');
  assert.ok(initialTimeout > config.flareTimeoutSeconds * 1000);

  // First call hits native (403) -> falls back to FlareSolverr -> activates sticky lease
  const first = await engines.fetcher('99csw')(`${site}/book/1.htm`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(await first.text(), '<p>solved:/book/1.htm</p>');
  assert.equal(nativeBlockedHits, 1);
  assert.equal(flareRequests, 1);
  assert.equal(engines.status().activeFallbacks['99csw']?.engine, 'flare');
  assert.equal(engines.timeout('99csw'), (config.flareTimeoutSeconds + 15) * 1000);

  // Second call uses sticky fallback directly without hitting native again
  const second = await engines.fetcher('99csw')(`${site}/book/2.htm`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(await second.text(), '<p>solved:/book/2.htm</p>');
  assert.equal(nativeBlockedHits, 1);
  assert.equal(flareRequests, 2);

  // 200 OK HTML challenge page ("Just a moment...") also triggers fallback
  const challenge = await engines.fetcher('hetushu')(`${site}/challenge-200`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(await challenge.text(), '<p>solved:/challenge-200</p>');
  assert.equal(engines.status().activeFallbacks.hetushu?.engine, 'flare');

  // Reset clears sticky leases
  await engines.reset();
  assert.deepEqual(engines.status().activeFallbacks, {});
});

test('FlareSolverr disables direct cookie reuse automatically when direct requests fail and surfaces EngineError in adapters', async t => {
  let directHits = 0;
  const site = await serve(t, (_req, res) => {
    directHits++;
    res.writeHead(403, { 'cf-mitigated': 'challenge' }).end('direct-ip-blocked');
  });
  let flareHits = 0;
  const flare = await serve(t, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/v1') {
      const body = await readJson(req);
      if (body.cmd === 'request.get') {
        flareHits++;
        res.end(JSON.stringify({
          status: 'ok',
          solution: {
            url: body.url,
            status: 200,
            headers: { 'content-type': 'text/html' },
            response: `<p>proxy:${new URL(body.url).pathname}</p>`,
            cookies: [{ name: 'cf_clearance', value: 'proxy-only', domain: '127.0.0.1', path: '/' }],
            userAgent: 'FlareProxy/1.0',
          },
        }));
        return;
      }
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ status: 'error' }));
  });

  const config = {
    ...engineDefaults,
    flare,
    flareSession: false,
    flareReuseCookies: true,
    sources: { '99csw': 'flare' },
  };
  const engines = collectionEngines(() => config);
  t.after(() => engines.close());

  // Call 1 solves via FlareSolverr; call 2 tries direct once, gets 403 -> disables direct cookie reuse & falls back to /v1; call 3 skips direct completely!
  assert.equal(await (await engines.fetcher('99csw')(`${site}/1.htm`, { redirect: 'error', signal: AbortSignal.timeout(5000) })).text(), '<p>proxy:/1.htm</p>');
  assert.equal(await (await engines.fetcher('99csw')(`${site}/2.htm`, { redirect: 'error', signal: AbortSignal.timeout(5000) })).text(), '<p>proxy:/2.htm</p>');
  assert.equal(await (await engines.fetcher('99csw')(`${site}/3.htm`, { redirect: 'error', signal: AbortSignal.timeout(5000) })).text(), '<p>proxy:/3.htm</p>');
  assert.equal(directHits, 1);
  assert.equal(flareHits, 3);

  // Adapter surfaces EngineError messages directly instead of masking them
  const broken99 = create99csw({
    requestGap: 0,
    fetcher: async () => { throw new EngineError('FlareSolverr 请求失败：无法连接'); },
  });
  await assert.rejects(broken99.search('测试'), /FlareSolverr 请求失败：无法连接/u);
});

test('CDP reads through remote Chromium, preserves raw HTML and cookies, blocks redirects and disconnects cleanly', { skip: !process.env.TEST_CHROMIUM }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pagegather-cdp-'));
  const remote = await chromium.launchPersistentContext(dir, {
    executablePath: process.env.TEST_CHROMIUM, headless: true, args: ['--remote-debugging-port=0'],
  });
  t.after(async () => { await remote.close(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const [port] = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/u);
  let discoveries = 0;
  const proxy = await serve(t, async (req, res) => {
    assert.equal(req.url, '/json/version?geoip=true');
    discoveries++;
    res.end(await (await fetch('http://127.0.0.1:' + port + '/json/version')).text());
  });
  let redirected = false;
  let lastNavMode = '';
  const site = await serve(t, (req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/forbidden' }).end();
    } else if (req.url === '/forbidden') {
      redirected = true;
      res.end();
    } else if (req.url === '/mutated') {
      lastNavMode = req.headers['sec-fetch-mode'] ?? '';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'session_ok=1; Path=/' })
        .end('<div id="x">RAW</div><script>document.getElementById("x").textContent="MUTATED"</script>');
    } else if (req.url === '/order') {
      res.writeHead(204, { token: 'order-token', 'x-cookie': req.headers.cookie ?? '' }).end();
    } else if (req.url === '/image') {
      res.writeHead(200, { 'x-cookie': req.headers.cookie ?? '' }).end(Buffer.from([0, 255, 1]));
    } else if (req.url === '/blocked-native') {
      if ((req.headers['sec-fetch-mode'] ?? '') === 'navigate') res.end('cdp-allowed');
      else res.writeHead(403, { 'cf-mitigated': 'challenge' }).end('blocked');
    } else {
      res.end(`${req.headers.referer ?? 'no referrer'}|${req.headers.cookie ?? ''}`);
    }
  });

  const config = {
    ...engineDefaults,
    geoip: true,
    cdp: proxy,
    sources: { hetushu: 'cdp', '99csw': 'native' },
    fallbacks: { '99csw': 'cdp' },
  };
  const engines = collectionEngines(() => config);
  t.after(() => engines.close());
  const get = (path, extra = {}) => engines.fetcher('hetushu')(site + path, {
    headers: { referer: site + '/book', ...extra.headers },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    ...extra,
  });

  const info = await engines.testCdp(config);
  assert.ok(info.version && info.timezone && info.locale);

  // Real navigation returns RAW unmodified HTML bytes and sets cookie in reused context
  const mutated = await get('/mutated');
  assert.equal(lastNavMode, 'navigate');
  assert.match(await mutated.text(), /RAW/u);

  // Subsequent navigation, 204 XHR, and binary image reuse the context cookie cleanly
  const [html, token, image] = await Promise.all([
    get('/chapter'),
    get('/order', { headers: { 'x-requested-with': 'XMLHttpRequest' } }),
    get('/image'),
  ]);
  assert.equal(await html.text(), `${site}/book|session_ok=1`);
  assert.equal(token.status, 204);
  assert.equal(token.headers.get('token'), 'order-token');
  assert.match(token.headers.get('x-cookie') ?? '', /session_ok=1/u);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from([0, 255, 1]));
  assert.match(image.headers.get('x-cookie') ?? '', /session_ok=1/u);

  // Redirect is blocked before /forbidden is ever contacted
  await assert.rejects(get('/redirect'));
  assert.equal(redirected, false);

  // Auto-fallback from blocked native fetch to CDP succeeds
  const fallbackRes = await engines.fetcher('99csw')(site + '/blocked-native', { redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert.equal(await fallbackRes.text(), 'cdp-allowed');
  assert.equal(engines.status().activeFallbacks['99csw']?.engine, 'cdp');

  // Pooled context reused single discovery across all collection calls (+1 for testCdp)
  assert.equal(discoveries, 2);

  // Closing/resetting cleans up PageGather's context without closing the remote browser
  await engines.close();
  assert.equal(await remote.pages()[0].evaluate(() => 1), 1);
});
