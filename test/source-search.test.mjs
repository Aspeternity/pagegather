import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { chromium } from 'playwright-core';
import { createSourceSearch } from '../src/source-search.mjs';
import { create99csw } from '../src/sources/99csw.mjs';
import { createHetushu } from '../src/sources/hetushu.mjs';

const ui = fileURLToPath(new URL('../public', import.meta.url));
const book = (key, title) => ({ key, title, author: '样本作者', url: `https://example.test/${key}` });

async function serve(t, adapters, findBook = () => undefined) {
  const app = express();
  app.get('/api/sources', (_req, res) => res.json(adapters.map(({ id, name }) => ({ id, name }))));
  app.get('/api/search', createSourceSearch(new Map(adapters.map(adapter => [adapter.id, adapter])), findBook));
  app.use(express.static(ui));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('search API issues source-bound per-page cursors and preserves legacy sources', async t => {
  const token = { url: 'https://example.test/opaque-upstream-page?offset=15' };
  const calls = [];
  let retry = false;
  const adapter = {
    id: 'first', name: '分页书源',
    async searchPage(query, checkpoint) {
      calls.push([query, checkpoint]);
      if (checkpoint) {
        if (!retry) { retry = true; throw new Error('书源暂时无法翻页。'); }
        return { books: [book('book/18', '末页样本')], totalCount: 18, nextPage: checkpoint };
      }
      return { books: [book('book/1', '首页样本')], totalCount: 18, nextPage: token };
    },
  };
  const second = { id: 'second', name: '另一书源', async searchPage() { return { books: [], totalCount: 0 }; } };
  const legacy = { id: 'legacy', name: '单页书源', async search() { return [book('book/1', '单页样本')]; } };
  const base = await serve(t, [adapter, second, legacy], (id, key) => id === 'first' && key === 'book/1' ? 42 : undefined);
  const get = async params => {
    const response = await fetch(`${base}/api/search?${new URLSearchParams(params)}`);
    return [response.status, await response.json()];
  };
  const [status, [first, other, single]] = await get({ q: '样本' });
  assert.equal(status, 200);
  assert.deepEqual([first.totalCount, first.pageResultCount, first.hasMore, first.books[0].bookId], [18, 1, true, 42]);
  assert.doesNotMatch(Buffer.from(first.nextCursor, 'base64url').toString(), /opaque-upstream-page/u);
  assert.deepEqual([other.totalCount, other.pageResultCount, other.hasMore], [0, 0, false]);
  assert.deepEqual([single.totalCount, single.pageResultCount, single.nextCursor, single.hasMore], [null, 1, null, false]);

  const next = { q: '样本', source: 'first', cursor: first.nextCursor };
  const altered = (first.nextCursor[0] === 'A' ? 'B' : 'A') + first.nextCursor.slice(1);
  for (const params of [{ ...next, q: '其他搜索' }, { ...next, source: 'second' }, { ...next, source: 'legacy' },
    { ...next, source: '' }, { ...next, cursor: altered }, { ...next, cursor: token.url }]) {
    assert.equal((await get(params))[0], 400);
  }
  assert.equal(calls.length, 1);
  const [failedStatus, [failed]] = await get(next);
  assert.equal(failedStatus, 200);
  assert.equal(failed.error, '书源暂时无法翻页。');
  const [lastStatus, [last]] = await get(next);
  assert.equal(lastStatus, 200);
  assert.deepEqual([last.id, last.books[0].key, last.totalCount, last.pageResultCount, last.nextCursor, last.hasMore],
    ['first', 'book/18', 18, 1, null, false]);
  assert.deepEqual(calls, [['样本', undefined], ['样本', token], ['样本', token]]);
});

test('disconnecting the search HTTP client cancels both real adapters without canceling catalog reads', async t => {
  for (const createSource of [create99csw, createHetushu]) {
    const started = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    const catalogStarted = Promise.withResolvers();
    const finishCatalog = Promise.withResolvers();
    const adapter = createSource({ requestGap: 0, fetcher: async (value, { signal }) => {
      const url = new URL(value);
      if (url.pathname.startsWith('/book/123/')) {
        catalogStarted.resolve(signal);
        await finishCatalog.promise;
        signal.throwIfAborted();
        const chapter = url.hostname === 'www.99csw.com' ? '1.htm' : '1.html';
        return new Response(`<title>样本书免费在线阅读_样本作者_和图书</title><div id="book_info"><h2>样本书</h2></div>
          <dl id="dir"><dd><a href="${chapter}">第一章</a></dd></dl>`);
      }
      started.resolve();
      try {
        await once(signal, 'abort', { signal: AbortSignal.timeout(1000) });
        stopped.resolve(signal.reason?.name);
        signal.throwIfAborted();
      } catch (error) {
        stopped.resolve('transport was not canceled');
        throw error;
      }
    } });
    await t.test(adapter.id, async t => {
      t.after(() => finishCatalog.resolve());
      const base = await serve(t, [adapter]);
      const client = new AbortController();
      const request = fetch(`${base}/api/search?${new URLSearchParams({ q: '样本', source: adapter.id })}`, { signal: client.signal });
      const canceled = assert.rejects(request, { name: 'AbortError' });
      await started.promise;
      const host = adapter.id === '99csw' ? 'www.99csw.com' : 'www.hetushu.com';
      const catalog = adapter.catalog(adapter.reference(`https://${host}/book/123/`));
      const catalogSignal = await catalogStarted.promise;
      client.abort();
      await canceled;
      assert.equal(await stopped.promise, 'AbortError');
      assert.equal(catalogSignal.aborted, false);
      finishCatalog.resolve();
      assert.equal((await catalog).chapters[0].title, '第一章');
    });
  }
});

test('resealed search cursors retain the same page identity across a three-page cycle', async t => {
  const source = {
    id: 'loop', name: '循环样本',
    async searchPage(_query, page) {
      if (!page) return { books: [], nextPage: { offset: 2, mode: 'search' } };
      if (page.offset === 2) return { books: [], nextPage: { offset: 3, mode: 'search' } };
      return { books: [], nextPage: { mode: 'search', offset: 2 } };
    },
  };
  const base = await serve(t, [source]);
  const get = async cursor => {
    const params = new URLSearchParams({ q: '样本', source: source.id });
    if (cursor) params.set('cursor', cursor);
    const response = await fetch(`${base}/api/search?${params}`);
    assert.equal(response.status, 200);
    return (await response.json())[0];
  };
  const first = await get();
  const second = await get(first.nextCursor);
  const third = await get(second.nextCursor);
  assert.notEqual(first.nextCursor, third.nextCursor);
  assert.equal(new Set([first.pageId, second.pageId, third.pageId]).size, 3);
  assert.equal(first.nextPageId, second.pageId);
  assert.equal(third.nextPageId, second.pageId);
});

test('search UI loads each source independently, appends distinct books and drops stale requests', {
  skip: !process.env.TEST_CHROMIUM, timeout: 45_000,
}, async t => {
  const baseQuery = '盗墓笔记';
  const numbered = (from, count) => Array.from({ length: count }, (_, i) => book(`book/${from + i}`, `测试书目 ${String(from + i).padStart(2, '0')}`));
  const otherStarted = Promise.withResolvers();
  const otherFinish = Promise.withResolvers();
  const oldStarted = Promise.withResolvers();
  const oldFinish = Promise.withResolvers();
  const sourceChangeStarted = Promise.withResolvers();
  const sourceChangeFinish = Promise.withResolvers();
  let failures = 0;
  const adapters = [
    { id: '99csw', name: '九九藏书网', async searchPage(query, next) {
      if (!next && query === baseQuery) return { books: numbered(1, 15), totalCount: 18, nextPage: 'two' };
      if (!next && query === '旧关键词') return { books: [book('book/39', '旧关键词首页')], totalCount: 2, nextPage: 'two' };
      if (!next && query === '书源切换') return { books: [book('book/49', '切换前首页')], totalCount: 2, nextPage: 'two' };
      if (!next) return { books: [book('book/43', '新关键词结果')], totalCount: 1 };
      if (query === '旧关键词') {
        oldStarted.resolve(); await oldFinish.promise;
        return { books: [book('book/40', '已过期的翻页结果')], totalCount: 2 };
      }
      if (query === '书源切换') {
        sourceChangeStarted.resolve(); await sourceChangeFinish.promise;
        return { books: [book('book/50', '切换前的迟到结果')], totalCount: 2 };
      }
      if (!failures++) throw new Error('下一页暂时无法访问。');
      return { books: [book('book/15', '重复项'), ...numbered(16, 3)], totalCount: 18 };
    } },
    { id: 'sample', name: '分页测试书源', searchPageIdentity: next => next ?? 'first', async searchPage(query, next) {
      if (query !== baseQuery) return { books: [], totalCount: 0 };
      if (!next) return { books: [book('book/1', '独立书源首条')], totalCount: 3, nextPage: 'second' };
      if (next === 'second') {
        otherStarted.resolve(); await otherFinish.promise;
        return { books: [book('book/2', '独立书源第二条')], totalCount: 3, nextPage: 'third' };
      }
      return { books: [book('book/3', '独立书源第三条')], totalCount: 3, nextPage: 'first' };
    } },
    { id: 'hetushu', name: '和图书', async search(query) { return [book('book/1', `和图书 · ${query}`)]; } },
  ];
  t.after(() => { otherFinish.resolve(); oldFinish.resolve(); sourceChangeFinish.resolve(); });
  const base = await serve(t, adapters);
  const browser = await chromium.launch({ executablePath: process.env.TEST_CHROMIUM, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 950 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(base + '/#search');
  const search = async (value, source) => {
    await page.getByRole('searchbox').fill(value);
    if (source !== undefined) await page.getByRole('combobox', { name: '数据源' }).selectOption(source);
    await page.getByRole('button', { name: '搜索', exact: true }).click();
  };
  const first = page.locator('[data-search-source]').filter({ has: page.getByRole('heading', { name: '九九藏书网', exact: true }) });
  const other = page.locator('[data-search-source]').filter({ has: page.getByRole('heading', { name: '分页测试书源', exact: true }) });
  const more = first.getByRole('button', { name: '加载更多九九藏书网' });
  const screenshot = async name => {
    if (!process.env.TEST_SEARCH_SCREENSHOTS) return;
    await mkdir(process.env.TEST_SEARCH_SCREENSHOTS, { recursive: true });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(process.env.TEST_SEARCH_SCREENSHOTS, name), fullPage: true });
  };
  await search(baseQuery);
  await first.getByText('已加载 15 / 18 本').waitFor();
  assert.equal(await page.getByRole('button', { name: '加载更多和图书' }).count(), 0);
  await screenshot('search-pagination-first-page.png');
  await other.getByRole('button', { name: '加载更多分页测试书源' }).click();
  await otherStarted.promise;
  await more.click();
  await first.getByText('下一页暂时无法访问。').waitFor();
  assert.equal(await first.locator('.result-card').count(), 15);
  await first.getByRole('button', { name: '重试加载九九藏书网' }).click();
  await first.getByText('已加载 18 / 18 本').waitFor();
  assert.deepEqual(await first.locator('.result-card h3').allTextContents(), numbered(1, 18).map(({ title }) => title));
  assert.equal(await more.count(), 0);
  assert.equal(await other.locator('.result-card').count(), 1);
  otherFinish.resolve();
  await other.getByText('已加载 2 / 3 本').waitFor();
  await other.getByRole('button', { name: '加载更多分页测试书源' }).click();
  await other.getByText('已加载 3 / 3 本').waitFor();
  assert.deepEqual(await other.locator('.result-card h3').allTextContents(), ['独立书源首条', '独立书源第二条', '独立书源第三条']);
  assert.equal(await other.getByRole('button', { name: '加载更多分页测试书源' }).count(), 0);
  await screenshot('search-pagination-all-results.png');

  await search('旧关键词');
  await first.getByRole('heading', { name: '旧关键词首页' }).waitFor();
  await more.click();
  await oldStarted.promise;
  const keywordAbort = page.waitForEvent('requestfailed', request => {
    const url = new URL(request.url());
    return url.searchParams.get('q') === '旧关键词' && url.searchParams.has('cursor');
  });
  await search('新关键词');
  await keywordAbort;
  await first.getByRole('heading', { name: '新关键词结果' }).waitFor();
  oldFinish.resolve();
  assert.equal(await page.getByText('已过期的翻页结果').count(), 0);

  await search('书源切换');
  await first.getByRole('heading', { name: '切换前首页' }).waitFor();
  await more.click();
  await sourceChangeStarted.promise;
  const sourceAbort = page.waitForEvent('requestfailed', request => {
    const url = new URL(request.url());
    return url.searchParams.get('q') === '书源切换' && url.searchParams.has('cursor');
  });
  await search('书源切换', 'hetushu');
  await sourceAbort;
  await page.getByRole('heading', { name: '和图书 · 书源切换' }).waitFor();
  sourceChangeFinish.resolve();
  assert.equal(await first.count(), 0);
  assert.equal(await page.getByText('切换前的迟到结果').count(), 0);
  assert.deepEqual(pageErrors, []);
});
