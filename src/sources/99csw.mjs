import { load } from 'cheerio';
import sanitize from 'sanitize-html';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { EngineError, collectionPage, hasChallengeHeader, looksLikeChallengeHtml, parseRetryAfterSeconds, readResponseText } from '../collection-engines.mjs';

const origin = 'https://www.99csw.com';
const hosts = new Set(['www.99csw.com', '99csw.com', 'm.99csw.com']);
const bookPath = /^\/book\/(\d+)(?:\/index\.html?|\/)?$/u;
const chapterPath = /^\/book\/(\d+)\/(\d+)\.html?$/u;
const chapterBlocks = 'div,p,section,h3,h4,hr,blockquote,figure,img';
const hidden = 'acronym,bdo,big,cite,code,dfn,kbd,q,s,samp,strike,tt,u,var,script,style,noscript,iframe,.mask,[hidden],[aria-hidden="true"],#note_box';
const unavailable = '书源暂不可访问。';
const searchPath = '/book/search.php';
const reportedSearchCount = /^当前位置\s*[:：]\s*搜索\s*[（(]\s*共有\s*(\d+)\s*本有关于(.{0,160})的图书\s*[）)]$/u;
const searchErrorTitle = /^(?:服务(?:器)?(?:出错|错误|异常)|站点(?:出错|错误|异常)|系统错误|页面不存在|系统维护(?:中)?|Service Unavailable|Internal Server Error)$/iu;
const collapse = (value) => value.replace(/\s+/gu, ' ').trim();

async function readHtml(response) {
  try { return await readResponseText(response); }
  catch (error) {
    if (error instanceof EngineError) throw error;
    throw new Error('九九藏书网的页面读取中断，请稍后重试。', { cause: error });
  }
}

