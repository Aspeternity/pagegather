import { api, author, bookLink, chapterLink, cover, empty, escape, icon, label, notice, pending, searchField, sourceNames, stateLabel, upload } from './ui.js';
import { layoutClass, showEditor } from './editor.js';
import { showLibrary } from './shelf.js';
import { showExports } from './exports.js';

const main = document.querySelector('#main');
const search = { query:'', source:'', results:null };
let epoch = 0;
let refreshTimer;
let stopReading;
let searchRequest = 0;

main.addEventListener('error', (event) => { if (event.target.matches?.('.cover img')) event.target.remove(); }, true);

function markSaved(book) {
  for (const source of search.results ?? []) {
    const hit = source.books.find((item) => item.key === book.source_key && source.id === book.source);
    if (hit) hit.bookId = book.id;
  }
}

function showSearch({current}) {
  main.innerHTML = `<header class="page-head"><h1>搜书</h1></header>
    <form id="search-form" class="panel search-panel"><label class="section-label" for="query">按书名或作者搜索</label>
    <div class="input-row">${searchField('query','输入书名或作者',search.query)}
    <select name="source" aria-label="数据源"><option value="">全部书源</option>${[...sourceNames].map(([id,name]) => `<option value="${escape(id)}"${id === search.source ? ' selected' : ''}>${escape(name)}</option>`).join('')}</select>
    <button class="primary" type="submit">搜索${icon('arrow')}</button></div></form>
    <section id="results" class="results" aria-label="搜索结果" aria-live="polite"></section>`;
  const query = main.querySelector('#query');
  query.required = true;
  query.maxLength = 100;
  const results = main.querySelector('#results');
  function render() {
    if (!search.results) {
      results.innerHTML = empty('compass','搜索书源','找到想读的书后，可以直接加入书架。'); return;
    }
    const books = search.results.flatMap((source) => source.books.map((book) => ({...book, sourceName:source.name})));
    const errors = search.results.filter((source) => source.error);
    results.innerHTML = `${errors.map((source) => notice(`${source.name}：${source.error}`, 'warning')).join('')}
      <div class="section-head"><h2>搜索结果 <span class="count">${books.length}</span></h2></div>
      ${books.length ? `<div class="shelf-grid">${books.map((book, index) => `<article class="result-card"><span class="bookplate tone-${index%4}">${cover(book,true)}</span>
        <div class="card-copy"><span class="source-label">${escape(book.sourceName)}</span><h3>${escape(book.title)}</h3><p class="byline">${author(book)}</p>
        ${book.bookId ? `<a class="text-action" href="#book/${book.bookId}">查看藏书${icon('arrow')}</a>` : `<button type="button" class="text-action" data-result="${index}">${icon('plus')}加入书架</button>`}</div></article>`).join('')}</div>`
      : empty('search', errors.length ? '暂时没有可显示的结果' : '没有搜到匹配的书', errors.length ? '请稍后再试。' : '试试更短的书名，或输入作者姓名。')}`;
    results.querySelectorAll('[data-result]').forEach((button) => button.onclick = async () => {
      const book = books[Number(button.dataset.result)];
      button.disabled = true; button.textContent = '正在加入…';
      try {
        const saved = await api('/books', 'POST', {url:book.url});
        markSaved(saved);
        if (current() && button.isConnected) location.hash = bookLink(saved);
      } catch (error) {
        if (button.isConnected) {
          button.closest('article').querySelector('.warning')?.remove();
          button.parentElement.insertAdjacentHTML('beforeend', notice(error.message,'warning'));
          button.disabled = false; button.textContent = '重新加入';
        }
      }
    });
  }
  render();
  main.querySelector('#search-form').onsubmit = async (event) => {
    event.preventDefault();
    const values = new FormData(event.target);
    search.query = values.get('q').trim();
    search.source = values.get('source');
    if (!search.query) return;
    const request = ++searchRequest;
    search.results = null;
    const button = event.target.querySelector('button');
    button.disabled = true;
    results.innerHTML = notice('正在搜索…');
    try {
      const data = await api(`/search?${new URLSearchParams({q:search.query, source:search.source})}`);
      if (request === searchRequest && current()) { search.results = data; render(); }
    } catch (error) { if (current()) results.innerHTML = notice(error.message,'warning'); }
    finally { button.disabled = false; }
  };
}

