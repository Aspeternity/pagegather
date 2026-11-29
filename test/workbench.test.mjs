import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { load } from 'cheerio';
import { strFromU8, unzipSync } from 'fflate';
import { createEpub } from '../src/epub.mjs';
import { createImporter, openLibrary } from '../src/library.mjs';
import { createHetushu, parseCatalog, parseChapter, parseSearch, reference } from '../src/sources/hetushu.mjs';

const ref = reference('https://www.hetushu.com/book/123/index.html');
const catalogPage = `<title>样本书免费在线阅读_样本作者_和图书</title><dl id="dir">
  <dt>第一卷</dt><dd><a href="1.html">开篇</a></dd><dd><a href="2.html">次章</a></dd>
  <dt><a href="3.html">后记</a></dt></dl>`;
const catalog = parseCatalog(catalogPage, ref);

test('search and catalog preserve the original source IDs and section order', () => {
  const results = parseSearch('<dl class="list"><dd><h4><a href="/book/123/index.html">样本书</a><span>/ 样本作者 /</span></h4></dd></dl>');
  assert.equal(results[0].author, '样本作者');
  assert.equal(results[0].key, ref.key);
  assert.deepEqual(catalog.chapters.map(({ part, position, title }) => [part, position, title]), [['第一卷',1,'开篇'],['第一卷',2,'次章'],['',3,'后记']]);
  assert.throws(() => reference('https://example.com/book/123/index.html'));
});

test('site search sends the same-origin referrer and distinguishes matches from empty results', async () => {
  const seen = [];
  const source = createHetushu({ requestGap: 0, fetcher: async (value, options) => {
    const url = new URL(value);
    assert.equal(url.pathname, '/search/');
    if (new Headers(options.headers).get('referer') !== 'https://www.hetushu.com/') throw new TypeError('unexpected redirect');
    const query = url.searchParams.get('keyword');
    seen.push(query);
    const row = '<dd><h4><a href="/book/123/index.html">样本书</a><span>/ 样本作者 /</span></h4></dd>';
    const results = query === '样本书' || query === '样本作者' ? row : '<dt>找不到您所查询的资料</dt>';
    return new Response(`<dl id="body" class="list">${results}</dl>`);
  } });
  assert.equal((await source.search('样本书'))[0].key, 'book/123');
  assert.equal((await source.search('样本作者'))[0].author, '样本作者');
  assert.deepEqual(await source.search('没有结果'), []);
  assert.deepEqual(seen, ['样本书', '样本作者', '没有结果']);
});

test('site search reports transport failures with a readable message', async () => {
  const source = createHetushu({ requestGap: 0, fetcher: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(() => source.search('样本书'), /暂时无法访问和图书的搜索服务/u);
});

test('chapter restores site reading order and removes hidden and executable content', () => {
  const html = '<body data-randomtype="substep"><div id="content"><div class="mask"></div><h2>第一卷</h2><h2>开篇</h2><div>乙<kbd>隐藏</kbd></div><div>甲<script>throw 1</script><strong>可见</strong></div></div></body>';
  const token = Buffer.from('1Z%0').toString('base64');
  const result = parseChapter(html, catalog.chapters[0], token);
  assert.equal(result.content, '<p>甲<strong>可见</strong></p>\n<p>乙</p>');
  assert.throws(() => parseChapter(html, catalog.chapters[0], Buffer.from('0Z%0').toString('base64')), /段落位置/);
});

test('SQLite restart resumes pending chapters, retries failures, deduplicates and exports', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-'));
  let library = openLibrary(directory);
  try {
    const saved = library.add('hetushu', catalog);
    assert.equal(library.add('hetushu', catalog).id, saved.id);
    const [first,second,third] = library.chapterRows(saved.id);
    library.status(saved.id, 'importing');
    library.saveChapter(first.id, '<p>本地正文一</p>');
    library.readPosition(saved.id, first.id, 0.4);
    library.close();
    library = openLibrary(directory);
    library.recover();
    assert.equal(library.book(saved.id).reading_position, 0.4);
    assert.equal(library.chapter(saved.id, first.id).content, '<p>本地正文一</p>');
    assert.deepEqual(library.pending(saved.id).map((row) => row.id), [second.id, third.id]);
    const visits = [];
    let reachable = false;
    const source = { async chapter(chapter) {
      visits.push(chapter.id);
      if (!reachable && chapter.id === third.id) throw new Error('sample error');
      return { content:`<p>${chapter.title}正文</p>` };
    } };
    const importer = createImporter(library, new Map([['hetushu', source]]), { workers:1, retryDelay:0 });
    await importer.kick();
    assert.deepEqual(visits, [second.id, third.id, third.id]);
    assert.equal(library.book(saved.id).status, 'attention');
    await assert.rejects(() => createEpub(library.book(saved.id), library.manuscript(saved.id), library.assets), /尚未入库完成/);
    reachable = true;
    library.retry(saved.id);
    await importer.kick();
    assert.equal(library.book(saved.id).completed, 3);
    assert.equal(library.chapter(saved.id, second.id).next, third.id);
    assert.equal(library.book(saved.id).status, 'ready');
    const epub = await createEpub(library.book(saved.id), library.manuscript(saved.id), library.assets);
    const archive = unzipSync(epub);
    assert.equal(strFromU8(archive.mimetype), 'application/epub+zip');
    const nav = strFromU8(archive['OEBPS/nav.xhtml']);
    assert.match(nav, /part-1\.xhtml.*chapter-1\.xhtml.*chapter-2\.xhtml.*chapter-3\.xhtml/u);
    const chapter = load(strFromU8(archive['OEBPS/chapter-1.xhtml']), { xmlMode:true });
    assert.equal(chapter('section > p').text(), '本地正文一');
  } finally {
    library.close();
    await rm(directory, { recursive:true, force:true });
  }
});