function siteUrl(value, base = origin) {
  if (!value) return null;
  const url = URL.parse(value, base);
  if (!url || !hosts.has(url.hostname) || !['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password) return null;
  url.protocol = 'https:';
  url.hash = '';
  return url;
}

export function reference(value) {
  const url = URL.canParse(value) && siteUrl(value);
  const id = url && bookPath.exec(url.pathname)?.[1];
  if (!id) throw new Error('请输入九九藏书网的书籍目录链接。');
  return { key: `book/${id}`, url: `${origin}/book/${id}/index.htm` };
}

function authorIn($, root) {
  const heading = root.find('h4').toArray().find((node) => /^作者\s*[:：]/u.test(collapse($(node).text())));
  return heading ? collapse($(heading).text()).replace(/^作者\s*[:：]\s*/u, '') : '';
}

function searchPageUrl(value, base, identity) {
  const url = value && URL.parse(value, base);
  if (!url || url.origin !== identity.origin || url.pathname !== searchPath || url.username || url.password) return null;
  if (url.searchParams.getAll('q').length !== 1) return null;
  for (const key of ['s', 'type', 'q']) {
    const values = url.searchParams.getAll(key);
    const expected = identity.searchParams.get(key);
    // The search form uses type=站内 while the site's own paginator sends type=all.
    const sitePaginationType = key === 'type' && expected === '站内' && values[0] === 'all';
    if (values.length > 1 || (values.length && values[0] !== expected && !sitePaginationType)) return null;
  }
  url.hash = '';
  return url;
}

function sameSearchPage(left, right) {
  if (!left || !right) return false;
  const canonical = value => {
    const url = new URL(value);
    url.hash = '';
    url.searchParams.sort();
    return url.href;
  };
  return canonical(left) === canonical(right);
}

function searchPageIdentity(value) {
  if (!value) return '';
  const params = new URL(value).searchParams;
  for (const name of ['s', 'type', 'q']) params.delete(name);
  const pages = params.getAll('page');
  if (pages.length === 1 && pages[0] === '1') params.delete('page');
  params.sort();
  return params.toString();
}

function searchPagination($, pagers, target, identity, previous) {
  if (target.origin !== identity.origin) return { number: null, nextPage: null };
  const fraction = pagers.toArray().map(node => /\b(\d+)\s*\/\s*(\d+)\b/u.exec($(node).text())).find(Boolean);
  const number = fraction ? Number(fraction[1]) : null;
  if (fraction && number >= Number(fraction[2])) return { number, nextPage: null };
  for (const node of pagers.find('a[href]').toArray()) {
    const anchor = $(node);
    const label = collapse(anchor.text());
    const next = label === '下一页' || label === '下一頁' || (anchor.attr('rel') ?? '').split(/\s+/u).includes('next');
    if (!next && (number === null || label !== String(number + 1))) continue;
    const url = searchPageUrl(anchor.attr('href'), target, identity);
    if (url && !sameSearchPage(url, target) && !sameSearchPage(url, previous)) {
      return { number, nextPage: { url: url.href, referer: target.href, number: number === null ? null : number + 1 } };
    }
  }
  return { number, nextPage: null };
}

function classifySearch(html, finalUrl, requestedUrl, identity, continuation) {
  const $ = load(html);
  const pageUrl = finalUrl || requestedUrl;
  const target = URL.parse(pageUrl);
  const title = collapse($('title').first().text());
  if (searchErrorTitle.test(title)) return { type: 'site_error', valid: false, terminal: true, reason: 'site_error_title' };
  const home = target && ['/', '/index.php'].includes(target.pathname);
  if (home || (!finalUrl && title === '九九藏书网' && $('body').text().includes('最近更新'))) {
    const form = $('form').toArray().some(node => {
      const entry = $(node);
      const action = URL.parse(entry.attr('action') ?? '', pageUrl);
      return action && action.origin === target?.origin && action.pathname === searchPath
        && (entry.attr('method') ?? 'get').toLowerCase() === 'get'
        && ['s', 'type', 'q'].every(name => entry.find(`[name="${name}"]`).length > 0);
    });
    if (finalUrl && home && form && title === '九九藏书网') {
      return { type: 'home', valid: false, terminal: true, reason: 'returned_to_home' };
    }
    if (home || form) return { type: 'unexpected_page', valid: false, terminal: true, reason: 'unexpected_search_page' };
  }
  if (!target || target.pathname !== searchPath) {
    return { type: 'unexpected_page', valid: false, terminal: true, reason: 'unexpected_search_url' };
  }
  if (identity && !searchPageUrl(pageUrl, identity, identity)) {
    return { type: 'unexpected_page', valid: false, terminal: true, reason: 'search_response_mismatch' };
  }
  const requested = URL.parse(requestedUrl);
  if (identity && searchPageIdentity(target) !== searchPageIdentity(requested)) {
    return { type: 'unexpected_page', valid: false, terminal: true, reason: 'search_pagination_mismatch' };
  }
  const resultHeading = $('#right').children().toArray().find(node => reportedSearchCount.test(collapse($(node).text())));
  if (!resultHeading) return { type: 'unknown', valid: false, reason: 'search_heading_missing' };
  const [, count, headingQuery] = reportedSearchCount.exec(collapse($(resultHeading).text()));
  if (identity && collapse(headingQuery).normalize() !== collapse(identity.searchParams.get('q')).normalize()) {
    return { type: 'unexpected_page', valid: false, terminal: true, reason: 'search_response_mismatch' };
  }
  const totalCount = Number(count);
  // Pagination belongs to the results section. Any other intervening element ends it.
  const list = $(resultHeading).nextAll().not('div.page').first().filter('ul.list_box');
  const pagers = $(resultHeading).nextUntil(':not(div.page)').add(list.nextUntil(':not(div.page)'));
  const { number, nextPage } = searchPagination($, pagers, target, identity ?? requested, continuation?.referer);
  const requestedPage = requested?.searchParams.get('page');
  const expected = continuation?.number ?? (requestedPage == null ? (continuation ? null : 1) : Number(requestedPage));
  if (identity && ((continuation && sameSearchPage(target, continuation.referer))
    || (expected != null && number != null && expected !== number))) {
    return { type: 'unexpected_page', valid: false, terminal: true, reason: 'search_pagination_mismatch' };
  }
  if (totalCount === 0) return { type: 'empty_results', valid: true, totalCount, pageResultCount: 0, books: [], nextPage: null };
  if (!list.length) return { type: 'unknown', valid: false, reason: 'search_list_missing' };
  const books = new Map();
  for (const item of list.children('li').toArray()) {
    const card = $(item);
    const link = card.find('h2 a[href]').first();
    const url = siteUrl(link.attr('href'), pageUrl);
    const title = collapse(link.text());
    if (!url || !bookPath.test(url.pathname) || !title) continue;
    const ref = reference(url.href);
    const cover = siteUrl(card.find('img').first().attr('src'), pageUrl);
    books.set(ref.key, { ...ref, title, author: authorIn($, card), cover: cover?.href });
  }
  if (!books.size) return { type: 'unknown', valid: false, reason: 'search_book_links_invalid' };
  return { type: 'search_results', valid: true, totalCount, pageResultCount: books.size, books: [...books.values()], nextPage };
}

export function parseSearch(html, pageUrl = `${origin}${searchPath}`) {
  const result = classifySearch(html, pageUrl, pageUrl);
  if (result.valid) return result.books;
  throw new Error('九九藏书网返回了异常搜索页面。');
}

export function parseCatalog(html, ref) {
  const $ = load(html);
  const details = $('#book_info');
  const title = collapse(details.find('h2').first().text());
  const author = authorIn($, details);
  const cover = siteUrl(details.find('img').first().attr('src'), ref.url);
  const chapters = [];
  const seen = new Set();
  let part = '';
  let partIndex = 0;
  for (const node of $('#dir').children('dt,dd').toArray()) {
    const entry = $(node);
    const link = entry.find('a[href]').first();
    if (entry.is('dt')) {
      part = link.length ? '' : collapse(entry.text());
      partIndex++;
      if (!link.length) continue;
    }
    const url = siteUrl(link.attr('href'), ref.url);
    const match = url && chapterPath.exec(url.pathname);
    const key = match?.[2];
    const name = collapse(link.text());
    if (!key || `book/${match[1]}` !== ref.key || seen.has(key) || !name) throw new Error('九九藏书网目录包含无效或重复的章节。');
    seen.add(key);
    chapters.push({ key, title: name, part, partIndex, position: chapters.length + 1, url: `${origin}/${ref.key}/${key}.htm` });
  }
  if (!title || !chapters.length) throw new Error('未能读取九九藏书网的完整目录。');
  return { ...ref, title, author, cover: cover?.href, chapters };
}

function restoreOrder(nodes, token) {
  const raw = Buffer.from(token, 'base64').toString('latin1');
  if (!/^\d+(?:[A-Z]+%\d+)*$/u.test(raw)) throw new Error('九九藏书网章节缺少有效的段落顺序。');
  const indexes = raw.split(/[A-Z]+%/u).map(Number);
  if (indexes.length !== nodes.length) throw new Error('九九藏书网章节原文与段落顺序不匹配。');

  // The desktop reader has used two formats for its paragraph positions.
  for (const [firstCount, skip] of [[3, 2], [5, 0]]) {
    const ordered = new Array(nodes.length);
    let offset = 0;
    let placed = 0;
    for (const [index, position] of indexes.entries()) {
      const first = position < firstCount;
      const target = first ? position : position - offset;
      if (target < 0 || target >= ordered.length || ordered[target]) break;
      ordered[target] = nodes[index];
      offset += first ? 1 : skip;
      placed++;
    }
    if (placed === nodes.length) return ordered;
  }
  throw new Error('九九藏书网章节的段落位置不完整。');
}

export function parseChapter(html, chapter) {
  const $ = load(html);
  const root = $('#content');
  const heading = root.children('h2').first();
  if (!heading.length || collapse(heading.text()) !== chapter.title) throw new Error('九九藏书网页标题与目录不一致。');
  const blocks = heading.nextAll(chapterBlocks).not(hidden).toArray();
  const client = $('meta[name="client"]');
  if (!client.length && root.find('#note_box').length && $('body').text().includes('努力加载中')) {
    throw new Error('九九藏书网章节缺少有效的段落顺序。');
  }
  const order = client.length ? restoreOrder(blocks, client.attr('content') ?? '') : blocks;
  const images = new Map();
  const paragraphs = order.flatMap((node) => {
    const element = $(node);
    if (element.is('hr,.hr')) return ['<p class="divider">※　※　※</p>'];
    element.find(hidden).remove();
    element.find('img').add(element.filter('img')).each((_, img) => {
      const image = $(img);
      const url = siteUrl(image.attr('data-src') || image.attr('src'), chapter.url);
      if (!url) { image.remove(); return; }
      const marker = `/assets/source-image-${images.size + 1}`;
      images.set(marker, url.href);
      image.attr('src', marker);
    });
    if (element.is('img')) return element.parent().length ? [`<p>${$.html(element)}</p>`] : [];
    const style = ['chapter', 'center', 'right'].find((className) => element.hasClass(className));
    let tag = 'p';
    if (element.is('h3,h4,blockquote')) tag = node.name;
    else if (element.children(chapterBlocks).not('img').length) tag = 'div';
    const classAttr = style && ['p', 'div'].includes(tag) ? ` class="${style}"` : '';
    return [`<${tag}${classAttr}>${element.html() ?? ''}</${tag}>`];
  });
  const content = sanitize(paragraphs.join('\n'), {
    allowedTags: ['p','div','h3','h4','blockquote','br','b','strong','em','i','small','sub','sup','ruby','rt','rp','img'],
    allowedClasses: { p: ['chapter', 'center', 'right', 'divider'], div: ['chapter', 'center', 'right', 'divider'] },
    allowedAttributes: { img: ['src','alt'] },
    allowProtocolRelative: false,
  });
  if (!load(content, {}, false).root().text().trim() && !images.size) throw new Error('九九藏书网返回了空白章节。');
  return { content, images };
}

export function create99csw({ requestGap = 500, fetcher = fetch, timeout = () => 18000, logger = console } = {}) {
  let nextRequest = 0;
  let paused = null;

  function pause(error, retryAfter) {
    const until = Date.now() + Math.min(120000, Math.max(15000, (retryAfter ?? 30) * 1000));
    if (!paused || until >= paused.until) paused = { until, error };
    return error;
  }

  function checkPause(options) {
    if (!paused) return;
    if (Date.now() >= paused.until) {
      paused = null;
      return;
    }
    if (options?.requestId) {
      logger.warn(`[engine=adapter] source=99csw request_id=${options.requestId} attempt=${options.attempt} stage=source_pause `
        + `status=${paused.error.httpStatus ?? '-'} nav_seq=- page_type=${paused.error.reason === 'access_challenge' ? 'challenge' : 'http_error'} `
        + 'validation=- validation_reason=- trigger=source_backoff budget_exhausted=false cached_error=true external_started=false');
    }
    throw paused.error;
  }

  function challenge(response) {
    const retryAfter = parseRetryAfterSeconds(response.headers.get('retry-after'));
    return pause(new EngineError(unavailable, {
      reason: 'access_challenge', httpStatus: response.status, retryAfter,
    }), retryAfter);
  }

  async function read(value, headers, extra, send = fetcher) {
    const url = siteUrl(value);
    if (!url) throw new Error('九九藏书网返回了不受支持的链接。');
    checkPause(extra);
    const start = Math.max(Date.now(), nextRequest);
    nextRequest = start + requestGap;
    if (start > Date.now()) {
      try { await delay(start - Date.now(), undefined, { signal: extra?.signal }); }
      catch (error) {
        if (extra?.signal?.reason?.name !== 'TimeoutError') throw error;
        throw new EngineError('等待九九藏书网搜索超时。', { reason: 'page_load_timeout', stage: 'source_queue' });
      }
    }
    checkPause(extra);

    let response;
    try {
      response = await send(url.href, { ...extra, headers, redirect: 'error', signal: extra?.signal ?? AbortSignal.timeout(timeout()) });
    } catch (error) {
      if (extra?.signal?.aborted && extra.signal.reason?.name !== 'TimeoutError') throw extra.signal.reason;
      if (error?.code === 'ENGINE_ERROR') {
        if (error.reason === 'access_challenge') pause(error, error.retryAfter);
        throw error;
      }
      throw new Error('暂时无法访问九九藏书网，请稍后重试。', { cause: error });
    }
    if (hasChallengeHeader(response.headers)) {
      await response.body?.cancel();
      throw challenge(response);
    }
    if (response.ok) return response;
    const limited = response.status === 429 || response.status === 503;
    if (!extra?.binary && (response.status === 403 || limited) && looksLikeChallengeHtml(await readResponseText(response))) {
      throw challenge(response);
    }
    if (!response.bodyUsed) await response.body?.cancel();
    if (limited) {
      throw pause(new EngineError('九九藏书网暂时限制访问，请稍后重试。', {
        reason: 'http_error', httpStatus: response.status,
      }), parseRetryAfterSeconds(response.headers.get('retry-after')));
    }
    throw new Error(`九九藏书网返回 HTTP ${response.status}。`);
  }

  async function readPage(url, parse, headers) {
    const response = await read(url, headers, { validate: html => Boolean(parse(html)) });
    const html = await readHtml(response);
    try { return parse(html); }
    catch (error) {
      if (looksLikeChallengeHtml(html)) {
        throw challenge(response);
      }
      throw error;
    }
  }

  async function searchPage(query, continuation, { signal: callerSignal } = {}) {
    callerSignal?.throwIfAborted();
    const identity = new URL(searchPath, origin);
    identity.search = new URLSearchParams({ s: '13139900387823019677', type: '站内', q: query });
    const url = continuation ? searchPageUrl(continuation.url, identity, identity) : identity;
    const previous = continuation && searchPageUrl(continuation.referer, identity, identity);
    if (!url || (continuation && (!previous || sameSearchPage(url, previous)))) {
      throw new EngineError('九九藏书网返回了无效的搜索分页链接。', { reason: 'search_page_invalid', stage: 'search_pagination_url' });
    }
    const budget = timeout();
    const deadline = Date.now() + budget;
    const timeoutSignal = AbortSignal.timeout(budget);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    const requestId = randomBytes(8).toString('hex');
    const classifyPage = (html, finalUrl) => classifySearch(html, finalUrl, url.href, identity, continuation);
    const validate = html => Boolean(parseSearch(html, url.href));
    let referer = previous?.href ?? `${origin}/index.php`;
    let send = fetcher;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const response = await read(url.href, { referer }, { validate, classifyPage, requestId, attempt, signal, deadline }, send);
      const meta = collectionPage(response);
      const html = await readHtml(response);
      callerSignal?.throwIfAborted();
      const result = meta.assessment ?? classifyPage(html, meta.url);
      if (result.valid) {
        if (attempt === 2) {
          logger.info?.(`[engine=adapter] source=99csw request_id=${requestId} attempt=2 stage=search_recovered `
            + `nav_seq=${meta.navSeq ?? '-'} status=${response.status} page_type=${result.type} validation=true validation_reason=- `
            + `total_results=${result.totalCount} page_results=${result.pageResultCount} `
            + `trigger=same_origin_home_retry budget_exhausted=false cached_error=false external_started=${meta.externalStarted === true}`);
        }
        const { books, totalCount, pageResultCount, nextPage } = result;
        return { books, totalCount, pageResultCount, nextPage };
      }
      if (looksLikeChallengeHtml(html)) {
        throw challenge(response);
      }
      if (result.type !== 'home') {
        throw new EngineError('九九藏书网返回了异常搜索页面。', {
          reason: 'search_page_invalid', httpStatus: response.status, stage: result.reason,
        });
      }
      const home = URL.parse(meta.url);
      if (attempt === 2 || home?.origin !== url.origin || response.headers.has('retry-after')
          || signal.aborted || Math.max(Date.now(), nextRequest) >= deadline) {
        throw new EngineError('九九藏书网将搜索请求转到了首页，未返回搜索结果。', {
          reason: 'search_landed_on_home', httpStatus: response.status,
        });
      }
      referer = home.href;
      if (meta.repeat) send = (_url, options) => meta.repeat(options);
    }
  }

  return {
    id: '99csw', name: '九九藏书网', reference,
    async search(query, options) {
      return (await searchPage(query, undefined, options)).books;
    },
    searchPage,
    searchPageIdentity: continuation => searchPageIdentity(continuation?.url),
    catalog: ref => readPage(ref.url, html => parseCatalog(html, ref)),
    chapter: chapter => readPage(chapter.url, html => parseChapter(html, chapter)),
    image: (url) => read(url, undefined, { binary: true }),
  };
}
