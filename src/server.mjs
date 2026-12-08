import express from 'express';
import { existsSync, mkdirSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createHetushu } from './sources/hetushu.mjs';
import { create99csw } from './sources/99csw.mjs';
import { EngineError, collectionEngines, normalizeSettings, serviceAddress, validateSettings } from './collection-engines.mjs';
import { assetName, storeAsset } from './assets.mjs';
import { createImporter, openLibrary } from './library.mjs';
import { createEpub } from './epub.mjs';
import { exportLayout } from '../public/export-layout.js';
import { convertDocument, readDocument } from './documents.mjs';
import { createText, layoutFor, ManuscriptError, validateProse } from './manuscript.mjs';

const data = resolve(process.env.DATA_DIR ?? 'data');
const exportsDir = join(data, 'exports');
mkdirSync(exportsDir, { recursive: true });
const library = openLibrary(data);
let engineConfig = normalizeSettings(library.engineSettings());
const engines = collectionEngines(() => engineConfig);
const transport = id => ({ fetcher: engines.fetcher(id), timeout: () => engines.timeout(id) });
const sources = new Map([createHetushu(transport('hetushu')), create99csw(transport('99csw'))].map(source => [source.id, source]));
const importer = createImporter(library, sources);
library.recover();
const startImport = () => void importer.kick().catch((error) => console.error('Import worker:', error.message));
startImport();

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' https://www.hetushu.com https://www.99csw.com https://99csw.com https://m.99csw.com; style-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  const origin = req.get('Origin');
  const host = req.get('Host');
  if (origin && ['POST', 'PUT','DELETE'].includes(req.method) && ![`http://${host}`, `https://${host}`].includes(origin)) return res.status(403).json({ error: '请求来源不匹配。' });
  next();
});
app.use(express.json({ limit: '4mb' }));

