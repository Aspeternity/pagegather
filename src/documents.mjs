import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { load } from 'cheerio';
import { unzipSync } from 'fflate';
import { storeAsset } from './assets.mjs';
import { escapeMarkup, ManuscriptError, prose } from './manuscript.mjs';

const spawn = promisify(execFile);
const archiveRoot = 'https://publication.invalid/';
const maxArchive = 100 * 1024 * 1024;
const chapterTitle = /^(?:第\s*[〇零一二两三四五六七八九十百千万\d０-９]+\s*[章节回卷篇集]|序章|楔子|前言|后记|尾声|番外)/u;
let conversion = Promise.resolve();

export function convertDocument(bytes, from, to) {
  if (!['docx:epub', 'epub:azw3'].includes(`${from}:${to}`)) throw new ManuscriptError('暂不支持此转换格式。');
  const next = conversion.then(async () => {
    const folder = await mkdtemp(join(tmpdir(), 'pagegather-'));
    try {
      const input = join(folder, `input.${from}`);
      const output = join(folder, `output.${to}`);
      await writeFile(input, bytes);
      const options = to === 'azw3' ? ['--disable-font-rescaling', '--minimum-line-height=0',
        '--margin-left=-1', '--margin-right=-1', '--margin-top=-1', '--margin-bottom=-1'] : [];
      await spawn('ebook-convert', [input, output, ...options], {
        timeout: 300000, maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, HOME: folder, CALIBRE_CONFIG_DIRECTORY: join(folder, 'config'), QT_QPA_PLATFORM: 'offscreen' },
      });
      return await readFile(output);
    } catch (error) {
      console.warn(`Calibre ${from} to ${to}: ${error.code ?? error.name}`);
      throw new ManuscriptError(error.code === 'ENOENT' ? '当前服务缺少 Calibre 转换组件。' : 'Calibre 转换失败，请检查文件是否能正常打开。', 422);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
  conversion = next.catch(() => {});
  return next;
}

function txtChapters(bytes, title) {
  let text;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes);
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder('utf-16be').decode(bytes);
  else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { text = new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
  }
  const chapters = [];
  let name = title;
  let lines = [];
  function add() {
    if (!lines.length) return;
    const content = lines.map((line) => `<p>${escapeMarkup(line)}</p>`).join('\n');
    chapters.push({ title: name, part: '', partIndex: 0, content });
    lines = [];
  }
  for (const raw of text.split(/\r\n?|\n/u)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.length <= 60 && chapterTitle.test(line)) { add(); name = line; }
    else lines.push(line);
  }
  add();
  return chapters;
}

function archivePath(href, from = '') {
  if (!href) return null;
  try {
    const base = new URL(from.split('/').map(encodeURIComponent).join('/'), archiveRoot);
    const url = new URL(href, base);
    if (url.origin !== base.origin) return null;
    return decodeURIComponent(url.pathname.slice(1));
  } catch { return null; }
}

function openArchive(bytes) {
  let entries = 0;
  let size = 0;
  return unzipSync(bytes, { filter(file) {
    entries++;
    size += file.originalSize;
    if (entries > 8000 || size > maxArchive) throw new ManuscriptError('电子书解压后超过 100 MB 或文件数量过多。');
    if (/(?:^|\/)\.\.(?:\/|$)|^(?:\/|[a-z]:)|\\/iu.test(file.name) || file.name === '__proto__') {
      throw new ManuscriptError('电子书内的文件路径无效。');
    }
    return true;
  } });
}

