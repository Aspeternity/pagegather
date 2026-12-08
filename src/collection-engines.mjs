import { chromium } from 'playwright-core';
import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { maxImageSize } from './assets.mjs';

const STICKY_FALLBACK_MS = 15 * 60 * 1000;
const CDP_IDLE_MS = 2 * 60 * 1000;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const STRIPPED_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);
const SUBRESOURCE_PATH = /\.(?:jpe?g|png|gif|webp|bmp|ico|avif|json|xml)$/iu;
const CHALLENGE_TITLE = /<title>\s*(?:Just a moment(?:\.{3}|…)|Attention Required!\s*\|\s*Cloudflare|DDoS-Guard)\s*<\/title>/iu;
const CHALLENGE_MARKER = /window\._cf_chl_opt|cf-browser-verification|challenges\.cloudflare\.com\/turnstile/iu;

export class EngineError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'EngineError';
    this.code = 'ENGINE_ERROR';
  }
}

export const engineDefaults = {
  cdp: '',
  flare: '',
  geoip: false,
  connectSeconds: 10,
  totalSeconds: 60,
  concurrency: 1,
  flareTimeoutSeconds: 60,
  flareConcurrency: 1,
  flareSession: true,
  flareSessionTtlMinutes: 15,
  flareReuseCookies: true,
  sources: {},
  fallbacks: {},
};

export function serviceAddress(value, service) {
  if (value === '') return '';
  const url = typeof value === 'string' && URL.parse(value.trim());
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('服务地址应为 HTTP 或 HTTPS 地址，不能包含凭据、参数或片段。');
  }
  let path = url.pathname.replace(/\/+$/u, '');
  if (service === 'flare') path = path.replace(/\/v1$/iu, '');
  return url.origin + path;
}

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  return host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === '127.0.0.1' || /^127\.\d+\.\d+\.\d+$/u.test(host);
}

export function resolveCdpWebSocketUrl(cdpBase, rawWsUrl) {
  const ws = URL.parse(rawWsUrl);
  if (!ws || !['ws:', 'wss:'].includes(ws.protocol) || ws.username || ws.password) {
    throw new EngineError('CDP 服务没有返回有效的浏览器连接地址。');
  }
  const cdp = URL.parse(cdpBase);
  if (!cdp) return ws.href;
  if (isLoopbackHost(ws.hostname) && !isLoopbackHost(cdp.hostname)) {
    ws.protocol = cdp.protocol === 'https:' ? 'wss:' : 'ws:';
    ws.hostname = cdp.hostname;
    ws.port = cdp.port;
    const prefix = cdp.pathname.replace(/\/+$/u, '');
    if (prefix && !ws.pathname.startsWith(`${prefix}/`) && ws.pathname !== prefix) {
      ws.pathname = prefix + (ws.pathname.startsWith('/') ? ws.pathname : `/${ws.pathname}`);
    }
  } else if (cdp.protocol === 'https:' && ws.protocol === 'ws:' && ws.hostname === cdp.hostname) {
    ws.protocol = 'wss:';
  }
  return ws.href;
}

export function normalizeSettings(stored) {
  const base = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const sources = base.sources && typeof base.sources === 'object' && !Array.isArray(base.sources) ? { ...base.sources } : {};
  const fallbacks = base.fallbacks && typeof base.fallbacks === 'object' && !Array.isArray(base.fallbacks) ? { ...base.fallbacks } : {};
  return { ...engineDefaults, ...base, sources, fallbacks };
}

