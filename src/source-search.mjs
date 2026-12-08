import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const noPage = { books: [], totalCount: null, pageResultCount: 0, pageId: null, nextPageId: null, nextCursor: null, hasMore: false };
const invalidCursor = '分页链接无效或已失效，请重新搜索。';

function orderedJson(value) {
  if (Array.isArray(value)) return value.map(orderedJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, orderedJson(value[key])]));
  }
  return value;
}

// searchPage(query, continuation, { signal }) returns books, totalCount and nextPage.
// Legacy search(query, { signal }) returns books. An adapter may extract a stable page identity from its JSON continuation.
export function createSourceSearch(sources, findBook) {
  const key = randomBytes(32);
  const identityKey = randomBytes(32);
  const scope = (source, query) => Buffer.from(JSON.stringify([source, query]));

  function pageIdFor(adapter, query, continuation) {
    const identity = adapter.searchPageIdentity?.(continuation) ?? continuation ?? null;
    const payload = JSON.stringify([adapter.id, query, orderedJson(identity)]);
    return createHmac('sha256', identityKey).update(payload).digest('base64url');
  }

  function encode(nextPage, aad) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const payload = Buffer.concat([cipher.update(JSON.stringify(nextPage), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), payload]).toString('base64url');
  }

  function decode(cursor, aad) {
    const buffer = Buffer.from(cursor, 'base64url');
    if (buffer.length <= 28 || buffer.toString('base64url') !== cursor) throw new Error(invalidCursor);
    const cipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12));
    cipher.setAAD(aad);
    cipher.setAuthTag(buffer.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(buffer.subarray(28)), cipher.final()]).toString('utf8'));
  }

  return async (req, res) => {
    const query = typeof req.query.q === 'string' && req.query.q.trim();
    if (!query || query.length > 100) return res.status(400).json({ error: '请输入 1 至 100 个字符的搜索词。' });
    const { source, cursor } = req.query;
    const selected = [...sources.values()].filter(adapter => !source || adapter.id === source);
    if (!selected.length) return res.status(404).json({ error: '数据源不存在。' });

    let continuation;
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || typeof source !== 'string' || !source || !selected[0].searchPage) {
        return res.status(400).json({ error: invalidCursor });
      }
      try { continuation = decode(cursor, scope(source, query)); }
      catch { return res.status(400).json({ error: invalidCursor }); }
    }

    const client = new AbortController();
    const { signal } = client;
    const disconnect = () => { if (!res.writableFinished) client.abort(); };
    res.once('close', disconnect);
    try {
      if (res.destroyed) return;
      const results = await Promise.all(selected.map(async adapter => {
        const item = { id: adapter.id, name: adapter.name };
        try {
          const page = adapter.searchPage
            ? await adapter.searchPage(query, continuation, { signal })
            : { books: await adapter.search(query, { signal }) };
          signal.throwIfAborted();
          const books = page.books.map(book => ({ ...book, bookId: findBook(adapter.id, book.key) }));
          const totalCount = Number.isSafeInteger(page.totalCount) && page.totalCount >= 0 ? page.totalCount : null;
          const pageId = adapter.searchPage ? pageIdFor(adapter, query, continuation) : null;
          const next = page.nextPage != null ? pageIdFor(adapter, query, page.nextPage) : null;
          const hasMore = next != null && next !== pageId;
          const nextCursor = hasMore ? encode(page.nextPage, scope(adapter.id, query)) : null;
          return { ...item, books, totalCount, pageResultCount: books.length, pageId, nextPageId: hasMore ? next : null, nextCursor, hasMore };
        } catch (error) {
          return { ...item, ...noPage, error: error.message };
        }
      }));
      if (!signal.aborted && !res.destroyed) return res.json(results);
    } finally {
      res.removeListener('close', disconnect);
    }
  };
}
