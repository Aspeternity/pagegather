import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { load } from 'cheerio';
import { createImporter, openLibrary } from '../src/library.mjs';
import { create99csw, parseCatalog, parseChapter, parseSearch, reference } from '../src/sources/99csw.mjs';

const ref = reference('https://m.99csw.com/book/123/index.html?from=menu#dir');
const bookCards = `<ul class="list_box"><li>
  <img src="cover.pic/cover_123.jpg"><h2><a href="/book/123/index.htm">样本书</a></h2>
  <h4>作者：<a href="/author/7/">样本作者</a></h4>
</li></ul>`;
const searchHeading = count => `<div>当前位置: 搜索 ( 共有 ${count} 本有关于样本的图书 )</div>`;
const searchPage = `<div id="right">${searchHeading(1)}${bookCards}</div>`;
const emptySearchPage = `<div id="right">${searchHeading(0)}</div>`;
const catalogPage = `<div id="book_info"><h2>样本书</h2><img src="../cover.pic/cover_123.jpg">
  <h4>分类：样本</h4><h4>作者: <a href="/author/7/">样本作者</a></h4></div>
  <dl id="dir"><dt>第一卷</dt><dd><a href="29.htm">开篇</a></dd>
  <dt>第二卷</dt><dd><a href="/book/123/17.htm">续章</a></dd></dl>`;
const [firstChapter] = parseCatalog(catalogPage, ref).chapters;
const homePage = '<title>九九藏书网</title><form action="/book/search.php" method="get">'
  + '<input name="s"><input name="type"><input name="q"></form>'
  + bookCards + '<footer><p>没有找到相关作品</p></footer>'
  + '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>';
const searchUrl = 'https://www.99csw.com/book/search.php';
const paginatedSearchPage = await readFile(new URL('./fixtures/99csw-paginated-search.html', import.meta.url), 'utf8');

