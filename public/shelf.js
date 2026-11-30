import { api, author, bookLink, chapterLink, cover, empty, escape, icon, label, notice, pending, searchField, stateLabel, upload } from './ui.js';

const shelf = { query:'', sort:'recent', filter:'all' };
const filters = {all:'全部', unread:'未读', reading:'在读', finished:'已读'};
function readingState(book) {
  if (book.finished) return 'finished';
  return book.reading_chapter ? 'reading' : 'unread';
}
function recentlyRead(a,b) {
  return (b.last_read_at || '').localeCompare(a.last_read_at || '') ||
    Number(Boolean(b.reading_chapter))-Number(Boolean(a.reading_chapter)) || b.id-a.id;
}
const importViews = [
  ['file', '本地文件', 'file'],
  ['url', '目录链接', 'link'],
];

function importDialog() {
  return `<dialog id="import-dialog" aria-labelledby="import-title">
    <div class="dialog-heading"><h2 id="import-title">导入书籍</h2><button type="button" class="icon-button" id="close-import" aria-label="关闭导入">${icon('close')}</button></div>
    <div class="segmented" aria-label="导入方式">${importViews.map(([key, name, symbol], i) => `<button type="button" data-method="${key}" aria-pressed="${i === 0}">${icon(symbol)}${name}</button>`).join('')}</div>
    <form id="file-form" class="dialog-form"><label class="file-zone">${icon('upload')}<strong>选择本地文件</strong><span>TXT、EPUB 或 DOCX，最大 25 MB</span><input name="document" type="file" accept=".txt,.epub,.docx" required></label>
    <button class="primary" type="submit">导入到书架${icon('arrow')}</button></form>
    <form id="url-form" class="dialog-form" hidden><label>书籍目录链接<input name="url" type="url" placeholder="https://…" maxlength="2048" required></label><p class="minor">粘贴已支持书源的书籍目录页地址。</p>
    <button class="primary" type="submit">导入到书架${icon('arrow')}</button></form><div id="import-status" role="status"></div></dialog>`;
}

function bindImport(main, saved) {
  const dialog = main.querySelector('#import-dialog');
  const fileForm = dialog.querySelector('#file-form');
  const urlForm = dialog.querySelector('#url-form');
  const status = dialog.querySelector('#import-status');
  let running = false;
  main.querySelector('#open-import').onclick = () => dialog.showModal();
  dialog.querySelector('#close-import').onclick = () => dialog.close();
  dialog.addEventListener('click', (event) => { if (event.target === dialog) {
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  } });
  const methods = [...dialog.querySelectorAll('[data-method]')];
  methods.forEach((button) => button.onclick = () => {
    const local = button.dataset.method === 'file';
    fileForm.hidden = !local;
    urlForm.hidden = local;
    methods.forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
    status.textContent = '';
  });
  fileForm.elements.document.onchange = (event) => {
    fileForm.querySelector('strong').textContent = event.target.files[0]?.name || '选择本地文件';
  };
  dialog.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (running) return;
    const form = event.target;
    const local = form === fileForm;
    const file = fileForm.elements.document.files[0];
    if (local && (!file || file.size > 25 * 1024 * 1024)) {
      status.innerHTML = notice('请选择 25 MB 以内的文件。', 'warning'); return;
    }
    running = true;
    const controls = [...methods, ...form.elements];
    controls.forEach((el) => el.disabled = true);
    status.textContent = local ? '正在整理文件…' : '正在读取目录…';
    try {
      const book = local ? await upload('/books/upload', file) : await api('/books', 'POST', { url:urlForm.elements.url.value.trim() });
      saved(book);
      if (dialog.isConnected && dialog.open) { dialog.close(); location.hash = bookLink(book); }
    } catch (error) { status.innerHTML = notice(error.message, 'warning'); }
    finally { running = false; controls.forEach((el) => el.disabled = false); }
  });
}

function readingHero(book) {
  if (!book) return '';
  return `<section class="reading-hero"><div class="hero-copy"><p class="hero-label">${icon('bookmark')}上次读到</p>
    <h2>${escape(book.title)}</h2><p class="hero-chapter">${escape(book.bookmark_title)}</p>
    <a class="button light-button" href="${chapterLink(book, book.reading_chapter)}">继续阅读${icon('arrow')}</a></div></section>`;
}

function shelfCard(book,busy) {
  const state=readingState(book);
  const progress=state==='reading' && book.bookmark_position ? ` · 第 ${book.bookmark_position} 章` : '';
  const action=book.finished ? '撤销已读' : '标为已读';
  return `<article class="shelf-card"><span class="bookplate tone-${book.id % 4}">${cover(book)}</span>
    <div class="card-copy"><span class="source-label">${escape(label(book))}</span><h3><a href="${bookLink(book)}">${escape(book.title)}</a></h3><span class="byline">${author(book)}</span>
    ${book.status!=='ready' ? `<small class="minor">${escape(stateLabel(book))} · ${book.completed}/${book.total} 章</small>` : ''}
    <div class="shelf-card-foot"><span class="card-foot">${icon(book.finished?'check':book.reading_chapter?'bookmark':'book')}${filters[state]}${progress}</span>
    <button type="button" class="finish-book" data-finish="${book.id}" aria-label="${action}《${escape(book.title)}》" ${busy?'disabled':''}>${action}</button></div></div></article>`;
}

