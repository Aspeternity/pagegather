import {api, bookLink, chapterLink, escape, icon, notice, searchField} from './ui.js';
import {createReadingFlow} from './reader-flow.js';
import {showBookSearch} from './reader-search.js';
import {applyPreferences, readerPreferences, settingsPanel} from './reader-settings.js';

let catalogCache;
let bookmarkJump;
const panelNames = {catalog:'章节目录', search:'搜正文', bookmarks:'我的书签', settings:'阅读设置'};

function drawCatalog(container,book,chapter) {
  container.innerHTML = `${searchField('reader-filter','搜索章名、卷名或序号')}<div class="reader-toc"></div>`;
  const list = container.querySelector('.reader-toc');
  function draw(term = '') {
    const query = term.trim().toLocaleLowerCase();
    const groups = new Map();
    for (const row of book.chapters) {
      if (query && !`${row.title} ${row.part}`.toLocaleLowerCase().includes(query) && Number(query)!==row.position) continue;
      const key = row.part_index;
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push(row);
    }
    list.innerHTML = [...groups.values()].map(rows => {
      const items = rows.map(row => row.status === 'ready'
        ? `<a href="${chapterLink(book,row.id)}" ${row.id===chapter.id?'aria-current="page"':''}>${escape(row.title)}</a>`
        : `<span>${escape(row.title)} · ${row.status==='error'?'待补抓':'待入库'}</span>`).join('');
      return rows[0].part ? `<details ${query || rows[0].part_index===chapter.part_index?'open':''}><summary>${escape(rows[0].part)}</summary>${items}</details>` : items;
    }).join('') || notice('没有匹配的章节。');
    if (!query) list.querySelector('[aria-current]')?.scrollIntoView({block:'center'});
  }
  draw();
  container.querySelector('input').oninput = event => draw(event.target.value);
}

