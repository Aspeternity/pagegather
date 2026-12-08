import { load } from 'cheerio';
import sanitize from 'sanitize-html';
import { setTimeout as delay } from 'node:timers/promises';
import { EngineError, hasChallengeHeader, looksLikeChallengeHtml, parseRetryAfterSeconds, readResponseText } from '../collection-engines.mjs';

const origin = 'https://www.hetushu.com';
const bookPath = /^\/(book\d?)\/(\d+)(?:\/index\.html|\/)?$/u;
const hidden = 'acronym,bdo,big,cite,code,dfn,kbd,q,s,samp,strike,tt,u,var,script,style,noscript,[hidden]';
const collapse = (text) => text.replace(/\s+/gu, ' ').trim();

function localUrl(value, base = origin) {
  if (!value) return null;
  const url = new URL(value, base);
  return url.origin === origin ? url : null;
}

export function reference(value) {
  const url = new URL(value);
  const allowed = ['hetushu.com', 'www.hetushu.com', 'm.hetushu.com'].includes(url.hostname);
  const match = bookPath.exec(url.pathname);
  if (!allowed || !['http:', 'https:'].includes(url.protocol) || !match) throw new Error('请输入和图书的书籍目录链接。');
  return { key: `${match[1]}/${match[2]}`, url: `${origin}/${match[1]}/${match[2]}/index.html` };
}

export function parseSearch(html) {
  const $ = load(html);
  if (!$('dl.list, #body.list').length && !/没有找到|没有搜索到|未找到|0本作品/u.test($('body').text())) throw new Error('站点返回了异常搜索页面。');
  const books = new Map();
  for (const node of $('dl.list dd h4 a').toArray()) {
    const link = $(node);
    const url = localUrl(link.attr('href'));
    if (!url || !bookPath.test(url.pathname)) continue;
    const ref = reference(url.href);
    const cover = localUrl(link.closest('dd').find('img').first().attr('src'));
    books.set(ref.key, { ...ref, title: collapse(link.text()), author: collapse(link.parent().find('span').text()).replace(/^\/\s*|\s*\/$/gu, ''), cover: cover?.href });
  }
  return [...books.values()];
}

export function parseCatalog(html, ref) {
  const $ = load(html);
  const details = $('title').text().match(/^(.+?)免费在线阅读_(.+?)_和图书/u);
  const title = collapse(details?.[1] ?? $('h2').first().text());
  const author = collapse(details?.[2] ?? $('a[href^="/author/"]').first().text());
  const cover = localUrl($('img').filter((_, node) => $(node).attr('alt') === title).first().attr('src'), ref.url);
  const chapters = [];
  const seen = new Set();
  const chapterPath = new RegExp(`^/${ref.key}/(\\d+)\\.html$`, 'u');
  let part = '';
  let partIndex = 0;
  for (const node of $('#dir').children('dt,dd').toArray()) {
    const entry = $(node);
    const link = entry.find('a[href]').first();
    if (node.name === 'dt') { part = link.length ? '' : collapse(entry.text()); partIndex++; }
    if (!link.length && node.name === 'dt') continue;
    const url = localUrl(link.attr('href'), ref.url);
    const key = url && chapterPath.exec(url.pathname)?.[1];
    if (!key || seen.has(key)) throw new Error('目录包含无效或重复的章节链接。');
    seen.add(key);
    chapters.push({ key, title: collapse(link.text()), part, partIndex, position: chapters.length + 1, url: url.href });
  }
  if (!title || !chapters.length) throw new Error('未能读取这本书的完整目录。');
  return { ...ref, title, author, cover: cover?.href, chapters };
}

function restoreOrder(nodes, token) {
  const raw = Buffer.from(token ?? '', 'base64').toString('latin1');
  if (!/^\d+(?:[A-Z]+%\d+)*$/u.test(raw)) throw new Error('章节缺少有效的段落顺序。');
  const mapping = raw.split(/[A-Z]+%/u).map(Number);
  if (mapping.length !== nodes.length) throw new Error('章节原文与段落顺序不匹配。');
  const order = new Array(nodes.length);
  let early = 0;
  for (const [index, position] of mapping.entries()) {
    const target = position < 5 ? position : position - early;
    if (position < 5) early++;
    if (target < 0 || target >= nodes.length || order[target]) throw new Error('章节段落位置不完整。');
    order[target] = nodes[index];
  }
  return order;
}

function decodeEmail(value) {
  if (!/^[\da-f]{4}(?:[\da-f]{2})*$/iu.test(value)) return '';
  const [key, ...bytes] = Buffer.from(value, 'hex');
  return Buffer.from(bytes.map((byte) => byte ^ key)).toString('utf8');
}

