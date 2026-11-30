import { load } from 'cheerio';
import { zipSync, strToU8 } from 'fflate';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assetName } from './assets.mjs';
import { escapeMarkup as escape } from './manuscript.mjs';
import { exportLayout } from '../public/export-layout.js';

const xhtml = 'application/xhtml+xml';
const xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
const page = (title, body) => `${xml}<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN" xml:lang="zh-CN"><head><title>${escape(title)}</title><link rel="stylesheet" type="text/css" href="book.css"/></head><body>${body}</body></html>`;
const mime = { jpg:'image/jpeg', png:'image/png', gif:'image/gif', webp:'image/webp' };

export async function createEpub(book, chapters, assets, options) {
  if (!chapters.length || chapters.length !== book.total || chapters.some((chapter, i) => chapter.position !== i + 1 || !chapter.content)) throw new Error('章节尚未入库完成。');
  const contents = {
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(`${xml}<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`),
  };
  const manifest = [];
  const spine = [];
  const images = new Set();
  const put = (id, filename, type, data, property = '') => {
    contents[`OEBPS/${filename}`] = typeof data === 'string' ? strToU8(data) : data;
    manifest.push(`<item id="${id}" href="${filename}" media-type="${type}"${property ? ` properties="${property}"` : ''}/>`);
  };
  const addPage = (id, title, body, properties) => {
    put(id, `${id}.xhtml`, xhtml, page(title, body), properties);
    spine.push(id);
  };
  const {indent, heading, gap} = exportLayout('epub', options);
  const paragraph = [
    indent === 'auto' ? '' : `text-indent:${indent};`,
    gap === 'auto' ? '' : `margin-top:0;margin-bottom:${gap};`,
  ].join('');
  put('css', 'book.css', 'text/css', [
    'h1{margin:1em 0 1.4em}',
    heading === 'auto' ? '' : `.chapter-title{text-align:${heading}}`,
    paragraph ? `p,.chapter-body>div{${paragraph}}` : '',
    '.chapter-body .chapter,.chapter-body .center,.chapter-body .divider{text-indent:0;text-align:center}.right{text-align:right}',
    'img{max-width:100%;height:auto}.cover{text-align:center}.cover img{width:85%}nav ol{list-style:none;padding-left:1em}nav li{margin:.35em 0}',
  ].join('\n'));
  if (book.cover) {
    images.add(book.cover);
    addPage('cover', book.title, `<div class="cover" epub:type="cover"><img src="images/${book.cover}" alt="${escape(book.title)}封面"/></div>`);
  }
  spine.push('nav');
  const top = [];
  let currentPart;
  for (const chapter of chapters) {
    if (chapter.part && currentPart?.index !== chapter.part_index) {
      const id = `part-${chapter.part_index}`;
      currentPart = { id, title: chapter.part, index: chapter.part_index, children: [] };
      top.push(currentPart);
      addPage(id, chapter.part, `<section epub:type="part"><h1>${escape(chapter.part)}</h1></section>`);
    }
    if (!chapter.part) currentPart = undefined;
    const id = `chapter-${chapter.position}`;
    (currentPart?.children ?? top).push({ id, title: chapter.title });
    const $ = load(chapter.content, {}, false);
    $('img').each((_, node) => {
      const file = $(node).attr('src')?.match(/^\/assets\/(.+)$/u)?.[1];
      if (!file || !assetName.test(file)) throw new Error('章节包含无效的图片引用。');
      images.add(file);
      $(node).attr('src', `images/${file}`);
      if ($(node).attr('alt') === undefined) $(node).attr('alt', '');
    });
    addPage(id, chapter.title, `<section epub:type="chapter" class="chapter-body"><h1 class="chapter-title">${escape(chapter.title)}</h1>${$.xml()}</section>`);
  }
  let imageId = 0;
  for (const filename of images) {
    if (!assetName.test(filename)) throw new Error('图片引用无效。');
    const cover = filename === book.cover;
    put(cover ? 'cover-image' : `image-${++imageId}`, `images/${filename}`, mime[filename.split('.').at(-1)], await readFile(join(assets, filename)), cover ? 'cover-image' : '');
  }
  function list(items) {
    return `<ol>${items.map(({ id,title,children }) => `<li><a href="${id}.xhtml">${escape(title)}</a>${children ? list(children) : ''}</li>`).join('')}</ol>`;
  }
  put('nav', 'nav.xhtml', xhtml, page('目录', `<nav epub:type="toc" id="toc"><h1>目录</h1>${list(top)}</nav><nav epub:type="landmarks" hidden="hidden"><h2>书内导航</h2><ol>${book.cover ? '<li><a epub:type="cover" href="cover.xhtml">封面</a></li>' : ''}<li><a epub:type="toc" href="nav.xhtml#toc">目录</a></li><li><a epub:type="bodymatter" href="${top[0].id}.xhtml">正文</a></li></ol></nav>`), 'nav');
  let position = 0;
  function points(items) {
    return items.map(({ id, title, children }) => {
      const order = ++position;
      return `<navPoint id="point-${order}" playOrder="${order}"><navLabel><text>${escape(title)}</text></navLabel><content src="${id}.xhtml"/>${children ? points(children) : ''}</navPoint>`;
    }).join('');
  }
  const uid = `urn:uuid:${book.uuid}`;
  put('ncx','toc.ncx','application/x-dtbncx+xml',`${xml}<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="${uid}"/><meta name="dtb:depth" content="${top.some((entry) => entry.children) ? 2 : 1}"/><meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head><docTitle><text>${escape(book.title)}</text></docTitle><navMap>${points(top)}</navMap></ncx>`);
  const modified = new Date().toISOString().replace(/\.\d+Z$/u, 'Z');
  contents['OEBPS/package.opf'] = strToU8(`${xml}<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">${uid}</dc:identifier><dc:title>${escape(book.title)}</dc:title><dc:creator>${escape(book.author || '佚名')}</dc:creator><dc:language>zh-CN</dc:language>${book.url ? `<dc:source>${escape(book.url)}</dc:source>` : ''}<meta property="dcterms:modified">${modified}</meta>${book.cover ? '<meta name="cover" content="cover-image"/>' : ''}</metadata><manifest>${manifest.join('')}</manifest><spine toc="ncx">${spine.map((id) => `<itemref idref="${id}"/>`).join('')}</spine></package>`);
  return zipSync(contents, { level: 6 });
}
