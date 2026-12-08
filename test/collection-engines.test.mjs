import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import express from 'express';
import { chromium } from 'playwright-core';
import {
  EngineError,
  checkFlare,
  collectionEngines,
  collectionPage,
  engineDefaults,
  looksLikeChallengeHtml,
  normalizeSettings,
  parseRetryAfterSeconds,
  readResponseText,
  resolveCdpWebSocketUrl,
  sanitizeHeaderForLog,
  sanitizeNavErrorForLog,
  sanitizeUrlForLog,
  validateSettings,
} from '../src/collection-engines.mjs';
import { maxImageSize } from '../src/assets.mjs';
import { create99csw } from '../src/sources/99csw.mjs';
import { createHetushu } from '../src/sources/hetushu.mjs';
import { openLibrary } from '../src/library.mjs';
import { createSourceSearch } from '../src/source-search.mjs';

const paginated99cswSearch = await readFile(new URL('./fixtures/99csw-paginated-search.html', import.meta.url), 'utf8');

async function serve(t, handler) {
  const server = createServer(handler);
  const blockedBrowserPorts = new Set([6000, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
  for (;;) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    if (!blockedBrowserPorts.has(server.address().port)) break;
    await new Promise(resolve => server.close(resolve));
  }
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function fixtureSearchTransport(send, site) {
  return async (value, options) => {
    const url = new URL(value);
    const fixtureUrl = site + url.pathname + url.search;
    const asSiteUrl = value => {
      const observed = new URL(value || fixtureUrl);
      return observed.origin === site ? new URL(observed.pathname + observed.search, url).href : observed.href;
    };
    const response = await send(fixtureUrl, {
      ...options, classifyPage: (html, finalUrl) => options.classifyPage(html, asSiteUrl(finalUrl)),
    });
    const meta = collectionPage(response);
    if (meta.url) meta.url = asSiteUrl(meta.url);
    if (response.url) Object.defineProperty(response, 'url', { value: asSiteUrl(response.url) });
    return response;
  };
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

test('diagnostics keep the origin, media type and recognized browser code while redacting upstream data', () => {
  assert.equal(sanitizeUrlForLog('https://user:pw@fixture.test/path-secret?q=secret#fragment'), 'https://fixture.test/<redacted>?<redacted>');
  assert.equal(sanitizeUrlForLog('//user:pw@fixture.test/path-secret?q=secret#fragment'), '//fixture.test/<redacted>?<redacted>');
  assert.equal(sanitizeUrlForLog('/path-secret?q=secret#fragment'), '<redacted>?<redacted>');
  assert.equal(sanitizeUrlForLog('ws://fixture.test/devtools/browser/private-id'), 'ws:<redacted>');
  assert.equal(sanitizeHeaderForLog('text/html; token=secret'), 'text/html');
  assert.equal(sanitizeHeaderForLog('text/html\r\n\tother'), '<redacted>');
  assert.equal(sanitizeNavErrorForLog('page.goto: net::ERR_TIMED_OUT at https://user:pw@fixture.test/path-secret?q=secret\nCall log:\nsecret'), 'ERR_TIMED_OUT');
  assert.equal(sanitizeNavErrorForLog('Authorization: Bearer opaque-secret'), '<redacted>');
  assert.equal(parseRetryAfterSeconds('42'), 42);
  assert.equal(parseRetryAfterSeconds('Tue, 08 Dec 2026 00:00:10 GMT', Date.UTC(2026, 11, 8)), 10);
  assert.equal(parseRetryAfterSeconds('invalid'), null);
});

test('passive Cloudflare scripts and a generic access-denied title are not challenge pages', () => {
  assert.equal(looksLikeChallengeHtml('<title>Library</title><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>'), false);
  assert.equal(looksLikeChallengeHtml('<title>Library</title><p>window._cf_chl_opt is mentioned here</p>'), false);
  assert.equal(looksLikeChallengeHtml('<title>Access denied</title>'), false);
  assert.equal(looksLikeChallengeHtml('<title>Library</title><!-- <title>Just a moment...</title> -->'), false);
  assert.equal(looksLikeChallengeHtml('<script type="application/json">window._cf_chl_opt = {}</script>'), false);
  assert.equal(looksLikeChallengeHtml('<title>Just a moment...</title>'), true);
  assert.equal(looksLikeChallengeHtml('<script>window._cf_chl_opt = { cvId: "fixture" };</script>'), true);
});

test('native fallback and FlareSolverr prioritize valid business HTML and classify terminal results', async t => {
  const challenge = '<title>Just a moment...</title>';
  const valid = '<div id="content">Chapter about window._cf_chl_opt</div>'
    + '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>';
  const headers = { 'content-type': 'text/html' };
  const validate = text => text.startsWith('<div id="content">');
  const site = await serve(t, (_req, res) => res.writeHead(200, headers).end('\uFEFF' + valid));
  let flareCalls = 0;
  const flare = await serve(t, async (req, res) => {
    flareCalls++;
    const { url } = await readJson(req);
    const path = new URL(url).pathname;
    const solution = { url, status: 200, headers, response: '\uFEFF' + valid };
    let data = { status: 'ok', solution, startTimestamp: 50, endTimestamp: 57 };
    switch (path) {
      case '/challenge':
        solution.headers = { ...headers, 'cf-mitigated': 'Challenge', 'retry-after': '19' };
        solution.response = challenge;
        break;
      case '/missing': delete solution.status; break;
      case '/invalid': solution.status = 101; break;
      case '/invalid-body': delete solution.response; solution.headers = {}; break;
      case '/http-503': solution.status = 503; solution.headers = {}; break;
      case '/timeout/path-secret':
        data = { status: 'error', message: 'Challenge timed out\nAuthorization: Bearer service-secret; Cookie: session=cookie-secret' };
        break;
    }
    res.end(JSON.stringify(data));
  });
  const logs = [];
  const config = {
    ...engineDefaults, flare, flareSession: false, flareReuseCookies: false,
    sources: { hetushu: 'native', '99csw': 'flare' }, fallbacks: { hetushu: 'flare' },
  };
  const engines = collectionEngines(() => config, { logger: { warn: line => logs.push(line), debug: line => logs.push(line) } });
  t.after(() => engines.close());
  const native = await engines.fetcher('hetushu')(site + '/native', { validate });
  assert.equal(await native.text(), valid);
  assert.equal(flareCalls, 0);
  assert.deepEqual(engines.status().activeFallbacks, {});
  const get = path => engines.fetcher('99csw')(site + path, { validate });
  const solved = await get('/solved');
  assert.equal(Buffer.from(await solved.arrayBuffer()).toString(), valid);
  await assert.rejects(get('/challenge?token=flare-secret'), {
    reason: 'access_challenge', httpStatus: 200, retryAfter: 19,
  });
  for (const path of ['/missing', '/invalid', '/invalid-body']) {
    await assert.rejects(get(path), { reason: 'engine_response_error' });
  }
  assert.equal((await get('/http-503')).status, 503);
  await assert.rejects(get('/timeout/path-secret'), {
    reason: 'page_load_timeout',
    message: 'FlareSolverr 请求超时，请检查服务负载或调大超时设置。',
  });
  assert.ok(logs.some(line => /code=access_challenge.*page_ms=7/u.test(line)));
  assert.doesNotMatch(logs.join('\n'), /flare-secret|service-secret|cookie-secret|path-secret/u);
});

test('an explicit Cloudflare challenge overrides a positive validator in native fallback and FlareSolverr', async t => {
  const body = '<div id="fixture">Valid-looking content</div>';
  const headers = { 'content-type': 'text/html', 'cf-mitigated': 'Challenge', 'retry-after': '19' };
  const validate = html => html.includes('id="fixture"');
  const site = await serve(t, (_req, res) => res.writeHead(200, headers).end(body));
  let flareCalls = 0;
  const flare = await serve(t, async (req, res) => {
    flareCalls++;
    const { url } = await readJson(req);
    const challenged = new URL(url).pathname === '/challenged';
    res.end(JSON.stringify({ status: 'ok', solution: {
      url, status: 200, headers: challenged ? headers : { 'content-type': 'text/html' },
      response: challenged ? body : body + '<p>fallback response</p>',
    } }));
  });
  const config = {
    ...engineDefaults, flare, flareSession: false, flareReuseCookies: false,
    sources: { nativeFixture: 'native', flareFixture: 'flare' }, fallbacks: { nativeFixture: 'flare' },
  };
  const engines = collectionEngines(() => config, { logger: { warn() {}, debug() {} } });
  t.after(() => engines.close());
  await t.test('native fallback checks the challenge header first', async () => {
    const result = await engines.fetcher('nativeFixture')(site + '/clear', { validate });
    assert.match(await result.text(), /fallback response/u);
    assert.equal(flareCalls, 1);
  });
  await t.test('FlareSolverr reports the current challenge despite the matching body', async () => {
    await assert.rejects(engines.fetcher('flareFixture')(site + '/challenged', { validate }), {
      reason: 'access_challenge', httpStatus: 200, retryAfter: 19,
    });
  });
});

test('a terminal business response only leases a fallback once a repeat on that engine returns valid content', async t => {
  let nativeCalls = 0;
  let flareCalls = 0;
  const site = await serve(t, (_req, res) => { nativeCalls++; res.writeHead(403).end(); });
  const flare = await serve(t, async (req, res) => {
    const { url } = await readJson(req);
    flareCalls++;
    const solution = flareCalls === 1
      ? { url: site + '/', status: 200, response: '<p>home</p>' }
      : { url, status: 200, response: '<p>results</p>' };
    res.end(JSON.stringify({ status: 'ok', solution }));
  });
  const config = { ...engineDefaults, flare, flareSession: false, flareReuseCookies: false, fallbacks: { fixture: 'flare' } };
  const engines = collectionEngines(() => config, { logger: { warn() {}, debug() {} } });
  t.after(() => engines.close());
  const classifyPage = (_html, finalUrl) => finalUrl === site + '/'
    ? { valid: false, terminal: true, type: 'home', reason: 'returned_to_home' }
    : { valid: true, type: 'search_results' };
  const first = await engines.fetcher('fixture')(site + '/search', { classifyPage });
  const home = collectionPage(first);
  assert.equal(home.assessment.type, 'home');
  assert.deepEqual(engines.status().activeFallbacks, {});
  await first.body.cancel();
  const second = await home.repeat({ attempt: 2 });
  assert.equal(await second.text(), '<p>results</p>');
  assert.equal(nativeCalls, 1);
  assert.equal(flareCalls, 2);
  assert.equal(engines.status().activeFallbacks.fixture?.engine, 'flare');
});

test('FlareSolverr upstream errors stay out of the engine and search API responses', { timeout: 15000 }, async t => {
  const flare = await serve(t, (req, res) => {
    if (req.url === '/') {
      res.end(JSON.stringify({ msg: 'FlareSolverr is ready!', version: '3.4.1' }));
      return;
    }
    res.writeHead(502).end(JSON.stringify({
      status: 'error',
      message: 'Upstream failed at https://user:password@fixture.test/path-token?token=query-secret\nCookie: session=cookie-secret',
    }));
  });
  const data = await mkdtemp(join(tmpdir(), 'pagegather-engine-api-'));
  const socket = createServer();
  const listening = once(socket, 'listening');
  socket.listen(0, '127.0.0.1');
  await listening;
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));

  const app = spawn(process.execPath, ['src/server.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, PORT: String(port), DATA_DIR: data },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stopped = once(app, 'close');
  t.after(async () => {
    app.kill();
    await stopped;
    await rm(data, { recursive: true, force: true, maxRetries: 3 });
  });
  await Promise.race([
    once(app.stdout, 'data'),
    stopped.then(([code]) => assert.fail(`Server exited before listening (${code})`)),
  ]);
  const base = `http://127.0.0.1:${port}`;
  const testResponse = await fetch(base + '/api/engines/flare/test', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flare }),
  });
  assert.equal(testResponse.status, 502);
  assert.deepEqual(await testResponse.json(), { error: 'FlareSolverr 请求失败（HTTP 502）。' });
  const settings = await fetch(base + '/api/engines', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...engineDefaults, flare, flareSession: false, sources: { hetushu: 'flare' } }),
  });
  assert.equal(settings.status, 200);
  const search = await fetch(base + '/api/search?q=sample&source=hetushu');
  const [source] = await search.json();
  assert.equal(source.error, 'FlareSolverr 请求失败（HTTP 502）。');
});

