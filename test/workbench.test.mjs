import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { load } from 'cheerio';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { createEpub } from '../src/epub.mjs';
import { readDocument } from '../src/documents.mjs';
import { createText, validateProse } from '../src/manuscript.mjs';
import { createImporter, openLibrary } from '../src/library.mjs';
import { createHetushu, parseCatalog, parseChapter, parseSearch, reference } from '../src/sources/hetushu.mjs';

const ref = reference('https://www.hetushu.com/book/123/index.html');
const catalogPage = `<title>样本书免费在线阅读_样本作者_和图书</title><dl id="dir">
  <dt>第一卷</dt><dd><a href="1.html">开篇</a></dd><dd><a href="2.html">次章</a></dd>
  <dt><a href="3.html">后记</a></dt></dl>`;
const catalog = parseCatalog(catalogPage, ref);

test('paragraph positions and manual bookmarks survive restart independently', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pagegather-reading-'));
  let library = openLibrary(directory);
  try {
    const book = library.add('test',catalog);
    const [chapter] = library.chapterRows(book.id);
    library.saveChapter(chapter.id,'<p>首段</p><p>回到这一段。</p>');
    const spot = {paragraph:1,fraction:0.25,excerpt:'回到这一段。'};
    library.readPosition(book.id,chapter.id,0.7,spot);
    const mark = library.addBookmark(book.id,chapter.id,1,spot.excerpt);
    assert.equal(library.addBookmark(book.id,chapter.id,1,spot.excerpt).id,mark.id);
    library.close();
    library = openLibrary(directory);
    assert.deepEqual(JSON.parse(library.readerState(book.id).reading_anchor),spot);
    assert.equal(library.bookmarks(book.id)[0].excerpt,spot.excerpt);
    library.removeBookmark(book.id+1,mark.id);
    assert.equal(library.bookmarks(book.id).length,1);
    library.readPosition(book.id,chapter.id,0.4);
    assert.equal(library.readerState(book.id).reading_anchor,null);
    library.removeBookmark(book.id,mark.id);
    assert.equal(library.bookmarks(book.id).length,0);
    assert.equal(library.readerState(book.id).reading_position,0.4);
  } finally {
    library.close();
    await rm(directory,{recursive:true,force:true});
  }
});

test('legacy bookmarks get labelled context without moving their saved paragraph', async () => {
  const directory=await mkdtemp(join(tmpdir(),'pagegather-bookmarks-'));
  const library=openLibrary(directory);
  try {
    const book=library.add('test',catalog);
    const [chapter]=library.chapterRows(book.id);
    library.saveChapter(chapter.id,'<div><p><br></p><p>第一段</p></div><p><img alt=""></p><p>尾段</p><p><br></p>');
    for (const paragraph of [0,2,4]) library.addBookmark(book.id,chapter.id,paragraph,'');
    const rows=library.bookmarks(book.id);
    assert.deepEqual(rows.map(row=>[row.paragraph,row.excerpt,row.context_label,row.context_excerpt]),[
      [0,'','下文','第一段'],[2,'','插图',undefined],[4,'','上文','尾段']
    ]);
  } finally {
    library.close();
    await rm(directory,{recursive:true,force:true});
  }
});