async function showBook({current, later}, id) {
  let book = await api(`/books/${id}`);
  if (!current()) return;
  document.title = `${book.title} · 拾页`;
  main.innerHTML = `<a class="back" href="#library">${icon('back')}我的书架</a><section id="book-summary" class="book-summary"></section>
    <section class="catalog"><div class="section-head"><h2>章节目录 <span class="count">${book.total}</span></h2>${searchField('chapter-filter','筛选章名或卷名')}</div><div id="catalog"></div></section>`;
  let limit = 100;
  const filter = main.querySelector('#chapter-filter');
  const catalog = main.querySelector('#catalog');
  filter.oninput = () => { limit = 100; renderCatalog(); };
  function renderCatalog() {
    const query = filter.value.trim().toLocaleLowerCase();
    const matches = book.chapters.filter((c) => `${c.title} ${c.part}`.toLocaleLowerCase().includes(query));
    let previousPart = -1;
    const rows = matches.slice(0,limit).map((chapter) => {
      const group = chapter.part && chapter.part_index !== previousPart ? `<li class="part">${escape(chapter.part)}</li>` : '';
      previousPart = chapter.part_index;
      const marked = chapter.id === book.reading_chapter;
      const name = escape(chapter.title);
      if (chapter.status === 'ready') return `${group}<li class="chapter-row"><a href="${chapterLink(book,chapter.id)}">${name}${marked ? `<small>${icon('bookmark')}上次读到</small>` : icon('right')}</a></li>`;
      return `${group}<li class="chapter-row unavailable"><span>${name}</span><small>${escape(chapter.error || '待下载')}</small></li>`;
    }).join('');
    catalog.innerHTML = matches.length ? `<ul class="chapter-list">${rows}</ul>${matches.length > limit ? `<button id="more" class="more">再显示 ${Math.min(100,matches.length-limit)} 章</button>` : ''}` : empty('search','没有匹配的章节','试试其他章名或卷名。');
    catalog.querySelector('#more')?.addEventListener('click', () => { limit += 100; renderCatalog(); });
  }
  function paint() {
    const saved = book.chapters.find((chapter) => chapter.id === book.reading_chapter && chapter.status === 'ready');
    const reading = saved || book.chapters.find((chapter) => chapter.status === 'ready');
    const summary = main.querySelector('#book-summary');
    summary.innerHTML = `<div class="detail-plate tone-${book.id%4}">${cover(book)}</div><div class="detail-copy"><p class="detail-meta">${book.url ? `<a href="${escape(book.url)}" target="_blank" rel="noopener" aria-label="查看来源：${escape(label(book))}">${escape(label(book))}${icon('external')}</a>` : escape(label(book))} <span>·</span> 共 ${book.total} 章</p>
      <h1>${escape(book.title)}</h1><p class="byline">${author(book)}</p>
      ${saved ? `<p class="reading-mark">${icon('bookmark')}上次读到 · ${escape(saved.title)}</p>` : ''}
      ${book.status !== 'ready' ? `<div class="import-progress"><span>${escape(stateLabel(book))} · ${book.completed} / ${book.total} 章${book.failed ? ` · ${book.failed} 章失败` : ''}</span><progress aria-label="导入进度" max="${book.total || 1}" value="${book.completed}"></progress></div>` : ''}
      <div class="actions">${reading ? `<a class="button primary" href="${chapterLink(book,reading.id)}">${icon('book')}${saved ? '继续阅读' : '开始阅读'}</a>` : ''}
      ${book.status === 'ready' ? `<a class="button secondary" href="#edit/${id}">${icon('pen')}编辑书稿</a>` : ''}
      ${book.status === 'attention' ? '<button id="retry">补抓失败章节</button>' : ''}</div></div>`;
    summary.querySelector('#retry')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try { await api(`/books/${id}/retry`, 'POST', {}); await refresh(); }
      catch (error) { summary.insertAdjacentHTML('beforeend',notice(error.message,'warning')); button.disabled = false; }
    });
    renderCatalog();
    if (pending(book)) later(refresh);
  }
  async function refresh() {
    book = await api(`/books/${id}`);
    if (current()) paint();
  }
  paint();
}