test('bounded reads accept the existing byte limit and cancel oversized native and compressed responses', async t => {
  const exact = new Response(Buffer.alloc(maxImageSize, 65));
  assert.equal((await readResponseText(exact)).length, maxImageSize);
  const firstChunk = Buffer.alloc(maxImageSize, 65);
  let cancellations = 0;
  const excessive = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(firstChunk);
      controller.enqueue(Uint8Array.of(65));
    },
    cancel() { cancellations++; },
  }), { headers: { 'content-type': 'text/html' } });
  for (const adapter of [create99csw, createHetushu]) {
    const source = adapter({ requestGap: 0, fetcher: async () => excessive() });
    await assert.rejects(source.search('样本'), { reason: 'response_too_large' });
  }
  assert.equal(cancellations, 2);

  const gzip = gzipSync(Buffer.alloc(maxImageSize + 1, 65));
  const site = await serve(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': gzip.length }).end(gzip);
  });
  await assert.rejects(readResponseText(await fetch(site)), { reason: 'response_too_large' });
  const flare = await serve(t, async (req, res) => {
    const { url } = await readJson(req);
    res.end(JSON.stringify({ status: 'ok', solution: { url, status: 200, response: '<p>fallback</p>' } }));
  });
  const config = {
    ...engineDefaults, flare, flareSession: false, sources: { hetushu: 'native' }, fallbacks: { hetushu: 'flare' },
  };
  const engines = collectionEngines(() => config);
  t.after(() => engines.close());
  const fallback = await engines.fetcher('hetushu')(site, { validate: text => text === '<p>fallback</p>' });
  assert.equal(await fallback.text(), '<p>fallback</p>');
});