const fail = (res, status, error) => res.status(status).json({ error });
const integer = (value) => /^\d+$/u.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : -1;
const name = (value, max) => typeof value === 'string' && value.trim().length <= max ? value.trim() : null;
const upload = (limit) => express.raw({ type: 'application/octet-stream', limit });
const pendingExports = new Map();
app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.get('/api/engines', (_req, res) => res.json({ ...engineConfig, runtime: engines.status() }));
app.put('/api/engines', async (req, res) => {
  let next;
  try { next = validateSettings(req.body, [...sources.keys()]); }
  catch (error) { return fail(res, 400, error.message); }
  library.saveEngineSettings(next);
  engineConfig = next;
  await engines.reset();
  res.json({ ...next, runtime: engines.status() });
});
app.post('/api/engines/:engine/test', async (req, res) => {
  const { engine } = req.params;
  if (!['cdp', 'flare'].includes(engine)) return fail(res, 404, '服务不存在。');
  let config;
  try {
    const address = serviceAddress(req.body?.[engine], engine);
    if (!address) throw new Error('请填写服务地址。');
    config = validateSettings({ ...engineConfig, ...req.body, sources: {}, fallbacks: {}, [engine]: address }, []);
  } catch (error) { return fail(res, 400, error.message); }
  const started = Date.now();
  try {
    const info = engine === 'cdp' ? await engines.testCdp(config) : await engines.testFlare(config);
    res.json({ ...info, elapsedMs: Date.now() - started });
  } catch (error) {
    const fallbackMessage = engine === 'cdp'
      ? 'CDP 连接测试失败，请检查服务地址、浏览器状态和超时设置。'
      : '未能读取 FlareSolverr 状态，请检查服务地址及网络。';
    return fail(res, 502, error instanceof EngineError ? error.message : fallbackMessage);
  }
});
app.get('/api/sources', (_req, res) => res.json([...sources.values()].map(({ id, name }) => ({ id, name }))));
app.get('/api/search', async (req, res) => {
  const query = typeof req.query.q === 'string' && req.query.q.trim();
  if (!query || query.length > 100) return fail(res, 400, '请输入 1 至 100 个字符的搜索词。');
  const selected = [...sources.values()].filter(({ id }) => !req.query.source || req.query.source === id);
  if (!selected.length) return fail(res, 404, '数据源不存在。');
  const results = await Promise.all(selected.map(async (adapter) => {
    try {
      const books = await adapter.search(query);
      return { id: adapter.id, name: adapter.name, books: books.map((item) => ({ ...item, bookId: library.find(adapter.id, item.key)?.id })) };
    } catch (error) { return { id: adapter.id, name: adapter.name, error: error.message, books: [] }; }
  }));
  res.json(results);
});
app.get('/api/books', (_req, res) => res.json(library.list()));
app.post('/api/books/upload', upload('25mb'), async (req, res) => {
  let file;
  try { file = decodeURIComponent(req.get('X-File-Name') ?? ''); }
  catch { return fail(res, 400, '文件名无效。'); }
  if (!file || file.length > 260) return fail(res, 400, '文件名无效。');
  const document = await readDocument(req.body, file, library.assets);
  res.status(201).json(library.addLocal(document));
});
app.post('/api/books', async (req, res) => {
  const url = req.body?.url;
  if (typeof url !== 'string' || url.length > 2048) return fail(res, 400, '请输入书籍链接。');
  let selected;
  let ref;
  for (const adapter of sources.values()) {
    try { ref = adapter.reference(url.trim()); selected = adapter; break; } catch {}
  }
  if (!selected) return fail(res, 400, '请输入已支持的书籍目录链接。');
  const existing = library.find(selected.id, ref.key);
  if (existing) return res.json(existing);
  try {
    const catalog = await selected.catalog(ref);
    const book = library.add(selected.id, catalog);
    startImport();
    res.status(201).json(book);
  } catch (error) { return fail(res, 502, error.message); }
});
app.get('/api/books/:book', (req, res) => {
  const book = library.book(integer(req.params.book));
  if (!book) return fail(res, 404, '书籍不存在。');
  res.json({ ...book, chapters: library.chapterRows(book.id) });
});
app.get('/api/books/:book/search', async (req,res) => {
  const id=integer(req.params.book);
  const query=name(req.query.q,160);
  if (!query) return fail(res,400,'请输入 1 至 160 个字符的人名或原文。');
  const after=req.query.after;
  if (after!==undefined && (typeof after!=='string' || !/^[1-9]\d{0,8}:\d{1,9}$/u.test(after))) return fail(res,400,'搜索页码无效。');
  if (!library.book(id)) return fail(res,404,'书籍不存在。');
  const controller=new AbortController();
  res.once('close',()=>controller.abort());
  const page=await library.search(id,query,after,controller.signal);
  if (!res.destroyed) res.json(page);
});
app.put('/api/books/:book', (req, res) => {
  const body = req.body ?? {};
  const title = name(body.title, 160);
  const author = name(body.author, 160);
  const version = integer(body.version);
  if (!title || author === null || version < 1) return fail(res, 400, '请输入有效的书名和作者。');
  const layout = layoutFor(body);
  res.json(library.editBook(integer(req.params.book), version, { title, author, ...layout }));
});
app.put('/api/books/:book/cover', upload('10mb'), async (req, res) => {
  const id = integer(req.params.book);
  const version = integer(req.query.version);
  const book = library.book(id);
  if (!book) return fail(res, 404, '书籍不存在。');
  if (book.status !== 'ready' || book.revision !== version) return fail(res, 409, '书稿状态已经更新，请刷新后重试。');
  if (!Buffer.isBuffer(req.body)) return fail(res, 400, '请选择一张封面图片。');
  let cover;
  try { cover = await storeAsset(library.assets, req.body); }
  catch (error) { return fail(res, 400, error.message); }
  res.json(library.replaceCover(id, version, cover));
});
app.post('/api/books/:book/retry', (req, res) => {
  const book = library.book(integer(req.params.book));
  if (!book) return fail(res, 404, '书籍不存在。');
  if (book.status === 'attention') { library.retry(book.id); startImport(); }
  res.json(library.book(book.id));
});
app.get('/api/books/:book/chapters/:chapter', (req, res) => {
  const chapter = library.chapter(integer(req.params.book), integer(req.params.chapter));
  if (!chapter) return fail(res, 404, '该章节尚未入库。');
  res.json(req.query.reader === '1' ? {...chapter, reader:library.readerState(integer(req.params.book))} : chapter);
});
app.put('/api/books/:book/chapters/:chapter', (req, res) => {
  const { title: value, content, version } = req.body ?? {};
  const title = name(value, 160);
  if (!title || integer(version) < 1) return fail(res, 400, '请输入有效的章名。');
  res.json(library.editChapter(integer(req.params.book), integer(req.params.chapter), integer(version), { title, content: validateProse(content) }));
});
app.get('/api/books/:book/chapters/:chapter/revisions', (req, res) => {
  res.json(library.revisions(integer(req.params.book), integer(req.params.chapter)));
});
app.get('/api/books/:book/chapters/:chapter/revisions/:version', (req, res) => {
  const item = library.revision(integer(req.params.book), integer(req.params.chapter), integer(req.params.version));
  if (!item) return fail(res, 404, '这个历史版本不存在。');
  res.json(item);
});
app.post('/api/books/:book/chapters/:chapter/restore', (req, res) => {
  const { version, restore } = req.body ?? {};
  if (integer(version) < 1 || integer(restore) < 1) return fail(res, 400, '请选择要恢复的版本。');
  res.json(library.restoreChapter(integer(req.params.book), integer(req.params.chapter), integer(version), integer(restore)));
});
app.put('/api/books/:book/chapters/:chapter/position', (req, res) => {
  const { version, position } = req.body ?? {};
  if (integer(version) < 1 || integer(position) < 1) return fail(res, 400, '请选择要移动到的章节位置。');
  res.json(library.moveChapter(integer(req.params.book), integer(req.params.chapter), integer(version), integer(position)));
});
app.put('/api/books/:book/finished', (req,res) => {
  const finished=req.body?.finished;
  if (typeof finished!=='boolean') return fail(res,400,'请选择有效的已读状态。');
  library.setFinished(integer(req.params.book),finished);
  res.sendStatus(204);
});
app.put('/api/books/:book/position', (req, res) => {
  const { chapter, position, anchor = null } = req.body ?? {};
  if (!Number.isFinite(position) || position < 0 || position > 1 || integer(chapter) <= 0) return fail(res, 400, '阅读位置无效。');
  if (anchor !== null && (!Number.isSafeInteger(anchor.paragraph) || anchor.paragraph < 0 || !Number.isFinite(anchor.fraction) || anchor.fraction < 0 || anchor.fraction > 1 || typeof anchor.excerpt !== 'string' || anchor.excerpt.length > 120)) return fail(res,400,'段落位置无效。');
  library.readPosition(integer(req.params.book), integer(chapter), position, anchor && {paragraph:anchor.paragraph,fraction:anchor.fraction,excerpt:anchor.excerpt});
  res.sendStatus(204);
});
app.get('/api/books/:book/bookmarks', (req,res) => res.json(library.bookmarks(integer(req.params.book))));
app.post('/api/books/:book/bookmarks', (req,res) => {
  const { chapter, paragraph, excerpt } = req.body ?? {};
  if (integer(chapter)<1 || !Number.isSafeInteger(paragraph) || paragraph<0 || typeof excerpt !== 'string' || excerpt.length>120) return fail(res,400,'书签无效。');
  res.json(library.addBookmark(integer(req.params.book),integer(chapter),paragraph,excerpt));
});
app.delete('/api/books/:book/bookmarks/:mark', (req,res) => {
  library.removeBookmark(integer(req.params.book),integer(req.params.mark));
  res.sendStatus(204);
});
app.get('/api/books/:book/export.:format', async (req, res) => {
  const book = library.book(integer(req.params.book));
  if (!book) return fail(res, 404, '书籍不存在。');
  if (book.status !== 'ready') return fail(res, 409, '整本书入库后即可导出。');
  const { format } = req.params;
  if (!['epub', 'txt', 'azw3'].includes(format)) return fail(res, 404, '暂不支持此导出格式。');
  let layout;
  try { layout = exportLayout(format, req.query); }
  catch (error) { return fail(res, 400, error.message); }
  const variant = Object.values(layout).join('-');
  const filename = join(exportsDir, `${book.uuid}-v${book.revision}-layout2-${variant}.${format}`);
  if (!existsSync(filename)) {
    if (!pendingExports.has(filename)) {
      const chapters = library.manuscript(book.id);
      const task = (async () => {
        let bytes = format === 'txt' ? createText(book, chapters, layout) : await createEpub(book, chapters, library.assets, layout);
        if (format === 'azw3') bytes = await convertDocument(bytes, 'epub', 'azw3');
        const temporary = `${filename}.${randomUUID()}.tmp`;
        await writeFile(temporary, bytes);
        await rename(temporary, filename);
      })().finally(() => pendingExports.delete(filename));
      pendingExports.set(filename, task);
    }
    await pendingExports.get(filename);
  }
  const asciiSafe = book.title.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_');
  res.download(filename, `${asciiSafe || 'book'}.${format}`);
});
app.get('/assets/:filename', (req, res) => {
  const file = req.params.filename;
  if (basename(file) !== file || !assetName.test(file)) return res.sendStatus(404);
  res.sendFile(join(library.assets, file), { maxAge: '7d', immutable: true });
});
app.use('/api', (_req, res) => fail(res, 404, '接口不存在。'));
app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof ManuscriptError) return fail(res, error.status, error.message);
  const status = error.status === 404 || error.status === 400 || error.status === 413 ? error.status : 500;
  if (status === 500) console.error(error);
  res.status(status).json({ error: status === 500 ? '服务器处理失败。' : (status === 413 ? '文件或正文超过大小上限。' : '请求未完成。') });
});

const port = Number(process.env.PORT ?? 8787);
const server = app.listen(port, '0.0.0.0', () => console.log(`Book library listening on ${port}`));
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close();
    void engines.close().finally(() => {
      library.close();
      process.exit(0);
    });
  });
}
