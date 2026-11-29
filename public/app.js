const main = document.querySelector('#main');
const sourceNames = new Map();
const search = { query: '', source: '', results: null };
let epoch = 0;
let refreshTimer;
let stopReading;

const escape = (value) => String(value ?? '').replace(/[&<>"']/gu, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const states = { queued: '等待下载', importing: '正在下载', attention: '有章节待补抓', ready: '已入库' };
const label = (book) => sourceNames.get(book.source) ?? book.source;
const bookLink = (book) => `#book/${book.id}`;
const chapterLink = (book, chapter) => `#read/${book.id}/${chapter}`;
const stateLabel = (book) => states[book.status] ?? book.status;
const notice = (text, kind = '') => `<p class="notice ${kind}" role="status">${escape(text)}</p>`;

async function api(path, method = 'GET', body) {
  const response = await fetch(`/api${path}`, { method, ...(body === undefined ? {} : { headers: { 'Content-Type':'application/json' }, body: JSON.stringify(body), keepalive: true }) });
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '请求失败。');
  return data;
}

function cover(book, remote = false) {
  const src = remote ? book.cover : (book.cover && `/assets/${book.cover}`);
  const image = src ? `<img loading="lazy" src="${escape(src)}" alt="">` : '';
  const letter = Array.from(book.title ?? '?')[0];
  return `<span class="cover" aria-hidden="true"><span>${escape(letter)}</span>${image}</span>`;
}

function errorHandler(event) {
  if (event.target.matches?.('.cover img')) event.target.remove();
}
main.addEventListener('error', errorHandler, true);

function showSearch() {
  main.innerHTML = `<section class="heading"><h1>搜书</h1></section>
    <section class="search-panel" aria-label="搜索与导入">
      <form id="search-form" class="input-row">
        <label class="grow"><span>书名或作者</span><input id="query" name="q" value="${escape(search.query)}" placeholder="例如：黑客、青幕山" type="search" maxlength="100" required></label>
        <label><span>数据源</span><select id="source" name="source"><option value="">全部数据源</option>${[...sourceNames].map(([id, name]) => `<option value="${escape(id)}" ${search.source === id ? 'selected' : ''}>${escape(name)}</option>`).join('')}</select></label>
        <button class="primary" type="submit">搜索</button>
      </form>
      <details class="direct"><summary>通过目录链接导入</summary><form id="url-form" class="input-row"><label class="grow"><span>书籍目录链接</span><input name="url" type="url" placeholder="https://www.hetushu.com/book/872/index.html" required></label><button type="submit">加入书架</button></form><div id="url-status" aria-live="polite"></div></details>
    </section><section id="results" class="results" aria-label="搜索结果" aria-live="polite"></section>`;
  const results = document.querySelector('#results');
  function render() {
    if (!search.results) { results.textContent = ''; return; }
    const books = search.results.flatMap((source) => source.books.map((book) => ({ ...book, sourceName:source.name })));
    const errors = search.results.filter((source) => source.error);
    results.innerHTML = `${errors.map((source) => notice(`${source.name}：${source.error}`, 'warning')).join('')}
      <h2>搜索结果 <span class="count">${books.length}</span></h2>
      ${books.length ? `<div class="cards">${books.map((book, index) => `<article class="card">${cover(book, true)}
      <div class="card-info"><span class="badge">${escape(book.sourceName)}</span><h3>${escape(book.title)}</h3><p class="muted">${escape(book.author || '作者未知')}</p>
      ${book.bookId ? `<a class="button" href="#book/${book.bookId}">打开书架</a>` : `<button data-result="${index}">加入书架</button>`}</div></article>`).join('')}</div>` : notice(errors.length ? '当前没有可显示的结果。' : '没有搜到匹配的书。')}`;
    results.querySelectorAll('[data-result]').forEach((button) => button.addEventListener('click', () => {
      const book = books[Number(button.dataset.result)];
      add(book.url, button, results, (saved) => { book.bookId = saved.id; });
    }));
  }
  render();
  document.querySelector('#search-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const requestEpoch = epoch;
    const values = new FormData(event.currentTarget);
    search.query = values.get('q').trim();
    search.source = values.get('source');
    if (!search.query) return;
    const button = event.submitter;
    button.disabled = true;
    results.innerHTML = notice('正在搜索…');
    try {
      search.results = await api(`/search?${new URLSearchParams({ q:search.query, source:search.source })}`);
      if (requestEpoch === epoch) render();
    } catch (error) { if (requestEpoch === epoch) results.innerHTML = notice(error.message, 'warning'); }
    finally { button.disabled = false; }
  });
  document.querySelector('#url-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    add(values.get('url'), event.submitter, document.querySelector('#url-status'));
  });
}

