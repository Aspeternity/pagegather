import express from 'express';
import { existsSync, mkdirSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createHetushu } from './sources/hetushu.mjs';
import { assetName, createImporter, openLibrary } from './library.mjs';
import { createEpub } from './epub.mjs';

const data = resolve(process.env.DATA_DIR ?? 'data');
const exportsDir = join(data, 'exports');
mkdirSync(exportsDir, { recursive: true });
const library = openLibrary(data);
const source = createHetushu();
const sources = new Map([[source.id, source]]);
const importer = createImporter(library, sources);
library.recover();
const startImport = () => void importer.kick().catch((error) => console.error('Import worker:', error.message));
startImport();

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' https://www.hetushu.com; style-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  const origin = req.get('Origin');
  const host = req.get('Host');
  if (origin && ['POST', 'PUT'].includes(req.method) && ![`http://${host}`, `https://${host}`].includes(origin)) return res.status(403).json({ error: '请求来源不匹配。' });
  next();
});
app.use(express.json({ limit: '16kb' }));

const fail = (res, status, error) => res.status(status).json({ error });
const integer = (value) => /^\d+$/u.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : -1;
app.get('/api/health', (_req, res) => res.json({ ok: true }));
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
app.post('/api/books/:book/retry', (req, res) => {
  const book = library.book(integer(req.params.book));
  if (!book) return fail(res, 404, '书籍不存在。');
  if (book.status === 'attention') { library.retry(book.id); startImport(); }
  res.json(library.book(book.id));
});
app.get('/api/books/:book/chapters/:chapter', (req, res) => {
  const chapter = library.chapter(integer(req.params.book), integer(req.params.chapter));
  if (!chapter) return fail(res, 404, '该章节尚未入库。');
  res.json(chapter);
});
app.put('/api/books/:book/position', (req, res) => {
  const { chapter, position } = req.body ?? {};
  if (!Number.isFinite(position) || position < 0 || position > 1 || integer(chapter) <= 0) return fail(res, 400, '阅读位置无效。');
  library.readPosition(integer(req.params.book), integer(chapter), position);
  res.sendStatus(204);
});
app.get('/api/books/:book/export.epub', async (req, res) => {
  const book = library.book(integer(req.params.book));
  if (!book) return fail(res, 404, '书籍不存在。');
  if (book.status !== 'ready') return fail(res, 409, '整本书入库后即可导出。');
  const filename = join(exportsDir, `${book.uuid}-v1.epub`);
  if (!existsSync(filename)) {
    const epub = await createEpub(book, library.manuscript(book.id), library.assets);
    const temporary = `${filename}.${randomUUID()}.tmp`;
    await writeFile(temporary, epub);
    await rename(temporary, filename);
  }
  const asciiSafe = book.title.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_');
  res.download(filename, `${asciiSafe || 'book'}.epub`);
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
  const status = error.status === 404 || error.status === 400 || error.status === 413 ? error.status : 500;
  if (status === 500) console.error(error);
  res.status(status).json({ error: status === 500 ? '服务器处理失败。' : '请求未完成。' });
});

const port = Number(process.env.PORT ?? 8787);
app.listen(port, '0.0.0.0', () => console.log(`Book library listening on ${port}`));
