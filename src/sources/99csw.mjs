import { load } from 'cheerio';
import sanitize from 'sanitize-html';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'https://www.99csw.com';
const hosts = new Set(['www.99csw.com', '99csw.com', 'm.99csw.com']);
const bookPath = /^\/book\/(\d+)(?:\/index\.html?|\/)?$/u;
const chapterPath = /^\/book\/(\d+)\/(\d+)\.html?$/u;
const chapterBlocks = 'div,p,section,h3,h4,hr,blockquote,figure,img';
const hidden = 'acronym,bdo,big,cite,code,dfn,kbd,q,s,samp,strike,tt,u,var,script,style,noscript,iframe,.mask,[hidden],[aria-hidden="true"],#note_box';
const unavailable = '书源暂不可访问。';
const collapse = (value) => value.replace(/\s+/gu, ' ').trim();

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

export function parseSearch(html, pageUrl = `${origin}/book/search.php`) {
  const $ = load(html);
  const list = $('ul.list_box');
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
  if (books.size || (list.length && !list.children('li').length)) return [...books.values()];
  if (/没有(?:找到|搜索到|相关|符合)|未找到|无匹配|(?:共|找到)\s*0\s*(?:条|本|部|个)/u.test($('body').text())) return [];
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

export function create99csw({ requestGap = 500, fetcher = fetch, timeout = () => 18000 } = {}) {
  let nextRequest = 0;
  let pauseUntil = 0;
  let pauseMessage;
  async function read(value, headers, extra) {
    const url = siteUrl(value);
    if (!url) throw new Error('九九藏书网返回了不受支持的链接。');
    if (Date.now() < pauseUntil) throw new Error(pauseMessage);
    const start = Math.max(Date.now(), nextRequest);
    nextRequest = start + requestGap;
    if (start > Date.now()) await delay(start - Date.now());
    if (Date.now() < pauseUntil) throw new Error(pauseMessage);

    let response;
    try {
      response = await fetcher(url.href, { ...extra, headers, redirect: 'error', signal: AbortSignal.timeout(timeout()) });
    } catch (error) {
      if (error?.code === 'ENGINE_ERROR') throw error;
      throw new Error('暂时无法访问九九藏书网，请稍后重试。', { cause: error });
    }
    const blocked = response.headers.get('cf-mitigated') === 'challenge' || response.status === 403;
    if (response.ok && !blocked) return response;
    const limited = response.status === 429 || response.status === 503;
    let message = `九九藏书网返回 HTTP ${response.status}。`;
    if (blocked) message = unavailable;
    else if (limited) message = '九九藏书网暂时限制访问，请稍后重试。';
    if (blocked || limited) {
      const retryAfter = response.headers.get('retry-after');
      const retryMs = /^\d+$/u.test(retryAfter ?? '') ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      pauseUntil = Date.now() + Math.min(120000, Math.max(15000, retryMs || 30000));
      pauseMessage = message;
    }
    await response.body?.cancel();
    throw new Error(message);
  }

  async function readPage(url, headers) {
    const response = await read(url, headers);
    let html;
    try { html = await response.text(); }
    catch (error) { throw new Error('九九藏书网的页面读取中断，请稍后重试。', { cause: error }); }
    if (/<title>\s*Just a moment(?:\.{3}|…)\s*<\/title>/iu.test(html)) throw new Error(unavailable);
    return html;
  }

  return {
    id: '99csw', name: '九九藏书网', reference,
    async search(query) {
      const url = new URL('/book/search.php', origin);
      url.search = new URLSearchParams({ s: '13139900387823019677', type: '站内', q: query });
      return parseSearch(await readPage(url.href, { referer: `${origin}/index.php` }), url.href);
    },
    async catalog(ref) { return parseCatalog(await readPage(ref.url), ref); },
    async chapter(chapter) { return parseChapter(await readPage(chapter.url), chapter); },
    image: (url) => read(url, undefined, { binary: true }),
  };
}
