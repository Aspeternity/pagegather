import { chromium } from 'playwright-core';
import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { isIP } from 'node:net';
import { load } from 'cheerio';
import { maxImageSize } from './assets.mjs';

const STICKY_FALLBACK_MS = 15 * 60 * 1000;
const CDP_IDLE_MS = 2 * 60 * 1000;
const MAX_NAV_HOPS = 12;
const LIFECYCLE_POLL_MS = 250;
const CLEANUP_GRACE_MS = 3000;
const MAX_DIAG_STATUS_EVENTS = 16;
// A JSON string can encode one byte as six ASCII characters, plus the service metadata.
const FLARE_JSON_MAX_BYTES = 6 * maxImageSize + 1024 * 1024;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const STRIPPED_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);
const SUBRESOURCE_PATH = /\.(?:jpe?g|png|gif|webp|bmp|ico|avif|json|xml)$/iu;
const CHALLENGE_HINT = /Just a moment|Attention Required!|DDoS-Guard|window\._cf_chl_opt|cf-browser-verification/iu;
const CHALLENGE_TITLE = /^(?:Just a moment(?:\.{3}|…)|Attention Required!\s*\|\s*Cloudflare|DDoS-Guard)$/iu;
const CHALLENGE_SCRIPT = /^\s*(?:\(function\s*\(\s*\)\s*\{\s*)?window\._cf_chl_opt\s*=\s*\{/u;
const META_REFRESH_RE = /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?/iu;
const CLIENT_NAV_SCRIPT_RE = /(?:window|document|top|self)?\.?location(?:\.href|\.replace|\.assign)?\s*[=(]/iu;
const FORM_SUBMIT_RE = /<form\b[\s\S]{0,4096}\.submit\s*\(/iu;
const ASYNC_LOADING_RE = /努力加载中|正在加载|loading(?:\.{3}|…)/iu;
const NAV_ERROR_CODE = /^(?:page\.goto:\s*)?(?:net::)?(ERR_(?:ABORTED|BLOCKED_BY_CLIENT|TOO_MANY_REDIRECTS|TIMED_OUT|CONNECTION_(?:CLOSED|REFUSED|RESET)|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|EMPTY_RESPONSE|UNSAFE_PORT|CERT_(?:AUTHORITY_INVALID|COMMON_NAME_INVALID|DATE_INVALID)))(?=\s|$)/u;
const LOG_CONTENT_TYPES = new Set([
  'text/html', 'application/xhtml+xml', 'text/plain', 'text/css', 'application/json',
  'application/xml', 'text/xml', 'application/octet-stream',
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
]);
const flareSessionFailures = new WeakMap();
const responsePages = new WeakMap();
const NUMERIC_HOST_LABEL_RE = /^(?:0x[0-9a-f]+|[0-9]+)$/iu;

export class EngineError extends Error {
  constructor(message, options = {}) {
    const { cause, reason, httpStatus, retryAfter, stage } = options ?? {};
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'EngineError';
    this.code = 'ENGINE_ERROR';
    if (reason !== undefined) this.reason = reason;
    if (httpStatus !== undefined && httpStatus !== null) this.httpStatus = httpStatus;
    if (retryAfter !== undefined && retryAfter !== null) this.retryAfter = retryAfter;
    if (stage !== undefined) this.stage = stage;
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

const defaultLogger = {
  warn(message) { console.warn(message); },
  debug() {},
};

export function stripUtf8Bom(value) {
  if (Buffer.isBuffer(value)) {
    return value.length >= 3 && value[0] === 0xef && value[1] === 0xbb && value[2] === 0xbf
      ? value.subarray(3)
      : value;
  }
  if (typeof value === 'string') {
    return value.startsWith('\uFEFF') ? value.slice(1) : value;
  }
  return value;
}

export function parseRetryAfterSeconds(value, nowMs = Date.now()) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  return Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
}

function looksLikeHtmlText(text) {
  if (typeof text !== 'string') return false;
  const head = stripUtf8Bom(text).trimStart().slice(0, 256).toLowerCase();
  return head.startsWith('<!doctype html')
    || head.startsWith('<html')
    || head.startsWith('<head')
    || head.startsWith('<body')
    || head.startsWith('<title');
}

function challengeHtmlCause(html) {
  if (typeof html !== 'string' || !html) return null;
  const sample = stripUtf8Bom(html).slice(0, 65536);
  if (!CHALLENGE_HINT.test(sample)) return null;
  const $ = load(sample);
  if (CHALLENGE_TITLE.test($('head > title').first().text().trim())) return 'challenge_title';
  if ($('form#cf-browser-verification, div#cf-browser-verification').length) return 'challenge_form';
  for (const node of $('script').toArray()) {
    const script = $(node);
    const type = script.attr('type')?.toLowerCase();
    if ((!type || ['text/javascript', 'application/javascript', 'module'].includes(type)) && CHALLENGE_SCRIPT.test(script.text())) {
      return 'challenge_script';
    }
  }
  return null;
}

export function looksLikeChallengeHtml(html) {
  return Boolean(challengeHtmlCause(html));
}

export function collectionPage(response) {
  return responsePages.get(response) ?? { url: response.url || null };
}

function pageResponse(body, init, page) {
  const response = new Response(body, init);
  responsePages.set(response, page);
  return response;
}

export function sanitizeUrlForLog(rawUrl) {
  if (rawUrl === undefined || rawUrl === null) return '-';
  const cleaned = String(rawUrl).replace(/[\r\n\t\x00-\x1f\x7f]+/gu, ' ').trim();
  if (!cleaned) return '-';
  const absolute = /^[a-z][a-z\d+.-]*:/iu.test(cleaned);
  const networkPath = cleaned.startsWith('//');
  if (absolute || networkPath) {
    const parsed = URL.parse(networkPath ? `https:${cleaned}` : cleaned);
    if (!parsed) return '<invalid-url>';
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return `${parsed.protocol}<redacted>`;
    }
    const suffix = parsed.search ? '?<redacted>' : '';
    const origin = networkPath ? `//${parsed.host}` : parsed.origin;
    const path = parsed.pathname === '/' ? '/' : '/<redacted>';
    return `${origin}${path}${suffix}`.slice(0, 200);
  }
  const noHash = cleaned.split('#', 1)[0];
  const qIdx = noHash.indexOf('?');
  const path = qIdx === -1 ? noHash : noHash.slice(0, qIdx);
  const suffix = qIdx === -1 ? '' : '?<redacted>';
  return `${path === '/' ? '/' : path ? '<redacted>' : ''}${suffix}` || '-';
}

export function sanitizeHeaderForLog(value) {
  if (value === undefined || value === null) return '-';
  const mimeType = String(value).split(';', 1)[0].trim().toLowerCase();
  return LOG_CONTENT_TYPES.has(mimeType) ? mimeType : '<redacted>';
}

export function sanitizeNavErrorForLog(raw) {
  if (raw === undefined || raw === null) return '-';
  if (raw.name === 'AbortError' || raw.name === 'TimeoutError') return raw.name;
  const text = typeof raw === 'object' ? raw.errorText || raw.message : raw;
  if (typeof text !== 'string' || !text) return '-';
  if (text === '<redacted>') return text;
  return NAV_ERROR_CODE.exec(text)?.[1] ?? '<redacted>';
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    const value = headers.get(target);
    return value && value.trim() ? value.trim() : null;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (!entry) continue;
      const key = Array.isArray(entry) ? entry[0] : entry.name;
      const value = Array.isArray(entry) ? entry[1] : entry.value;
      if (String(key ?? '').toLowerCase() === target && typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === target && typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

export function isHttpRedirectResponse({ status, location, request, headers } = {}) {
  if (!Number.isInteger(status) || !REDIRECT_STATUSES.has(status)) return false;
  if (location) return true;
  if (getHeaderCaseInsensitive(headers, 'location')) return true;
  if (getHeaderCaseInsensitive(headers, 'non-authoritative-reason')) return true;
  if (request && typeof request.redirectedTo === 'function') {
    try { if (request.redirectedTo() !== null) return true; } catch {}
  } else if (request && request.redirectedTo) {
    return true;
  }
  return false;
}

function hasClientRedirectCue(html) {
  if (typeof html !== 'string' || !html) return false;
  const sample = stripUtf8Bom(html).slice(0, 65536);
  return META_REFRESH_RE.test(sample) || CLIENT_NAV_SCRIPT_RE.test(sample) || FORM_SUBMIT_RE.test(sample);
}

function visibleTextSample(html) {
  if (typeof html !== 'string' || !html) return '';
  return stripUtf8Bom(html)
    .slice(0, 65536)
    .replace(/<(?:script|style|noscript)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript)>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function hasAsyncLoadingShell(html) {
  if (typeof html !== 'string' || !html) return false;
  const sample = stripUtf8Bom(html).slice(0, 65536);
  if (!/<script\b/iu.test(sample)) return false;
  const visible = visibleTextSample(sample);
  if (!visible) return true;
  return visible.length <= 160 && ASYNC_LOADING_RE.test(visible);
}

function parseIpv4Octets(host) {
  const ipType = isIP(host);
  if (ipType === 4) return host.split('.').map(Number);
  const labels = host.split('.');
  if (labels.length >= 1 && labels.length <= 4 && labels.every(label => NUMERIC_HOST_LABEL_RE.test(label))) {
    const nums = labels.map(label => {
      if (/^0x/iu.test(label)) return Number.parseInt(label.slice(2), 16);
      if (label.length > 1 && label.startsWith('0') && /^[0-7]+$/u.test(label)) return Number.parseInt(label, 8);
      return Number.parseInt(label, 10);
    });
    if (nums.some(n => !Number.isFinite(n) || n < 0)) return [127, 0, 0, 1];
    if (nums.length === 1 && nums[0] <= 0xffffffff) {
      const value = nums[0];
      return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
    }
    if (nums.length === 4 && nums.every(n => n <= 255)) return nums;
    return [127, 0, 0, 1];
  }
  return null;
}

function isPrivateIpv4(octets) {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(host) {
  const lower = host.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  const v4Mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/u);
  if (v4Mapped) return isPrivateIpv4(v4Mapped[1].split('.').map(Number));
  const v4MappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u);
  if (v4MappedHex) {
    const hi = Number.parseInt(v4MappedHex[1], 16);
    const lo = Number.parseInt(v4MappedHex[2], 16);
    return isPrivateIpv4([(hi >>> 8) & 255, hi & 255, (lo >>> 8) & 255, lo & 255]);
  }
  const firstGroup = lower.split(':', 1)[0];
  if (firstGroup) {
    const value = Number.parseInt(firstGroup, 16);
    if (Number.isFinite(value)) {
      if ((value & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((value & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((value & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
  }
  return false;
}

function isPrivateOrInternalHost(hostname) {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
  if (!host) return true;
  if (isIP(host) === 6) return isPrivateIpv6(host);
  const octets = parseIpv4Octets(host);
  if (octets) return isPrivateIpv4(octets);
  if (!host.includes('.')) return true;
  if (host === 'localhost' || host === 'ip6-localhost' || host === 'ip6-loopback') return true;
  if (/\.(?:local|internal|localhost|localdomain|home\.arpa)$/u.test(host)) return true;
  return false;
}

function isRouteAllowed(targetOrigin, candidateUrl, { isNav, isMainFrame }) {
  const parsed = URL.parse(candidateUrl);
  if (!parsed) return false;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const sameOrigin = parsed.origin === targetOrigin;
  if (isNav && isMainFrame) return sameOrigin;
  if (sameOrigin) return true;
  return !isPrivateOrInternalHost(parsed.hostname);
}

function createEvent() {
  let signaled = false;
  const waiters = new Set();
  return {
    isSet: () => signaled,
    set() {
      signaled = true;
      for (const resolve of waiters) resolve();
      waiters.clear();
    },
    clear() { signaled = false; },
    wait() {
      if (signaled) return { promise: Promise.resolve(), cancel() {} };
      let resolveFn;
      const promise = new Promise(resolve => { resolveFn = resolve; });
      waiters.add(resolveFn);
      return { promise, cancel() { waiters.delete(resolveFn); } };
    },
  };
}

async function awaitBounded(promise, timeoutMs) {
  const wrapped = Promise.resolve(promise);
  wrapped.catch(() => {});
  let timer;
  try {
    return await Promise.race([
      wrapped,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('BOUNDED_TIMEOUT')), Math.max(1, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runBoundedCleanup(steps, graceMs = CLEANUP_GRACE_MS) {
  const end = Date.now() + Math.max(100, graceMs);
  for (let i = 0; i < steps.length; i++) {
    const remainingSteps = steps.length - i;
    const left = Math.max(50, end - Date.now());
    const budget = remainingSteps === 1 ? left : Math.max(50, Math.floor(left / remainingSteps));
    try {
      await awaitBounded(Promise.resolve().then(steps[i]), budget);
    } catch {}
  }
}

async function raceWithControls(workPromise, { timeoutMs, signal, events = {} } = {}) {
  const wrapped = workPromise ? Promise.resolve(workPromise) : null;
  if (wrapped) wrapped.catch(() => {});

  const cleanup = [];
  const racers = [];

  if (wrapped) {
    racers.push(wrapped.then(
      value => ({ kind: 'work', ok: true, value }),
      error => ({ kind: 'work', ok: false, error }),
    ));
  }

  for (const [name, ev] of Object.entries(events)) {
    if (!ev) continue;
    const waiter = ev.wait();
    cleanup.push(() => waiter.cancel());
    racers.push(waiter.promise.then(() => ({ kind: 'event', name })));
  }

  if (signal) {
    if (signal.aborted) {
      racers.push(Promise.resolve({ kind: 'abort', reason: signal.reason }));
    } else {
      racers.push(new Promise(resolve => {
        const disposable = addAbortListener(signal, () => resolve({ kind: 'abort', reason: signal.reason }));
        cleanup.push(() => disposable[Symbol.dispose]());
      }));
    }
  }

  if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
    racers.push(new Promise(resolve => {
      const timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(1, timeoutMs));
      timer.unref?.();
      cleanup.push(() => clearTimeout(timer));
    }));
  }

  try {
    return await Promise.race(racers);
  } finally {
    for (const fn of cleanup) {
      try { fn(); } catch {}
    }
  }
}

function isTimeoutErrorLike(error) {
  if (!error) return false;
  if (error.name === 'TimeoutError' || error.message === 'BOUNDED_TIMEOUT') return true;
  return /timeout|timed out/iu.test(String(error.message ?? ''));
}

function checkValidate(text, options) {
  if (typeof options?.validate !== 'function') return null;
  try { return Boolean(options.validate(stripUtf8Bom(text))); }
  catch { return false; }
}

function assessPage(text, options, url) {
  if (typeof options?.classifyPage === 'function') {
    try {
      const assessment = options.classifyPage(stripUtf8Bom(text), url);
      if (typeof assessment?.valid === 'boolean') return assessment;
    } catch {}
    return { type: 'unknown', valid: false, reason: 'validator_error' };
  }
  const valid = checkValidate(text, options);
  return { type: valid ? 'content' : 'unknown', valid, reason: valid === false ? 'validation_failed' : null };
}

function challengeCause(cfMitigated, html) {
  if (cfMitigated) return 'challenge_header';
  return challengeHtmlCause(html);
}

function isRawBodyAccepted(status, contentType, text, cfMitigated, assessment) {
  if (status !== 200) return false;
  if (assessment.valid !== null) return assessment.valid;
  if (cfMitigated) return false;
  const isHtml = looksLikeHtmlText(text) || Boolean(contentType && /html/iu.test(contentType));
  if (!isHtml) return true;
  return !looksLikeChallengeHtml(text) && !hasClientRedirectCue(text) && !hasAsyncLoadingShell(text);
}

const diagnosticToken = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(value) ? value : '-';

function formatOutcomeLog({
  engine,
  sourceId,
  code,
  stage,
  hop = 0,
  status = null,
  statusTrail = [],
  location = null,
  contentType = null,
  finalUrl = null,
  navFailure = null,
  durationMs = 0,
  connectMs = null,
  pageMs = null,
  requestId,
  attempt,
  navSeq,
  assessment,
  trigger,
  budgetExhausted = false,
  externalStarted = false,
}) {
  const trail = statusTrail.length ? statusTrail.join('->') : '-';
  return [
    `[engine=${engine}]`,
    `source=${sourceId ?? '-'}`,
    `code=${code}`,
    `stage=${stage}`,
    `request_id=${diagnosticToken(requestId)}`,
    `attempt=${attempt ?? 1}`,
    `nav_seq=${navSeq ?? '-'}`,
    `hop=${hop}`,
    `status=${status ?? '-'}`,
    `page_type=${diagnosticToken(assessment?.type)}`,
    `validation=${assessment?.valid ?? '-'}`,
    `validation_reason=${diagnosticToken(assessment?.reason)}`,
    `trigger=${diagnosticToken(trigger)}`,
    `budget_exhausted=${budgetExhausted}`,
    'cached_error=false',
    `external_started=${externalStarted}`,
    `status_trail=${trail}`,
    `location=${sanitizeUrlForLog(location)}`,
    `content_type=${sanitizeHeaderForLog(contentType)}`,
    `final_url=${sanitizeUrlForLog(finalUrl)}`,
    `nav_failure=${sanitizeNavErrorForLog(navFailure)}`,
    `duration_ms=${Math.max(0, Math.round(durationMs))}`,
    `connect_ms=${connectMs === null || connectMs === undefined ? '-' : Math.max(0, Math.round(connectMs))}`,
    `page_ms=${pageMs === null || pageMs === undefined ? '-' : Math.max(0, Math.round(pageMs))}`,
  ].join(' ');
}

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
    throw new EngineError('CDP 服务没有返回有效的浏览器连接地址。', { reason: 'cdp_connect_failed' });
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

async function readResponseBytes(response, maxBytes = maxImageSize, stage = 'read_body') {
  if (!response.body) return Buffer.alloc(0);
  const tooLarge = () => new EngineError('采集内容超过大小上限。', {
    reason: 'response_too_large', httpStatus: response.status, stage,
  });
  const encoding = response.headers.get('content-encoding')?.toLowerCase();
  if ((!encoding || encoding === 'identity') && Number(response.headers.get('content-length')) > maxBytes) {
    void response.body.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = response.body.getReader();
  let buffer = Buffer.alloc(0);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return buffer.subarray(0, length);
      const required = length + value.byteLength;
      if (required > maxBytes) throw tooLarge();
      if (required > buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(required, 2 * buffer.length)));
        buffer.copy(next, 0, 0, length);
        buffer = next;
      }
      buffer.set(value, length);
      length = required;
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function readResponseText(response, maxBytes, stage) {
  return stripUtf8Bom(await readResponseBytes(response, maxBytes, stage)).toString('utf8');
}

async function discover(endpoint, signal) {
  const res = await fetch(endpoint, { redirect: 'error', signal });
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new EngineError(`服务返回 HTTP ${res.status}。`, { reason: 'engine_response_error', httpStatus: res.status });
  }
  return JSON.parse(await readResponseText(res, maxImageSize, 'service_discovery'));
}

export async function checkFlare(address, signal) {
  const info = await discover(`${address}/`, signal);
  if (typeof info.msg !== 'string' || !/FlareSolverr is ready/iu.test(info.msg) || typeof info.version !== 'string') {
    throw new EngineError('该地址没有返回 FlareSolverr 服务信息。', { reason: 'engine_response_error' });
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
    if (signal?.aborted && signal.reason?.name !== 'TimeoutError') throw signal.reason;
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw new EngineError('FlareSolverr 请求超时，请检查服务负载或调大超时设置。', {
        cause: error,
        reason: 'page_load_timeout',
      });
    }
    throw new EngineError('无法连接到 FlareSolverr 服务，请检查服务地址和网络。', {
      cause: error,
      reason: 'engine_unreachable',
    });
  }
  let data;
  try { data = JSON.parse(await readResponseText(res, FLARE_JSON_MAX_BYTES, 'request_v1')); }
  catch (error) {
    if (error instanceof EngineError) throw error;
    if (signal?.aborted) {
      if (signal.reason?.name !== 'TimeoutError') throw signal.reason;
      throw new EngineError('FlareSolverr 请求超时，请检查服务负载或调大超时设置。', {
        cause: error, reason: 'page_load_timeout',
      });
    }
    throw new EngineError(`FlareSolverr 返回了无效响应（HTTP ${res.status}）。`, {
      reason: 'engine_response_error',
      httpStatus: res.status,
    });
  }
  if (!res.ok || data?.status !== 'ok') {
    const detail = typeof data?.message === 'string' ? data.message.slice(0, 1024) : '';
    const reason = /timeout|timed out/iu.test(detail)
      ? 'page_load_timeout'
      : /challenge|captcha/iu.test(detail)
        ? 'access_challenge'
        : 'engine_response_error';
    const message = reason === 'page_load_timeout'
      ? 'FlareSolverr 请求超时，请检查服务负载或调大超时设置。'
      : reason === 'access_challenge'
        ? '站点触发了访问验证，请稍后重试。'
        : `FlareSolverr 请求失败（HTTP ${res.status}）。`;
    const err = new EngineError(message, {
      reason,
      httpStatus: reason === 'engine_response_error' && res.status !== 200 ? res.status : undefined,
      retryAfter: parseRetryAfterSeconds(res.headers.get('retry-after')),
    });
    if (/already exists/iu.test(detail)) flareSessionFailures.set(err, 'exists');
    else if (/session.*(?:not|does not|doesn't)\s+exist|invalid session/iu.test(detail)) flareSessionFailures.set(err, 'missing');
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
  if ((response.headers.get('cf-mitigated') ?? '').trim().toLowerCase() === 'challenge') return true;
  if (response.status === 403) return true;
  if (response.status === 503) {
    const server = (response.headers.get('server') ?? '').toLowerCase();
    if (server.includes('cloudflare') || server.includes('ddos-guard') || response.headers.has('cf-ray')) return true;
  }
  return false;
}

async function inspectBlockedResponse(response, options = {}) {
  const cfMitigated = (response.headers.get('cf-mitigated') ?? '').trim().toLowerCase() === 'challenge';
  if (NULL_BODY_STATUSES.has(response.status) || response.status === 404) {
    return { blocked: false, response };
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const isHtmlLike = !contentType || contentType.includes('text/html') || contentType.includes('application/xhtml');
  if (response.status === 200) {
    if (!isHtmlLike && !cfMitigated && !options.validate && !options.classifyPage) return { blocked: false, response };
    const buffer = await readResponseBytes(response);
    const text = stripUtf8Bom(buffer.toString('utf8'));
    const meta = collectionPage(response);
    const assessment = meta.assessment ?? assessPage(text, options, meta.url);
    const rebuilt = pageResponse(buffer, { status: response.status, headers: sanitizeHeaders(response.headers) }, { ...meta, assessment });
    if (assessment.valid === true) return { blocked: false, response: rebuilt };
    if (cfMitigated || looksLikeChallengeHtml(text)) return { blocked: true, response: rebuilt };
    return { blocked: false, response: rebuilt };
  }
  if (isBlockedStatus(response)) return { blocked: true, response };
  if (!isHtmlLike) return { blocked: false, response };
  if (response.status !== 503 && response.status !== 429) return { blocked: false, response };
  const buffer = await readResponseBytes(response);
  const text = stripUtf8Bom(buffer.toString('utf8'));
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

function isSameOriginSolution(solution, requestedUrl) {
  if (solution?.url === undefined || solution?.url === '') return true;
  const finalUrl = typeof solution.url === 'string' && URL.parse(solution.url);
  return Boolean(finalUrl && isRouteAllowed(new URL(requestedUrl).origin, finalUrl.href, { isNav: true, isMainFrame: true }));
}

function buildResponseFromSolution(solution, requestedUrl, options, { sourceId, started, pageMs, logger } = {}) {
  const emitLog = (level, code, stage, extra = {}) => {
    const log = logger ?? defaultLogger;
    const msg = formatOutcomeLog({
      engine: 'flare',
      sourceId,
      code,
      stage,
      status: extra.status ?? null,
      statusTrail: extra.status ? [`flare:${extra.status}`] : [],
      contentType: extra.contentType ?? null,
      finalUrl: extra.finalUrl ?? requestedUrl,
      navFailure: extra.navFailure ?? null,
      durationMs: started ? Date.now() - started : 0,
      pageMs: pageMs ?? null,
      requestId: options?.requestId,
      attempt: options?.attempt,
      assessment: extra.assessment,
      trigger: extra.trigger,
      externalStarted: true,
    });
    if (level === 'warn') log.warn(msg);
    else log.debug(msg);
  };

  if (!solution || typeof solution !== 'object') {
    emitLog('warn', 'engine_response_error', 'solution_missing');
    throw new EngineError('FlareSolverr 没有返回有效的页面结果。', { reason: 'engine_response_error', stage: 'solution_missing' });
  }

  const observedUrl = typeof solution.url === 'string' && solution.url ? solution.url : null;
  const finalUrl = observedUrl ?? requestedUrl;
  if (!isSameOriginSolution(solution, requestedUrl)) {
    emitLog('warn', 'redirect_blocked', 'cross_origin_redirect', { status: Number.isInteger(solution.status) ? solution.status : null, finalUrl });
    throw new EngineError('FlareSolverr 响应发生了跨域重定向，已拦截。', {
      reason: 'redirect_blocked',
      httpStatus: Number.isInteger(solution.status) ? solution.status : 302,
      stage: 'cross_origin_redirect',
    });
  }

  const status = solution.status;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    emitLog('warn', 'engine_response_error', 'invalid_status', { finalUrl });
    throw new EngineError('FlareSolverr 返回了无效的 HTTP 状态码。', { reason: 'engine_response_error', stage: 'invalid_status' });
  }

  const headers = sanitizeHeaders(solution.headers);
  const contentType = headers.get('content-type');
  const retryAfter = parseRetryAfterSeconds(headers.get('retry-after'));
  const cfMitigated = (headers.get('cf-mitigated') ?? '').trim().toLowerCase() === 'challenge';

  if (NULL_BODY_STATUSES.has(status)) {
    emitLog('debug', 'ok', 'null_body_ok', { status, contentType, finalUrl });
    return new Response(null, { status, headers });
  }

  const cleanedText = typeof solution.response === 'string' ? stripUtf8Bom(solution.response) : '';
  if (Buffer.byteLength(cleanedText, 'utf8') > maxImageSize) {
    emitLog('warn', 'response_too_large', 'size_limit', { status, contentType, finalUrl });
    throw new EngineError('采集内容超过大小上限。', { reason: 'response_too_large', httpStatus: status, stage: 'size_limit' });
  }
  const body = Buffer.from(cleanedText, 'utf8');

  if (status === 200) {
    const assessment = assessPage(cleanedText, options, observedUrl);
    if (assessment.valid === true) {
      emitLog('debug', 'ok', 'extracted_ok', { status, contentType, finalUrl, assessment });
      return pageResponse(body, { status, headers }, { url: observedUrl, assessment, externalStarted: true });
    }
    const trigger = challengeCause(cfMitigated, cleanedText);
    if (trigger) {
      emitLog('warn', 'access_challenge', 'final_classification', { status, contentType, finalUrl, assessment: { type: 'challenge', valid: false }, trigger });
      throw new EngineError('站点触发了访问验证，请稍后重试。', {
        reason: 'access_challenge',
        httpStatus: status,
        retryAfter,
        stage: 'final_classification',
      });
    }
    if (typeof solution.response !== 'string') {
      emitLog('warn', 'engine_response_error', 'invalid_body', { status, contentType, finalUrl });
      throw new EngineError('FlareSolverr 没有返回有效的页面内容。', { reason: 'engine_response_error', httpStatus: status, stage: 'invalid_body' });
    }
    emitLog(assessment.terminal ? 'warn' : 'debug', 'unvalidated_200', 'final_classification', {
      status, contentType, finalUrl, assessment, trigger: assessment.reason,
    });
    return pageResponse(body, { status, headers }, { url: observedUrl, assessment, externalStarted: true });
  }

  if (cfMitigated || ((status === 403 || status === 503 || status === 429) && looksLikeChallengeHtml(cleanedText))) {
    emitLog('warn', 'access_challenge', 'final_classification', { status, contentType, finalUrl });
    throw new EngineError('站点触发了访问验证，请稍后重试。', {
      reason: 'access_challenge',
      httpStatus: status,
      retryAfter,
      stage: 'final_classification',
    });
  }

  emitLog('warn', `http_${status}`, 'final_classification', { status, contentType, finalUrl });
  return new Response(body, { status, headers });
}

async function connectCdp(config, connectSignal, connectDeadline) {
  const endpoint = `${config.cdp}/json/version${config.geoip ? '?geoip=true' : ''}`;
  const info = await discover(endpoint, connectSignal);
  const wsUrl = resolveCdpWebSocketUrl(config.cdp, info.webSocketDebuggerUrl);
  connectSignal.throwIfAborted();
  const timeout = Math.max(1, connectDeadline - Date.now());
  const browser = await chromium.connectOverCDP(wsUrl, { timeout, noDefaults: true, isLocal: false });
  return browser;
}

async function inContextFetch(page, url, options, { signal, deadline, started, connectMs, sourceId, logger }) {
  const pageStarted = Date.now();
  let externalStarted = false;
  function logResult(code, extra) {
    const line = formatOutcomeLog({
      engine: 'cdp', sourceId, finalUrl: url, code, connectMs,
      durationMs: Date.now() - started, pageMs: Date.now() - pageStarted,
      requestId: options?.requestId, attempt: options?.attempt, externalStarted,
      budgetExhausted: Date.now() >= deadline || signal.reason?.name === 'TimeoutError',
      ...extra,
    });
    if (code === 'ok') logger.debug(line);
    else logger.warn(line);
  }
  const headers = new Headers(options?.headers);
  const origin = new URL(url).origin;
  const referer = headers.get('referer');
  headers.delete('referer');
  const documentUrl = referer && URL.parse(referer)?.origin === origin ? referer : `${origin}/`;
  const routeHandler = route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title></title>' });
  try {
    const routeOutcome = await raceWithControls(
      page.route(documentUrl, routeHandler, { times: 1 }),
      { signal, timeoutMs: deadline - Date.now() },
    );
    if (!routeOutcome.ok) {
      if (routeOutcome.kind === 'abort' && signal.reason?.name !== 'TimeoutError') throw signal.reason;
      if (routeOutcome.kind !== 'work' || isTimeoutErrorLike(routeOutcome.error)) {
        throw new EngineError('CloakBrowser 子资源读取超时。', {
          cause: routeOutcome.error ?? routeOutcome.reason, reason: 'page_load_timeout', stage: 'subresource_setup',
        });
      }
      throw routeOutcome.error;
    }
    const gotoRemaining = Math.max(1, deadline - Date.now());
    const gotoOutcome = await raceWithControls(
      page.goto(documentUrl, { waitUntil: 'commit', timeout: gotoRemaining }),
      { timeoutMs: gotoRemaining, signal },
    );
    if (gotoOutcome.kind === 'abort') {
      if (gotoOutcome.reason?.name === 'TimeoutError') {
        throw new EngineError('CloakBrowser 页面加载超时。', { cause: gotoOutcome.reason, reason: 'page_load_timeout', stage: 'subresource_goto' });
      }
      throw gotoOutcome.reason;
    }
    if (gotoOutcome.kind === 'timeout') {
      throw new EngineError('CloakBrowser 页面加载超时。', { reason: 'page_load_timeout', stage: 'subresource_goto' });
    }
    if (!gotoOutcome.ok) {
      if (isTimeoutErrorLike(gotoOutcome.error)) {
        throw new EngineError('CloakBrowser 页面加载超时。', { cause: gotoOutcome.error, reason: 'page_load_timeout', stage: 'subresource_goto' });
      }
      throw gotoOutcome.error;
    }

    const fetchRemaining = Math.max(1, deadline - Date.now());
    externalStarted = true;
    const evalOutcome = await raceWithControls(
      page.evaluate(async ({ url, headers, referrer, redirect, limit, timeoutMs }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), timeoutMs);
        try {
          const response = await fetch(url, { headers, referrer, redirect, credentials: 'include', signal: controller.signal });
          let buffer = new Uint8Array();
          let length = 0;
          if (response.body) {
            const encoding = response.headers.get('content-encoding')?.toLowerCase();
            if ((!encoding || encoding === 'identity') && Number(response.headers.get('content-length')) > limit) {
              void response.body.cancel();
              throw new Error('RESPONSE_TOO_LARGE');
            }
            const reader = response.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              const required = length + value.length;
              if (required > limit) { await reader.cancel(); throw new Error('RESPONSE_TOO_LARGE'); }
              if (required > buffer.length) {
                const next = new Uint8Array(Math.min(limit, Math.max(required, 2 * buffer.length)));
                next.set(buffer.subarray(0, length));
                buffer = next;
              }
              buffer.set(value, length);
              length = required;
            }
          }
          const data = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(',')[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(new Blob([buffer.subarray(0, length)]));
          });
          return { status: response.status, headers: [...response.headers], data };
        } finally {
          clearTimeout(timer);
        }
      }, {
        url,
        headers: Object.fromEntries(headers),
        referrer: referer ? documentUrl : '',
        redirect: options?.redirect ?? 'error',
        limit: maxImageSize,
        timeoutMs: fetchRemaining,
      }),
      { timeoutMs: fetchRemaining, signal },
    );

    if (evalOutcome.kind === 'abort') {
      if (evalOutcome.reason?.name === 'TimeoutError') {
        throw new EngineError('CloakBrowser 子资源读取超时。', { cause: evalOutcome.reason, reason: 'page_load_timeout', stage: 'subresource_fetch' });
      }
      throw evalOutcome.reason;
    }
    if (evalOutcome.kind === 'timeout') {
      throw new EngineError('CloakBrowser 子资源读取超时。', { reason: 'page_load_timeout', stage: 'subresource_fetch' });
    }
    if (!evalOutcome.ok) {
      if (/RESPONSE_TOO_LARGE/u.test(evalOutcome.error?.message ?? '')) {
        throw new EngineError('采集内容超过大小上限。', { cause: evalOutcome.error, reason: 'response_too_large', stage: 'subresource_fetch' });
      }
      if (isTimeoutErrorLike(evalOutcome.error)) {
        throw new EngineError('CloakBrowser 子资源读取超时。', { cause: evalOutcome.error, reason: 'page_load_timeout', stage: 'subresource_fetch' });
      }
      throw evalOutcome.error;
    }

    const result = evalOutcome.value;
    const body = NULL_BODY_STATUSES.has(result.status) ? null : Buffer.from(result.data, 'base64');
    const response = new Response(body, { status: result.status, headers: sanitizeHeaders(result.headers) });
    logResult(response.ok ? 'ok' : `http_${response.status}`, {
      stage: 'subresource_fetch', status: response.status, statusTrail: [`fetch:${response.status}`],
      contentType: response.headers.get('content-type'), location: response.headers.get('location'),
    });
    return response;
  } catch (error) {
    logResult(error?.reason ?? (signal.aborted ? 'aborted' : 'cdp_connect_failed'), {
      stage: error?.stage ?? 'subresource_fetch', navFailure: error,
    });
    if (error instanceof EngineError || (signal.aborted && signal.reason?.name !== 'TimeoutError')) throw error;
    throw new EngineError('CloakBrowser 读取子资源失败。', { cause: error, reason: 'cdp_connect_failed', stage: 'subresource_fetch' });
  } finally {
    await awaitBounded(page.unroute(documentUrl, routeHandler).catch(() => {}), 500).catch(() => {});
  }
}

async function navigateRead(page, url, options, { signal, deadline, started, connectMs, sourceId, logger }) {
  const log = logger ?? defaultLogger;
  const pageStarted = Date.now();
  const targetOrigin = new URL(url).origin;
  const headers = new Headers(options?.headers);
  const referer = headers.get('referer');
  const sameOriginReferer = referer && URL.parse(referer)?.origin === targetOrigin ? referer : undefined;

  const remainingMs = () => deadline - Date.now();

  const navResponses = [];
  const navResponseEvent = createEvent();
  const navFailedEvent = createEvent();
  const documentCommitted = createEvent();
  const oversizeEvent = createEvent();
  const unsafeRedirectEvent = createEvent();
  const backgroundTasks = new Set();
  const documents = new Map();
  const documentRequests = new Map();

  let mainFrameId = null;
  let docRequestId = null;
  let activeDocument = null;
  let committedLoaderId = null;
  let receivedBytes = 0;
  let pendingRedirect = null;
  let navFailedReason = null;

  const diagStatusTrail = [];
  const diagState = {
    status: null,
    location: null,
    contentType: null,
    finalUrl: url,
    navFailure: null,
    hop: 0,
  };

  function trackTask(promise) {
    const wrapped = Promise.resolve(promise).catch(() => {});
    backgroundTasks.add(wrapped);
    wrapped.finally(() => backgroundTasks.delete(wrapped));
    return wrapped;
  }

  function documentFor(response) {
    for (const document of documents.values()) if (document.response === response) return document;
    for (const document of documents.values()) {
      if (!document.response && document.url === response.url() && document.status === response.status()) {
        document.response = response;
        return document;
      }
    }
    return null;
  }

  function rememberDocumentResponse(requestId, url, status) {
    const document = documentRequests.get(requestId);
    if (document && !document.response) {
      document.url = url;
      document.status = status;
    }
    return document;
  }

  const onFrameNavigated = ({ frame }) => {
    if (frame.id !== mainFrameId) return;
    committedLoaderId = frame.loaderId;
    documentCommitted.set();
  };

  function recordStatusEvent({ source, status, eventUrl, location, contentType, navSeq = activeDocument?.seq }) {
    if (Number.isInteger(status)) {
      diagState.status = status;
      const token = `${source}:${status}`;
      if (diagStatusTrail.length < MAX_DIAG_STATUS_EVENTS) {
        diagStatusTrail.push(token);
      } else if (diagStatusTrail.at(-1) !== '...+truncated') {
        diagStatusTrail.push('...+truncated');
      }
    }
    if (eventUrl) diagState.finalUrl = eventUrl;
    diagState.location = location ?? null;
    diagState.contentType = contentType ?? null;
    log.debug(
      `[engine=cdp] nav_event source=${sourceId ?? '-'} request_id=${diagnosticToken(options?.requestId)} `
      + `nav_seq=${navSeq ?? '-'} kind=${source} status=${status ?? '-'} `
      + `location=${sanitizeUrlForLog(location)} content_type=${sanitizeHeaderForLog(contentType)} `
      + `url=${sanitizeUrlForLog(eventUrl)}`,
    );
  }

  function logOutcome({
    level = 'warn',
    code,
    stage,
    status = null,
    location = undefined,
    contentType = undefined,
    finalUrl = undefined,
    navFailure = undefined,
    hop = undefined,
    useStateMeta = true,
    navSeq = activeDocument?.seq,
    assessment,
    trigger,
  }) {
    const msg = formatOutcomeLog({
      engine: 'cdp',
      sourceId,
      code,
      stage,
      hop: hop ?? diagState.hop,
      status: status ?? diagState.status,
      statusTrail: diagStatusTrail,
      location: location !== undefined ? location : (useStateMeta ? diagState.location : null),
      contentType: contentType !== undefined ? contentType : (useStateMeta ? diagState.contentType : null),
      finalUrl: finalUrl !== undefined ? finalUrl : diagState.finalUrl,
      navFailure: navFailure !== undefined ? navFailure : diagState.navFailure,
      durationMs: Date.now() - started,
      connectMs,
      pageMs: Date.now() - pageStarted,
      requestId: options?.requestId,
      attempt: options?.attempt,
      navSeq,
      assessment,
      trigger,
      budgetExhausted: remainingMs() <= 0 || signal.reason?.name === 'TimeoutError',
      externalStarted: activeDocument !== null,
    });
    if (level === 'warn') log.warn(msg);
    else log.debug(msg);
  }

  function isMainFrameRequest(req, { failClosed }) {
    let mainFrame;
    try { mainFrame = page.mainFrame(); }
    catch { return failClosed; }
    if (!mainFrame) return failClosed;
    let reqFrame;
    try { reqFrame = req.frame(); }
    catch { return failClosed; }
    if (!reqFrame) return failClosed;
    return reqFrame === mainFrame;
  }

  function isMainCdpFrame(params) {
    return params?.frameId === mainFrameId;
  }

  const onRoute = route => {
    const req = route.request();
    const isMain = isMainFrameRequest(req, { failClosed: true });
    const isNav = req.isNavigationRequest();
    const allowed = isRouteAllowed(targetOrigin, req.url(), { isNav, isMainFrame: isMain });
    if (allowed) {
      return route.continue().catch(() => {});
    }
    if (isMain && isNav) {
      unsafeRedirectEvent.set();
    }
    return route.abort('blockedbyclient').catch(() => {});
  };

  const onResponse = resp => {
    let req;
    try { req = resp.request(); } catch { return; }
    if (!req) return;
    try { if (!req.isNavigationRequest()) return; } catch { return; }
    if (!isMainFrameRequest(req, { failClosed: false })) return;
    const rawHeaders = resp.headers();
    const status = resp.status();
    const location = getHeaderCaseInsensitive(rawHeaders, 'location');
    const contentType = getHeaderCaseInsensitive(rawHeaders, 'content-type');
    const respUrl = resp.url();
    const isRedirect = isHttpRedirectResponse({ status, location, request: req, headers: rawHeaders });
    const document = isRedirect ? null : documentFor(resp);
    recordStatusEvent({
      source: isRedirect ? 'redirect' : 'response',
      status,
      eventUrl: respUrl,
      location,
      contentType,
      navSeq: document?.seq,
    });
    if (isRedirect) return;
    if (document === activeDocument || (!document && (!activeDocument || activeDocument.requestUrl === respUrl))) {
      pendingRedirect = null;
      navFailedEvent.clear();
      navFailedReason = null;
    }
    navResponses.push(resp);
    navResponseEvent.set();
  };

  const onRequestFailed = req => {
    if (!req) return;
    try { if (!req.isNavigationRequest()) return; } catch { return; }
    if (!isMainFrameRequest(req, { failClosed: false })) return;
    if (activeDocument?.requestUrl && activeDocument.requestUrl !== req.url()) return;
    let rawFailure = null;
    try { rawFailure = req.failure(); } catch {}
    const reason = sanitizeNavErrorForLog(rawFailure);
    if (reason === '-') return;
    diagState.navFailure = reason;
    log.debug(`[engine=cdp] nav_request_failed source=${sourceId ?? '-'} url=${sanitizeUrlForLog(req.url())} reason=${reason}`);
    const upper = reason.toUpperCase();
    if (!upper.includes('ERR_ABORTED') && !upper.includes('ERR_BLOCKED_BY_CLIENT')) {
      navFailedReason = reason;
      navFailedEvent.set();
    }
  };

  let cdp = null;
  let onFetchPaused = null;
  let onRequestWillBeSent = null;
  let onResponseReceived = null;
  let onDataReceived = null;
  let onLoadingFinished = null;
  let onLoadingFailed = null;
  let interceptionCleaned = false;

  const cleanupInterception = async () => {
    if (interceptionCleaned) return;
    interceptionCleaned = true;
    page.off('response', onResponse);
    page.off('requestfailed', onRequestFailed);
    if (cdp) {
      cdp.off('Page.frameNavigated', onFrameNavigated);
      if (onFetchPaused) cdp.off('Fetch.requestPaused', onFetchPaused);
      if (onRequestWillBeSent) cdp.off('Network.requestWillBeSent', onRequestWillBeSent);
      if (onResponseReceived) cdp.off('Network.responseReceived', onResponseReceived);
      if (onDataReceived) cdp.off('Network.dataReceived', onDataReceived);
      if (onLoadingFinished) cdp.off('Network.loadingFinished', onLoadingFinished);
      if (onLoadingFailed) cdp.off('Network.loadingFailed', onLoadingFailed);
    }
    const steps = [];
    if (backgroundTasks.size) {
      steps.push(() => Promise.allSettled([...backgroundTasks]));
    }
    if (cdp) {
      steps.push(() => cdp.send('Fetch.disable'));
      steps.push(() => cdp.detach());
    }
    steps.push(() => page.unroute('**/*', onRoute));
    await runBoundedCleanup(steps, Math.min(1500, CLEANUP_GRACE_MS));
  };

  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);

  try {
    const setup = async (work, onLateSuccess) => {
      const result = await raceWithControls(work, { timeoutMs: remainingMs(), signal });
      if (result.ok) return result.value;
      if (onLateSuccess) void work.then(onLateSuccess).catch(() => {});
      if (result.kind === 'abort' && signal.reason?.name !== 'TimeoutError') throw signal.reason;
      const timeout = result.kind === 'timeout' || result.kind === 'abort' || isTimeoutErrorLike(result.error);
      const reason = timeout ? 'page_load_timeout' : 'cdp_connect_failed';
      logOutcome({ code: reason, stage: 'navigation_setup', navFailure: result.error ?? result.reason });
      throw new EngineError(timeout ? 'CloakBrowser 页面加载超时。' : 'CloakBrowser 无法启动页面导航。', {
        cause: result.error ?? result.reason, reason, stage: 'navigation_setup',
      });
    };
    await setup(page.route('**/*', onRoute));
    cdp = await setup(page.context().newCDPSession(page), session => session.detach());
    await setup(cdp.send('Network.enable', {
      maxResourceBufferSize: maxImageSize + 65536,
      maxTotalBufferSize: Math.max(maxImageSize * 2, maxImageSize + 262144),
    }).catch(() => cdp.send('Network.enable')));
    const tree = await setup(cdp.send('Page.getFrameTree'));
    mainFrameId = tree.frameTree.frame.id;
    cdp.on('Page.frameNavigated', onFrameNavigated);
    await setup(cdp.send('Page.enable'));

    onFetchPaused = params => {
      const reqId = params?.requestId;
      if (!reqId) return;
      const isMain = params.resourceType === 'Document' && isMainCdpFrame(params);
      const statusCode = Number(params.responseStatusCode ?? 0);
      const originUrl = params.request?.url || url;
      const location = getHeaderCaseInsensitive(params.responseHeaders, 'location');
      const contentType = getHeaderCaseInsensitive(params.responseHeaders, 'content-type');
      const contentLengthRaw = getHeaderCaseInsensitive(params.responseHeaders, 'content-length');
      const document = isMain ? documentRequests.get(params.networkId) : null;
      const currentMain = isMain && (!document || document === activeDocument);

      let failReason = null;
      if (REDIRECT_STATUSES.has(statusCode) && location) {
        const nextUrl = URL.parse(location, originUrl);
        if (!nextUrl || !isRouteAllowed(targetOrigin, nextUrl.href, { isNav: true, isMainFrame: isMain })) {
          if (currentMain) unsafeRedirectEvent.set();
          failReason = 'BlockedByClient';
        }
      }
      if (!failReason && currentMain && contentLengthRaw) {
        const declared = Number(contentLengthRaw);
        if (Number.isFinite(declared) && declared > maxImageSize) {
          oversizeEvent.set();
          failReason = 'BlockedByClient';
        }
      }
      if (isMain) {
        const redirecting = REDIRECT_STATUSES.has(statusCode) && location;
        if (!redirecting) rememberDocumentResponse(params.networkId, originUrl, statusCode);
        recordStatusEvent({
          source: 'cdp_fetch',
          status: statusCode || null,
          eventUrl: originUrl,
          location,
          contentType,
          navSeq: document?.seq,
        });
        if (!failReason && redirecting && currentMain) {
          pendingRedirect = { status: statusCode, url: originUrl, location, contentType, request: null };
        }
      }

      trackTask(
        failReason
          ? cdp.send('Fetch.failRequest', { requestId: reqId, errorReason: failReason })
          : cdp.send('Fetch.continueResponse', { requestId: reqId }),
      );
    };

    onRequestWillBeSent = params => {
      if (params?.type !== 'Document' || !isMainCdpFrame(params)) return;
      const reqId = params.requestId;
      const targetHop = params.request?.url || '';
      const redirResp = params.redirectResponse;
      if (params.loaderId) {
        let document = documents.get(params.loaderId);
        if (!document) {
          document = { loaderId: params.loaderId, seq: documents.size + 1 };
          documents.set(params.loaderId, document);
        }
        documentRequests.set(reqId, document);
        document.requestUrl = targetHop;
        if (activeDocument?.seq > document.seq) return;
        if (document !== activeDocument) {
          activeDocument = document;
          pendingRedirect = null;
          navFailedEvent.clear();
          navFailedReason = null;
        }
      }
      if (redirResp) {
        if (targetHop && !isRouteAllowed(targetOrigin, targetHop, { isNav: true, isMainFrame: true })) {
          unsafeRedirectEvent.set();
        } else {
          const redirStatus = Number(redirResp.status ?? 0);
          const redirLoc = getHeaderCaseInsensitive(redirResp.headers, 'location') || (targetHop || null);
          const redirCt = getHeaderCaseInsensitive(redirResp.headers, 'content-type');
          if (REDIRECT_STATUSES.has(redirStatus)) {
            pendingRedirect = {
              status: redirStatus,
              url: redirResp.url || url,
              location: redirLoc,
              contentType: redirCt,
              request: null,
            };
          }
        }
        if (docRequestId === null || reqId === docRequestId) {
          docRequestId = reqId;
          receivedBytes = 0;
        }
      } else {
        if (targetHop && !isRouteAllowed(targetOrigin, targetHop, { isNav: true, isMainFrame: true })) {
          unsafeRedirectEvent.set();
        }
        if (docRequestId !== reqId) {
          docRequestId = reqId;
          receivedBytes = 0;
        }
      }
    };

    onResponseReceived = params => {
      if (!isMainCdpFrame(params)) return;
      const reqId = params.requestId;
      if (params.type !== 'Document' && (docRequestId === null || reqId !== docRequestId)) return;
      const document = rememberDocumentResponse(reqId, params.response?.url, params.response?.status);
      if (document && document !== activeDocument) return;
      if (docRequestId !== reqId) {
        docRequestId = reqId;
        receivedBytes = 0;
      }
      const declared = Number(getHeaderCaseInsensitive(params.response?.headers, 'content-length'));
      if (Number.isFinite(declared) && declared > maxImageSize) {
        oversizeEvent.set();
      }
    };

    onDataReceived = params => {
      if (docRequestId === null || params?.requestId !== docRequestId) return;
      const delta = Math.max(Number(params.dataLength || 0), Number(params.encodedDataLength || 0));
      receivedBytes += delta;
      if (receivedBytes > maxImageSize) oversizeEvent.set();
    };

    onLoadingFinished = params => {
      if (docRequestId === null || params?.requestId !== docRequestId) return;
      if (Number(params.encodedDataLength || 0) > maxImageSize + 65536) oversizeEvent.set();
    };

    onLoadingFailed = params => {
      if (docRequestId === null || params?.requestId !== docRequestId) return;
      const errorText = sanitizeNavErrorForLog(params.errorText);
      const canceled = Boolean(params.canceled);
      if (errorText !== '-') {
        diagState.navFailure = errorText;
        log.debug(`[engine=cdp] cdp_loading_failed source=${sourceId ?? '-'} canceled=${canceled} reason=${errorText}`);
      }
      const upper = errorText.toUpperCase();
      if (!canceled && errorText !== '-' && !upper.includes('ERR_ABORTED') && !upper.includes('ERR_BLOCKED_BY_CLIENT')) {
        navFailedReason = errorText;
        navFailedEvent.set();
      }
    };

    cdp.on('Fetch.requestPaused', onFetchPaused);
    cdp.on('Network.requestWillBeSent', onRequestWillBeSent);
    cdp.on('Network.responseReceived', onResponseReceived);
    cdp.on('Network.dataReceived', onDataReceived);
    cdp.on('Network.loadingFinished', onLoadingFinished);
    cdp.on('Network.loadingFailed', onLoadingFailed);
    await setup(cdp.send('Fetch.enable', { patterns: [{ requestStage: 'Response' }] }));

    const throwTimeoutOrAbort = (stage, cause, httpStatus) => {
      if (signal?.aborted && signal.reason?.name !== 'TimeoutError') {
        logOutcome({ level: 'warn', code: 'aborted', stage, status: httpStatus, navFailure: signal.reason });
        throw signal.reason;
      }
      logOutcome({ level: 'warn', code: 'page_load_timeout', stage, status: httpStatus, navFailure: cause });
      throw new EngineError('CloakBrowser 页面加载超时。', {
        cause,
        reason: 'page_load_timeout',
        httpStatus,
        stage,
      });
    };

    const throwRedirectBlocked = (stage, status, extra = {}) => {
      logOutcome({ level: 'warn', code: 'redirect_blocked', stage, status: status ?? 302, ...extra });
      throw new EngineError('CloakBrowser 响应发生了跨域重定向，已拦截。', {
        reason: 'redirect_blocked',
        httpStatus: status ?? 302,
        stage,
      });
    };

    const throwOversize = (stage, status, extra = {}) => {
      logOutcome({ level: 'warn', code: 'response_too_large', stage, status, ...extra });
      throw new EngineError('采集内容超过大小上限。', {
        reason: 'response_too_large',
        httpStatus: status,
        stage,
      });
    };

    const throwRedirectFailure = (stage, cause) => {
      const { status, location, url: finalUrl, contentType } = pendingRedirect;
      const isLoop = /ERR_TOO_MANY_REDIRECTS/iu.test(navFailedReason ?? cause?.message ?? '');
      const reason = isLoop ? 'redirect_loop' : 'http_error';
      logOutcome({
        code: reason, stage, status, location, contentType, finalUrl,
        navFailure: navFailedReason ?? cause, useStateMeta: false,
      });
      throw new EngineError(
        isLoop ? `站点发生 HTTP ${status} 重定向循环。` : `站点重定向失败（HTTP ${status}）。`,
        { cause, reason, httpStatus: status, stage },
      );
    };

    if (remainingMs() <= 0 || signal?.aborted) {
      throwTimeoutOrAbort('goto', signal?.reason);
    }

    const gotoBudget = Math.max(1, remainingMs());
    const gotoOutcome = await raceWithControls(
      page.goto(url, { waitUntil: 'commit', referer: sameOriginReferer, timeout: gotoBudget }),
      {
        timeoutMs: gotoBudget,
        signal,
        events: { oversize: oversizeEvent, unsafeRedirect: unsafeRedirectEvent },
      },
    );

    let initialResponse = null;
    if (unsafeRedirectEvent.isSet()) {
      throwRedirectBlocked('goto', diagState.status);
    }
    if (oversizeEvent.isSet() || receivedBytes > maxImageSize) {
      throwOversize('goto', diagState.status);
    }
    if (gotoOutcome.kind === 'abort' || gotoOutcome.kind === 'timeout') {
      throwTimeoutOrAbort(pendingRedirect ? 'redirect_wait_timeout' : 'goto', gotoOutcome.reason, pendingRedirect?.status ?? diagState.status);
    } else if (gotoOutcome.kind === 'work' && !gotoOutcome.ok) {
      const error = gotoOutcome.error;
      const msg = String(error?.message ?? '');
      if (msg.toUpperCase().includes('ERR_TOO_MANY_REDIRECTS') && pendingRedirect) {
        throwRedirectFailure('goto_redirect_loop', error);
      }
      if (/Download is starting/iu.test(msg) && !signal?.aborted) {
        await cleanupInterception();
        return await inContextFetch(page, url, options, { signal, deadline, started, connectMs, sourceId, logger: log });
      }
      const latestResponse = navResponses.at(-1);
      if (latestResponse && NULL_BODY_STATUSES.has(latestResponse.status()) && /ERR_ABORTED/iu.test(msg)) {
        const nullHeaders = sanitizeHeaders(await awaitBounded(latestResponse.allHeaders(), remainingMs()).catch(() => latestResponse.headers()));
        logOutcome({ level: 'debug', code: 'ok', stage: 'goto_null_body', status: latestResponse.status(), finalUrl: latestResponse.url(), useStateMeta: false });
        return new Response(null, { status: latestResponse.status(), headers: nullHeaders });
      }
      if (/ERR_ABORTED/iu.test(msg) && (navResponses.length || pendingRedirect)) {
        initialResponse = navResponses.at(-1) ?? null;
      } else if (isTimeoutErrorLike(error)) {
        throwTimeoutOrAbort('goto', error);
      } else {
        logOutcome({ level: 'warn', code: 'cdp_nav_failed', stage: 'goto', navFailure: error });
        throw new EngineError('CloakBrowser 页面导航失败，请检查目标站点或网络状态。', {
          cause: error,
          reason: 'cdp_connect_failed',
          stage: 'goto',
        });
      }
    } else if (gotoOutcome.kind === 'work') {
      initialResponse = gotoOutcome.value;
    }

    async function followRedirectedTo(resp) {
      if (!resp) return resp;
      let req;
      try { req = resp.request(); } catch { return resp; }
      if (!req) return resp;
      let tail = req;
      let hops = 0;
      while (hops < MAX_NAV_HOPS) {
        let next = null;
        try { next = tail.redirectedTo(); } catch { break; }
        if (!next) break;
        tail = next;
        hops++;
      }
      if (tail !== req && typeof tail.response === 'function') {
        const rem = remainingMs();
        if (rem > 50) {
          const outcome = await raceWithControls(tail.response(), { timeoutMs: rem, signal });
          if (outcome.kind === 'work' && outcome.ok && outcome.value) {
            return outcome.value;
          }
        }
      }
      return resp;
    }

    if (!initialResponse && pendingRedirect && remainingMs() > 50) {
      const waitOutcome = await raceWithControls(null, {
        timeoutMs: remainingMs(),
        signal,
        events: { nav: navResponseEvent, fail: navFailedEvent, oversize: oversizeEvent, unsafeRedirect: unsafeRedirectEvent },
      });
      if (unsafeRedirectEvent.isSet()) throwRedirectBlocked('goto', diagState.status);
      if (oversizeEvent.isSet() || receivedBytes > maxImageSize) throwOversize('goto', diagState.status);
      if (waitOutcome.kind === 'abort' || waitOutcome.kind === 'timeout') {
        throwTimeoutOrAbort('goto', waitOutcome.reason, pendingRedirect?.status);
      }
      if (pendingRedirect && navFailedEvent.isSet()) throwRedirectFailure('goto_redirect_failed');
      initialResponse = navResponses.at(-1) ?? null;
    }

    if (!initialResponse) {
      logOutcome({ level: 'warn', code: 'cdp_no_response', stage: 'goto_no_response' });
      throw new EngineError('CloakBrowser 未收到站点响应。', { reason: 'cdp_connect_failed', stage: 'goto_no_response' });
    }

    initialResponse = await followRedirectedTo(initialResponse);

    const seenResponses = new Set([initialResponse]);
    let navCursor = 0;
    for (let i = 0; i < navResponses.length; i++) {
      if (navResponses[i] === initialResponse) {
        navCursor = i + 1;
        for (let j = 0; j <= i; j++) seenResponses.add(navResponses[j]);
        break;
      }
    }
    let ancReq = null;
    try { ancReq = initialResponse.request()?.redirectedFrom() ?? null; } catch {}
    while (ancReq) {
      for (let i = 0; i < navResponses.length; i++) {
        let recordedReq = null;
        try { recordedReq = navResponses[i].request(); } catch {}
        if (recordedReq === ancReq) {
          seenResponses.add(navResponses[i]);
          if (i + 1 > navCursor) navCursor = i + 1;
        }
      }
      try { ancReq = ancReq.redirectedFrom() ?? null; } catch { ancReq = null; }
    }

    function takeNextResponse() {
      for (let i = navResponses.length - 1; i >= navCursor; i--) {
        const candidate = navResponses[i];
        if (seenResponses.has(candidate)) continue;
        let candReq = null;
        try { candReq = candidate.request(); } catch {}
        const candHeaders = candidate.headers();
        const candStatus = candidate.status();
        const candLocation = getHeaderCaseInsensitive(candHeaders, 'location');
        if (isHttpRedirectResponse({ status: candStatus, location: candLocation, request: candReq, headers: candHeaders })) {
          seenResponses.add(candidate);
          continue;
        }
        const prevCursor = navCursor;
        navCursor = i + 1;
        for (let j = prevCursor; j <= i; j++) seenResponses.add(navResponses[j]);
        return candidate;
      }
      return null;
    }

    async function awaitNextNavEvent(maxWaitMs) {
      if (maxWaitMs <= 50) return;
      const outcome = await raceWithControls(null, {
        timeoutMs: maxWaitMs,
        signal,
        events: { nav: navResponseEvent, fail: navFailedEvent, oversize: oversizeEvent, unsafeRedirect: unsafeRedirectEvent },
      });
      if (outcome.kind === 'abort' && outcome.reason?.name !== 'TimeoutError') throwTimeoutOrAbort('nav_wait', outcome.reason);
    }

    async function readCheckedResponse(targetResp) {
      let hopReq = null;
      try { hopReq = targetResp.request()?.redirectedFrom() ?? null; } catch {}
      while (hopReq) {
        const hopUrl = hopReq.url();
        if (hopUrl && !isRouteAllowed(targetOrigin, hopUrl, { isNav: true, isMainFrame: true })) {
          throwRedirectBlocked('read_headers', targetResp.status(), { finalUrl: hopUrl, useStateMeta: false });
        }
        try { hopReq = hopReq.redirectedFrom() ?? null; } catch { hopReq = null; }
      }

      const finalUrl = targetResp.url() || url;
      if (unsafeRedirectEvent.isSet() || !isRouteAllowed(targetOrigin, finalUrl, { isNav: true, isMainFrame: true })) {
        throwRedirectBlocked('read_headers', targetResp.status(), { finalUrl, useStateMeta: false });
      }

      const hdrRem = remainingMs();
      if (hdrRem <= 0 || signal?.aborted) throwTimeoutOrAbort('read_headers', signal?.reason, targetResp.status());
      const hdrOutcome = await raceWithControls(
        targetResp.allHeaders(),
        { timeoutMs: Math.max(200, hdrRem), signal },
      );
      if (hdrOutcome.kind === 'abort' || hdrOutcome.kind === 'timeout') {
        throwTimeoutOrAbort('read_headers', hdrOutcome.reason, targetResp.status());
      }
      let rawHeaders;
      if (!hdrOutcome.ok) {
        rawHeaders = targetResp.headers() ?? {};
      } else {
        rawHeaders = hdrOutcome.value ?? {};
      }

      const status = targetResp.status();
      const respHeaders = sanitizeHeaders(rawHeaders);
      const location = getHeaderCaseInsensitive(rawHeaders, 'location');
      const contentType = respHeaders.get('content-type');
      let req = null;
      try { req = targetResp.request(); } catch {}
      const isRedirect = isHttpRedirectResponse({ status, location, request: req, headers: rawHeaders });

      diagState.status = status;
      diagState.location = location;
      diagState.contentType = contentType;
      diagState.finalUrl = finalUrl;

      const declared = Number(getHeaderCaseInsensitive(rawHeaders, 'content-length'));
      if ((Number.isFinite(declared) && declared > maxImageSize) || oversizeEvent.isSet() || receivedBytes > maxImageSize) {
        throwOversize('read_headers', status, { location, contentType, finalUrl, useStateMeta: false });
      }

      if (isRedirect) {
        if (location) {
          const nextUrl = URL.parse(location, finalUrl);
          if (!nextUrl || !isRouteAllowed(targetOrigin, nextUrl.href, { isNav: true, isMainFrame: true })) {
            throwRedirectBlocked('redirect_blocked', status, { location, contentType, finalUrl, useStateMeta: false });
          }
        }
        const followed = await followRedirectedTo(targetResp);
        if (followed && followed !== targetResp && !seenResponses.has(followed)) {
          seenResponses.add(followed);
          return { superseded: followed };
        }
        const candidate = takeNextResponse();
        if (candidate) return { superseded: candidate };
        return { status, headers: respHeaders, body: Buffer.alloc(0), location, contentType, isRedirect: true, finalUrl };
      }

      if (NULL_BODY_STATUSES.has(status)) {
        return { status, headers: respHeaders, body: null, location, contentType, isRedirect: false, finalUrl };
      }

      // Terminal 3xx without Location (or non-HTML non-200) has no browser HTML lifecycle; skip .body()
      if ((status >= 300 && status < 400) || (status !== 200 && contentType && !/html/iu.test(contentType))) {
        return { status, headers: respHeaders, body: Buffer.alloc(0), location, contentType, isRedirect: false, finalUrl };
      }

      const bodyRem = remainingMs();
      if (bodyRem <= 0 || signal?.aborted) throwTimeoutOrAbort('read_body', signal?.reason, status);

      const bodyOutcome = await raceWithControls(
        targetResp.body(),
        {
          timeoutMs: Math.max(200, bodyRem),
          signal,
          events: { oversize: oversizeEvent, unsafeRedirect: unsafeRedirectEvent },
        },
      );

      if (unsafeRedirectEvent.isSet()) {
        throwRedirectBlocked('read_body', status, { location, contentType, finalUrl, useStateMeta: false });
      }
      if (oversizeEvent.isSet() || receivedBytes > maxImageSize) {
        throwOversize('read_body', status, { location, contentType, finalUrl, useStateMeta: false });
      }
      if (bodyOutcome.kind === 'abort' || bodyOutcome.kind === 'timeout') {
        if (pendingRedirect) {
          if (navFailedEvent.isSet() && !(signal.aborted && signal.reason?.name !== 'TimeoutError')) {
            throwRedirectFailure('read_body_superseded');
          }
          throwTimeoutOrAbort('redirect_wait_timeout', bodyOutcome.reason, pendingRedirect.status);
        }
        throwTimeoutOrAbort('read_body', bodyOutcome.reason, status);
      }

      let body;
      if (bodyOutcome.kind === 'work' && bodyOutcome.ok) {
        body = bodyOutcome.value;
      } else {
        const error = bodyOutcome.error;
        const errLower = String(error?.message ?? '').toLowerCase();
        if (errLower.includes('evicted')) {
          throwOversize('read_body', status, { location, contentType, finalUrl, navFailure: error, useStateMeta: false });
        }
        if (
          errLower.includes('no resource with given identifier')
          || errLower.includes('navigat')
          || errLower.includes('provisional')
          || errLower.includes('unavailable for redirect')
        ) {
          navResponseEvent.clear();
          let candidate = takeNextResponse();
          if (candidate) return { superseded: candidate };
          if (!errLower.includes('unavailable for redirect') || pendingRedirect) {
            await awaitNextNavEvent(Math.min(1500, Math.max(50, remainingMs())));
            while (
              pendingRedirect
              && !navFailedEvent.isSet()
              && !unsafeRedirectEvent.isSet()
              && !oversizeEvent.isSet()
              && !signal.aborted
              && receivedBytes <= maxImageSize
              && remainingMs() > 50
            ) {
              navResponseEvent.clear();
              candidate = takeNextResponse();
              if (candidate) return { superseded: candidate };
              await awaitNextNavEvent(Math.min(LIFECYCLE_POLL_MS, remainingMs()));
            }
            if (unsafeRedirectEvent.isSet()) {
              throwRedirectBlocked('read_body_superseded', status, { location, contentType, finalUrl, navFailure: error, useStateMeta: false });
            }
            if (oversizeEvent.isSet() || receivedBytes > maxImageSize) {
              throwOversize('read_body_superseded', status, { location, contentType, finalUrl, navFailure: error, useStateMeta: false });
            }
            candidate = takeNextResponse();
            if (candidate) return { superseded: candidate };
            if (pendingRedirect) {
              if (navFailedEvent.isSet()) throwRedirectFailure('read_body_superseded', error);
              if (remainingMs() <= 50 || signal?.aborted) {
                throwTimeoutOrAbort('redirect_wait_timeout', signal?.reason, pendingRedirect.status);
              }
            }
          }
        }
        if (status !== 200) {
          return { status, headers: respHeaders, body: Buffer.alloc(0), location, contentType, isRedirect: false, finalUrl };
        }
        if (isTimeoutErrorLike(error)) {
          throwTimeoutOrAbort('read_body', error, status);
        }
        logOutcome({ level: 'warn', code: 'read_body_failed', stage: 'read_body', status, location, contentType, finalUrl, navFailure: error, useStateMeta: false });
        throw new EngineError('CloakBrowser 读取页面内容失败。', { cause: error, reason: 'cdp_connect_failed', httpStatus: status, stage: 'read_body' });
      }

      if (body.byteLength > maxImageSize) {
        throwOversize('read_body', status, { location, contentType, finalUrl, useStateMeta: false });
      }
      return { status, headers: respHeaders, body, location, contentType, isRedirect: false, finalUrl };
    }

    async function awaitRedirectTarget(currentResp) {
      let candidate = takeNextResponse();
      if (candidate) return candidate;
      const followed = await followRedirectedTo(currentResp);
      if (followed && followed !== currentResp && !seenResponses.has(followed)) {
        seenResponses.add(followed);
        return followed;
      }
      let hasRedirectedTo = false;
      try { hasRedirectedTo = Boolean(currentResp.request()?.redirectedTo()); } catch {}
      if (!pendingRedirect && !hasRedirectedTo) return null;

      while (remainingMs() > 50 && !signal.aborted) {
        navResponseEvent.clear();
        candidate = takeNextResponse();
        if (candidate) return candidate;
        if (navFailedEvent.isSet()) return null;
        await awaitNextNavEvent(Math.min(LIFECYCLE_POLL_MS, remainingMs()));
        if (unsafeRedirectEvent.isSet()) throwRedirectBlocked('redirect_wait', diagState.status);
        if (oversizeEvent.isSet() || receivedBytes > maxImageSize) throwOversize('redirect_wait', diagState.status);
        candidate = takeNextResponse();
        if (candidate) return candidate;
        if (navFailedEvent.isSet() || !pendingRedirect) return null;
      }
      return null;
    }

    async function readDomSnapshot(response, cfMitigated) {
      const statusCode = response.status();
      const document = documentFor(response);
      const rem = remainingMs();
      if (!document || document !== activeDocument || document.loaderId !== committedLoaderId || rem <= 50 || signal.aborted) return null;
      const outcome = await raceWithControls(
        page.evaluate(limit => {
          const root = document.documentElement;
          const doctype = document.doctype ? new XMLSerializer().serializeToString(document.doctype) : '';
          // Check a lower bound before asking the renderer to serialize a large generated DOM.
          let units = doctype.length;
          if (root) {
            const voidElements = /^(?:area|base|basefont|bgsound|br|col|embed|frame|hr|img|input|keygen|link|meta|param|source|track|wbr)$/u;
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_ALL, node => {
              const parent = node.parentElement;
              // HTML serialization omits children inserted into void elements by scripts.
              return parent?.namespaceURI === 'http://www.w3.org/1999/xhtml' && voidElements.test(parent.localName)
                ? NodeFilter.FILTER_REJECT
                : NodeFilter.FILTER_ACCEPT;
            });
            for (let node = walker.currentNode; node; node = walker.nextNode()) {
              units += node.nodeValue?.length ?? 0;
              if (node.nodeType === Node.ELEMENT_NODE) {
                units += node.localName.length + 2;
                for (const attr of node.attributes) units += attr.localName.length + attr.value.length;
              }
              if (units > limit) return { tooLarge: true };
            }
          }
          const html = doctype + (root?.outerHTML ?? '');
          if (html.length > limit || new Blob([html]).size > limit) return { tooLarge: true };
          return { html, ready: document.readyState !== 'loading' };
        }, maxImageSize),
        { timeoutMs: Math.min(2000, Math.max(50, rem)), signal },
      );
      if (unsafeRedirectEvent.isSet()) throwRedirectBlocked('dom_snapshot', diagState.status);
      if (oversizeEvent.isSet()) throwOversize('dom_snapshot', diagState.status);
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') {
        throwTimeoutOrAbort('dom_snapshot', signal.reason, statusCode);
      }
      if (document.loaderId !== committedLoaderId || document !== activeDocument) return null;
      if (outcome.ok && outcome.value?.tooLarge) throwOversize('dom_snapshot', statusCode);
      if (!outcome.ok || !outcome.value?.html) return null;
      const html = outcome.value.html;
      const assessment = statusCode === 200 ? assessPage(html, options, response.url()) : null;
      const accepted = assessment && isRawBodyAccepted(statusCode, 'text/html', html, cfMitigated, assessment);
      return { html, assessment, accepted, ready: outcome.value.ready };
    }

    async function awaitDynamicSettle(response, rawText, rawAssessment, cfMitigated) {
      const statusCode = response.status();
      navResponseEvent.clear();
      let candidate = takeNextResponse();
      if (candidate) return { nextResponse: candidate };

      let snapshot = null;
      let document = documentFor(response);
      const currentSnapshot = () => document?.loaderId === committedLoaderId && document === activeDocument ? snapshot : null;
      const replacementStarted = () => document && activeDocument?.seq > document.seq;
      const isTransitional = () => {
        const text = currentSnapshot()?.html ?? rawText;
        return hasClientRedirectCue(text)
          || (statusCode === 200 && hasAsyncLoadingShell(text))
          || (/<script\b/iu.test(text.slice(0, 65536)) && challengeCause(cfMitigated, text));
      };

      async function raceWait(workPromise, budgetMs) {
        if (budgetMs <= 0) return false;
        const outcome = await raceWithControls(workPromise, {
          timeoutMs: budgetMs,
          signal,
          events: { nav: navResponseEvent, commit: documentCommitted, fail: navFailedEvent, oversize: oversizeEvent, unsafeRedirect: unsafeRedirectEvent },
        });
        if (unsafeRedirectEvent.isSet()) throwRedirectBlocked('dynamic_settle', diagState.status);
        if (oversizeEvent.isSet() || receivedBytes > maxImageSize) throwOversize('dynamic_settle', diagState.status);
        if (outcome.kind === 'abort' && outcome.reason?.name !== 'TimeoutError') {
          throwTimeoutOrAbort('dynamic_settle', outcome.reason, statusCode);
        }
        return outcome.kind === 'timeout' || outcome.kind === 'abort' || isTimeoutErrorLike(outcome.error);
      }

      documentCommitted.clear();
      if (document && document.loaderId !== committedLoaderId && !signal.aborted) {
        await raceWait(null, remainingMs());
        candidate = takeNextResponse();
        if (candidate) return { nextResponse: candidate };
      }
      documentCommitted.clear();
      if (rawAssessment.terminal && !challengeCause(cfMitigated, rawText)
          && (!document || (document === activeDocument && document.loaderId === committedLoaderId)) && !pendingRedirect) return { terminal: true };

      // Check the committed document before waiting for background subresources.
      async function observe() {
        const next = await readDomSnapshot(response, cfMitigated);
        document ??= documentFor(response);
        if (next?.ready || next?.assessment?.valid === true) snapshot = next;
        const newer = takeNextResponse();
        if (newer) return { nextResponse: newer };
        const current = currentSnapshot();
        if (current?.accepted || (current?.assessment?.terminal && !challengeCause(cfMitigated, current.html))) {
          return { snapshot: current, terminal: Boolean(current.assessment.terminal) };
        }
        return null;
      }

      let result = await observe();
      if (result) return result;
      let lifecycleTimedOut = false;
      const loadBudget = remainingMs();
      if (loadBudget > 50 && !signal.aborted && !pendingRedirect) {
        lifecycleTimedOut = await raceWait(page.waitForLoadState('load', { timeout: loadBudget }), loadBudget);
        result = await observe();
        if (result) return result;
      }

      // Only evidence of an unfinished transition keeps the request alive after load.
      while ((isTransitional() || pendingRedirect || replacementStarted())
          && !signal.aborted && remainingMs() > 50 && !navFailedEvent.isSet()) {
        navResponseEvent.clear();
        documentCommitted.clear();
        candidate = takeNextResponse();
        if (candidate) return { nextResponse: candidate };
        await raceWait(null, Math.min(LIFECYCLE_POLL_MS, remainingMs()));
        result = await observe();
        if (result) return result;
      }
      candidate = takeNextResponse();
      if (candidate) return { nextResponse: candidate };
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') throwTimeoutOrAbort('dynamic_settle', signal.reason, statusCode);
      return {
        snapshot: currentSnapshot(),
        replacementStarted: replacementStarted(),
        lifecycleTimedOut: lifecycleTimedOut || (isTransitional() && remainingMs() <= 50),
      };
    }

    let currentResponse = initialResponse;
    for (let hop = 0; hop <= MAX_NAV_HOPS; hop++) {
      diagState.hop = hop;
      const checked = await readCheckedResponse(currentResponse);
      if (checked.superseded) {
        seenResponses.add(checked.superseded);
        currentResponse = checked.superseded;
        continue;
      }

      const { status, headers: respHeaders, body, location, contentType, isRedirect, finalUrl } = checked;
      const navSeq = documentFor(currentResponse)?.seq;
      const retryAfter = parseRetryAfterSeconds(respHeaders.get('retry-after'));
      const cfMitigated = (respHeaders.get('cf-mitigated') ?? '').trim().toLowerCase() === 'challenge';
      if (body === null && NULL_BODY_STATUSES.has(status)) {
        logOutcome({ level: 'debug', code: 'ok', stage: 'null_body_ok', status, location, contentType, finalUrl, hop, useStateMeta: false });
        return new Response(null, { status, headers: respHeaders });
      }

      const rawText = Buffer.isBuffer(body) ? stripUtf8Bom(body.toString('utf8')) : '';
      const rawAssessment = status === 200 ? assessPage(rawText, options, finalUrl) : { type: 'http_error', valid: null };

      // Valid business data on HTTP 200 succeeds immediately, preserving raw HTML bytes.
      if (isRawBodyAccepted(status, contentType, rawText, cfMitigated, rawAssessment)) {
        logOutcome({ level: 'debug', code: 'ok', stage: 'extracted_ok', status, location, contentType, finalUrl, hop, navSeq, assessment: rawAssessment, useStateMeta: false });
        return pageResponse(body, { status, headers: respHeaders }, { url: finalUrl, assessment: rawAssessment, navSeq, externalStarted: true });
      }

      // Wait for an in-flight HTTP 3xx redirect target instead of classifying the intermediate hop as terminal.
      if (isRedirect) {
        if (hop === MAX_NAV_HOPS) break;
        const nextResp = await awaitRedirectTarget(currentResponse);
        if (nextResp) {
          seenResponses.add(nextResp);
          currentResponse = nextResp;
          continue;
        }
        if (pendingRedirect && !navFailedEvent.isSet() && (remainingMs() <= 50 || signal?.aborted)) {
          throwTimeoutOrAbort('redirect_wait_timeout', signal?.reason, status);
        }
        if (pendingRedirect && navFailedEvent.isSet()) throwRedirectFailure('redirect_nav_failed');
      }

      // Observe normal browser lifecycle for HTML documents (including transitional challenges & async shells).
      let snapshot = null;
      let terminal = false;
      let lifecycleTimedOut = false;
      const isHtmlDoc = !isRedirect && (looksLikeHtmlText(rawText) || Boolean(contentType && /html/iu.test(contentType)));
      if (isHtmlDoc) {
        const settled = await awaitDynamicSettle(currentResponse, rawText, rawAssessment, cfMitigated);
        if (settled.nextResponse) {
          if (hop === MAX_NAV_HOPS) break;
          seenResponses.add(settled.nextResponse);
          currentResponse = settled.nextResponse;
          continue;
        }
        snapshot = settled.snapshot;
        terminal = settled.terminal;
        if (snapshot?.accepted) {
          logOutcome({ level: 'debug', code: 'ok', stage: 'dom_extracted_ok', status, location, contentType, finalUrl, hop, navSeq, assessment: snapshot.assessment, useStateMeta: false });
          return pageResponse(Buffer.from(snapshot.html, 'utf8'), { status, headers: respHeaders }, {
            url: finalUrl, assessment: snapshot.assessment, navSeq, externalStarted: true,
          });
        }
        lifecycleTimedOut = settled.lifecycleTimedOut;

        if (pendingRedirect) {
          const redirStatus = pendingRedirect.status || 307;
          const redirLoc = pendingRedirect.location ?? null;
          const redirUrl = pendingRedirect.url || finalUrl;
          const redirCt = pendingRedirect.contentType ?? null;
          if (!navFailedEvent.isSet() && (remainingMs() <= 50 || signal?.aborted)) {
            logOutcome({
              level: 'warn',
              code: 'page_load_timeout',
              stage: 'redirect_wait_timeout',
              status: redirStatus,
              location: redirLoc,
              contentType: redirCt,
              finalUrl: redirUrl,
              hop,
              useStateMeta: false,
            });
            throw new EngineError('CloakBrowser 页面重定向等待超时。', {
              cause: signal?.reason,
              reason: 'page_load_timeout',
              httpStatus: redirStatus,
              stage: 'redirect_wait_timeout',
            });
          }
          throwRedirectFailure('redirect_nav_failed');
        }
        if (settled.replacementStarted) {
          if (signal.aborted || remainingMs() <= 50) throwTimeoutOrAbort('navigation_wait_timeout', signal.reason);
          if (navFailedEvent.isSet()) {
            logOutcome({ code: 'cdp_nav_failed', stage: 'replacement_navigation', trigger: 'navigation_failed' });
            throw new EngineError('CloakBrowser 页面导航失败，请检查目标站点或网络状态。', {
              reason: 'cdp_connect_failed', stage: 'replacement_navigation',
            });
          }
        }
      }

      // Final classification after normal browser lifecycle finished without producing valid data.
      const trigger = challengeCause(cfMitigated, snapshot?.html ?? rawText);
      if (trigger) {
        logOutcome({
          level: 'warn',
          code: 'access_challenge',
          stage: 'final_classification',
          status,
          location,
          contentType,
          finalUrl,
          hop,
          navSeq,
          assessment: { type: 'challenge', valid: false, reason: 'validation_failed' },
          trigger,
          useStateMeta: false,
        });
        throw new EngineError('站点触发了访问验证，请稍后重试。', {
          reason: 'access_challenge',
          httpStatus: status,
          retryAfter,
          stage: 'final_classification',
        });
      }

      if (status !== 200) {
        logOutcome({
          level: 'warn',
          code: `http_${status}`,
          stage: isRedirect ? 'redirect_unresolved' : 'final_classification',
          status,
          location,
          contentType,
          finalUrl,
          hop,
          navSeq,
          assessment: rawAssessment,
          trigger: 'http_status',
          useStateMeta: false,
        });
        return new Response(body, { status, headers: respHeaders });
      }

      if (!terminal && (lifecycleTimedOut || signal.aborted || remainingMs() <= 0)) {
        throwTimeoutOrAbort('dynamic_settle_timeout', signal?.reason, status);
      }

      // Non-challenge HTTP 200 HTML whose lifecycle finished cleanly (e.g., site error page):
      // return final HTTP 200 response so the adapter reports an accurate parse failure.
      const assessment = snapshot?.assessment ?? rawAssessment;
      logOutcome({
        level: terminal || options?.classifyPage ? 'warn' : 'debug',
        code: terminal ? 'business_terminal' : 'unvalidated_200',
        stage: 'final_classification',
        status,
        location,
        contentType,
        finalUrl,
        hop,
        navSeq,
        assessment,
        trigger: assessment.reason,
        useStateMeta: false,
      });
      const finalBody = terminal && snapshot ? Buffer.from(snapshot.html, 'utf8') : body;
      return pageResponse(finalBody, { status, headers: respHeaders }, { url: finalUrl, assessment, navSeq, externalStarted: true });
    }

    logOutcome({ level: 'warn', code: 'redirect_loop', stage: 'hop_limit' });
    throw new EngineError('站点跳转次数过多，已中止采集。', {
      reason: 'redirect_loop',
      httpStatus: diagState.status ?? 302,
      stage: 'hop_limit',
    });
  } finally {
    await cleanupInterception();
  }
}

export function collectionEngines(readConfig, hooks = {}) {
  const logger = hooks?.logger ?? defaultLogger;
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
    const current = cdpPool;
    if (!current || (expected && current !== expected)) return;
    clearCdpIdleTimer();
    cdpPool = null;
    await runBoundedCleanup([
      () => current.context.close(),
      () => current.browser.close(),
    ], CLEANUP_GRACE_MS);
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
      return { entry: cdpPool, reused: true };
    }
    if (cdpPool && (cdpPool.signature !== signature || !cdpPool.browser.isConnected())) {
      await closeCdpPool();
    }
    if (!cdpConnecting || cdpConnecting.signature !== signature) {
      const connectBudgetMs = Math.max(100, config.connectSeconds * 1000);
      const connectDeadline = Date.now() + connectBudgetMs;
      const connectSignal = AbortSignal.timeout(connectBudgetMs);
      const promise = (async () => {
        const browser = await connectCdp(config, connectSignal, connectDeadline);
        let context;
        try {
          context = await awaitBounded(
            browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, viewport: null }),
            connectDeadline - Date.now(),
          );
          if (cdpConnecting?.promise !== promise) throw new Error('CDP connection was reset');
        } catch (error) {
          await runBoundedCleanup([
            () => context?.close(),
            () => browser.close(),
          ], 1000);
          throw error;
        }
        const entry = { signature, browser, context };
        browser.on('disconnected', () => { if (cdpPool === entry) cdpPool = null; });
        context.on('close', () => { if (cdpPool === entry) void closeCdpPool(entry); });
        cdpPool = entry;
        scheduleCdpIdleClose();
        return entry;
      })().finally(() => { if (cdpConnecting?.promise === promise) cdpConnecting = null; });
      cdpConnecting = { signature, promise };
    }

    const waitMs = Math.max(1, Math.min(deadline - Date.now(), config.connectSeconds * 1000));
    const outcome = await raceWithControls(cdpConnecting.promise, { timeoutMs: waitMs, signal });
    if (outcome.kind === 'abort') {
      if (outcome.reason?.name === 'TimeoutError') {
        throw new EngineError('连接 CloakBrowser（CDP）超时，请检查服务状态和超时设置。', {
          cause: outcome.reason,
          reason: 'engine_unreachable',
          stage: 'connect',
        });
      }
      throw outcome.reason;
    }
    if (outcome.kind === 'timeout') {
      throw new EngineError('连接 CloakBrowser（CDP）超时，请检查服务状态和超时设置。', {
        reason: 'engine_unreachable',
        stage: 'connect',
      });
    }
    if (!outcome.ok) throw outcome.error;
    clearCdpIdleTimer();
    return { entry: outcome.value, reused: false };
  }

  async function cdpFetch(sourceId, config, url, options) {
    if (!config.cdp) throw new EngineError('尚未配置 CloakBrowser（CDP）服务地址。', { reason: 'engine_not_configured' });
    const started = Date.now();
    const budgetMs = Math.max(1, Math.min(config.totalSeconds * 1000, (options?.deadline ?? Infinity) - started));
    const timeoutSignal = AbortSignal.timeout(budgetMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const deadline = started + budgetMs;

    const collect = async () => {
      let attempt = 0;
      for (;;) {
        const connectStarted = Date.now();
        let contextInfo;
        try {
          contextInfo = await acquireCdpContext(config, signal, deadline);
        } catch (error) {
          if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw signal.reason;
          logger.warn(formatOutcomeLog({
            engine: 'cdp',
            sourceId,
            code: error?.reason ?? 'engine_unreachable',
            stage: 'connect',
            finalUrl: url,
            navFailure: error,
            requestId: options?.requestId,
            attempt: options?.attempt,
            budgetExhausted: Date.now() >= deadline || signal.reason?.name === 'TimeoutError',
            durationMs: Date.now() - started,
            connectMs: Date.now() - connectStarted,
          }));
          if (error instanceof EngineError) throw error;
          throw new EngineError('无法连接到 CloakBrowser（CDP）服务，请检查服务地址、浏览器状态和超时设置。', {
            cause: error,
            reason: 'engine_unreachable',
            stage: 'connect',
          });
        }
        const connectMs = contextInfo.reused ? 0 : (Date.now() - connectStarted);

        const opening = contextInfo.entry.context.newPage();
        const opened = await raceWithControls(opening, { timeoutMs: deadline - Date.now(), signal });
        if (!opened.ok) {
          if (opened.kind === 'timeout' || opened.kind === 'abort') {
            void opening.then(latePage => latePage.close()).catch(() => {});
          }
          if (signal.aborted && signal.reason?.name !== 'TimeoutError') {
            scheduleCdpIdleClose();
            throw signal.reason;
          }
          if (contextInfo.reused && attempt === 0 && opened.kind === 'work' && !signal.aborted) {
            attempt++;
            await closeCdpPool(contextInfo.entry);
            continue;
          }
          const timeout = opened.kind !== 'work' || isTimeoutErrorLike(opened.error);
          const error = opened.error ?? opened.reason;
          const reason = timeout ? 'page_load_timeout' : 'cdp_connect_failed';
          logger.warn(formatOutcomeLog({
            engine: 'cdp',
            sourceId,
            code: reason,
            stage: 'new_page',
            finalUrl: url,
            navFailure: error,
            requestId: options?.requestId,
            attempt: options?.attempt,
            budgetExhausted: Date.now() >= deadline || signal.reason?.name === 'TimeoutError',
            durationMs: Date.now() - started,
            connectMs,
          }));
          scheduleCdpIdleClose();
          throw new EngineError(timeout ? 'CloakBrowser 页面加载超时。' : 'CloakBrowser 创建页面失败，请检查浏览器状态。', {
            cause: error,
            reason,
            stage: 'new_page',
          });
        }

        const page = opened.value;
        const popupClosures = new Set();
        const closePopup = popup => {
          const closing = popup.close().catch(() => {});
          popupClosures.add(closing);
          void closing.then(() => popupClosures.delete(closing));
        };
        page.on('popup', closePopup);
        cdpActivePages++;
        try {
          if (signal.aborted) {
            if (signal.reason?.name === 'TimeoutError') {
              throw new EngineError('CloakBrowser 页面加载超时。', { cause: signal.reason, reason: 'page_load_timeout', stage: 'pre_nav' });
            }
            throw signal.reason;
          }
          const readPage = isSubresourceRequest(url, options) ? inContextFetch : navigateRead;
          return await readPage(page, url, options, { signal, deadline, started, connectMs, sourceId, logger });
        } finally {
          await runBoundedCleanup([
            () => page.close(),
            () => Promise.allSettled([...popupClosures]),
          ], 1500);
          page.off('popup', closePopup);
          cdpActivePages--;
          scheduleCdpIdleClose();
        }
      }
    };
    try { return await cdpLimit.run(signal, collect); }
    catch (error) {
      if (error === signal.reason && error?.name === 'TimeoutError') {
        logger.warn(formatOutcomeLog({
          engine: 'cdp', sourceId, code: 'page_load_timeout', stage: 'queue',
          finalUrl: url, durationMs: Date.now() - started,
          requestId: options?.requestId, attempt: options?.attempt, budgetExhausted: true,
        }));
        throw new EngineError('等待 CloakBrowser 可用页面超时。', { cause: error, reason: 'page_load_timeout', stage: 'queue' });
      }
      throw error;
    }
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
        if (flareSessionFailures.get(error) !== 'exists') throw error;
      }
      flareSessions.set(sourceId, { flare: config.flare, sessionId, createdAt: Date.now(), ttlMs });
      return sessionId;
    })().finally(() => flareSessionInflight.delete(sourceId));
    flareSessionInflight.set(sourceId, creating);
    return creating;
  }

  async function solveWithFlare(sourceId, config, targetUrl, { returnOnlyCookies = false } = {}, signal, deadline, options) {
    const started = Date.now();
    return flareLimit.run(signal, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        let sessionId;
        let externalStarted = false;
        try {
          sessionId = await ensureFlareSession(sourceId, config, signal);
          const remaining = deadline - Date.now();
          // Reserve two seconds for FlareSolverr to serialize the response.
          const maxTimeout = Math.min(config.flareTimeoutSeconds * 1000, remaining - 2000);
          if (maxTimeout < 1000) {
            throw new EngineError('FlareSolverr 请求超时，请稍后重试。', { reason: 'page_load_timeout' });
          }
          const payload = { cmd: 'request.get', url: targetUrl, maxTimeout };
          if (returnOnlyCookies) payload.returnOnlyCookies = true;
          if (sessionId) {
            payload.session = sessionId;
            payload.session_ttl_minutes = config.flareSessionTtlMinutes;
          }
          const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, maxTimeout + 10_000))]);
          externalStarted = true;
          const data = await callFlareV1(config.flare, payload, requestSignal);
          const solution = data.solution;
          const startTs = data.startTimestamp;
          const endTs = data.endTimestamp;
          const pageMs = (Number.isInteger(startTs) && Number.isInteger(endTs) && endTs >= startTs && endTs - startTs <= 600_000)
            ? (endTs - startTs)
            : null;
          const origin = new URL(targetUrl).origin;
          if (returnOnlyCookies && (!solution || !isSameOriginSolution(solution, targetUrl))) {
            // Cookie-only requests can omit the page body, so check origin before reusing credentials.
            buildResponseFromSolution(solution, targetUrl, {}, { sourceId, started, pageMs, logger });
          }
          if (isSameOriginSolution(solution, targetUrl) && (Array.isArray(solution?.cookies) || solution?.userAgent)) {
            flareCookies.set(origin, {
              cookies: Array.isArray(solution.cookies) ? solution.cookies : [],
              userAgent: typeof solution.userAgent === 'string' ? solution.userAgent : '',
              updatedAt: Date.now(),
              directSucceeded: false,
            });
          }
          return { solution, started, pageMs };
        } catch (error) {
          if (attempt === 0 && sessionId && flareSessionFailures.get(error) === 'missing') {
            flareSessions.delete(sourceId);
            continue;
          }
          logger.warn(formatOutcomeLog({
            engine: 'flare',
            sourceId,
            code: error?.reason ?? 'engine_response_error',
            stage: 'request_v1',
            status: error?.httpStatus ?? null,
            finalUrl: targetUrl,
            navFailure: error,
            durationMs: Date.now() - started,
            requestId: options?.requestId, attempt: options?.attempt, externalStarted,
            budgetExhausted: Date.now() >= deadline || signal.reason?.name === 'TimeoutError',
          }));
          throw error;
        }
      }
    });
  }

  async function directWithCookies(url, options, cached, signal) {
    const { binary: _binary, validate: _validate, classifyPage: _classify, requestId: _id, attempt: _attempt, deadline: _deadline, ...fetchOptions } = options ?? {};
    const headers = withCachedCredentials(url, fetchOptions, cached);
    return fetch(url, { ...fetchOptions, headers, redirect: fetchOptions.redirect ?? 'error', signal });
  }

  async function flareFetch(sourceId, config, url, options) {
    if (!config.flare) throw new EngineError('尚未配置 FlareSolverr 服务地址。', { reason: 'engine_not_configured' });
    const budgetMs = Math.max(1, Math.min((config.flareTimeoutSeconds + 15) * 1000, (options?.deadline ?? Infinity) - Date.now()));
    const deadline = Date.now() + budgetMs;
    const timeout = AbortSignal.timeout(budgetMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const origin = new URL(url).origin;
    const reqHeaders = new Headers(options?.headers);
    const referer = reqHeaders.get('referer');
    const sameOriginReferer = referer && URL.parse(referer)?.origin === origin ? referer : undefined;
    const subresource = isSubresourceRequest(url, options);
    const directTimeoutMs = Math.min(15_000, config.flareTimeoutSeconds * 1000);

    if (subresource) {
      if (!flareCookies.has(origin)) {
        await solveWithFlare(sourceId, config, sameOriginReferer ?? `${origin}/`, { returnOnlyCookies: true }, signal, deadline, options);
      }
      let response = await directWithCookies(url, options, flareCookies.get(origin), signal);
      if (isBlockedStatus(response)) {
        await response.body?.cancel();
        await solveWithFlare(sourceId, config, sameOriginReferer ?? `${origin}/`, { returnOnlyCookies: true }, signal, deadline, options);
        response = await directWithCookies(url, options, flareCookies.get(origin), signal);
      }
      return response;
    }

    const directDisabled = (directCookieDisabledUntil.get(origin) ?? 0) > Date.now();
    if (config.flareReuseCookies && !directDisabled && flareCookies.has(origin)) {
      const cached = flareCookies.get(origin);
      try {
        const directSignal = AbortSignal.any([signal, AbortSignal.timeout(directTimeoutMs)]);
        const directRes = await directWithCookies(url, options, cached, directSignal);
        const inspected = await inspectBlockedResponse(directRes, options);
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

    const { solution, started, pageMs } = await solveWithFlare(sourceId, config, url, { returnOnlyCookies: false }, signal, deadline, options);

    if (!options?.classifyPage && config.flareReuseCookies && sameOriginReferer && solution?.url && isSameOriginSolution(solution, url)) {
      const resolved = URL.parse(solution.url);
      const requested = new URL(url);
      if (resolved && resolved.origin === requested.origin && resolved.pathname !== requested.pathname && flareCookies.has(origin)) {
        try {
          const directSignal = AbortSignal.any([signal, AbortSignal.timeout(directTimeoutMs)]);
          const directRes = await directWithCookies(url, options, flareCookies.get(origin), directSignal);
          const inspected = await inspectBlockedResponse(directRes, options);
          if (!inspected.blocked) return inspected.response;
          await inspected.response.body?.cancel();
        } catch {
          if (signal.aborted) throw signal.reason;
        }
      }
    }

    return buildResponseFromSolution(solution, url, options, { sourceId, started, pageMs, logger });
  }

  function runEngine(engine, sourceId, config, url, options) {
    if (engine === 'cdp') return cdpFetch(sourceId, config, url, options);
    if (engine === 'flare') return flareFetch(sourceId, config, url, options);
    const { binary: _binary, validate: _validate, classifyPage: _classify, requestId: _id, attempt: _attempt, deadline: _deadline, ...fetchOptions } = options ?? {};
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
    cdpConnecting = null;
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
        options = { requestId: randomBytes(8).toString('hex'), ...options };
        const config = readConfig();
        const primary = config.sources[id] ?? 'native';
        const fallback = config.fallbacks?.[id] ?? 'none';
        const hasFallback = fallback !== 'none' && fallback !== primary;
        const keepFallback = ({ blocked, response }) => {
          if (!blocked && response.ok && collectionPage(response).assessment?.valid !== false) {
            stickyFallbacks.set(id, { engine: fallback, until: Date.now() + STICKY_FALLBACK_MS });
          }
          return response;
        };
        const exposePage = (response, engine) => {
          if (options.classifyPage) {
            responsePages.set(response, {
              ...collectionPage(response),
              repeat: async retry => {
                const next = { ...options, ...retry };
                const repeated = await runEngine(engine, id, config, url, next);
                if (!hasFallback || engine !== fallback) return repeated;
                return keepFallback(await inspectBlockedResponse(repeated, next));
              },
            });
          }
          return response;
        };
        const lease = stickyFallbacks.get(id);
        if (hasFallback && lease && lease.engine === fallback && lease.until > Date.now()) {
          return exposePage(await runEngine(fallback, id, config, url, options), fallback);
        }
        if (!hasFallback) {
          return exposePage(await runEngine(primary, id, config, url, options), primary);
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

        try {
          const primaryResponse = await runEngine(primary, id, config, url, primaryOptions);
          const inspected = await inspectBlockedResponse(primaryResponse, options);
          if (!inspected.blocked) return exposePage(inspected.response, primary);
          await inspected.response.body?.cancel();
        } catch (error) {
          if (outerSignal?.aborted) throw error;
        }

        const fallbackResponse = await runEngine(fallback, id, config, url, options);
        const inspected = await inspectBlockedResponse(fallbackResponse, options);
        return exposePage(keepFallback(inspected), fallback);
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
      const budgetMs = config.totalSeconds * 1000;
      const deadline = Date.now() + budgetMs;
      const signal = AbortSignal.timeout(budgetMs);
      const connectDeadline = Date.now() + config.connectSeconds * 1000;
      const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(config.connectSeconds * 1000)]);
      return cdpLimit.run(signal, async () => {
        const browser = await connectCdp(config, connectSignal, connectDeadline);
        let context;
        try {
          signal.throwIfAborted();
          return await awaitBounded((async () => {
            context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, viewport: null });
            signal.throwIfAborted();
            const page = await context.newPage();
            return {
              version: browser.version(),
              ...await page.evaluate(() => ({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: navigator.language })),
            };
          })(), deadline - Date.now());
        } finally {
          await runBoundedCleanup([
            () => context?.close(),
            () => browser.close(),
          ], 1500);
        }
      });
    },
    testFlare(config) {
      const signal = AbortSignal.timeout(config.connectSeconds * 1000);
      return testFlare(config, signal);
    },
  };
}
