import {api, bookLink, chapterLink, escape, icon, notice, searchField} from './ui.js';
import {applyPreferences, readerPreferences, settingsPanel} from './reader-settings.js';

let catalogCache;
let bookmarkJump;
const panelNames = {catalog:'章节目录', bookmarks:'我的书签', settings:'阅读排版'};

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
  const rowById = new Map(book.chapters.map(row=>[row.id,row]));
  const navLink = (target,label,symbol) => target ? `<a href="${chapterLink(book,target)}"><small>${label} ${icon(symbol)}</small><strong>${escape(rowById.get(target)?.title)}</strong></a>` : '';
  document.title = `${chapter.title} · ${book.title} · 拾页`;
  main.innerHTML = `<header class="reading-bar"><div class="reading-context"><a href="#library" aria-label="返回书架" title="返回书架">${icon('back')}</a><a href="${bookLink(book)}">${escape(book.title)}</a></div>
    <nav aria-label="阅读工具"><button data-open="catalog">${icon('list')}目录</button><button data-open="bookmarks">${icon('bookmark')}书签</button><button data-open="settings"><b aria-hidden="true">Aa</b>排版</button></nav>
    <progress class="chapter-progress" aria-label="本章进度" value="0" max="100"></progress></header>
    <section class="reading-page"><header class="chapter-heading"><div><small>${chapter.part ? escape(chapter.part)+' · ' : ''}第 ${chapter.position} / ${book.total} 章</small><button class="save-mark" title="收藏当前段落" aria-label="收藏当前段落">${icon('bookmark')}</button></div><h1>${escape(chapter.title)}</h1></header>
    <article class="chapter-text" id="chapter-text">${chapter.content}</article>
    <nav class="chapter-pager" aria-label="章节翻页">${navLink(chapter.previous,'上一章','back') || '<span></span>'}${navLink(chapter.next,'下一章','arrow') || '<button data-open="catalog">返回目录</button>'}</nav></section>
    <div class="reader-feedback" role="status"></div>
    <dialog class="reading-panel" aria-labelledby="panel-title"><header><h2 id="panel-title"></h2><button class="icon-button" aria-label="关闭面板">${icon('close')}</button></header><div class="panel-content"></div></dialog>`;
  applyPreferences(main,book,prefs);
  const text = main.querySelector('#chapter-text');
  const bar = main.querySelector('.reading-bar');
  const progress = bar.querySelector('progress');
  const panel = main.querySelector('dialog');
  const content = panel.querySelector('.panel-content');
  const feedback = main.querySelector('.reader-feedback');
  const mobile = matchMedia('(max-width:760px)');
  const selector = 'p,div,li,pre,blockquote,h2,h3,h4,h5,h6';
  const blocks = [...text.querySelectorAll(selector)].filter(el=>!el.querySelector(selector));
  if (!blocks.length) blocks.push(text);
  const excerpt = el => (el.textContent.trim() || el.querySelector('img')?.alt || '').slice(0,100);
  const height = () => Math.max(0,document.documentElement.scrollHeight-innerHeight);
  const focusLine = () => bar.offsetHeight+12;
  function anchor() {
    const y = focusLine();
    let lo=0, hi=blocks.length-1;
    while (lo<hi) {
      const mid=Math.floor((lo+hi)/2);
      if (blocks[mid].getBoundingClientRect().bottom<=y) lo=mid+1; else hi=mid;
    }
    const rect=blocks[lo].getBoundingClientRect();
    return {paragraph:lo,fraction:Math.min(1,Math.max(0,(y-rect.top)/Math.max(1,rect.height))),excerpt:excerpt(blocks[lo])};
  }
  function locate(mark,ratio=0) {
    let el=blocks[mark?.paragraph];
    if (mark?.excerpt && (!el || excerpt(el)!==mark.excerpt)) el=blocks.find(item=>excerpt(item)===mark.excerpt) || el;
    if (!el) {scrollTo(0,ratio*height());return;}
    const rect=el.getBoundingClientRect();
    scrollBy(0,rect.top+(mark.fraction || 0)*rect.height-focusLine());
  }
  const target=bookmarkJump;
  bookmarkJump=null;
  if (target?.chapter_id===chapter.id) locate(target);
  else if (state.reading_chapter===chapter.id) locate(state.reading_anchor && JSON.parse(state.reading_anchor),state.reading_position);

  let timer, messageTimer, previousY=scrollY, lastPayload, writing=Promise.resolve();
  function save() {
    const position=height()?Math.min(1,Math.max(0,scrollY/height())):0;
    const data={chapter:chapter.id,position,anchor:scrollY>1?anchor():null};
    const key=JSON.stringify(data);
    if (key!==lastPayload) {
      lastPayload=key;
      writing=writing.then(()=>api(url+'/position','PUT',data)).catch(()=>{lastPayload=undefined;});
    }
    return writing;
  }
  function updateProgress() {
    const value=height()?Math.round(100*Math.min(1,Math.max(0,scrollY/height()))):100;
    progress.value=value;
    progress.title='本章进度 '+value+'%';
    bar.querySelector('.reading-context').dataset.progress=value+'%';
  }
  function scroll() {
    updateProgress();
    const delta=scrollY-previousY;
    if (mobile.matches && !panel.open && !getSelection()?.toString() && Math.abs(delta)>5) bar.classList.toggle('tools-hidden',delta>0 && scrollY>90);
    if (Math.abs(delta)>5) previousY=scrollY;
    clearTimeout(timer);timer=setTimeout(save,350);
  }
  function flash(message) {
    feedback.textContent=message;
    clearTimeout(messageTimer);messageTimer=setTimeout(()=>feedback.textContent='',2400);
  }
  function adjust() {
    const spot=scrollY>1?anchor():null;
    applyPreferences(main,book,prefs);
    if (spot) locate(spot);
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
  async function addMark() {
    const spot=anchor();
    await api(url+'/bookmarks','POST',{chapter:chapter.id,paragraph:spot.paragraph,excerpt:spot.excerpt});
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
      drawCatalog(content,book,chapter);
    } else if (name==='settings') settingsPanel(content,prefs,adjust);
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
        if (mark.chapter_id===chapter.id) {locate(mark);void save();}
        else {bookmarkJump=mark;location.hash=chapterLink(book,mark.chapter_id);}
      }
    } catch(error) {el.disabled=false;content.insertAdjacentHTML('beforeend',notice(error.message,'warning'));}
  });
  main.querySelectorAll('[data-open]').forEach(el=>el.onclick=()=>openPanel(el.dataset.open).catch(error=>{content.innerHTML=notice(error.message,'warning');}));
  main.querySelector('.save-mark').onclick=()=>addMark().catch(error=>flash(error.message));
  text.addEventListener('click',onTap);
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
    if(panel.open) panel.close();
    return save();
  };
}