test('FlareSolverr caps its JSON envelope before parsing and applies the existing limit to decoded HTML', async t => {
  const target = 'https://fixture.test';
  const atLimit = '\n'.repeat(maxImageSize);
  const flare = await serve(t, async (req, res) => {
    const { url } = await readJson(req);
    if (url.endsWith('/envelope')) {
      res.writeHead(200, { 'content-length': 100 * maxImageSize });
      res.flushHeaders();
      return;
    }
    const response = url.endsWith('/oversize') ? atLimit + 'x' : atLimit;
    res.end(JSON.stringify({ status: 'ok', solution: { url, status: 200, response } }));
  });
  const config = {
    ...engineDefaults, flare, flareSession: false, flareReuseCookies: false, sources: { hetushu: 'flare' },
  };
  const engines = collectionEngines(() => config, { logger: { warn() {}, debug() {} } });
  t.after(() => engines.close());
  const get = path => engines.fetcher('hetushu')(target + path, { signal: AbortSignal.timeout(5000) });
  await assert.rejects(get('/envelope'), { reason: 'response_too_large', stage: 'request_v1' });
  await assert.rejects(get('/oversize'), { reason: 'response_too_large', stage: 'size_limit' });
  assert.equal((await (await get('/exact')).arrayBuffer()).byteLength, maxImageSize);
});