async function showReader({current}, id, chapterId) {
  const [book, chapter] = await Promise.all([api(`/books/${id}`),api(`/books/${id}/chapters/${chapterId}`)]);
  if (!current()) return;
  document.title = `${chapter.title} · ${book.title} · 拾页`;
  const savedSize = localStorage.getItem('reader-font');
  const size = ['small','regular','large'].includes(savedSize) ? savedSize : 'regular';
  main.innerHTML = `<div class="reader-bar"><a class="back" href="${bookLink(book)}">${icon('list')}<span>${escape(book.title)} · 目录</span></a><label>字号<select id="reader-font"><option value="small">小</option><option value="regular">标准</option><option value="large">大</option></select></label></div>
    <section class="reader"><header class="reader-heading"><p>${chapter.part ? escape(chapter.part) + ' · ' : ''}第 ${chapter.position} / ${book.total} 章</p><h1>${escape(chapter.title)}</h1></header>
    <article id="chapter-text" class="chapter-text ${size} ${layoutClass(book)}">${chapter.content}</article>
    <nav class="pager" aria-label="章节翻页">${chapter.previous ? `<a class="button" href="${chapterLink(book,chapter.previous)}">${icon('back')}上一章</a>` : '<span></span>'}
    ${chapter.next ? `<a class="button" href="${chapterLink(book,chapter.next)}">下一章${icon('arrow')}</a>` : `<a class="button" href="${bookLink(book)}">返回目录</a>`}</nav></section>`;
  const font = main.querySelector('#reader-font');
  font.value = size;
  font.onchange = () => {
    main.querySelector('#chapter-text').className = `chapter-text ${font.value} ${layoutClass(book)}`;
    localStorage.setItem('reader-font', font.value);
  };
  let offset = book.reading_chapter === chapter.id ? book.reading_position : 0;
  let timer;
  const pageHeight = () => Math.max(0,document.documentElement.scrollHeight-innerHeight);
  const save = () => api(`/books/${id}/position`, 'PUT', {chapter:chapter.id,position:offset}).catch(() => {});
  function onScroll() {
    offset = Math.min(1,Math.max(0,pageHeight() ? scrollY/pageHeight() : 0));
    clearTimeout(timer); timer = setTimeout(save,500);
  }
  requestAnimationFrame(() => {
    if (!current()) return;
    scrollTo(0,offset*pageHeight());
    addEventListener('scroll',onScroll,{passive:true});
    addEventListener('pagehide',save);
    void save();
    stopReading = () => {
      clearTimeout(timer);
      removeEventListener('scroll',onScroll);
      removeEventListener('pagehide',save);
      return save();
    };
  });
}

const drawer = document.querySelector('#mobile-nav');
document.querySelectorAll('[data-icon]').forEach((el) => el.insertAdjacentHTML('afterbegin',icon(el.dataset.icon)));
drawer.append(document.querySelector('.brand').cloneNode(true),document.querySelector('.nav-links').cloneNode(true));
document.querySelector('#open-nav').onclick = () => drawer.showModal();
drawer.onclick = (event) => { if (event.target.closest('button,a') || event.target === drawer) drawer.close(); };
matchMedia('(min-width: 761px)').addEventListener('change', (event) => { if (event.matches && drawer.open) drawer.close(); });
document.querySelector('.skip').onclick = (event) => { event.preventDefault(); main.focus(); };

function handleError(error) { main.innerHTML = notice(error.message,'warning'); }
async function route() {
  const savingPosition = stopReading?.();
  stopReading = undefined;
  clearTimeout(refreshTimer);
  const token = ++epoch;
  const current = () => token === epoch;
  if (savingPosition) {
    await savingPosition;
    if (!current()) return;
  }
  const [view, id, chapter] = (location.hash.slice(1) || 'library').split('/');
  const section = ['exports','search'].includes(view) ? view : 'library';
  const opts = {main, current, markSaved, later(job) {
    if (!current()) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => job().catch((error) => { if (current()) handleError(error); }), 3500);
  }};
  document.querySelectorAll('.nav-links a').forEach((link) => {
    if (link.hash === `#${section}`) link.setAttribute('aria-current','page'); else link.removeAttribute('aria-current');
  });
  document.body.classList.toggle('is-reading',view === 'read');
  document.title = `${({search:'搜书', exports:'导出书籍', edit:'编辑书稿'})[view] || '我的书架'} · 拾页`;
  main.innerHTML = notice('正在加载…');
  scrollTo(0,0);
  try {
    if (view === 'search') showSearch(opts);
    else if (view === 'exports') await showExports(opts,id);
    else if (view === 'book' && /^\d+$/u.test(id)) await showBook(opts,id);
    else if (view === 'read' && /^\d+$/u.test(id) && /^\d+$/u.test(chapter)) await showReader(opts,id,chapter);
    else if (view === 'edit' && /^\d+$/u.test(id) && (chapter === undefined || /^\d+$/u.test(chapter))) await showEditor({main,id,chapterId:chapter,api,upload,current});
    else await showLibrary(opts);
  } catch (error) { if (current()) handleError(error); }
}
try {
  for (const source of await api('/sources')) sourceNames.set(source.id,source.name);
  addEventListener('hashchange',route);
  await route();
} catch (error) { handleError(error); }