export async function showLibrary({main, current, later, markSaved}) {
  let books = await api('/books');
  if (!current()) return;
  const saving=new Set();
  let refreshVersion=0;
  main.innerHTML = `<header class="page-head"><h1>我的书架</h1><button id="open-import" class="primary">${icon('plus')}导入书籍</button></header>
    <div id="reading-feature"></div><section class="collection" aria-label="藏书"><div class="section-head"><div class="shelf-filters" role="group" aria-label="按阅读状态筛选">
    ${Object.entries(filters).map(([value,text])=>`<button type="button" data-filter="${value}">${text} <span></span></button>`).join('')}</div>
    <div class="collection-tools">${searchField('shelf-query','筛选书名或作者',shelf.query)}
    <select id="shelf-sort" aria-label="藏书排序"><option value="recent">最近阅读</option><option value="newest">最近入架</option><option value="title">按书名排序</option></select></div></div>
    <div id="shelf-feedback" role="status"></div><div id="shelf-items"></div></section>${importDialog()}`;
  const query = main.querySelector('#shelf-query');
  const sort = main.querySelector('#shelf-sort');
  const buttons = [...main.querySelectorAll('[data-filter]')];
  const items = main.querySelector('#shelf-items');
  const feedback = main.querySelector('#shelf-feedback');
  sort.value = shelf.sort;
  function renderCards() {
    const term = shelf.query.trim().toLocaleLowerCase();
    const matches = books.filter((book) => `${book.title} ${book.author}`.toLocaleLowerCase().includes(term));
    const counts={all:matches.length,unread:0,reading:0,finished:0};
    for (const book of matches) counts[readingState(book)]++;
    for (const button of buttons) {
      const value=button.dataset.filter;
      button.querySelector('span').textContent=counts[value];
      button.setAttribute('aria-pressed',String(shelf.filter===value));
    }
    const visible = matches.filter(book=>shelf.filter==='all' || readingState(book)===shelf.filter);
    if (shelf.sort === 'recent') visible.sort(recentlyRead);
    if (shelf.sort === 'title') visible.sort((a,b) => a.title.localeCompare(b.title, 'zh-CN'));
    main.querySelector('#reading-feature').hidden=Boolean(term) || shelf.filter!=='all';
    items.innerHTML = visible.length ? `<div class="shelf-grid">${visible.map(book=>shelfCard(book,saving.has(book.id))).join('')}</div>`
      : !books.length ? empty('library','书架还是空的','从右上角导入第一本书，或在「搜书」中加入藏书。')
      : term ? empty('search','没有匹配的藏书','试试其他书名、作者或阅读状态。')
      : empty('book',`暂时没有${filters[shelf.filter]}的书`,'可以切换到其他阅读状态。');
  }
  function paint() {
    const marked = books.filter((book) => book.bookmark_position && !book.finished);
    marked.sort(recentlyRead);
    main.querySelector('#reading-feature').innerHTML = readingHero(marked[0]);
    renderCards();
  }
  async function refresh() {
    const version=++refreshVersion;
    const updated = await api('/books');
    if (!current() || version!==refreshVersion) return;
    books = updated;
    paint();
    if (books.some(pending)) later(refresh);
  }
  for (const button of buttons) button.onclick=()=>{
    shelf.filter=button.dataset.filter;
    feedback.textContent='';
    renderCards();
  };
  items.onclick=async event=>{
    const button=event.target.closest('[data-finish]');
    if (!button) return;
    const id=Number(button.dataset.finish);
    const book=books.find(item=>item.id===id);
    if (!book || saving.has(id)) return;
    const finished=!book.finished;
    saving.add(id);
    button.disabled=true;
    try {
      await api('/books/'+id+'/finished','PUT',{finished});
      if (!current()) return;
      refreshVersion++;
      const updated=books.find(item=>item.id===id);
      if (updated) updated.finished=Number(finished);
      saving.delete(id);
      paint();
      feedback.textContent=finished ? `《${book.title}》已标为已读。` : `《${book.title}》已撤销已读标记。`;
      if (document.activeElement===document.body) {
        (items.querySelector(`[data-finish="${id}"]`) || main.querySelector('[data-filter][aria-pressed=true]')).focus({preventScroll:true});
      }
      if (books.some(pending)) later(refresh);
    } catch (error) {
      if (current()) {
        feedback.textContent=error.message;
        const retry=items.querySelector(`[data-finish="${id}"]`);
        if (retry) retry.disabled=false;
      }
    } finally {saving.delete(id);}
  };
  query.oninput = () => { shelf.query = query.value; renderCards(); };
  sort.onchange = () => { shelf.sort = sort.value; renderCards(); };
  bindImport(main, (book) => { markSaved(book); if (current()) void refresh().catch(() => {}); });
  paint();
  if (books.some(pending)) later(refresh);
}