test('shelf completion survives reopening a book and preserves its actual reading history', async () => {
  const directory=await mkdtemp(join(tmpdir(),'pagegather-shelf-'));
  let library=openLibrary(directory);
  try {
    const book=library.add('test',catalog);
    const [chapter]=library.chapterRows(book.id);
    assert.equal(book.finished,0);
    library.setFinished(book.id,true);
    library.setFinished(book.id,true);
    assert.equal(library.book(book.id).last_read_at,null);
    library.setFinished(book.id,false);
    assert.equal(library.book(book.id).reading_chapter,null);
    library.saveChapter(chapter.id,'<p>读到这里</p>');
    const spot={paragraph:0,fraction:.4,excerpt:'读到这里'};
    library.readPosition(book.id,chapter.id,.4,spot);
    const started=library.book(book.id);
    library.setFinished(book.id,true);
    library.close();
    library=openLibrary(directory);
    const [finished]=library.list();
    assert.equal(finished.finished,1);
    assert.equal(finished.last_read_at,started.last_read_at);
    assert.equal(finished.reading_anchor,started.reading_anchor);
    assert.equal(finished.revision,started.revision);
    library.readPosition(book.id,chapter.id,.5,spot);
    assert.equal(library.book(book.id).finished,1);
    library.setFinished(book.id,false);
    assert.equal(library.book(book.id).reading_position,.5);
    assert.equal(library.book(book.id).reading_chapter,chapter.id);
    assert.throws(()=>library.setFinished(book.id+1,true),/不存在/);
  } finally {
    library.close();
    await rm(directory,{recursive:true,force:true});
  }
});

test('book search uses visible passages, current revisions and a stable continuation', async () => {
  const directory = await mkdtemp(join(tmpdir(),'pagegather-search-'));
  const library = openLibrary(directory);
  try {
    const book = library.add('test',catalog);
    const [first,second] = library.chapterRows(book.id);
    library.saveChapter(first.id,'<div>前言<p>小<strong>林</strong> &amp; 同伴</p>后记</div>'+'<p>小林</p>'.repeat(29));
    library.saveChapter(second.id,'<p>小林再见。</p>');
    const page = await library.search(book.id,'小林');
    assert.equal(page.results.length,30);
    assert.equal(page.results[0].passage,1);
    assert.equal(page.results[0].after,' & 同伴');
    const last = await library.search(book.id,'小林',page.next);
    assert.deepEqual(last.results.map(hit=>hit.chapter),[second.id]);
    assert.equal(last.next,null);
    assert.equal((await library.search(book.id,'strong')).results.length,0);
    assert.equal((await library.search(book.id+1,'小林')).results.length,0);
    library.status(book.id,'ready');
    library.editChapter(book.id,second.id,1,{title:'修订',content:'<p>新名字</p>'});
    assert.equal((await library.search(book.id,'小林',page.next)).results.length,0);
    assert.equal((await library.search(book.id,'新名字')).results[0].title,'修订');
  } finally {
    library.close();
    await rm(directory,{recursive:true,force:true});
  }
});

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
    const [bookmark] = library.list();
    assert.equal(bookmark.bookmark_title, first.title);
    assert.equal(bookmark.bookmark_position, 1);
    assert.ok(Number.isFinite(Date.parse(bookmark.last_read_at)));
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

test('editing, history restoration and chapter placement advance the export revision', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pagegather-editor-'));
  const library = openLibrary(directory);
  try {
    const info = library.add('hetushu', catalog);
    const [first, second, third] = library.chapterRows(info.id);
    for (const chapter of [first, second, third]) library.saveChapter(chapter.id, `<p>${chapter.title}原稿</p>`);
    library.status(info.id, 'ready');
    const options = { title:'新书名', author:'新作者', indent:0, line_height:1.9, paragraph_gap:1 };
    const editedBook = library.editBook(info.id, info.revision, options);
    assert.equal(editedBook.revision, 2);
    const content = validateProse('<p>第一版 <strong>修改</strong><script>alert(1)</script><img src="https://example.com/a.png"></p>');
    const revised = library.editChapter(info.id, first.id, 1, { title:'新章名', content });
    assert.equal(revised.content, '<p>第一版 <strong>修改</strong></p>');
    assert.equal(revised.version, 2);
    assert.throws(() => library.editChapter(info.id, first.id, 1, { title:'冲突', content }), { status:409 });
    assert.equal(library.revision(info.id, first.id, 1).title, '开篇');
    const restored = library.restoreChapter(info.id, first.id, 2, 1);
    assert.equal(restored.title, '开篇');
    assert.equal(restored.version, 3);
    assert.deepEqual(library.revisions(info.id, first.id).map((row) => row.version), [3, 2, 1]);
    assert.throws(() => library.moveChapter(info.id, first.id, 4, 3), /同一卷/u);
    assert.equal(library.moveChapter(info.id, first.id, 4, 2).revision, 5);
    assert.deepEqual(library.chapterRows(info.id).map((row) => row.id), [second.id, first.id, third.id]);
    const book = library.book(info.id);
    const manuscript = library.manuscript(info.id);
    const archive = unzipSync(await createEpub(book, manuscript, library.assets));
    const css = strFromU8(archive['OEBPS/book.css']);
    assert.doesNotMatch(css, /line-height/u);
    assert.match(css, /text-indent:2em/u);
    assert.match(createText(book, manuscript).toString('utf8'), /新书名\n新作者\n\n第一卷\n\n次章[\s\S]*开篇/u);
  } finally {
    library.close();
    await rm(directory, { recursive:true, force:true });
  }
});

