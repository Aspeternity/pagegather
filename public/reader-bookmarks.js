import {api,escape,icon,notice} from './ui.js';

export async function showBookmarks(content,book,spot,jump) {
  const url='/books/'+book.id+'/bookmarks';
  const root=document.createElement('div');
  root.className='bookmarks-pane';
  root.innerHTML=notice('正在读取书签…');
  content.replaceChildren(root);
  let marks;
  try { marks=await api(url); }
  catch (error) { root.innerHTML=notice(error.message,'warning');return; }
  if (!root.isConnected || !root.closest('dialog').open) return;
  const chapters=new Map(book.chapters.map(chapter=>[chapter.id,chapter]));
  root.innerHTML=`<div class="mark-tools"><button data-add></button><button data-manage aria-pressed="false">管理</button></div>
    <div class="reader-marks"></div><div class="mark-footer"><span role="status"></span><button data-undo hidden>撤销</button></div>`;
  const list=root.querySelector('.reader-marks');
  const add=root.querySelector('[data-add]');
  const manage=root.querySelector('[data-manage]');
  const undo=root.querySelector('[data-undo]');
  const status=root.querySelector('[role=status]');
  const title=root.closest('dialog').querySelector('h2');
  let managing=false, removed, busy=false;

  function render() {
    const saved=marks.some(mark=>mark.chapter_id===spot.chapter && mark.paragraph===spot.paragraph);
    add.disabled=saved || busy;
    add.innerHTML=saved ? icon('check')+'当前段落已收藏' : icon('bookmark')+'收藏当前段落';
    manage.hidden=!marks.length && !managing;
    manage.disabled=busy;
    manage.textContent=managing ? '完成' : '管理';
    manage.setAttribute('aria-pressed',String(managing));
    undo.hidden=!removed;
    undo.disabled=busy;
    title.innerHTML=`我的书签 <small>${marks.length}</small>`;
    const groups=new Map();
    for (const mark of marks) {
      if (!groups.has(mark.chapter_id)) groups.set(mark.chapter_id,[]);
      groups.get(mark.chapter_id).push(mark);
    }
    list.innerHTML=[...groups.values()].map(rows=>`<section class="mark-group"><h3>${escape(rows[0].title)}</h3>
      ${rows.map(mark=>{
        const text=mark.excerpt.trim() || mark.context_excerpt;
        const here=mark.chapter_id===spot.chapter && mark.paragraph===spot.paragraph;
        return `<div class="mark-row"><button class="mark-location" data-jump="${mark.id}">
          <span class="mark-meta">第 ${mark.paragraph+1} 段${here?' · 当前位置':''}${mark.context_label?' · '+escape(mark.context_label):''}</span>
          ${text?`<span class="mark-excerpt">${escape(text)}</span>`:''}</button>
          ${managing?`<button class="remove-mark" data-remove="${mark.id}" aria-label="移除《${escape(mark.title)}》第 ${mark.paragraph+1} 段书签">移除</button>`:''}</div>`;
      }).join('')}</section>`).join('') || '<p class="mark-empty">还没有书签，遇到想回看的段落时可以在这里收藏。</p>';
  }

  render();
  root.onclick=async event=>{
    const button=event.target.closest('button');
    if (!button || busy) return;
    if (button===manage) {managing=!managing;render();return;}
    if (button.dataset.jump) {jump(marks.find(mark=>mark.id===Number(button.dataset.jump)));return;}
    busy=true;
    button.disabled=true;
    let focus;
    try {
      if (button.dataset.remove) {
        const index=marks.findIndex(mark=>mark.id===Number(button.dataset.remove));
        await api(url+'/'+marks[index].id,'DELETE');
        [removed]=marks.splice(index,1);
        status.textContent='已移除书签';
        focus=undo;
      } else if (button===add || button===undo) {
        const restoring=button===undo;
        const mark=restoring ? removed : {chapter_id:spot.chapter,paragraph:spot.paragraph,excerpt:spot.excerpt,title:chapters.get(spot.chapter)?.title};
        const result=await api(url,'POST',{chapter:mark.chapter_id,paragraph:mark.paragraph,excerpt:mark.excerpt});
        if (!marks.some(row=>row.id===result.id)) marks.push({...mark,id:result.id});
        marks.sort((a,b)=>chapters.get(a.chapter_id).position-chapters.get(b.chapter_id).position || a.paragraph-b.paragraph);
        if (restoring) removed=null;
        status.textContent=restoring ? '已恢复书签' : '已收藏当前段落';
        focus=manage;
      }
    } catch (error) {
      status.textContent=error.message;
      focus=button;
    } finally {
      busy=false;
      if (root.isConnected && root.closest('dialog').open) {
        render();
        (focus?.isConnected ? focus : manage).focus({preventScroll:true});
      }
    }
  };
}