function observedPage(html, url, init) {
  const response = new Response(html, init);
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

test('99csw normalizes book URLs, parses titles and authors, and preserves catalog order', () => {
  assert.equal(ref.url, 'https://www.99csw.com/book/123/index.htm');
  assert.deepEqual(reference('http://99csw.com/book/123/'), ref);
  assert.throws(() => reference('https://www.99csw.com/book/123/29.htm'), /目录链接/u);
  assert.throws(() => reference('https://www.99csw.com.example.org/book/123/'), /目录链接/u);
  assert.throws(() => reference('https://www.99csw.com:1234/book/123/'), /目录链接/u);
  assert.deepEqual(parseSearch(searchPage), [{ ...ref, title: '样本书', author: '样本作者', cover: 'https://www.99csw.com/book/cover.pic/cover_123.jpg' }]);
  assert.deepEqual(parseSearch(emptySearchPage), []);
  assert.throws(() => parseSearch('<title>服务出错</title>'), /异常搜索页面/u);
  const { chapters } = parseCatalog(catalogPage, ref);
  assert.deepEqual(chapters.map(({ key, part, partIndex, position }) => [key, part, partIndex, position]), [
    ['29', '第一卷', 1, 1], ['17', '第二卷', 2, 2],
  ]);
  assert.throws(() => parseCatalog(catalogPage.replace('/123/17', '/456/17'), ref), /无效或重复/u);
  assert.throws(() => parseCatalog(catalogPage.replace('/123/17', '/123/29'), ref), /无效或重复/u);
});

test('99csw separates the reported total from the books on each search result page', async t => {
  const secondPage = load(paginatedSearchPage);
  secondPage('.page .total').text('2/2');
  secondPage('.list_box li').slice(0, 12).remove();
  secondPage('.list_box h2 a').each((index, link) => {
    secondPage(link).attr('href', `/book/${116 + index}/index.htm`);
  });
  const unpaged = load(searchPage);
  unpaged('#right').children().first().replaceWith(searchHeading(2));
  unpaged('.list_box').append('<li><h2><a href="/book/124/index.htm">另一本样本书</a></h2></li>');
  const cases = [
    ['one book without pagination', searchPage, 1, 1],
    ['multiple books without pagination', unpaged.html(), 2, 2],
    ['first page of paginated results', paginatedSearchPage, 18, 15, undefined, '盗墓笔记'],
    ['last page of paginated results', secondPage.html(), 18, 3, 2, '盗墓笔记'],
    ['no matches', emptySearchPage, 0, 0],
  ];
  for (const [name, html, totalCount, pageResultCount, page, query = '样本'] of cases) {
    await t.test(name, async () => {
      assert.equal(parseSearch(html).length, pageResultCount);
      const assessments = [];
      const source = create99csw({ requestGap: 0, fetcher: async (url, { classifyPage }) => {
        assessments.push(classifyPage(html, url));
        return observedPage(html, url);
      } });
      const referer = `${searchUrl}?${new URLSearchParams({ q: query, type: '站内' })}`;
      const next = page ? { url: `${referer}&page=${page}`, referer, number: page } : undefined;
      assert.equal((await source.searchPage(query, next)).books.length, pageResultCount);
      assert.deepEqual(assessments.map(({ totalCount, pageResultCount }) => [totalCount, pageResultCount]), [[totalCount, pageResultCount]]);
    });
  }
});

test('99csw reads the next page from the results paginator and uses the previous page as referrer', async () => {
  const query = '盗墓笔记';
  const start = new URL(searchUrl);
  start.search = new URLSearchParams({ s: '13139900387823019677', type: '站内', q: query });
  const first = load(paginatedSearchPage);
  const next = new URL('search.php?type=all&q=%E7%9B%97%E5%A2%93%E7%AC%94%E8%AE%B0&page=2', start);
  assert.equal(new URL(first('.page a.next').attr('href'), start).href, next.href);
  const last = load(first.html());
  last('.page .total').text('2/2');
  last('.page a').attr('href', start.href).text('上一页');
  last('.list_box li').slice(3).remove();
  last('.list_box h2 a').each((i, node) => { last(node).attr('href', `/book/${116 + i}/index.htm`); });

  const calls = [];
  const source = create99csw({ requestGap: 0, fetcher: async (url, options) => {
    calls.push({ url, referer: options.headers.referer });
    return observedPage(url === start.href ? first.html() : last.html(), url);
  } });
  const pageOne = await source.searchPage(query);
  assert.deepEqual([pageOne.totalCount, pageOne.pageResultCount], [18, 15]);
  assert.equal(pageOne.nextPage.url, next.href);
  assert.equal(source.searchPageIdentity(), source.searchPageIdentity({ url: `${searchUrl}?q=${encodeURIComponent(query)}&type=all&page=1` }));
  assert.equal(source.searchPageIdentity(pageOne.nextPage), source.searchPageIdentity({
    url: `${searchUrl}?page=2&q=${encodeURIComponent(query)}&type=${encodeURIComponent('站内')}`, referer: next.href,
  }));
  assert.equal(calls.length, 1);
  const pageTwo = await source.searchPage(query, pageOne.nextPage);
  assert.deepEqual([pageTwo.totalCount, pageTwo.pageResultCount], [18, 3]);
  assert.deepEqual(pageTwo.books.map(({ key }) => key), ['book/116', 'book/117', 'book/118']);
  assert.equal(pageTwo.nextPage, null);
  assert.deepEqual(calls, [
    { url: start.href, referer: 'https://www.99csw.com/index.php' },
    { url: next.href, referer: start.href },
  ]);
});

test('99csw ignores unsafe or unrelated pagination links and rejects a repeat of the first page', async t => {
  const query = '盗墓笔记';
  const start = new URL(searchUrl);
  start.search = new URLSearchParams({ s: '13139900387823019677', type: '站内', q: query });
  const next = new URL(start);
  next.searchParams.set('page', '2');
  const cases = [
    ['other origin', new URL(next.pathname + next.search, 'https://99csw.com').href],
    ['other path', '/book/123/index.htm'],
    ['different search query', '?q=another&page=2'],
    ['duplicate search query', next.href + `&q=${encodeURIComponent(query)}`],
    ['missing search query', '?type=all&page=2'],
    ['different search type', `?type=author&q=${encodeURIComponent(query)}&page=2`],
    ['same page in a different query order', `?q=${encodeURIComponent(query)}&type=${encodeURIComponent('站内')}&s=13139900387823019677`],
    ['javascript link', 'javascript:location.reload()'],
  ];
  for (const [name, href] of cases) {
    await t.test(name, async () => {
      const fixture = load(paginatedSearchPage);
      fixture('.page a').attr('href', href);
      fixture('#right').append(`<aside><div class="page"><a href="${next.href.replaceAll('&', '&amp;')}">下一页</a></div></aside>`);
      const source = create99csw({ requestGap: 0, fetcher: async url => observedPage(fixture.html(), url) });
      assert.equal((await source.searchPage(query)).nextPage, null);
    });
  }
  const source = create99csw({ requestGap: 0, fetcher: async url => observedPage(paginatedSearchPage, url) });
  await assert.rejects(source.searchPage(query, { url: next.href, referer: start.href, number: 2 }), {
    reason: 'search_page_invalid', stage: 'search_pagination_mismatch',
  });
});

test('99csw validates final search parameters and page identity before accepting results or empty pages', async t => {
  const query = '盗墓笔记';
  const first = new URL(searchUrl);
  first.search = new URLSearchParams({ s: '13139900387823019677', type: '站内', q: query });
  const target = new URL(searchUrl);
  target.search = new URLSearchParams({ type: 'all', q: query, page: '2' });
  const continuation = { url: target.href, referer: first.href, number: 2 };
  const last = load(paginatedSearchPage);
  last('.page .total').text('2/2');
  const empty = `<div id="right"><div>当前位置: 搜索 ( 共有 0 本有关于${query}的图书 )</div></div>`;
  const withParameter = (key, value) => {
    const url = new URL(target);
    if (value === null) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
    return url.href;
  };
  const cases = [
    ['result for a different query', withParameter('q', '别的书'), last.html(), 'search_response_mismatch'],
    ['result for a different search mode', withParameter('type', 'author'), last.html(), 'search_response_mismatch'],
    ['unrelated final origin', target.href.replace('www.99csw.com','99csw.com'), last.html(), 'search_response_mismatch'],
    ['result heading for a different query at the correct URL', target.href, last.html().replace('有关于盗墓笔记', '有关于别的书'), 'search_response_mismatch'],
    ['wrong page despite a matching paginator', withParameter('page', '3'), last.html(), 'search_pagination_mismatch'],
    ['redirect to the first page with zero results', first.href, empty, 'search_pagination_mismatch'],
    ['missing page in the final URL with zero results', withParameter('page', null), empty, 'search_pagination_mismatch'],
    ['wrong paginator on a zero-result response', target.href, empty.replace('</div></div>', '</div><div class="page">1/2</div></div>'), 'search_pagination_mismatch'],
  ];
  for (const [name, url, html, stage] of cases) {
    await t.test(name, async () => {
      const source = create99csw({ requestGap: 0, fetcher: async () => observedPage(html, url) });
      await assert.rejects(source.searchPage(query, continuation), { reason: 'search_page_invalid', stage });
    });
  }
  const emptyLast = create99csw({ requestGap: 0, fetcher: async () => observedPage(empty, target.href) });
  assert.deepEqual(await emptyLast.searchPage(query, continuation), { books: [], totalCount: 0, pageResultCount: 0, nextPage: null });
});

test('99csw restores both paragraph layouts and rejects incomplete position data', () => {
  const shuffled = '<div id="content"><h2>开篇</h2><div>六</div><div>三</div><div>二</div><div>一</div><div>五</div><div>四</div><span id="note_box">笔记</span></div>';
  for (const positions of ['5X%2Y%1Z%0A%9B%10', '5X%2Y%1Z%0A%4B%3']) {
    const meta = `<meta name="client" content="${Buffer.from(positions).toString('base64')}">`;
    const result = parseChapter(meta + shuffled, firstChapter);
    assert.deepEqual(load(result.content)('p').map((_, p) => p.children[0].data).get(), ['一', '二', '三', '四', '五', '六']);
  }
  assert.throws(() => parseChapter('<meta name="client" content="MA==">' + shuffled, firstChapter), /段落顺序不匹配/u);
  assert.throws(() => parseChapter(shuffled + '<div>努力加载中...</div>', firstChapter), /缺少有效的段落顺序/u);
  assert.throws(() => parseChapter(shuffled, { ...firstChapter, title: '另一章' }), /标题与目录不一致/u);
});

test('99csw imports a search result, chapter text and images into the library', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pagegather-99csw-'));
  const library = openLibrary(directory);
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+y/cYAAAAASUVORK5CYII=', 'base64');
  const chapterPage = `<div id="content"><h2>开篇</h2>
    <div>第一段<strong>加粗</strong><acronym>隐藏杂字</acronym><script>bad()</script></div>
    <img data-src="/book/illustration.png" alt="插图" onclick="bad()">
    <p>第二段<img src="https://other.example.org/image.png"></p></div>`;
  const source = create99csw({ requestGap: 0, fetcher: async (value, options) => {
    const url = new URL(value);
    assert.equal(url.origin, 'https://www.99csw.com');
    assert.equal(options.redirect, 'error');
    switch (url.pathname) {
      case '/book/search.php':
        assert.equal(url.searchParams.get('q'), '样本 & 书');
        assert.equal(url.searchParams.get('type'), '站内');
        assert.equal(new Headers(options.headers).get('referer'), 'https://www.99csw.com/index.php');
        return new Response(searchPage.replace('有关于样本', '有关于样本 &amp; 书'));
      case '/book/123/index.htm': return new Response(catalogPage);
      case '/book/123/29.htm': return new Response(chapterPage);
      case '/book/123/17.htm': return new Response('<div id="content"><h2>续章</h2><p>续章内容。</p></div>');
      case '/book/cover.pic/cover_123.jpg':
      case '/book/illustration.png': return new Response(imageBytes);
      default: assert.fail(`Unexpected request: ${value}`);
    }
  } });
  try {
    const [hit] = await source.search('样本 & 书');
    const catalog = await source.catalog(source.reference(hit.url));
    const book = library.add(source.id, catalog);
    await createImporter(library, new Map([[source.id, source]]), { retryDelay: 0 }).kick();
    const saved = library.book(book.id);
    assert.equal(saved.status, 'ready');
    assert.equal(saved.source, '99csw');
    assert.deepEqual(await readFile(join(library.assets, saved.cover)), imageBytes);
    const [first, second] = library.manuscript(book.id);
    const $ = load(first.content);
    assert.deepEqual($('p').map((_, p) => $(p).text()).get(), ['第一段加粗', '', '第二段']);
    assert.equal($('strong').text(), '加粗');
    assert.equal($('img').length, 1);
    assert.equal($('img').attr('src'), `/assets/${saved.cover}`);
    assert.equal($('img').attr('alt'), '插图');
    assert.equal($('img').attr('onclick'), undefined);
    assert.equal(second.content, '<p>续章内容。</p>');
  } finally {
    library.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('99csw reports upstream access errors and pauses further requests on a challenge', async () => {
  let requests = 0;
  const source = create99csw({ requestGap: 0, fetcher: async () => {
    requests++;
    return new Response('<title>Just a moment...</title>', {
      status: 403, headers: { 'cf-mitigated': 'challenge' },
    });
  } });
  await assert.rejects(source.search('样本'), { message: '书源暂不可访问。' });
  await assert.rejects(source.catalog(ref), { message: '书源暂不可访问。' });
  await assert.rejects(source.image('https://other.example.org/image.png'), /不受支持的链接/u);
  assert.equal(requests, 1);
});

test('99csw retries a confirmed same-origin homepage once under the original budget and returns the search results', async () => {
  const calls = [];
  const source = create99csw({ requestGap: 0, fetcher: async (url, options) => {
    calls.push({ url, ...options });
    if (calls.length === 1) return observedPage(homePage, 'https://www.99csw.com/');
    return observedPage('<title>九九藏书网</title><form action="/book/search.php"><input name="q"></form>'
      + searchPage.replace('有关于样本', '有关于样本 &amp; 书'), url);
  } });
  const results = await source.search('样本 & 书');
  assert.deepEqual(results.map(({ title, author }) => [title, author]), [['样本书', '样本作者']]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, calls[1].url);
  assert.equal(new URL(calls[1].url).searchParams.get('q'), '样本 & 书');
  assert.equal(calls[1].headers.referer, 'https://www.99csw.com/');
  assert.equal(calls[0].signal, calls[1].signal);
  assert.equal(calls[0].deadline, calls[1].deadline);
  assert.equal(calls[0].requestId, calls[1].requestId);
  assert.deepEqual(calls.map(call => call.attempt), [1, 2]);
});

test('99csw keeps empty results, HTTP failures, unexpected pages and restricted homepages distinct', async () => {
  const home = 'https://www.99csw.com/';
  const cases = [
    ['empty', emptySearchPage, searchUrl, {}, null, 1],
    ['zero-count-with-recommendations', `<div id="right">${searchHeading(0)}${bookCards}</div>`, searchUrl, {}, null, 1],
    ['declared-matches-with-missing-cards', `<div id="right">${searchHeading(1)}<ul class="list_box"></ul></div>`
      + bookCards, searchUrl, {}, 'search_page_invalid', 1],
    ['footer-only', '<div><footer><p>没有找到相关作品</p></footer></div>', searchUrl, {}, 'search_page_invalid', 1],
    ['error', '<title>服务出错</title>' + searchPage, searchUrl, {}, 'search_page_invalid', 1],
    ['other-route', searchPage, 'https://www.99csw.com/popular/index.php', {}, 'search_page_invalid', 1],
    ['alias-home', homePage, 'https://99csw.com/', {}, 'search_landed_on_home', 1],
    ['restricted-home', homePage, home, { headers: { 'retry-after': '25' } }, 'search_landed_on_home', 1],
    ['challenged-home', homePage, home, { headers: { 'cf-mitigated': 'challenge' } }, 'access_challenge', 1],
    ['http-error', '<title>Access denied</title>', searchUrl, { status: 403 }, 'HTTP 403', 1],
    ['rate-limit', homePage, home, { status: 429 }, 'http_error', 1],
    ['same-home', homePage, home, {}, 'search_landed_on_home', 2],
  ];
  for (const [name, html, url, init, reason, count] of cases) {
    let calls = 0;
    const source = create99csw({ requestGap: 0, fetcher: async requested => {
      calls++;
      return observedPage(html, url === searchUrl ? requested : url, init);
    } });
    if (reason === null) assert.deepEqual(await source.search('样本'), [], name);
    else if (reason === 'HTTP 403') await assert.rejects(source.search('样本'), /HTTP 403/u, name);
    else await assert.rejects(source.search('样本'), { reason }, name);
    assert.equal(calls, count, name);
  }
});

test('99csw rejects unrelated documents served at the search URL', async t => {
  const cases = [
    ['homepage', homePage],
    ['recommendations', `<title>图书推荐</title><div id="right"><h2>推荐书单</h2>${bookCards}</div>`],
    ['unrelated empty message', '<title>帮助</title><main><h1>收藏夹</h1><p>没有找到相关作品</p></main>'],
    ['empty recommendation list', '<title>图书推荐</title><div id="right"><ul class="list_box"></ul></div>'],
  ];
  for (const [name, html] of cases) {
    await t.test(name, async () => {
      let calls = 0;
      const source = create99csw({ requestGap: 0, fetcher: async url => {
        calls++;
        return observedPage(html, url);
      } });
      await assert.rejects(source.search('样本'), { reason: 'search_page_invalid', stage: 'search_heading_missing' });
      assert.equal(calls, 1);
    });
  }
});

test('99csw distinguishes a missing results list from invalid book links', async t => {
  const cases = [
    ['list outside the results area', `<div id="right">${searchHeading(1)}<div class="page">1/2</div></div>${bookCards}`, 'search_list_missing'],
    ['list under a different heading', `<div id="right">${searchHeading(1)}<div class="page">1/2</div><h2>推荐书单</h2>${bookCards}</div>`, 'search_list_missing'],
    ['no parsable book links', `<div id="right">${searchHeading(1)}<div class="page">1/2</div>
      <ul class="list_box"><li><h2><a href="https://unrelated.example/book/123/">站外链接</a></h2></li>
      <li><h2><a href="/book/123/29.htm">章节链接</a></h2></li></ul></div>`, 'search_book_links_invalid'],
  ];
  for (const [name, html, stage] of cases) {
    await t.test(name, async () => {
      const source = create99csw({ requestGap: 0, fetcher: async url => observedPage(html, url) });
      await assert.rejects(source.search('样本'), { reason: 'search_page_invalid', stage });
    });
  }
});

test('99csw logs cached errors and retains a newer deadline through late responses and expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const replies = [];
  const logs = [];
  const source = create99csw({
    requestGap: 0,
    logger: { warn: line => logs.push(line) },
    fetcher: () => new Promise(resolve => replies.push(resolve)),
  });
  const older = source.search('第一笔');
  const newer = source.search('第二笔');
  const expectNewer = assert.rejects(newer, { reason: 'access_challenge', retryAfter: 90 });
  const expectOlder = assert.rejects(older, { reason: 'access_challenge', retryAfter: 15 });
  const challenge = retry => new Response('<title>Just a moment...</title>', {
    status: 403, headers: { 'retry-after': String(retry), 'cf-mitigated': 'challenge' },
  });
  replies[1](challenge(90));
  await expectNewer;
  replies[0](challenge(15));
  await expectOlder;
  t.mock.timers.tick(16_000);
  await assert.rejects(source.search('不可出现在日志中的搜索词'), { reason: 'access_challenge', retryAfter: 90 });
  assert.equal(replies.length, 2);
  assert.match(logs[0], /request_id=[a-f0-9]+ .*cached_error=true external_started=false/u);
  assert.doesNotMatch(logs.join('\n'), /不可出现在日志中的搜索词/u);
  t.mock.timers.tick(74_000);
  const recovered = source.search('恢复');
  replies[2](observedPage(searchPage.replace('有关于样本', '有关于恢复'), `${searchUrl}?${new URLSearchParams({ q: '恢复' })}`));
  assert.equal((await recovered).length, 1);
});

test('99csw skips the homepage retry when the original search budget is spent', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let calls = 0;
  const source = create99csw({ requestGap: 0, timeout: () => 1000, fetcher: async () => {
    calls++;
    t.mock.timers.tick(1000);
    return observedPage(homePage, 'https://www.99csw.com/');
  } });
  await assert.rejects(source.search('样本'), { reason: 'search_landed_on_home' });
  assert.equal(calls, 1);
});