test('local TXT imports are idempotent and can round-trip through EPUB', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pagegather-document-'));
  const library = openLibrary(directory);
  try {
    const document = await readDocument(Buffer.from('欢迎阅读。\n\n第一章 启程\n第一段 & 第二段。\n\n第二章 到达\n最后一段。'), '本地样书.txt', library.assets);
    assert.deepEqual(document.chapters.map((chapter) => chapter.title), ['本地样书', '第一章 启程', '第二章 到达']);
    const book = library.addLocal(document);
    assert.equal(library.addLocal(document).id, book.id);
    assert.equal(book.source, 'local');
    assert.equal(book.status, 'ready');
    assert.equal(book.completed, 3);
    const epub = await createEpub(book, library.manuscript(book.id), library.assets);
    const restored = await readDocument(Buffer.from(epub), '重新导入.epub', library.assets);
    assert.equal(restored.title, '本地样书');
    assert.equal(restored.chapters[1].content, '<p>第一段 &amp; 第二段。</p>');
    await assert.rejects(() => readDocument(Buffer.from(''), 'empty.txt', library.assets), /有内容/u);
    const invalidArchive = Buffer.from(zipSync({ '../outside.txt': Buffer.from('not a publication') }));
    await assert.rejects(() => readDocument(invalidArchive, 'invalid.docx', library.assets), /文件路径无效/u);
  } finally {
    library.close();
    await rm(directory, { recursive:true, force:true });
  }
});

test('export layout applies only to the requested file and preserves soft breaks in TXT', async () => {
  const book = { title:'排版样书', uuid:'layout-test', total:1, line_height:1.9, indent:0 };
  const chapters = [{ title:'首章', position:1, content:'<p>甲<br>乙</p><p>丙</p>' }];
  const cssFor = async (options) => strFromU8(unzipSync(await createEpub(book, chapters, '', options))['OEBPS/book.css']);
  const custom = await cssFor({heading:'left', indent:'0', gap:'0.5em'});
  assert.match(custom, /\.chapter-title\{text-align:left\}/u);
  assert.match(custom, /text-indent:0;margin-top:0;margin-bottom:0\.5em/u);
  const inherited = await cssFor({heading:'auto', indent:'auto', gap:'auto'});
  assert.doesNotMatch(inherited, /\.chapter-title\{|p,\.chapter-body>div|line-height/u);
  const fresh = await cssFor();
  assert.match(fresh, /\.chapter-title\{text-align:center\}/u);
  assert.match(fresh, /text-indent:2em/u);
  assert.doesNotMatch(fresh, /line-height|margin-bottom/u);
  await assert.rejects(() => cssFor({indent:'invalid'}), /排版选项无效/u);
  assert.match(createText(book, chapters, {paragraphs:'blank'}).toString(), /甲\n乙\n\n丙/u);
  assert.match(createText(book, chapters).toString(), /甲\n乙\n丙/u);
});
