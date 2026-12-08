import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { load } from 'cheerio';
import { createImporter, openLibrary } from '../src/library.mjs';
import { create99csw, parseCatalog, parseChapter, parseSearch, reference } from '../src/sources/99csw.mjs';

const ref = reference('https://m.99csw.com/book/123/index.html?from=menu#dir');
const searchPage = `<ul class="list_box"><li>
  <img src="cover.pic/cover_123.jpg"><h2><a href="/book/123/index.htm">样本书</a></h2>
  <h4>作者：<a href="/author/7/">样本作者</a></h4>
</li></ul>`;
const catalogPage = `<div id="book_info"><h2>样本书</h2><img src="../cover.pic/cover_123.jpg">
  <h4>分类：样本</h4><h4>作者: <a href="/author/7/">样本作者</a></h4></div>
  <dl id="dir"><dt>第一卷</dt><dd><a href="29.htm">开篇</a></dd>
  <dt>第二卷</dt><dd><a href="/book/123/17.htm">续章</a></dd></dl>`;
const [firstChapter] = parseCatalog(catalogPage, ref).chapters;

test('99csw normalizes book URLs, parses titles and authors, and preserves catalog order', () => {
  assert.equal(ref.url, 'https://www.99csw.com/book/123/index.htm');
  assert.deepEqual(reference('http://99csw.com/book/123/'), ref);
  assert.throws(() => reference('https://www.99csw.com/book/123/29.htm'), /目录链接/u);
  assert.throws(() => reference('https://www.99csw.com.example.org/book/123/'), /目录链接/u);
  assert.throws(() => reference('https://www.99csw.com:1234/book/123/'), /目录链接/u);
  assert.deepEqual(parseSearch(searchPage), [{ ...ref, title: '样本书', author: '样本作者', cover: 'https://www.99csw.com/book/cover.pic/cover_123.jpg' }]);
  assert.deepEqual(parseSearch('<p>没有找到符合条件的图书</p>'), []);
  assert.throws(() => parseSearch('<title>服务出错</title>'), /异常搜索页面/u);
  const { chapters } = parseCatalog(catalogPage, ref);
  assert.deepEqual(chapters.map(({ key, part, partIndex, position }) => [key, part, partIndex, position]), [
    ['29', '第一卷', 1, 1], ['17', '第二卷', 2, 2],
  ]);
  assert.throws(() => parseCatalog(catalogPage.replace('/123/17', '/456/17'), ref), /无效或重复/u);
  assert.throws(() => parseCatalog(catalogPage.replace('/123/17', '/123/29'), ref), /无效或重复/u);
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
        return new Response(searchPage);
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