async function epubManuscript(bytes, assets, fallbackTitle) {
  const files = openArchive(bytes);
  const xml = (path) => load(Buffer.from(files[path] ?? []).toString('utf8'), { xmlMode: true });
  const packagePath = xml('META-INF/container.xml')('rootfile').first().attr('full-path');
  if (!packagePath || !files[packagePath]) throw new ManuscriptError('找不到 EPUB 的书籍清单。');
  const $ = xml(packagePath);
  const field = (name) => $('metadata').children().filter((_, node) => node.name?.split(':').at(-1) === name).first().text().trim();
  const manifest = new Map($('manifest > item').toArray().map((node) => {
    const entry = $(node);
    return [entry.attr('id'), { path: archivePath(entry.attr('href'), packagePath), type: entry.attr('media-type'), properties: (entry.attr('properties') ?? '').split(/\s+/u) }];
  }));
  const nav = [...manifest.values()].find((entry) => entry.properties.includes('nav'));
  const references = new Map();
  let partIndex = 0;
  if (nav && files[nav.path]) {
    const navHtml = load(Buffer.from(files[nav.path]).toString('utf8'));
    const toc = navHtml('nav').filter((_, node) => navHtml(node).attr('epub:type')?.split(/\s+/u).includes('toc')).first();
    function readList(list, part = '', index = 0) {
      list.children('li').each((_, node) => {
        const item = navHtml(node);
        const link = item.children('a').first();
        const name = (link.text() || item.children('span').first().text()).trim();
        const path = archivePath(link.attr('href'), nav.path);
        const nested = item.children('ol,ul');
        if (nested.length) readList(nested, part || name, index || ++partIndex);
        if (path && !references.has(path)) references.set(path, { title: name, part, partIndex: index });
      });
    }
    readList(toc.children('ol,ul'));
  }
  const coverId = $('metadata > meta[name="cover"]').attr('content');
  const coverImage = [...manifest.values()].find((entry) => entry.properties.includes('cover-image')) ?? manifest.get(coverId);
  const imageAssets = new Map();
  async function image(path) {
    if (!path || !files[path]) return '';
    if (!imageAssets.has(path)) {
      try { imageAssets.set(path, await storeAsset(assets, files[path])); }
      catch { imageAssets.set(path, ''); }
    }
    return imageAssets.get(path);
  }
  const cover = await image(coverImage?.path);
  const chapters = [];
  for (const element of $('spine > itemref').toArray()) {
    const entry = manifest.get($(element).attr('idref'));
    if ($(element).attr('linear') === 'no' || !entry || !files[entry.path] || entry.properties.includes('nav') || !['application/xhtml+xml', 'text/html'].includes(entry.type)) continue;
    const html = load(Buffer.from(files[entry.path]).toString('utf8'));
    const body = html('body');
    if (body.find('[epub\\:type="cover"],nav[epub\\:type="toc"]').length) continue;
    const headings = body.find('h1,h2,h3');
    const heading = headings.first();
    const part = references.get(entry.path);
    const title = heading.text().trim() || part?.title || html('title').text().trim() || `第 ${chapters.length + 1} 章`;
    heading.remove();
    for (const node of body.find('img').toArray()) {
      const tag = html(node);
      const file = await image(archivePath(tag.attr('src'), entry.path));
      if (file) tag.attr('src', `/assets/${file}`);
      else tag.remove();
    }
    if (cover && body.find('img').length === 1 && body.find('img').attr('src') === `/assets/${cover}` && !body.text().trim() && !chapters.length) continue;
    const content = prose(body.html() ?? '');
    const clean = load(content, {}, false);
    if (!clean.root().text().trim() && !clean('img').length) continue;
    chapters.push({ title, part: part?.part ?? '', partIndex: part?.partIndex ?? 0, content });
  }
  return { title: field('title') || fallbackTitle, author: field('creator'), cover, chapters };
}

export async function readDocument(bytes, fileName, assets) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new ManuscriptError('请选择一个有内容的文件。');
  const extension = extname(fileName).toLocaleLowerCase();
  if (!['.txt', '.epub', '.docx'].includes(extension)) throw new ManuscriptError('请选择 TXT、EPUB 或 DOCX 文件。');
  const title = basename(fileName, extname(fileName)).trim() || '未命名';
  let document;
  try {
    if (extension === '.docx') openArchive(bytes);
    document = extension === '.txt'
      ? { title, author: '', chapters: txtChapters(bytes, title) }
      : await epubManuscript(extension === '.docx' ? await convertDocument(bytes, 'docx', 'epub') : bytes, assets, title);
  } catch (error) {
    if (error instanceof ManuscriptError) throw error;
    throw new ManuscriptError('无法读取文件正文，请检查文件编码或电子书结构。');
  }
  if (!document.chapters.length) throw new ManuscriptError('文件中没有可读取的正文。');
  if (document.chapters.length > 5000 || document.chapters.some((chapter) => chapter.content.length > 1024 * 1024)) {
    throw new ManuscriptError('最多导入 5,000 章，单章正文最多 1 MB。');
  }
  let previousPart;
  let partIndex = 0;
  return {
    ...document, key: createHash('sha256').update(extension).update(bytes).digest('hex'),
    chapters: document.chapters.map((chapter, index) => {
      const sourcePart = `${chapter.partIndex}:${chapter.part}`;
      if (sourcePart !== previousPart) partIndex++;
      previousPart = sourcePart;
      return { ...chapter, partIndex, key: String(index + 1), position: index + 1, url: '' };
    }),
  };
}
