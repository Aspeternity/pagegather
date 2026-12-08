import { author, bookLink, cover, empty as emptyState, escape, icon, label, stateLabel } from './ui.js';

export const bookPickerMarkup = `<div class="book-picker">
  <h2 class="section-label">选择书籍</h2>
  <div class="chosen-book"><div class="chosen-info"></div>
    <button type="button" class="picker-trigger" aria-expanded="false" aria-controls="book-menu">更换书籍<span aria-hidden="true" class="picker-chevron"></span></button>
  </div>
  <div class="empty-shelf" hidden>${emptyState('library','书架还没有藏书','先在书架导入一本书，即可选择导出格式。')}</div>
  <div id="book-menu" class="picker-popup" hidden>
    <label class="field-icon picker-search">${icon('search')}<input id="export-book" type="search" role="combobox"
      aria-label="搜索书名或作者" aria-autocomplete="list" aria-expanded="false" aria-controls="book-options" autocomplete="off"
      placeholder="搜索书名或作者"></label>
    <ul id="book-options" role="listbox" tabindex="-1" aria-label="符合条件的藏书"></ul>
    <p class="picker-empty" role="status" hidden>没有匹配的藏书</p></div></div>`;

export function bindBookPicker(root, initialBooks, preferredId, onSelection) {
  const input = root.querySelector('#export-book');
  const trigger = root.querySelector('.picker-trigger');
  const popup = root.querySelector('.picker-popup');
  const list = root.querySelector('#book-options');
  const empty = root.querySelector('.picker-empty');
  let books = initialBooks;
  let committed = books.find((book) => String(book.id) === preferredId) || books.find((book) => book.status === 'ready') || books[0];
  let matches = [];
  let active = -1;
  let limit = 50;
  let locked = false;
  function showSelected() {
    root.querySelector('.chosen-book').hidden = !committed;
    root.querySelector('.empty-shelf').hidden = Boolean(committed);
    trigger.disabled = locked || !committed;
    if (!committed) return;
    root.querySelector('.chosen-info').innerHTML = `${cover(committed)}<div><h3><a href="${bookLink(committed)}">${escape(committed.title)}</a></h3>
      <p>${author(committed)} · ${escape(label(committed))}</p><small>${committed.status === 'ready' ? `共 ${committed.total} 章` : escape(stateLabel(committed)) + ' · 完成入库后可导出'}</small></div>`;
  }
  showSelected();

  function highlight(index, scroll = false) {
    list.querySelector('.highlighted')?.classList.remove('highlighted');
    active = index;
    const row = list.children[index];
    if (!row) { input.removeAttribute('aria-activedescendant'); return; }
    row.classList.add('highlighted');
    input.setAttribute('aria-activedescendant', row.id);
    if (scroll) {
      const bounds = list.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
      else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
    }
  }
  function appendRows() {
    const start = list.children.length;
    const rows = matches.slice(start,limit).map((book, offset) => `<li role="option" id="book-option-${book.id}"
      data-index="${start + offset}" aria-selected="${book.id === committed?.id}" aria-setsize="${matches.length}" aria-posinset="${start+offset+1}">
      ${cover(book)}<span class="picker-caption"><strong>${escape(book.title)}</strong><small>${author(book)} · ${escape(label(book))}${book.status === 'ready' ? '' : ' · ' + escape(stateLabel(book))}</small></span>
      ${book.id === committed?.id ? icon('check') : ''}</li>`);
    list.insertAdjacentHTML('beforeend', rows.join(''));
  }
  function filter(preferredActive, preserveScroll = false) {
    const scrollTop = preserveScroll ? list.scrollTop : 0;
    const words = input.value.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    matches = books.filter((book) => {
      const text = `${book.title} ${book.author || ''}`.toLocaleLowerCase();
      return words.every((word) => text.includes(word));
    });
    if (!words.length && committed) {
      const position = matches.indexOf(committed);
      if (position > 0) matches.unshift(matches.splice(position,1)[0]);
    }
    const found = matches.findIndex((book) => book.id === preferredActive);
    const index = found >= 0 ? found : (matches.length ? 0 : -1);
    limit = Math.max(preserveScroll ? limit : 50, index + 1);
    list.replaceChildren();
    appendRows();
    empty.hidden = matches.length > 0;
    list.scrollTop = scrollTop;
    highlight(index, !preserveScroll);
  }
  function open() {
    if (!popup.hidden || trigger.disabled) return;
    input.value = '';
    popup.hidden = false;
    trigger.setAttribute('aria-expanded','true');
    input.setAttribute('aria-expanded','true');
    filter(committed?.id);
    input.focus();
  }
  function close() {
    popup.hidden = true;
    trigger.setAttribute('aria-expanded','false');
    input.setAttribute('aria-expanded','false');
    input.removeAttribute('aria-activedescendant');
  }
  function commit(book) {
    committed = book;
    close();
    showSelected();
    trigger.focus();
    onSelection();
  }
  trigger.addEventListener('click', () => { if (popup.hidden) open(); else close(); });
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); open(); }
  });
  root.addEventListener('focusout', (event) => {
    if (!root.contains(event.relatedTarget)) close();
  });
  input.addEventListener('input', () => filter());
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !popup.hidden && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault(); close(); trigger.focus();
    }
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab' && event.shiftKey) {
      event.preventDefault(); close(); trigger.focus();
    } else if (event.key === 'Enter' && !popup.hidden) {
      event.preventDefault();
      if (matches[active]) commit(matches[active]);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!matches.length) return;
      const next = Math.max(0,Math.min(matches.length - 1,active + (event.key === 'ArrowDown' ? 1 : -1)));
      if (next >= limit) { limit += 50; appendRows(); }
      highlight(next,true);
    }
  });
  list.addEventListener('scroll', () => {
    if (!popup.hidden && list.children.length < matches.length && list.scrollTop + list.clientHeight >= list.scrollHeight - 12) {
      limit += 50; appendRows();
    }
  });
  list.addEventListener('mousedown', (event) => event.preventDefault());
  list.addEventListener('pointermove', (event) => {
    const row = event.target.closest('[data-index]');
    if (event.pointerType === 'mouse' && row && Number(row.dataset.index) !== active) highlight(Number(row.dataset.index));
  });
  list.addEventListener('click', (event) => {
    const row = event.target.closest('[data-index]');
    if (row) commit(matches[Number(row.dataset.index)]);
  });
  return {
    selected: () => committed,
    update(updated) {
      books = updated;
      const previous = committed;
      committed = books.find((book) => book.id === previous?.id) || books.find((book) => book.status === 'ready') || books[0];
      showSelected();
      if (!committed) close();
      if (!popup.hidden) filter(matches[active]?.id, true);
    },
    lock(value) { locked = value; trigger.disabled = locked || !committed; if (locked) close(); },
  };
}
