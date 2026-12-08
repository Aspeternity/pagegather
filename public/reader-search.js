import {api, escape, icon, searchField} from './ui.js';
import {readingPassages} from './reading-passages.js';

function highlight(passage,query) {
  const start=passage.text.indexOf(query);
  if (start<0) return;
  let offset=0, first;
  for (const node of passage.nodes) {
    const end=offset+node.length;
    if (end>start && offset<start+query.length) {
      const range=document.createRange();
      range.setStart(node,Math.max(0,start-offset));
      range.setEnd(node,Math.min(node.length,start+query.length-offset));
      const mark=document.createElement('mark');
      range.surroundContents(mark);
      first ??= mark;
    }
    offset=end;
    if (offset>=start+query.length) break;
  }
  return first;
}

function preview(page,searchPanel,book,chapter,hit) {
  const dialog=document.createElement('dialog');
  dialog.className='passage-preview';
  dialog.setAttribute('aria-labelledby','passage-title');
  dialog.innerHTML=`<header class="passage-tools"><button data-return autofocus>${icon('back')}回到刚才读的位置</button><button data-results>${icon('search')}搜索结果</button></header>
    <div class="passage-scroll"><div class="reading-page"><header class="chapter-heading"><small>${escape(book.title)} · 第 ${chapter.position} 章</small><h1 id="passage-title">${escape(chapter.title)}</h1></header>
    <article class="chapter-text">${chapter.content}</article></div></div>`;
  const passage=readingPassages(dialog.querySelector('article'))[hit.passage];
  const mark=passage && highlight(passage,hit.match);
  if (!mark || chapter.version!==hit.version) throw new Error('这段正文已经更新，请重新搜索。');
  page.append(dialog);
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.querySelector('[data-results]').onclick=()=>dialog.close();
  dialog.querySelector('[data-return]').onclick=()=>{
    dialog.close();
    searchPanel.close();
  };
  dialog.showModal();
  const scroll=dialog.querySelector('.passage-scroll');
  scroll.scrollTop+=mark.getBoundingClientRect().top-scroll.getBoundingClientRect().top-Math.min(100,scroll.clientHeight*.18);
}

export function showBookSearch(content,panel,page,book) {
  content.innerHTML=`<form class="passage-form">${searchField('passage-query','输入人名或原文')}<button class="primary" type="submit">搜索</button></form>
    <p class="passage-status" role="status"></p><div class="passage-results"></div><div class="passage-more"></div>`;
  const input=content.querySelector('input');
  input.maxLength=160;
  input.required=true;
  input.focus({preventScroll:true});
  const status=content.querySelector('[role=status]');
  const list=content.querySelector('.passage-results');
  const more=content.querySelector('.passage-more');
  let hits=[], query='', cursor=null, controller;

  function startRequest() {
    controller?.abort();
    controller=new AbortController();
    return controller.signal;
  }
  panel.addEventListener('close',()=>controller?.abort(),{once:true});
  function showResultCount() {
    status.textContent=hits.length ? (cursor?'已显示 ':'共 ')+hits.length+' 个匹配段落' : '已入库的正文中没有找到匹配段落。';
  }
  function moreButton() {
    more.innerHTML=cursor ? '<button type="button">更多结果</button>' : '';
  }
  async function search(append) {
    const signal=startRequest();
    if (!append) {
      query=input.value.trim();
      cursor=null;
      hits=[];
      list.replaceChildren();
      list.scrollTop=0;
    }
    more.replaceChildren();
    if (!query) {status.textContent='请输入人名或原文。';return;}
    status.textContent='正在搜索已入库的正文…';
    try {
      const params=new URLSearchParams({q:query});
      if (cursor) params.set('after',cursor);
      const data=await api('/books/'+book.id+'/search?'+params,'GET',undefined,signal);
      if (signal.aborted || !panel.open || !list.isConnected) return;
      const offset=hits.length;
      hits.push(...data.results);
      list.insertAdjacentHTML('beforeend',data.results.map((hit,i)=>`<button type="button" data-hit="${offset+i}"><strong>${escape(hit.title)}</strong><span>${escape(hit.before)}<mark>${escape(hit.match)}</mark>${escape(hit.after)}</span></button>`).join(''));
      cursor=data.next;
      showResultCount();
      moreButton();
    } catch (error) {
      if (!signal.aborted) {status.textContent=error.message;moreButton();}
    }
  }
  content.querySelector('form').onsubmit=event=>{event.preventDefault();void search(false);};
  more.onclick=()=>{if (cursor) void search(true);};
  list.onclick=async event=>{
    const button=event.target.closest('[data-hit]');
    if (!button) return;
    const hit=hits[Number(button.dataset.hit)];
    const signal=startRequest();
    try {
      const chapter=await api('/books/'+book.id+'/chapters/'+hit.chapter,'GET',undefined,signal);
      if (!signal.aborted && panel.open && button.isConnected) {
        preview(page,panel,book,chapter,hit);
        showResultCount();
        moreButton();
      }
    } catch (error) {
      if (!signal.aborted) {status.textContent=error.message;moreButton();}
    }
  };
}
