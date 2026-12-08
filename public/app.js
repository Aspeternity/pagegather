import { showReader } from './reader.js';
import { api, author, chapterLink, cover, empty, escape, icon, label, notice, pending, searchField, sourceNames, stateLabel } from './ui.js';
import { showEditor } from './editor.js';
import { showLibrary } from './shelf.js';
import { showExports } from './exports.js';
import { showEngines } from './engines.js';
import { markSaved, showSearch } from './source-search.js';

const main = document.querySelector('#main');
let epoch = 0;
let refreshTimer;
let stopReading;
let stopSearch;

main.addEventListener('error', (event) => { if (event.target.matches?.('.cover img')) event.target.remove(); }, true);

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

const drawer = document.querySelector('#mobile-nav');
document.querySelectorAll('[data-icon]').forEach((el) => el.insertAdjacentHTML('afterbegin',icon(el.dataset.icon)));
drawer.append(document.querySelector('.brand').cloneNode(true),document.querySelector('.nav-links').cloneNode(true));
document.querySelector('#open-nav').onclick = () => drawer.showModal();
drawer.onclick = (event) => { if (event.target.closest('button,a') || event.target === drawer) drawer.close(); };
matchMedia('(min-width: 761px)').addEventListener('change', (event) => { if (event.matches && drawer.open) drawer.close(); });
document.querySelector('.skip').onclick = (event) => { event.preventDefault(); main.focus(); };

function handleError(error) { main.innerHTML = notice(error.message,'warning'); }
async function route() {
  stopSearch?.();
  stopSearch = undefined;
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
  const section = ['exports','search','engines'].includes(view) ? view : 'library';
  const opts = {main, current, markSaved, later(job) {
    if (!current()) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => job().catch((error) => { if (current()) handleError(error); }), 3500);
  }};
  document.querySelectorAll('.nav-links a').forEach((link) => {
    if (link.hash === `#${section}`) link.setAttribute('aria-current','page'); else link.removeAttribute('aria-current');
  });
  document.body.classList.toggle('is-reading',view === 'read');
  document.title = `${({search:'搜书', engines:'采集引擎', exports:'导出书籍', edit:'编辑书稿'})[view] || '我的书架'} · 拾页`;
  main.innerHTML = notice('正在加载…');
  scrollTo(0,0);
  try {
    if (view === 'search') stopSearch = showSearch(opts);
    else if (view === 'engines') await showEngines(opts);
    else if (view === 'exports') await showExports(opts,id);
    else if (view === 'book' && /^\d+$/u.test(id)) await showBook(opts,id);
    else if (view === 'read' && /^\d+$/u.test(id) && /^\d+$/u.test(chapter)) {
      const cleanup = await showReader(opts,id,chapter);
      if (current()) stopReading = cleanup;
    }
    else if (view === 'edit' && /^\d+$/u.test(id) && (chapter === undefined || /^\d+$/u.test(chapter))) await showEditor({main,id,chapterId:chapter,api,upload,current});
    else await showLibrary(opts);
  } catch (error) { if (current()) handleError(error); }
}
try {
  for (const source of await api('/sources')) sourceNames.set(source.id,source.name);
  addEventListener('hashchange',route);
  await route();
} catch (error) { handleError(error); }