export async function showReader({main,current},id,chapterId) {
  const url = '/books/'+id;
  const chapter = await api(url+'/chapters/'+chapterId+'?reader=1');
  if (!current()) return;
  const state = chapter.reader;
  let book = catalogCache;
  if (book?.id!==Number(id) || book.revision!==state.revision || state.status!=='ready' || book.status!==state.status) {
    book = await api(url);
    if (!current()) return;
    catalogCache = book;
  }
  const prefs = readerPreferences(book);
  document.title = `${chapter.title} · ${book.title} · 拾页`;
  main.innerHTML = `<header class="reading-bar"><div class="reading-context"><a href="#library" aria-label="返回书架" title="返回书架">${icon('back')}</a><a href="${bookLink(book)}">${escape(book.title)}</a></div>
    <nav aria-label="阅读工具"><button data-open="catalog">${icon('list')}目录</button><button data-open="search">${icon('search')}搜正文</button><button data-open="bookmarks">${icon('bookmark')}书签</button><button data-open="settings"><b aria-hidden="true">Aa</b>阅读设置</button></nav>
    <progress class="chapter-progress" aria-label="本章进度" value="0" max="100"></progress></header>
    <section class="reading-page"><div class="reading-chapters"></div><nav class="chapter-pager" aria-label="章节翻页"></nav></section>
    <div class="reader-feedback" role="status"></div>
    <dialog class="reading-panel" aria-labelledby="panel-title"><header><h2 id="panel-title"></h2><button class="icon-button" aria-label="关闭面板">${icon('close')}</button></header><div class="panel-content"></div></dialog>`;
  applyPreferences(main,book,prefs);
  const page = main.querySelector('.reading-page');
  const bar = main.querySelector('.reading-bar');
  const progress = bar.querySelector('progress');
  const panel = main.querySelector('dialog');
  const content = panel.querySelector('.panel-content');
  const feedback = main.querySelector('.reader-feedback');
  const mobile = matchMedia('(max-width:760px)');
  let readingHash=chapterLink(book,chapter.id);
  const flow=createReadingFlow({page,book,initial:chapter,mode:prefs.mode,current,
    focusLine:()=>bar.offsetHeight+12,
    onChapter(active) {
      if (!current() || location.hash!==readingHash) return;
      readingHash=chapterLink(book,active.id);
      history.replaceState(history.state,'',readingHash);
      document.title=active.title+' · '+book.title+' · 拾页';
    }
  });
  const target=bookmarkJump;
  bookmarkJump=null;
  if (target?.chapter_id===chapter.id) flow.locate(target);
  else if (state.reading_chapter===chapter.id) flow.locate(state.reading_anchor && JSON.parse(state.reading_anchor),state.reading_position);

  let timer, messageTimer, previousY=scrollY, lastPayload, writing=Promise.resolve();
  function save() {
    flow.selectVisible();
    const position=flow.position();
    const data={chapter:flow.chapter.id,position,anchor:position>0 ? flow.anchor() : null};
    const key=JSON.stringify(data);
    if (key!==lastPayload) {
      lastPayload=key;
      writing=writing.then(()=>api(url+'/position','PUT',data)).catch(()=>{lastPayload=undefined;});
    }
    return writing;
  }
  function updateProgress() {
    flow.update();
    const value=Math.round(100*flow.progress());
    progress.value=value;
    progress.title='本章进度 '+value+'%';
    bar.querySelector('.reading-context').dataset.progress=value+'%';
  }
  function scroll() {
    const before=scrollY;
    const delta=scrollY-previousY;
    const previousChapter=flow.chapter.id;
    updateProgress();
    if (mobile.matches && !panel.open && !getSelection()?.toString() && Math.abs(delta)>5) bar.classList.toggle('tools-hidden',delta>0 && scrollY>90);
    if (Math.abs(delta)>5 || before!==scrollY) previousY=scrollY;
    clearTimeout(timer);
    if (flow.chapter.id!==previousChapter) void save();
    else timer=setTimeout(save,350);
  }
  function flash(message) {
    feedback.textContent=message;
    clearTimeout(messageTimer);messageTimer=setTimeout(()=>feedback.textContent='',2400);
  }
  function adjust() {
    const spot=flow.position()>0 ? flow.anchor() : null;
    applyPreferences(main,book,prefs);
    flow.setMode(prefs.mode);
    if (spot) flow.locate(spot);
    updateProgress();
  }
  function onTap(event) {
    if (mobile.matches && !getSelection()?.toString() && !event.target.closest('a,button') && event.clientX>innerWidth*.15 && event.clientX<innerWidth*.85) bar.classList.toggle('tools-hidden');
  }
  let marks=[], generation=0;
  async function showMarks() {
    const token=++generation;
    const rows=await api(url+'/bookmarks');
    if (!current() || token!==generation || !panel.open || panel.dataset.panel!=='bookmarks') return;
    marks=rows;
    content.innerHTML=`<button data-add class="primary">${icon('plus')}收藏当前段落</button><div class="reader-marks">${rows.map(row=>`<div><button data-jump="${row.id}"><strong>${escape(row.title)}</strong><span>${escape(row.excerpt || '本章插图')}</span></button><button class="remove-mark" aria-label="移除书签" data-remove="${row.id}">移除</button></div>`).join('') || '<p class="muted">还没有书签。读到想回看的段落时，可以在这里收藏。</p>'}</div>`;
  }
  async function addMark(node) {
    const spot=flow.bookmarkAt(node);
    await api(url+'/bookmarks','POST',{chapter:spot.chapter,paragraph:spot.paragraph,excerpt:spot.excerpt});
    if (current()) flash('已收藏当前段落');
  }
  async function openPanel(name) {
    bar.classList.remove('tools-hidden');
    panel.dataset.panel=name;
    panel.querySelector('h2').textContent=panelNames[name];
    content.onclick=null;
    content.innerHTML='';
    panel.showModal();
    if (name==='catalog') {
      if (book.status!=='ready') {
        content.innerHTML=notice('正在更新目录…');
        const latest=await api(url);
        if (!current() || !panel.open || panel.dataset.panel!==name) return;
        book=latest;
      }
      drawCatalog(content,book,flow.chapter);
    } else if (name==='search') showBookSearch(content,panel,page,book);
    else if (name==='settings') settingsPanel(content,prefs,adjust);
    else {content.innerHTML=notice('正在读取书签…');await showMarks();}
  }
  panel.querySelector('header button').onclick=()=>panel.close();
  panel.addEventListener('click',async event=>{
    const el=event.target.closest('button,a');
    if (event.target===panel) {
      const r=panel.getBoundingClientRect();
      if (event.clientX<r.left || event.clientX>r.right || event.clientY<r.top || event.clientY>r.bottom) panel.close();
    }
    if (!el) return;
    if (el.matches('a[aria-current]')) {event.preventDefault();panel.close();return;}
    try {
      if (el.hasAttribute('data-add')) {el.disabled=true;await addMark();await showMarks();}
      if (el.dataset.remove) {el.disabled=true;await api(url+'/bookmarks/'+el.dataset.remove,'DELETE');await showMarks();}
      if (el.dataset.jump) {
        const mark=marks.find(row=>row.id===Number(el.dataset.jump));
        panel.close();
        if (mark.chapter_id===flow.chapter.id) {flow.locate(mark);void save();}
        else {bookmarkJump=mark;location.hash=chapterLink(book,mark.chapter_id);}
      }
    } catch(error) {el.disabled=false;content.insertAdjacentHTML('beforeend',notice(error.message,'warning'));}
  });
  function readerClick(event) {
    if (event.target.closest('.passage-preview')) return;
    const opener=event.target.closest('[data-open]');
    if (opener) void openPanel(opener.dataset.open).catch(error=>{content.innerHTML=notice(error.message,'warning');});
    else if (event.target.closest('.save-mark')) void addMark(event.target).catch(error=>flash(error.message));
    else if (event.target.closest('.chapter-text')) onTap(event);
  }
  main.addEventListener('click',readerClick);
  function onHide() {if(document.hidden) void save();}
  updateProgress();void save();
  addEventListener('scroll',scroll,{passive:true});
  addEventListener('resize',updateProgress);
  addEventListener('pagehide',save);
  document.addEventListener('visibilitychange',onHide);
  return ()=>{
    clearTimeout(timer);clearTimeout(messageTimer);
    removeEventListener('scroll',scroll);removeEventListener('resize',updateProgress);removeEventListener('pagehide',save);
    document.removeEventListener('visibilitychange',onHide);
    flow.stop();
    main.removeEventListener('click',readerClick);
    if(panel.open) panel.close();
    return save();
  };
}