export function validateSettings(input, ids) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('引擎配置无效。');
  const config = {};
  for (const key of ['cdp', 'flare']) config[key] = serviceAddress(input[key] ?? '', key);
  const ranges = [
    ['connectSeconds', 3, 30, engineDefaults.connectSeconds],
    ['totalSeconds', 10, 120, engineDefaults.totalSeconds],
    ['concurrency', 1, 10, engineDefaults.concurrency],
    ['flareTimeoutSeconds', 15, 180, engineDefaults.flareTimeoutSeconds],
    ['flareConcurrency', 1, 5, engineDefaults.flareConcurrency],
    ['flareSessionTtlMinutes', 5, 120, engineDefaults.flareSessionTtlMinutes],
  ];
  for (const [key, min, max, fallbackValue] of ranges) {
    const value = input[key] === undefined ? fallbackValue : input[key];
    if (!Number.isInteger(value) || value < min || value > max) throw new Error('超时或并发数超出允许范围。');
    config[key] = value;
  }
  if (config.connectSeconds > config.totalSeconds) throw new Error('连接超时不能超过采集总超时。');
  for (const [key, fallbackValue] of [
    ['geoip', engineDefaults.geoip],
    ['flareSession', engineDefaults.flareSession],
    ['flareReuseCookies', engineDefaults.flareReuseCookies],
  ]) {
    const value = input[key] === undefined ? fallbackValue : input[key];
    if (typeof value !== 'boolean') throw new Error('引擎配置无效。');
    config[key] = value;
  }
  if (!input.sources || typeof input.sources !== 'object' || Array.isArray(input.sources)) throw new Error('引擎配置无效。');
  const rawFallbacks = input.fallbacks === undefined ? {} : input.fallbacks;
  if (!rawFallbacks || typeof rawFallbacks !== 'object' || Array.isArray(rawFallbacks)) throw new Error('引擎配置无效。');

  config.sources = {};
  for (const [id, engine] of Object.entries(input.sources)) {
    if (!ids.includes(id) || !['native', 'flare', 'cdp'].includes(engine)) throw new Error('书源或引擎无效。');
    if (engine === 'cdp' && !config.cdp) throw new Error('请先填写 CDP 服务地址。');
    if (engine === 'flare' && !config.flare) throw new Error('请先填写 FlareSolverr 服务地址。');
    config.sources[id] = engine;
  }

  config.fallbacks = {};
  for (const [id, fallback] of Object.entries(rawFallbacks)) {
    if (!ids.includes(id) || !['none', 'flare', 'cdp'].includes(fallback)) throw new Error('自动回退引擎无效。');
    if (fallback === 'none') continue;
    const primary = config.sources[id] ?? 'native';
    if (fallback === primary) throw new Error('主引擎与自动回退引擎不能相同。');
    if (fallback === 'cdp' && !config.cdp) throw new Error('请先填写 CDP 服务地址。');
    if (fallback === 'flare' && !config.flare) throw new Error('请先填写 FlareSolverr 服务地址。');
    config.fallbacks[id] = fallback;
  }
  return config;
}

async function discover(endpoint, signal) {
  const res = await fetch(endpoint, { redirect: 'error', signal });
  if (!res.ok) throw new EngineError(`服务返回 HTTP ${res.status}。`);
  return res.json();
}

export async function checkFlare(address, signal) {
  const info = await discover(`${address}/`, signal);
  if (typeof info.msg !== 'string' || !/FlareSolverr is ready/iu.test(info.msg) || typeof info.version !== 'string') {
    throw new EngineError('该地址没有返回 FlareSolverr 服务信息。');
  }
  return { version: info.version };
}