async function add(url, button, status, onSuccess) {
  button.disabled = true;
  const initial = button.textContent;
  button.textContent = '正在读取目录…';
  status.querySelector('.action-error')?.remove();
  try {
    const book = await api('/books', 'POST', { url });
    onSuccess?.(book);
    if (search.results) for (const source of search.results) for (const hit of source.books) if (hit.key === book.source_key && source.id === book.source) hit.bookId = book.id;
    location.hash = bookLink(book);
  } catch (error) {
    status.insertAdjacentHTML('afterbegin', notice(error.message, 'warning action-error'));
  } finally { button.disabled = false; button.textContent = initial; }
}

async function showLibrary(token) {
  const books = await api('/books');
  if (token !== epoch) return;
  main.innerHTML = `<section class="heading heading-row"><h1>我的书架 <span class="count">${books.length}</span></h1><a class="button" href="#search">找书</a></section>
    ${books.length ? `<div class="cards">${books.map((book) => `<article class="card">${cover(book)}<div class="card-info"><span class="badge">${escape(label(book))}</span>
      <h2><a href="${bookLink(book)}">${escape(book.title)}</a></h2><p class="muted">${escape(book.author || '作者未知')}</p>
      <p class="minor">${escape(stateLabel(book))} · ${book.completed} / ${book.total} 章</p></div></article>`).join('')}</div>` : notice('书架还是空的。可以先搜索一本书并加入书架。')}`;
  if (books.some((book) => ['queued','importing'].includes(book.status))) refreshTimer = setTimeout(() => showLibrary(token).catch(handleError), 3500);
}

async function showBook(id, token) {
  let book = await api(`/books/${id}`);
  if (token !== epoch) return;
  main.innerHTML = `<a class="back" href="#library">我的书架</a><section id="book-summary" class="book-summary"></section>
    <section class="chapter-panel"><div class="section-head"><h2>章节目录</h2><label class="chapter-filter"><span>筛选章节</span><input id="chapter-filter" type="search" placeholder="章名或卷名"></label></div>
    <div id="catalog"></div></section>`;
  let limit = 100;
  const filter = document.querySelector('#chapter-filter');
  filter.addEventListener('input', () => { limit = 100; renderCatalog(); });
  function renderCatalog() {
    const query = filter.value.trim().toLocaleLowerCase();
    const matches = book.chapters.filter((chapter) => `${chapter.title} ${chapter.part}`.toLocaleLowerCase().includes(query));
    let previousPart = -1;
    const children = matches.slice(0, limit).map((chapter) => {
      const group = chapter.part && chapter.part_index !== previousPart ? `<li class="part">${escape(chapter.part)}</li>` : '';
      previousPart = chapter.part_index;
      const title = chapter.status === 'ready' ? `<a href="${chapterLink(book, chapter.id)}">${escape(chapter.title)}</a>` : `<span>${escape(chapter.title)}</span>`;
      const state = chapter.status === 'error' ? `<span class="warning-text">${escape(chapter.error || '待重试')}</span>` : (chapter.status === 'pending' ? '<span class="muted">待下载</span>' : '');
      return `${group}<li class="chapter-row">${title}${state}</li>`;
    }).join('');
    const catalog = document.querySelector('#catalog');
    catalog.innerHTML = matches.length ? `<ul class="chapter-list">${children}</ul>${matches.length > limit ? `<button id="more" class="more">再显示 ${Math.min(100, matches.length-limit)} 章</button>` : ''}` : notice('没有匹配的章节。');
    catalog.querySelector('#more')?.addEventListener('click', () => { limit += 100; renderCatalog(); });
  }
  function renderSummary() {
    const summary = document.querySelector('#book-summary');
    const first = book.chapters.find((chapter) => chapter.status === 'ready');
    const reading = book.reading_chapter || first?.id;
    summary.innerHTML = `${cover(book)}<div class="book-info"><span class="badge">${escape(label(book))}</span><h1>${escape(book.title)}</h1>
      <p class="muted">${escape(book.author || '作者未知')}</p><div class="progress-label"><span>${escape(stateLabel(book))}${book.failed ? ` · ${book.failed} 章失败` : ''}</span><span>${book.completed} / ${book.total} 章</span></div>
      <progress max="${book.total || 1}" value="${book.completed}" aria-label="导入进度"></progress>
      <div class="actions">${reading ? `<a class="button primary" href="${chapterLink(book, reading)}">${book.reading_chapter ? '继续阅读' : '开始阅读'}</a>` : ''}
      ${book.status === 'ready' ? `<a class="button" href="/api/books/${id}/export.epub" download>导出 EPUB</a>` : ''}
      ${book.status === 'attention' ? '<button id="retry">补抓失败章节</button>' : ''}<a class="text-link" href="${escape(book.url)}" target="_blank" rel="noopener">查看来源</a></div></div>`;
    summary.querySelector('#retry')?.addEventListener('click', async (event) => {
      event.target.disabled = true;
      try { await api(`/books/${id}/retry`, 'POST', {}); await refresh(); }
      catch (error) { summary.insertAdjacentHTML('beforeend', notice(error.message, 'warning')); event.target.disabled = false; }
    });
  }
  function paint() {
    renderSummary(); renderCatalog();
    if (['queued','importing'].includes(book.status)) refreshTimer = setTimeout(() => refresh().catch(handleError), 3000);
  }
  async function refresh() {
    book = await api(`/books/${id}`);
    if (token === epoch) paint();
  }
  paint();
}