test('source validators preserve successful business pages and surface genuine access errors', async () => {
  const hints = { 'cf-mitigated': 'Challenge', 'retry-after': '45' };
  const unexpectedPage = '<title>服务错误</title>';
  const challengePage = '<title>Just a moment...</title>';
  for (const [createSource, emptySearch] of [
    [create99csw, '<div id="right"><div>当前位置: 搜索 ( 共有 0 本有关于样本的图书 )</div></div>'],
    [createHetushu, '<p>没有找到作品</p>'],
  ]) {
    let body = emptySearch;
    let headers = {};
    let calls = 0;
    const source = createSource({ requestGap: 0, fetcher: async (_url, options) => {
      calls++;
      assert.equal(options.redirect, 'error');
      assert.equal(options.validate(emptySearch), true);
      assert.throws(() => options.validate(challengePage));
      return new Response(body, { headers });
    } });
    assert.deepEqual(await source.search('样本'), []);
    headers = {};
    body = unexpectedPage;
    await assert.rejects(source.search('样本'), /搜索/u);
    body = emptySearch;
    headers = hints;
    await assert.rejects(source.search('样本'), { reason: 'access_challenge', httpStatus: 200, retryAfter: 45 });
    if (source.id === '99csw') {
      await assert.rejects(source.search('样本'), { reason: 'access_challenge' });
      assert.equal(calls, 3);
    }
    const bodyChallenge = createSource({ requestGap: 0, fetcher: async () => new Response(challengePage) });
    await assert.rejects(bodyChallenge.search('样本'), { reason: 'access_challenge', httpStatus: 200 });
  }

  const denied = create99csw({ requestGap: 0, fetcher: async () => new Response('Forbidden', { status: 403 }) });
  await assert.rejects(denied.search('样本'), /HTTP 403/u);
  const upstream = new EngineError('浏览器验证超时', { reason: 'access_challenge', httpStatus: 403, retryAfter: 42 });
  let calls = 0;
  const paused = create99csw({ requestGap: 0, fetcher: async () => { calls++; throw upstream; } });
  await assert.rejects(paused.search('样本'), error => error === upstream);
  await assert.rejects(paused.search('样本'), error => error === upstream);
  assert.equal(calls, 1);
});

test('native fetch and FlareSolverr use the same 99csw paginated results parser', async t => {
  const site = await serve(t, (req, res) => {
    assert.equal(new URL(req.url, 'http://fixture.test').pathname, '/book/search.php');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(paginated99cswSearch);
  });
  let flareCalls = 0;
  const flare = await serve(t, async (req, res) => {
    flareCalls++;
    const { cmd, url } = await readJson(req);
    assert.equal(cmd, 'request.get');
    assert.equal(new URL(url).origin, site);
    const response = await fetch(url);
    res.end(JSON.stringify({ status: 'ok', solution: {
      url, status: response.status, headers: Object.fromEntries(response.headers), response: await response.text(),
    } }));
  });
  const config = {
    ...engineDefaults, flare, flareSession: false, flareReuseCookies: false,
    sources: { native99csw: 'native', flare99csw: 'flare' },
  };
  const engines = collectionEngines(() => config);
  t.after(() => engines.close());
  for (const id of ['native99csw', 'flare99csw']) {
    await t.test(id, async () => {
      const source = create99csw({ requestGap: 0, fetcher: fixtureSearchTransport(engines.fetcher(id), site) });
      const books = await source.search('盗墓笔记');
      assert.deepEqual(books.map(book => book.key), Array.from({ length: 15 }, (_, i) => `book/${101 + i}`));
    });
  }
  assert.equal(flareCalls, 1);
});