async function callFlareV1(address, payload, signal) {
  let res;
  try {
    res = await fetch(`${address}/v1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw new EngineError('FlareSolverr 请求超时，请检查服务负载或调大超时设置。', { cause: error });
    }
    throw new EngineError('无法连接到 FlareSolverr 服务，请检查服务地址和网络。', { cause: error });
  }
  let data;
  try { data = await res.json(); }
  catch (error) { throw new EngineError(`FlareSolverr 返回了无效响应（HTTP ${res.status}）。`, { cause: error }); }
  if (!res.ok || data?.status !== 'ok') {
    const detail = typeof data?.message === 'string' && data.message.trim() ? data.message.trim() : `HTTP ${res.status}`;
    const err = new EngineError(`FlareSolverr 请求失败：${detail}`);
    err.flareMessage = detail;
    throw err;
  }
  return data;
}

export async function testFlare(config, signal) {
  const info = await checkFlare(config.flare, signal);
  const listed = await callFlareV1(config.flare, { cmd: 'sessions.list' }, signal);
  const sessions = Array.isArray(listed.sessions) ? listed.sessions.length : undefined;
  return sessions === undefined ? info : { ...info, sessions };
}

function createSemaphore(getLimit) {
  let active = 0;
  const waiting = new Set();
  function advance() {
    for (const start of waiting) {
      if (active >= getLimit()) break;
      waiting.delete(start);
      start();
    }
  }
  async function run(signal, work) {
    await new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const start = () => {
        signal?.removeEventListener('abort', cancel);
        active++;
        resolve();
      };
      const cancel = () => {
        waiting.delete(start);
        reject(signal.reason);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      waiting.add(start);
      advance();
    });
    try { return await work(); }
    finally { active--; advance(); }
  }
  return { advance, run };
}

function isSubresourceRequest(url, options) {
  if (options?.binary === true) return true;
  const headers = new Headers(options?.headers);
  if (headers.get('x-requested-with')?.toLowerCase() === 'xmlhttprequest') return true;
  for (const key of headers.keys()) {
    if (key !== 'referer') return true;
  }
  return SUBRESOURCE_PATH.test(new URL(url).pathname);
}

function sanitizeHeaders(raw) {
  const headers = new Headers();
  if (!raw) return headers;
  const entries = raw instanceof Headers ? raw.entries() : Array.isArray(raw) ? raw : Object.entries(raw);
  for (const [key, value] of entries) {
    if (value === undefined || value === null) continue;
    const name = String(key).toLowerCase();
    if (STRIPPED_HEADERS.has(name)) continue;
    try { headers.append(key, String(value)); } catch {}
  }
  return headers;
}

function isBlockedStatus(response) {
  if (response.headers.get('cf-mitigated') === 'challenge') return true;
  if (response.status === 403) return true;
  if (response.status === 503) {
    const server = (response.headers.get('server') ?? '').toLowerCase();
    if (server.includes('cloudflare') || server.includes('ddos-guard') || response.headers.has('cf-ray')) return true;
  }
  return false;
}

function looksLikeChallengeHtml(html) {
  return CHALLENGE_TITLE.test(html) || CHALLENGE_MARKER.test(html);
}

async function inspectBlockedResponse(response) {
  if (isBlockedStatus(response)) return { blocked: true, response };
  if (NULL_BODY_STATUSES.has(response.status) || response.status === 404) return { blocked: false, response };
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const isHtmlLike = !contentType || contentType.includes('text/html') || contentType.includes('application/xhtml');
  if (!isHtmlLike) return { blocked: false, response };
  if (response.status !== 200 && response.status !== 503 && response.status !== 429) return { blocked: false, response };
  const buffer = Buffer.from(await response.arrayBuffer());
  const text = buffer.toString('utf8');
  const rebuilt = new Response(buffer, { status: response.status, headers: sanitizeHeaders(response.headers) });
  return { blocked: response.status === 503 || looksLikeChallengeHtml(text), response: rebuilt };
}

function cookieMatchesUrl(cookie, url) {
  if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') return false;
  const expiry = cookie.expiry ?? cookie.expires;
  if (typeof expiry === 'number' && expiry > 0 && expiry * 1000 <= Date.now()) return false;
  if (cookie.secure && url.protocol !== 'https:') return false;
  if (cookie.domain) {
    const domain = cookie.domain.toLowerCase().replace(/^\./u, '');
    const host = url.hostname.toLowerCase();
    if (host !== domain && !host.endsWith(`.${domain}`)) return false;
  }
  if (cookie.path && !url.pathname.startsWith(cookie.path)) return false;
  return true;
}

function buildCookieHeader(cookies, url) {
  if (!Array.isArray(cookies) || !cookies.length) return '';
  const target = new URL(url);
  return cookies.filter(cookie => cookieMatchesUrl(cookie, target)).map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
}

function withCachedCredentials(url, options, cached) {
  const headers = new Headers(options?.headers);
  if (cached) {
    if (!headers.has('cookie')) {
      const cookieHeader = buildCookieHeader(cached.cookies, url);
      if (cookieHeader) headers.set('cookie', cookieHeader);
    }
    if (!headers.has('user-agent') && cached.userAgent) {
      headers.set('user-agent', cached.userAgent);
    }
  }
  return headers;
}

function buildResponseFromSolution(solution, requestedUrl, redirectMode) {
  if (!solution || typeof solution !== 'object') throw new EngineError('FlareSolverr 没有返回有效的页面结果。');
  if (solution.url) {
    const resolved = URL.parse(solution.url);
    const requested = new URL(requestedUrl);
    if (!resolved || (redirectMode === 'error' && resolved.origin !== requested.origin)) {
      throw new EngineError('FlareSolverr 响应发生了跨域重定向，已拦截。');
    }
  }
  const status = Number.isInteger(solution.status) && solution.status >= 200 && solution.status <= 599 ? solution.status : 200;
  const headers = sanitizeHeaders(solution.headers);
  if (NULL_BODY_STATUSES.has(status)) return new Response(null, { status, headers });
  const body = Buffer.from(typeof solution.response === 'string' ? solution.response : '', 'utf8');
  if (body.byteLength > maxImageSize) throw new EngineError('采集内容超过大小上限。');
  return new Response(body, { status, headers });
}

async function connectCdp(config, signal, deadline) {
  const connect = AbortSignal.any([signal, AbortSignal.timeout(config.connectSeconds * 1000)]);
  const started = Date.now();
  const endpoint = `${config.cdp}/json/version${config.geoip ? '?geoip=true' : ''}`;
  const info = await discover(endpoint, connect);
  const wsUrl = resolveCdpWebSocketUrl(config.cdp, info.webSocketDebuggerUrl);
  connect.throwIfAborted();
  const timeout = Math.max(1, Math.min(deadline, started + config.connectSeconds * 1000) - Date.now());
  const browser = await chromium.connectOverCDP(wsUrl, { timeout, noDefaults: true, isLocal: false });
  return browser;
}

async function inContextFetch(page, url, options) {
  const headers = new Headers(options?.headers);
  const origin = new URL(url).origin;
  const referer = headers.get('referer');
  headers.delete('referer');
  const documentUrl = referer && URL.parse(referer)?.origin === origin ? referer : `${origin}/`;
  await page.route(documentUrl, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title></title>' }), { times: 1 });
  await page.goto(documentUrl, { waitUntil: 'commit' });
  const result = await page.evaluate(async ({ url, headers, referrer, redirect, limit }) => {
    const response = await fetch(url, { headers, referrer, redirect, credentials: 'include' });
    const chunks = [];
    let length = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > limit) { await reader.cancel(); throw new Error('采集内容超过大小上限。'); }
        chunks.push(value);
      }
    }
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob(chunks));
    });
    return { status: response.status, headers: [...response.headers], data };
  }, { url, headers: Object.fromEntries(headers), referrer: referer ? documentUrl : '', redirect: options?.redirect ?? 'error', limit: maxImageSize });
  const body = NULL_BODY_STATUSES.has(result.status) ? null : Buffer.from(result.data, 'base64');
  return new Response(body, { status: result.status, headers: sanitizeHeaders(result.headers) });
}

async function navigateRead(page, url, options, deadline) {
  const headers = new Headers(options?.headers);
  const origin = new URL(url).origin;
  const referer = headers.get('referer');
  const sameOriginReferer = referer && URL.parse(referer)?.origin === origin ? referer : undefined;
  const redirectMode = options?.redirect ?? 'error';
  let redirectBlocked = false;
  let mainResponse = null;

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Response' }] });
  cdp.on('Fetch.requestPaused', async params => {
    const code = params.responseStatusCode;
    if (typeof code === 'number' && code >= 300 && code < 400) {
      const loc = params.responseHeaders?.find(h => h.name.toLowerCase() === 'location')?.value;
      const targetOrigin = loc ? URL.parse(loc, params.request.url)?.origin : null;
      if (redirectMode === 'error' || (targetOrigin && targetOrigin !== origin)) {
        redirectBlocked = true;
        await cdp.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Aborted' }).catch(() => {});
        return;
      }
    }
    await cdp.send('Fetch.continueResponse', { requestId: params.requestId }).catch(() => {});
  });

  await page.route('**/*', route => {
    if (['image', 'media', 'font', 'stylesheet'].includes(route.request().resourceType())) {
      return route.abort('aborted');
    }
    return route.continue();
  });

  page.on('response', response => {
    const req = response.request();
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
      mainResponse = response;
    }
  });

  const cleanupInterception = async () => {
    await cdp.send('Fetch.disable').catch(() => {});
    await cdp.detach().catch(() => {});
    await page.unroute('**/*').catch(() => {});
  };

  let response;
  try {
    response = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      referer: sameOriginReferer,
      timeout: Math.max(1, deadline - Date.now()),
    });
  } catch (error) {
    await cleanupInterception();
    if (redirectBlocked) throw new TypeError('Unexpected redirect', { cause: error });
    if (mainResponse && NULL_BODY_STATUSES.has(mainResponse.status())) {
      return new Response(null, { status: mainResponse.status(), headers: sanitizeHeaders(await mainResponse.allHeaders()) });
    }
    if (/ERR_ABORTED|Download is starting/iu.test(error?.message ?? '') && !options?.signal?.aborted) {
      return inContextFetch(page, url, options);
    }
    throw error;
  }

  try {
    if (redirectBlocked) throw new TypeError('Unexpected redirect');
    const finalResponse = response ?? mainResponse;
    if (!finalResponse) throw new EngineError('CloakBrowser 未收到站点响应。');
    const status = finalResponse.status();
    const responseHeaders = sanitizeHeaders(await finalResponse.allHeaders());
    if (NULL_BODY_STATUSES.has(status)) return new Response(null, { status, headers: responseHeaders });
    const declared = Number(responseHeaders.get('content-length'));
    if (Number.isFinite(declared) && declared > maxImageSize) throw new EngineError('采集内容超过大小上限。');
    const body = await finalResponse.body();
    if (body.byteLength > maxImageSize) throw new EngineError('采集内容超过大小上限。');
    return new Response(body, { status, headers: responseHeaders });
  } finally {
    await cleanupInterception();
  }
}

export function collectionEngines(readConfig) {
  const instanceId = randomBytes(4).toString('hex');
  const cdpLimit = createSemaphore(() => readConfig().concurrency);
  const flareLimit = createSemaphore(() => readConfig().flareConcurrency);
  const stickyFallbacks = new Map();
  const flareCookies = new Map();
  const directCookieDisabledUntil = new Map();
  const flareSessions = new Map();
  const flareSessionInflight = new Map();

  let cdpPool = null;
  let cdpConnecting = null;
  let cdpIdleTimer = null;
  let cdpActivePages = 0;

  function clearCdpIdleTimer() {
    if (cdpIdleTimer) { clearTimeout(cdpIdleTimer); cdpIdleTimer = null; }
  }

  async function closeCdpPool(expected = null) {
    clearCdpIdleTimer();
    const current = cdpPool;
    if (!current || (expected && current !== expected)) return;
    cdpPool = null;
    await current.context.close().catch(() => {});
    await current.browser.close().catch(() => {});
  }

  function scheduleCdpIdleClose() {
    clearCdpIdleTimer();
    if (!cdpPool || cdpActivePages > 0) return;
    cdpIdleTimer = setTimeout(() => { void closeCdpPool(); }, CDP_IDLE_MS);
    cdpIdleTimer.unref?.();
  }

  async function acquireCdpContext(config, signal, deadline) {
    const signature = `${config.cdp}|${config.geoip}`;
    if (cdpPool && cdpPool.signature === signature && cdpPool.browser.isConnected()) {
      clearCdpIdleTimer();
      return { context: cdpPool.context, reused: true };
    }
    if (cdpPool && (cdpPool.signature !== signature || !cdpPool.browser.isConnected())) {
      await closeCdpPool();
    }
    if (!cdpConnecting || cdpConnecting.signature !== signature) {
      const promise = (async () => {
        const browser = await connectCdp(config, signal, deadline);
        let context;
        try {
          context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
        } catch (error) {
          await browser.close().catch(() => {});
          throw error;
        }
        const entry = { signature, browser, context };
        browser.on('disconnected', () => { if (cdpPool === entry) cdpPool = null; });
        context.on('close', () => { if (cdpPool === entry) cdpPool = null; });
        cdpPool = entry;
        return entry;
      })().finally(() => { if (cdpConnecting?.promise === promise) cdpConnecting = null; });
      cdpConnecting = { signature, promise };
    }
    const entry = await cdpConnecting.promise;
    clearCdpIdleTimer();
    return { context: entry.context, reused: false };
  }

  async function cdpFetch(config, url, options) {
    if (!config.cdp) throw new EngineError('尚未配置 CloakBrowser（CDP）服务地址。');
    const signal = options?.signal ?? AbortSignal.timeout(config.totalSeconds * 1000);
    const deadline = Date.now() + config.totalSeconds * 1000;
    return cdpLimit.run(signal, async () => {
      let attempt = 0;
      for (;;) {
        let contextInfo;
        try {
          contextInfo = await acquireCdpContext(config, signal, deadline);
        } catch (error) {
          if (error instanceof EngineError) throw error;
          throw new EngineError('无法连接到 CloakBrowser（CDP）服务，请检查服务地址、浏览器状态和超时设置。', { cause: error });
        }
        let page;
        try {
          page = await contextInfo.context.newPage();
        } catch (error) {
          if (contextInfo.reused && attempt === 0) {
            attempt++;
            await closeCdpPool();
            continue;
          }
          throw new EngineError('CloakBrowser 创建页面失败，请检查浏览器状态。', { cause: error });
        }
        cdpActivePages++;
        const abort = addAbortListener(signal, () => { void page.close().catch(() => {}); });
        try {
          signal.throwIfAborted();
          return isSubresourceRequest(url, options)
            ? await inContextFetch(page, url, options)
            : await navigateRead(page, url, options, deadline);
        } finally {
          abort[Symbol.dispose]();
          await page.close().catch(() => {});
          cdpActivePages--;
          scheduleCdpIdleClose();
        }
      }
    });
  }

  async function destroyFlareSession(sourceId) {
    const existing = flareSessions.get(sourceId);
    if (!existing) return;
    flareSessions.delete(sourceId);
    try {
      await callFlareV1(existing.flare, { cmd: 'sessions.destroy', session: existing.sessionId }, AbortSignal.timeout(5000));
    } catch {}
  }

  async function ensureFlareSession(sourceId, config, signal) {
    if (!config.flareSession) return undefined;
    const ttlMs = config.flareSessionTtlMinutes * 60 * 1000;
    const existing = flareSessions.get(sourceId);
    if (existing && existing.flare === config.flare && Date.now() - existing.createdAt < Math.max(30_000, ttlMs - 60_000)) {
      return existing.sessionId;
    }
    if (existing && existing.flare !== config.flare) {
      await destroyFlareSession(sourceId);
    }
    if (flareSessionInflight.has(sourceId)) return flareSessionInflight.get(sourceId);
    const sessionId = `pagegather-${sourceId}-${instanceId}`;
    const creating = (async () => {
      try {
        await callFlareV1(config.flare, { cmd: 'sessions.create', session: sessionId }, signal);
      } catch (error) {
        if (!/already exists/iu.test(error?.flareMessage ?? error?.message ?? '')) throw error;
      }
      flareSessions.set(sourceId, { flare: config.flare, sessionId, createdAt: Date.now(), ttlMs });
      return sessionId;
    })().finally(() => flareSessionInflight.delete(sourceId));
    flareSessionInflight.set(sourceId, creating);
    return creating;
  }

  async function solveWithFlare(sourceId, config, targetUrl, { returnOnlyCookies = false } = {}, signal) {
    const deadline = Date.now() + (config.flareTimeoutSeconds + 15) * 1000;
    return flareLimit.run(signal, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const sessionId = await ensureFlareSession(sourceId, config, signal);
        const remaining = Math.max(1000, deadline - Date.now());
        const maxTimeout = Math.max(1000, Math.min(config.flareTimeoutSeconds * 1000, remaining));
        const payload = { cmd: 'request.get', url: targetUrl, maxTimeout };
        if (returnOnlyCookies) payload.returnOnlyCookies = true;
        if (sessionId) {
          payload.session = sessionId;
          payload.session_ttl_minutes = config.flareSessionTtlMinutes;
        }
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(maxTimeout + 10_000)]);
        try {
          const data = await callFlareV1(config.flare, payload, requestSignal);
          const solution = data.solution ?? {};
          const origin = new URL(targetUrl).origin;
          if (Array.isArray(solution.cookies) || solution.userAgent) {
            flareCookies.set(origin, {
              cookies: Array.isArray(solution.cookies) ? solution.cookies : [],
              userAgent: typeof solution.userAgent === 'string' ? solution.userAgent : '',
              updatedAt: Date.now(),
              directSucceeded: false,
            });
          }
          return solution;
        } catch (error) {
          if (attempt === 0 && sessionId && /session.*(?:not|does not|doesn't)\s+exist|invalid session/iu.test(error?.flareMessage ?? error?.message ?? '')) {
            flareSessions.delete(sourceId);
            continue;
          }
          throw error;
        }
      }
    });
  }

  async function directWithCookies(url, options, cached, signal) {
    const { binary: _binary, ...fetchOptions } = options ?? {};
    const headers = withCachedCredentials(url, fetchOptions, cached);
    return fetch(url, { ...fetchOptions, headers, redirect: fetchOptions.redirect ?? 'error', signal });
  }

  async function flareFetch(sourceId, config, url, options) {
    if (!config.flare) throw new EngineError('尚未配置 FlareSolverr 服务地址。');
    const signal = options?.signal ?? AbortSignal.timeout((config.flareTimeoutSeconds + 15) * 1000);
    const origin = new URL(url).origin;
    const reqHeaders = new Headers(options?.headers);
    const referer = reqHeaders.get('referer');
    const sameOriginReferer = referer && URL.parse(referer)?.origin === origin ? referer : undefined;
    const subresource = isSubresourceRequest(url, options);

    if (subresource) {
      if (!flareCookies.has(origin)) {
        await solveWithFlare(sourceId, config, sameOriginReferer ?? `${origin}/`, { returnOnlyCookies: true }, signal);
      }
      let response = await directWithCookies(url, options, flareCookies.get(origin), signal);
      if (isBlockedStatus(response)) {
        await response.body?.cancel();
        await solveWithFlare(sourceId, config, sameOriginReferer ?? `${origin}/`, { returnOnlyCookies: true }, signal);
        response = await directWithCookies(url, options, flareCookies.get(origin), signal);
      }
      return response;
    }

    const directDisabled = (directCookieDisabledUntil.get(origin) ?? 0) > Date.now();
    if (config.flareReuseCookies && !directDisabled && flareCookies.has(origin)) {
      const cached = flareCookies.get(origin);
      try {
        const directSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(15_000, config.connectSeconds * 1000))]);
        const directRes = await directWithCookies(url, options, cached, directSignal);
        const inspected = await inspectBlockedResponse(directRes);
        if (!inspected.blocked) {
          cached.directSucceeded = true;
          return inspected.response;
        }
        await inspected.response.body?.cancel();
        if (!cached.directSucceeded) {
          directCookieDisabledUntil.set(origin, Date.now() + config.flareSessionTtlMinutes * 60 * 1000);
        }
      } catch {
        if (signal.aborted) throw signal.reason;
        if (!cached.directSucceeded) {
          directCookieDisabledUntil.set(origin, Date.now() + config.flareSessionTtlMinutes * 60 * 1000);
        }
      }
    }

    const solution = await solveWithFlare(sourceId, config, url, { returnOnlyCookies: false }, signal);

    if (config.flareReuseCookies && sameOriginReferer && solution.url) {
      const resolved = URL.parse(solution.url);
      const requested = new URL(url);
      if (resolved && resolved.origin === requested.origin && resolved.pathname !== requested.pathname && flareCookies.has(origin)) {
        try {
          const directSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(15_000, config.connectSeconds * 1000))]);
          const directRes = await directWithCookies(url, options, flareCookies.get(origin), directSignal);
          const inspected = await inspectBlockedResponse(directRes);
          if (!inspected.blocked) return inspected.response;
          await inspected.response.body?.cancel();
        } catch {
          if (signal.aborted) throw signal.reason;
        }
      }
    }

    return buildResponseFromSolution(solution, url, options?.redirect ?? 'error');
  }

  function runEngine(engine, sourceId, config, url, options) {
    if (engine === 'cdp') return cdpFetch(config, url, options);
    if (engine === 'flare') return flareFetch(sourceId, config, url, options);
    const { binary: _binary, ...fetchOptions } = options ?? {};
    return fetch(url, fetchOptions);
  }

  function engineTimeoutMs(engine, config) {
    if (engine === 'cdp') return config.totalSeconds * 1000;
    if (engine === 'flare') return (config.flareTimeoutSeconds + 15) * 1000;
    return 18_000;
  }

  async function reset() {
    stickyFallbacks.clear();
    flareCookies.clear();
    directCookieDisabledUntil.clear();
    const sessionIds = [...flareSessions.keys()];
    await Promise.all([
      closeCdpPool(),
      ...sessionIds.map(id => destroyFlareSession(id)),
    ]);
    cdpLimit.advance();
    flareLimit.advance();
  }

  return {
    advance() {
      cdpLimit.advance();
      flareLimit.advance();
    },
    reset,
    close: reset,
    status() {
      const now = Date.now();
      const activeFallbacks = {};
      for (const [id, lease] of stickyFallbacks.entries()) {
        if (lease.until > now) activeFallbacks[id] = { engine: lease.engine, until: lease.until };
        else stickyFallbacks.delete(id);
      }
      return { activeFallbacks };
    },
    fetcher(id) {
      return async (url, options = {}) => {
        const config = readConfig();
        const primary = config.sources[id] ?? 'native';
        const fallback = config.fallbacks?.[id] ?? 'none';
        const hasFallback = fallback !== 'none' && fallback !== primary;
        const lease = stickyFallbacks.get(id);
        if (hasFallback && lease && lease.engine === fallback && lease.until > Date.now()) {
          return runEngine(fallback, id, config, url, options);
        }
        if (!hasFallback) {
          return runEngine(primary, id, config, url, options);
        }

        const outerSignal = options.signal;
        const primaryOptions = primary === 'native'
          ? {
              ...options,
              signal: outerSignal
                ? AbortSignal.any([outerSignal, AbortSignal.timeout(Math.min(15_000, config.connectSeconds * 1000))])
                : AbortSignal.timeout(Math.min(15_000, config.connectSeconds * 1000)),
            }
          : options;

        let primaryResponse;
        let primaryError;
        try {
          primaryResponse = await runEngine(primary, id, config, url, primaryOptions);
        } catch (error) {
          if (outerSignal?.aborted) throw error;
          primaryError = error;
        }

        if (primaryResponse) {
          const inspected = await inspectBlockedResponse(primaryResponse);
          if (!inspected.blocked) return inspected.response;
          await inspected.response.body?.cancel();
        }

        try {
          const fallbackResponse = await runEngine(fallback, id, config, url, options);
          const inspected = await inspectBlockedResponse(fallbackResponse);
          if (!inspected.blocked && inspected.response.ok) {
            stickyFallbacks.set(id, { engine: fallback, until: Date.now() + STICKY_FALLBACK_MS });
          }
          return inspected.response;
        } catch (fallbackError) {
          throw fallbackError ?? primaryError;
        }
      };
    },
    timeout(id) {
      const config = readConfig();
      const primary = config.sources[id] ?? 'native';
      const fallback = config.fallbacks?.[id] ?? 'none';
      const hasFallback = fallback !== 'none' && fallback !== primary;
      if (!hasFallback) return engineTimeoutMs(primary, config);
      const lease = stickyFallbacks.get(id);
      if (lease && lease.engine === fallback && lease.until > Date.now()) {
        return engineTimeoutMs(fallback, config);
      }
      const primaryBudget = primary === 'native' ? Math.min(15_000, config.connectSeconds * 1000) : engineTimeoutMs(primary, config);
      return primaryBudget + engineTimeoutMs(fallback, config);
    },
    testCdp(config) {
      const signal = AbortSignal.timeout(config.totalSeconds * 1000);
      const deadline = Date.now() + config.totalSeconds * 1000;
      return cdpLimit.run(signal, async () => {
        const browser = await connectCdp(config, signal, deadline);
        const disconnect = () => browser.close().catch(() => {});
        const abort = addAbortListener(signal, disconnect);
        try {
          signal.throwIfAborted();
          const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
          try {
            const page = await context.newPage();
            return {
              version: browser.version(),
              ...await page.evaluate(() => ({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: navigator.language })),
            };
          } finally {
            await context.close().catch(() => {});
          }
        } finally {
          abort[Symbol.dispose]();
          await disconnect();
        }
      });
    },
    testFlare(config) {
      const signal = AbortSignal.timeout(config.connectSeconds * 1000);
      return testFlare(config, signal);
    },
  };
}
