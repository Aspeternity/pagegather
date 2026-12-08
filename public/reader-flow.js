import {api, chapterLink, escape, icon} from './ui.js';
import {readingBlockSelector as blockSelector} from './reading-passages.js';
const excerpt = el => (el.textContent.trim() || el.querySelector('img')?.alt || '').slice(0,100);
const clamp = n => Math.max(0,Math.min(1,n));

function renderChapter(chapter,total) {
  const node = document.createElement('section');
  node.className = 'reading-chapter';
  node.dataset.chapter = chapter.id;
  node.innerHTML = `<header class="chapter-heading"><div><small>${chapter.part ? escape(chapter.part)+' · ' : ''}第 ${chapter.position} / ${total} 章</small><button class="save-mark" title="收藏当前段落" aria-label="收藏当前段落">${icon('bookmark')}</button></div><h1>${escape(chapter.title)}</h1></header>
    <article class="chapter-text">${chapter.content}</article>`;
  const text = node.querySelector('article');
  const blocks = [...text.querySelectorAll(blockSelector)].filter(el => !el.querySelector(blockSelector));
  return {chapter,node,text,blocks:blocks.length ? blocks : [text]};
}

export function createReadingFlow({page,book,initial,mode,focusLine,current,onChapter}) {
  const chapters = page.querySelector('.reading-chapters');
  const pager = page.querySelector('.chapter-pager');
  const previousLink=document.createElement('nav');
  previousLink.className='stream-previous';
  previousLink.setAttribute('aria-label','前面的章节');
  chapters.before(previousLink);
  const entries = [renderChapter(initial,book.total)];
  const byPosition = new Map(book.chapters.map(row => [row.position,row]));
  const byId = new Map(book.chapters.map(row => [row.id,row]));
  let active = entries[0];
  let continuous, version=0, request, blocked=false;
  chapters.append(active.node);
  active.text.id='chapter-text';

  function setActive(entry) {
    if (entry===active) return;
    active.text.removeAttribute('id');
    active=entry;
    active.text.id='chapter-text';
    onChapter(entry.chapter);
  }

  function selectVisible() {
    if (!continuous) return;
    const y=focusLine();
    const entry=entries.findLast(item=>item.text.getBoundingClientRect().top<=y+1);
    setActive(entry || entries[0]);
  }

  function anchor(entry=active) {
    const blocks=entry.blocks, y=focusLine();
    let lo=0, hi=blocks.length-1;
    while (lo<hi) {
      const mid=Math.floor((lo+hi)/2);
      if (blocks[mid].getBoundingClientRect().bottom<=y) lo=mid+1; else hi=mid;
    }
    const rect=blocks[lo].getBoundingClientRect();
    return {paragraph:lo,fraction:clamp((y-rect.top)/Math.max(1,rect.height)),excerpt:excerpt(blocks[lo])};
  }

  function manualHeight() {return Math.max(0,document.documentElement.scrollHeight-innerHeight);}
  // A saved paragraph near the end must be reachable before its neighbour arrives.
  function scrollToPosition(y) {
    const shortage=Math.ceil(y-manualHeight());
    if (continuous && shortage>0) page.style.paddingBottom=((parseFloat(page.style.paddingBottom)||0)+shortage)+'px';
    scrollTo(0,y);
  }
  function position() {
    if (!continuous) return manualHeight() ? clamp(scrollY/manualHeight()) : 0;
    const rect=active.text.getBoundingClientRect();
    return clamp((focusLine()-rect.top)/Math.max(1,rect.height));
  }

  function locate(mark,ratio=0) {
    const blocks=active.blocks;
    let el=blocks[mark?.paragraph];
    if (mark?.excerpt && (!el || excerpt(el)!==mark.excerpt)) el=blocks.find(item=>excerpt(item)===mark.excerpt) || el;
    if (el) {
      const rect=el.getBoundingClientRect();
      scrollToPosition(scrollY+rect.top+(mark.fraction || 0)*rect.height-focusLine());
      return el;
    } else if (!continuous) scrollTo(0,ratio*manualHeight());
    else if (ratio>0) {
      const rect=active.text.getBoundingClientRect();
      scrollToPosition(scrollY+rect.top+ratio*rect.height-focusLine());
    }
  }

  function manualLink(id,label,symbol) {
    return `<a href="${chapterLink(book,id)}"><small>${label} ${icon(symbol)}</small><strong>${escape(byId.get(id)?.title)}</strong></a>`;
  }
  function renderPrevious() {
    const previous=entries[0].chapter.previous;
    previousLink.hidden=!continuous || !previous;
    previousLink.innerHTML=previousLink.hidden ? '' : `<a href="${chapterLink(book,previous)}">${icon('back')}上一章 · ${escape(byId.get(previous)?.title)}</a>`;
  }
  function renderPager() {
    const tail=entries.at(-1).chapter;
    pager.classList.toggle('book-end',continuous && !byPosition.has(tail.position+1));
    if (!continuous) {
      pager.innerHTML=(tail.previous ? manualLink(tail.previous,'上一章','back') : '<span></span>')+
        (tail.next ? manualLink(tail.next,'下一章','arrow') : '<button data-open="catalog">返回目录</button>');
    } else {
      pager.innerHTML=byPosition.has(tail.position+1) ? '<span role="status"></span>' :
        '<span>已到最后一章</span><button data-open="catalog">返回目录</button>';
    }
  }

  // Removing an earlier chapter changes document coordinates. Pin the same
  // visible element to its viewport coordinate across that layout change.
  function preserveView(change) {
    const oldTop=active.node.getBoundingClientRect().top;
    change();
    const delta=active.node.getBoundingClientRect().top-oldTop;
    if (delta) scrollBy(0,delta);
  }

  function setMode(newMode) {
    const enabled=newMode==='continuous';
    if (continuous===enabled) return;
    version++;
    request=null;
    blocked=false;
    preserveView(()=>{
      for (const entry of entries) if (entry!==active) entry.node.remove();
      entries.splice(0,entries.length,active);
      continuous=enabled;
      page.style.removeProperty('padding-bottom');
      page.classList.toggle('continuous',enabled);
      renderPrevious();
      renderPager();
    });
  }
  setMode(mode);

  function trim() {
    const i=entries.indexOf(active);
    if (i<=1 && i>=entries.length-2) return;
    preserveView(()=>{
      if (entries.indexOf(active)>1) {
        while (entries.indexOf(active)>1) entries.shift().node.remove();
        renderPrevious();
      }
      // Keep enough short chapters to fill the screen and its preload area.
      while (entries.length-entries.indexOf(active)>2 && entries.at(-2).node.getBoundingClientRect().bottom>=innerHeight*1.65) {
        entries.pop().node.remove();
        version++; request=null; blocked=false;
        renderPager();
      }
    });
  }

  async function loadNext(force=false) {
    const tail=entries.at(-1);
    const row=byPosition.get(tail.chapter.position+1);
    if (!continuous || !row || request || (blocked && !force)) return;
    const token=++version;
    request=row.id;
    try {
      if (row.status!=='ready' && !force) throw new Error(row.status==='error' ? '下一章入库失败，请补抓后重试。' : '下一章尚未入库。');
      pager.innerHTML='<span role="status">正在载入下一章…</span>';
      const next=await api('/books/'+book.id+'/chapters/'+row.id);
      if (!current() || version!==token || entries.at(-1)!==tail) return;
      row.status='ready';
      const entry=renderChapter(next,book.total);
      entries.push(entry);
      chapters.append(entry.node);
      blocked=false;
      renderPager();
      const extra=parseFloat(page.style.paddingBottom)||0;
      if (extra && manualHeight()-extra>=scrollY) page.style.removeProperty('padding-bottom');
      // A very short chapter may leave the next boundary in view.
      requestAnimationFrame(()=>{if (current() && version===token) update();});
    } catch (error) {
      if (!current() || version!==token) return;
      blocked=true;
      pager.innerHTML=`<span role="status">${escape(error.message)}</span><button data-retry>重新载入下一章</button>`;
    } finally {
      if (version===token) request=null;
    }
  }

  function update() {
    if (!continuous) return;
    selectVisible();
    trim();
    const tail=entries.at(-1);
    if (tail.node.getBoundingClientRect().bottom<innerHeight*1.65) void loadNext();
  }
  pager.addEventListener('click',event=>{
    if (event.target.closest('[data-retry]')) void loadNext(true);
  });

  return {get chapter(){return active.chapter;},anchor,locate,position,update,setMode,selectVisible,
    progress(){return !continuous && manualHeight()===0 ? 1 : position();},
    bookmarkAt(node) {
      const entry=entries.find(item=>item.node.contains(node)) || active;
      const spot=anchor(entry);
      const readable=block=>excerpt(block) || block.querySelector('img');
      if (!readable(entry.blocks[spot.paragraph])) {
        let index=entry.blocks.findIndex((block,i)=>i>spot.paragraph && readable(block));
        if (index<0) index=entry.blocks.findLastIndex(readable);
        if (index>=0) return {chapter:entry.chapter.id,paragraph:index,excerpt:excerpt(entry.blocks[index])};
      }
      return {chapter:entry.chapter.id,...spot};
    },
    stop(){version++;}
  };
}