test('Hetushu validates substep chapter HTML and fetches its original token as a subresource', async () => {
  const source = createHetushu({
    requestGap: 0,
    fetcher: async (url, { validate, headers }) => {
      if (url.endsWith('/r1.json')) {
        assert.equal(validate, undefined);
        assert.equal(headers['x-requested-with'], 'XMLHttpRequest');
        return new Response(null, { status: 204, headers: { token: Buffer.from('0').toString('base64') } });
      }
      const chapter = '<body data-randomtype="substep" data-doctype="json"><div id="content"><h2>第一章</h2><div>正文</div></div></body>';
      assert.equal(validate(chapter), true);
      assert.throws(() => validate(chapter.replace('json', 'csv')), /顺序格式/u);
      assert.throws(() => validate(chapter.replace('第一章', '第二章')), /标题/u);
      return new Response(chapter);
    },
  });
  const chapter = await source.chapter({ title: '第一章', key: '1', url: 'https://www.hetushu.com/book/1/1.html' });
  assert.equal(chapter.content, '<p>正文</p>');
});

test('CDP reads raw HTML and cookies through real Chromium and cleans up the remote context', { skip: !process.env.TEST_CHROMIUM }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pagegather-cdp-'));
  const remote = await chromium.launchPersistentContext(dir, {
    executablePath: process.env.TEST_CHROMIUM, headless: true, viewport: null,
    args: ['--remote-debugging-port=0', '--window-size=1920,1080'],
  });
  t.after(async () => { await remote.close(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const [port] = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/u);
  let discoveries = 0;
  const proxy = await serve(t, async (req, res) => {
    assert.equal(req.url, '/json/version?geoip=true');
    discoveries++;
    res.end(await (await fetch('http://127.0.0.1:' + port + '/json/version')).text());
  });
  const cdpAddress = 'http://127.0.0.1:' + port;
  const listPages = async () => (await (await fetch(cdpAddress + '/json/list')).json())
    .filter(target => target.type === 'page').map(target => target.id).sort();
  const baselinePages = await listPages();
  let forbiddenHits = 0;
  const foreign = await serve(t, (_req, res) => { forbiddenHits++; res.end('foreign'); });
  let styleHits = 0;
  let frameHits = 0;
  let slowStarted;
  let viewport;
  let lastNavMode = '';
  const validPage = '<!doctype html><div id="content">正文 window._cf_chl_opt</div>';
  const html = (res, body, status = 200, headers = {}) =>
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(body);
  const redirect = (res, location, status = 307, headers = {}, body = '') =>
    res.writeHead(status, { location, ...headers }).end(body);
  const site = await serve(t, async (req, res) => {
    const { pathname: path, searchParams } = new URL(req.url, 'http://fixture.test');
    if (path === '/book/search.php') {
      if (searchParams.get('q') === '取消样本') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).write('<!doctype html><body>');
        slowStarted?.();
        return;
      }
      html(res, paginated99cswSearch);
    } else if (path === '/mutated') {
      lastNavMode = req.headers['sec-fetch-mode'] ?? '';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'session_ok=1; Path=/' })
        .end('<div id="x">RAW</div><script>document.getElementById("x").textContent="MUTATED"</script>');
    } else if (path === '/order') {
      res.writeHead(204, { token: 'order-token', 'x-cookie': req.headers.cookie ?? '' }).end();
    } else if (path === '/image') {
      res.writeHead(200, { 'x-cookie': req.headers.cookie ?? '' }).end(Buffer.from([0, 255, 1]));
    } else if (path === '/blocked-native') {
      if ((req.headers['sec-fetch-mode'] ?? '') === 'navigate') res.end('cdp-allowed');
      else res.writeHead(403, { 'cf-mitigated': 'challenge' }).end('blocked');
    } else if (path === '/valid' || path === '/slow-target') {
      if (path === '/slow-target') await new Promise(resolve => setTimeout(resolve, 750));
      html(res, validPage);
    } else if (path === '/challenged-business-document') {
      html(res, validPage, 200, { 'cf-mitigated': 'Challenge', 'retry-after': '19' });
    } else if (path === '/challenged-business-dom') {
      html(res, '<body><script>const book = document.createElement("div"); book.id = "content";'
        + 'book.textContent = "正文"; document.body.append(book); document.currentScript.remove();</script></body>',
      200, { 'cf-mitigated': 'Challenge', 'retry-after': '19' });
    } else if (path === '/redirect') {
      redirect(res, '/valid');
    } else if (path === '/redirect-text') {
      redirect(res, '/redirect', 307, { 'content-type': 'text/plain' }, 'redirecting');
    } else if (path === '/redirect-cookie') {
      if (req.headers.cookie?.includes('redirected=1')) html(res, validPage);
      else redirect(res, '/redirect-cookie', 307, { 'set-cookie': 'redirected=1; Path=/redirect-cookie' });
    } else if (path === '/recover') {
      redirect(res, '/challenge-then-redirect');
    } else if (path === '/challenge-then-redirect' || path === '/delayed-redirect') {
      const delay = path === '/delayed-redirect' ? 3700 : 200;
      html(res, `<title>Just a moment...</title><script>setTimeout(() => location.replace('/slow-redirect'), ${delay})</script>`,
        403, { 'cf-mitigated': 'challenge' });
    } else if (path === '/slow-redirect' || path === '/submit') {
      if (path === '/submit') assert.equal(req.method, 'POST');
      redirect(res, '/slow-target');
    } else if (path === '/waiting-redirect') {
      html(res, '<script>location.replace("/waiting-hop")</script>');
    } else if (path === '/waiting-hop') {
      redirect(res, '/waiting-target');
    } else if (path === '/waiting-target') {
      // Keep the redirect in flight until the client's own signal times out.
      return;
    } else if (path === '/inline') {
      html(res, '<script>location.assign("/slow-redirect")</script>');
    } else if (path === '/external') {
      html(res, '<script src="/navigate.js"></script>');
    } else if (path === '/navigate.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' }).end('location.replace("/slow-redirect")');
    } else if (path === '/post') {
      html(res, '<form method="post" action="/submit"></form><script>document.forms[0].submit()</script>');
    } else if (path === '/meta') {
      html(res, '<meta http-equiv="refresh" content="0; url=/valid">');
    } else if (path === '/dom') {
      html(res, '<div>努力加载中…</div><script>setTimeout(() => document.body.innerHTML = "<div id=content>正文</div>", 900)</script>');
    } else if (path === '/oversize-dom') {
      html(res, '<title>Loading...</title><div>努力加载中…</div>'
        + `<script>document.body.append('a'.repeat(${maxImageSize + 1}))</script>`);
    } else if (path === '/oversize.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': maxImageSize + 1 });
      res.flushHeaders();
    } else if (path === '/framed') {
      html(res, '<iframe src="/frame-redirect"></iframe><iframe src="/frame-foreign"></iframe>'
        + '<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/foreign-style.css">'
        + '<script>window.open("/popup"); addEventListener("load", async () => {'
        + 'await fetch("/viewport?w=" + innerWidth); document.body.dataset.ready = "yes"; })</script>'
        + '<div id="content">正文</div>');
    } else if (path === '/frame-redirect') {
      redirect(res, '/frame', 302);
    } else if (path === '/frame') {
      frameHits++;
      html(res, '<p>Child frame</p>');
    } else if (path === '/style.css') {
      styleHits++;
      res.writeHead(200, { 'content-type': 'text/css' }).end('body { color: #555 }');
    } else if (path === '/viewport') {
      viewport = Number(new URL(req.url, 'http://fixture.test').searchParams.get('w'));
      res.end();
    } else if (['/frame-foreign', '/foreign-style.css', '/foreign-302', '/foreign-307'].includes(path)) {
      redirect(res, foreign + '/target?private=location-secret', path === '/foreign-307' ? 307 : 302);
    } else if (path === '/foreign-js') {
      html(res, `<script>location.replace("${foreign}/target?private=location-secret")</script>`);
    } else if (path === '/to-challenge') {
      redirect(res, '/permanent-challenge');
    } else if (path === '/challenge-to-home') {
      html(res, '<title>Just a moment...</title><script>setTimeout(() => location.replace("/home-hop"), 150)</script>', 403,
        { 'cf-mitigated': 'challenge' });
    } else if (path === '/home-hop') {
      redirect(res, '/ordinary-home', 302);
    } else if (path === '/ordinary-home') {
      html(res, '<title>Library</title><h1>Ordinary homepage</h1><script>void "/cdn-cgi/challenge-platform/example.js"</script>');
    } else if (path === '/same-document-url') {
      if (req.headers.cookie?.includes('navigated=1')) {
        html(res, '<p>正在加载</p><script>setTimeout(() => {document.body.innerHTML = "<div id=content>正文 FRESH</div>"}, 350)</script>');
      } else {
        html(res, '<title>Just a moment...</title><div id="content">正文 STALE</div>'
          + '<script>setTimeout(() => location.replace("/same-document-url"), 150)</script>',
        403, { 'cf-mitigated': 'challenge', 'set-cookie': 'navigated=1; Path=/same-document-url' });
      }
    } else if (path === '/busy-home') {
      html(res, '<title>Library</title><h1>Ordinary homepage</h1><script src="/never-completes.js"></script>');
    } else if (path === '/never-completes.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' }).flushHeaders();
    } else if (path === '/permanent-challenge') {
      html(res, '<title>Just a moment...</title><script>void 0</script>', 403,
        { 'cf-mitigated': 'challenge', 'retry-after': '42' });
    } else if (path === '/loop') {
      redirect(res, '/loop?private=loop-secret');
    } else if (path === '/client-loop') {
      html(res, '<script>location.replace("/loop")</script>');
    } else if (path === '/terminal-307') {
      res.writeHead(307).end();
    } else if (/^\/http-\d{3}$/u.test(path)) {
      html(res, '<title>站点出错</title>', Number(path.slice(6)));
    } else if (path === '/hang' || path === '/oversize') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<!doctype html><body>');
      slowStarted?.();
      if (path === '/oversize') {
        const chunk = Buffer.alloc(256 * 1024, 65);
        let sent = 0;
        // Keep the response open after crossing the limit so the test exercises streaming enforcement.
        const stream = setInterval(() => {
          if (res.destroyed || sent >= 11 * 1024 * 1024) clearInterval(stream);
          else if (!res.writableNeedDrain) {
            res.write(chunk);
            sent += chunk.length;
          }
        }, 5);
        res.once('close', () => clearInterval(stream));
      }
    } else {
      res.end(`${req.headers.referer ?? 'no referrer'}|${req.headers.cookie ?? ''}`);
    }
  });

  const config = {
    ...engineDefaults,
    geoip: true,
    cdp: proxy,
    sources: { hetushu: 'cdp', '99csw': 'native', cdp99csw: 'cdp' },
    fallbacks: { '99csw': 'cdp' },
  };
  const logs = [];
  const engines = collectionEngines(() => config, { logger: { warn: line => logs.push(line), debug: line => logs.push(line) } });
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
  const [chapter, token, image] = await Promise.all([
    get('/chapter'),
    get('/order', { headers: { 'x-requested-with': 'XMLHttpRequest' } }),
    get('/image'),
  ]);
  assert.equal(await chapter.text(), `${site}/book|session_ok=1`);
  assert.equal(token.status, 204);
  assert.equal(token.headers.get('token'), 'order-token');
  assert.match(token.headers.get('x-cookie') ?? '', /session_ok=1/u);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from([0, 255, 1]));
  assert.match(image.headers.get('x-cookie') ?? '', /session_ok=1/u);

  // Auto-fallback from blocked native fetch to CDP succeeds
  const fallbackRes = await engines.fetcher('99csw')(site + '/blocked-native', { redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert.equal(await fallbackRes.text(), 'cdp-allowed');
  assert.equal(engines.status().activeFallbacks['99csw']?.engine, 'cdp');

  const validate = text => text.includes('id="content"') && text.includes('正文');
  await t.test('real CDP delivers 99csw paginated HTML to the shared parser', async () => {
    const source = create99csw({ requestGap: 0, fetcher: fixtureSearchTransport(engines.fetcher('cdp99csw'), site) });
    const books = await source.search('盗墓笔记');
    assert.deepEqual(books.map(book => book.key), Array.from({ length: 15 }, (_, i) => `book/${101 + i}`));
  });
  await t.test('the current challenge header takes precedence over CDP business validation', async () => {
    for (const path of ['/challenged-business-document', '/challenged-business-dom']) {
      await assert.rejects(get(path, { validate }), { reason: 'access_challenge', httpStatus: 200, retryAfter: 19 });
    }
  });
  await t.test('follows same-origin HTTP, client and POST redirects to validated raw HTML', async () => {
    for (const path of ['/redirect', '/redirect-text', '/redirect-cookie', '/recover', '/inline', '/external', '/post', '/meta', '/delayed-redirect']) {
      const response = await get(path, { validate });
      assert.equal(response.status, 200, path);
      assert.equal(await response.text(), validPage, path);
    }
    assert.equal(await (await get('/valid', { validate })).text(), validPage);
  });

  await t.test('accepts asynchronous DOM and isolates child frames and popups from concurrent pages', async () => {
    const [dom, framed] = await Promise.all([get('/dom', { validate }), get('/framed', {
      validate: text => validate(text) && text.includes('data-ready="yes"'),
    })]);
    assert.ok(validate(await dom.text()));
    assert.ok(validate(await framed.text()));
    assert.equal(styleHits, 1);
    assert.equal(frameHits, 1);
    assert.equal(viewport, await remote.pages()[0].evaluate(() => innerWidth));
    assert.equal(forbiddenHits, 0);
    assert.deepEqual(await listPages(), baselinePages);
  });

  await t.test('a challenge followed by an ordinary homepage settles inside the request budget', async () => {
    const budget = AbortSignal.timeout(3000);
    const response = await get('/challenge-to-home', { validate, signal: budget, requestId: 'home-fixture' });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Ordinary homepage/u);
    assert.equal(collectionPage(response).url, site + '/ordinary-home');
    assert.equal(budget.aborted, false);
    const outcome = logs.find(line => /code=unvalidated_200.*request_id=home-fixture/u.test(line));
    assert.match(outcome, /nav_seq=2.*status=200.*budget_exhausted=false.*external_started=true/u);
  });

  await t.test('DOM captures follow the committed document even when its URL is unchanged', async () => {
    const response = await get('/same-document-url', { validate, requestId: 'same-document-fixture' });
    const body = await response.text();
    assert.match(body, /正文 FRESH/u);
    assert.doesNotMatch(body, /STALE/u);
    assert.equal(response.status, 200);
    assert.match(logs.find(line => /stage=dom_extracted_ok.*request_id=same-document-fixture/u.test(line)), /nav_seq=2 /u);
  });

  await t.test('the engine returns a classified terminal page without waiting for background load', async () => {
    const signal = AbortSignal.timeout(3000);
    const classifyPage = (body, finalUrl) => ({
      valid: false,
      type: 'home',
      terminal: finalUrl === site + '/busy-home' && body.includes('Ordinary homepage'),
      reason: 'returned_to_home',
    });
    const response = await get('/busy-home', { classifyPage, signal, requestId: 'busy-home-fixture' });
    assert.equal(response.status, 200);
    assert.equal(collectionPage(response).assessment.type, 'home');
    assert.equal(signal.aborted, false);
    assert.match(logs.find(line => /code=business_terminal.*request_id=busy-home-fixture/u.test(line)),
      /status=200 page_type=home validation=false .*trigger=returned_to_home budget_exhausted=false/u);
  });

  await t.test('classifies terminal responses, blocked redirects and redirect loops', async () => {
    for (const status of [307, 404, 429, 500, 503, 200]) {
      const response = await get(status === 307 ? '/terminal-307' : '/http-' + status, {
        validate, signal: AbortSignal.timeout(2000),
      });
      assert.equal(response.status, status);
    }
    for (const path of ['/foreign-302', '/foreign-307', '/foreign-js']) {
      await assert.rejects(get(path, { validate }), { reason: 'redirect_blocked' });
    }
    assert.equal(forbiddenHits, 0);
    for (const path of ['/loop', '/client-loop']) {
      await assert.rejects(get(path, { validate, signal: AbortSignal.timeout(3000) }), {
        reason: 'redirect_loop', httpStatus: 307,
      });
    }
    await assert.rejects(get('/to-challenge', { validate, signal: AbortSignal.timeout(1200) }), {
      reason: 'access_challenge', httpStatus: 403, retryAfter: 42,
    });
    const log = logs.find(line => /code=access_challenge.* status=403 /u.test(line));
    assert.match(log, /status_trail=.*307.*403/u);
    for (const field of ['final_url', 'content_type', 'nav_failure', 'stage', 'duration_ms', 'connect_ms', 'page_ms', 'location']) {
      assert.ok(log.includes(` ${field}=`), field);
    }
    assert.doesNotMatch(logs.join('\n'), /location-secret|loop-secret|Call log:/u);
  });

  await t.test('releases the only slot after oversized streams, timeouts and caller cancellation', async () => {
    config.concurrency = 1;
    await assert.rejects(get('/oversize', { signal: AbortSignal.timeout(6000) }), { reason: 'response_too_large' });
    await assert.rejects(get('/oversize.bin', { binary: true, signal: AbortSignal.timeout(3000) }), { reason: 'response_too_large' });
    await assert.rejects(get('/oversize-dom', { validate }), { reason: 'response_too_large', stage: 'dom_snapshot' });
    await assert.rejects(get('/hang', { signal: AbortSignal.timeout(900) }), { reason: 'page_load_timeout' });
    await assert.rejects(get('/hang', { binary: true, signal: AbortSignal.timeout(900) }), { reason: 'page_load_timeout' });
    await assert.rejects(get('/waiting-redirect', { validate, signal: AbortSignal.timeout(900) }), {
      reason: 'page_load_timeout', httpStatus: 307,
    });
    const controller = new AbortController();
    const started = new Promise(resolve => { slowStarted = resolve; });
    const cancelled = get('/hang', { signal: controller.signal });
    const cancellation = assert.rejects(cancelled, { name: 'AbortError' });
    await started;
    controller.abort();
    await cancellation;
    assert.equal(await (await get('/valid', { validate })).text(), validPage);
    assert.deepEqual(await listPages(), baselinePages);
  });

  await t.test('an HTTP search disconnect releases its real CDP slot for the next search', { timeout: 12_000 }, async t => {
    const source = create99csw({ requestGap: 0, fetcher: fixtureSearchTransport(engines.fetcher('cdp99csw'), site) });
    const app = express();
    app.get('/api/search', createSourceSearch(new Map([[source.id, source]]), () => undefined));
    const api = await serve(t, app);
    const query = value => `${api}/api/search?${new URLSearchParams({ q: value, source: '99csw' })}`;
    const controller = new AbortController();
    const started = new Promise(resolve => { slowStarted = resolve; });
    const pending = fetch(query('取消样本'), { signal: controller.signal });
    const canceled = assert.rejects(pending, { name: 'AbortError' });
    await started;
    controller.abort();
    await canceled;
    const response = await fetch(query('盗墓笔记'), { signal: AbortSignal.timeout(4500) });
    const [replacement] = await response.json();
    assert.equal(replacement.pageResultCount, 15, replacement.error);
    assert.deepEqual(await listPages(), baselinePages);
  });

  // Pooled context reused single discovery across all collection calls (+1 for testCdp)
  assert.equal(discoveries, 2);

  // Closing/resetting cleans up PageGather's context without closing the remote browser
  await engines.close();
  assert.equal(await remote.pages()[0].evaluate(() => 1), 1);
});