export function parseChapter(html, chapter, token) {
  const $ = load(html);
  const root = $('#content');
  assertChapterTitle($, chapter);
  const mode = $('body').attr('data-randomtype');
  const nodes = root.contents().toArray().filter((node) => !$(node).hasClass('mask'));
  const end = nodes.findIndex((node) => node.name === 'div' && !$(node).hasClass('chapter'));
  if (end === -1) throw new Error('空白章节。');
  if (mode && !['normal', 'substep'].includes(mode)) throw new Error('站点使用了未知的段落布局。');
  const paragraphs = nodes.slice(end);
  const order = mode ? restoreOrder(paragraphs, mode === 'normal' ? $('meta').eq(4).attr('content') : token) : paragraphs;
  const extras = nodes.slice(0, end).filter((node) => $(node).hasClass('chapter'));
  const images = new Map();
  const blocks = [...extras, ...order].flatMap((node) => {
    const element = $(node);
    if (!element.is('div,p,h3,hr')) return [];
    if (element.is('hr,.hr')) return ['<p class="divider">※　※　※</p>'];
    element.find(hidden).remove();
    element.find('a[data-cfemail]').each((_, el) => $(el).text(decodeEmail($(el).attr('data-cfemail'))));
    element.find('img').each((_, image) => {
      const url = localUrl($(image).attr('src'), chapter.url);
      if (!url) { $(image).remove(); return; }
      const marker = `/assets/source-image-${images.size + 1}`;
      images.set(marker, url.href);
      $(image).attr('src', marker);
    });
    const style = ['chapter', 'center', 'right'].find((cls) => element.hasClass(cls));
    const tag = element.is('h3') ? 'h3' : 'p';
    return [`<${tag}${style ? ` class="${style}"` : ''}>${element.html() ?? ''}</${tag}>`];
  });
  const content = sanitize(blocks.join('\n'), {
    allowedTags: ['p','h3','br','b','strong','em','i','small','sub','sup','ruby','rt','rp','img'],
    allowedAttributes: { p: ['class'], img: ['src','alt'] },
    allowProtocolRelative: false,
  });
  if (!load(content).root().text().trim() && !images.size) throw new Error('空白章节。');
  return { content, images };
}

function assertChapterTitle($, chapter) {
  if (!$('#content > h2').toArray().some(node => collapse($(node).text()) === chapter.title)) {
    throw new Error('网页标题与目录不一致。');
  }
}

function parseChapterPage(html, chapter) {
  const $ = load(html);
  if ($('body').attr('data-randomtype') !== 'substep') return { parsed: parseChapter(html, chapter) };
  assertChapterTitle($, chapter);
  const format = $('body').attr('data-doctype');
  if (!['json', 'xml'].includes(format)) throw new Error('无法识别网页的章节顺序格式。');
  return { html, orderUrl: new URL(`r${chapter.key}.${format}`, chapter.url).href };
}

export function createHetushu({ requestGap = 190, fetcher = fetch, timeout = () => 18000 } = {}) {
  let nextRequest = 0;
  let pauseUntil = 0;
  function challenge(response, cause) {
    return new EngineError('和图书触发了访问验证，请稍后重试。', {
      reason: 'access_challenge',
      httpStatus: response.status,
      retryAfter: parseRetryAfterSeconds(response.headers.get('retry-after')),
      cause,
    });
  }

  async function read(url, options = {}) {
    if (!localUrl(url)) throw new Error('数据源返回了不受支持的链接。');
    const callerSignal = options.signal;
    callerSignal?.throwIfAborted();
    const start = Math.max(Date.now(), nextRequest, pauseUntil);
    nextRequest = start + requestGap;
    await delay(Math.max(start - Date.now(), 0), undefined, { signal: callerSignal });
    if (pauseUntil > Date.now()) await delay(pauseUntil - Date.now(), undefined, { signal: callerSignal });
    const timeoutSignal = AbortSignal.timeout(timeout());
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    const response = await fetcher(url, { ...options, redirect: 'error', signal });
    if (hasChallengeHeader(response.headers)) {
      await response.body?.cancel();
      throw challenge(response);
    }
    if (response.ok) return response;
    if (response.status === 429 || response.status === 503) {
      const retry = parseRetryAfterSeconds(response.headers.get('retry-after')) ?? 15;
      pauseUntil = Date.now() + Math.min(120000, Math.max(15000, retry * 1000));
    }
    await response.body?.cancel();
    throw new Error(`数据源返回 HTTP ${response.status}`);
  }

  async function readPage(url, parse, headers, transportMessage, signal) {
    let response;
    let html;
    try {
      response = await read(url, { headers, validate: html => Boolean(parse(html)), signal });
      html = await readResponseText(response);
    } catch (error) {
      if (transportMessage && (error instanceof TypeError || error.name === 'TimeoutError')) {
        throw new Error(transportMessage, { cause: error });
      }
      throw error;
    }
    signal?.throwIfAborted();
    try { return parse(html); }
    catch (error) {
      if (looksLikeChallengeHtml(html)) throw challenge(response, error);
      throw error;
    }
  }

  return {
    id: 'hetushu', name: '和图书', reference,
    async search(query, { signal } = {}) {
      const url = new URL('/search/', origin);
      url.searchParams.set('keyword', query);
      // Requests from the site's search form include the same-origin referrer.
      return readPage(url.href, parseSearch, { referer: `${origin}/` }, '暂时无法访问和图书的搜索服务，请稍后重试。', signal);
    },
    catalog: ref => readPage(ref.url, html => parseCatalog(html, ref)),
    async chapter(chapter) {
      const { html, orderUrl, parsed } = await readPage(chapter.url, html => parseChapterPage(html, chapter));
      if (parsed) return parsed;
      const response = await read(orderUrl, {
        headers: { 'x-requested-with': 'XMLHttpRequest', 'content-type': 'application/x-www-form-urlencoded', referer: chapter.url },
      });
      const token = response.status === 204 ? response.headers.get('token') : await readResponseText(response);
      return parseChapter(html, chapter, token);
    },
    image: (url) => read(url, { binary: true }),
  };
}