async function showReader(id, chapterId, token) {
  const [book, chapter] = await Promise.all([api(`/books/${id}`), api(`/books/${id}/chapters/${chapterId}`)]);
  if (token !== epoch) return;
  const pager = () => `<nav class="pager" aria-label="章节翻页">${chapter.previous ? `<a class="button" href="${chapterLink(book, chapter.previous)}">上一章</a>` : '<span></span>'}${chapter.next ? `<a class="button" href="${chapterLink(book, chapter.next)}">下一章</a>` : '<span></span>'}</nav>`;
  const savedSize = localStorage.getItem('reader-font');
  const size = ['small','regular','large'].includes(savedSize) ? savedSize : 'regular';
  main.innerHTML = `<section class="reader"><div class="reader-toolbar"><a class="back" href="${bookLink(book)}">${escape(book.title)} · 目录</a><label><span>字号</span><select id="reader-font"><option value="small">小</option><option value="regular">标准</option><option value="large">大</option></select></label></div>
    <div class="reader-heading">${chapter.part ? `<p class="muted">${escape(chapter.part)}</p>` : ''}<h1>${escape(chapter.title)}</h1></div>
    ${pager()}<article id="chapter-text" class="chapter-text ${size}">${chapter.content}</article>${pager()}</section>`;
  const font = document.querySelector('#reader-font');
  const text = document.querySelector('#chapter-text');
  font.value = size;
  font.addEventListener('change', () => { text.className = `chapter-text ${font.value}`; localStorage.setItem('reader-font', font.value); });
  let offset = book.reading_chapter === chapter.id ? book.reading_position : 0;
  let timer;
  function pageHeight() { return Math.max(0, document.documentElement.scrollHeight - innerHeight); }
  function save() { return api(`/books/${id}/position`, 'PUT', { chapter:chapter.id, position:offset }).catch(() => {}); }
  function onScroll() {
    offset = Math.min(1, Math.max(0, pageHeight() ? scrollY / pageHeight() : 0));
    clearTimeout(timer); timer = setTimeout(save, 500);
  }
  requestAnimationFrame(() => {
    if (token !== epoch) return;
    scrollTo(0, offset * pageHeight());
    addEventListener('scroll', onScroll, { passive:true });
    addEventListener('pagehide', save);
    void save();
    stopReading = () => { clearTimeout(timer); removeEventListener('scroll', onScroll); removeEventListener('pagehide', save); void save(); };
  });
}

function handleError(error) { main.innerHTML = notice(error.message, 'warning'); }
async function route() {
  stopReading?.(); stopReading = undefined;
  clearTimeout(refreshTimer);
  const token = ++epoch;
  const [view, id, chapter] = (location.hash.slice(1) || 'search').split('/');
  document.querySelector('#search-link').classList.toggle('active', view === 'search');
  document.querySelector('#library-link').classList.toggle('active', view !== 'search');
  scrollTo(0,0);
  main.innerHTML = notice('正在加载…');
  try {
    if (view === 'library') await showLibrary(token);
    else if (view === 'book' && /^\d+$/u.test(id)) await showBook(id, token);
    else if (view === 'read' && /^\d+$/u.test(id) && /^\d+$/u.test(chapter)) await showReader(id, chapter, token);
    else showSearch();
  } catch (error) { if (token === epoch) handleError(error); }
}

try {
  for (const source of await api('/sources')) sourceNames.set(source.id, source.name);
  addEventListener('hashchange', route);
  await route();
} catch (error) { handleError(error); }
