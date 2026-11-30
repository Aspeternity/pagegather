import { author, escape, icon, label, stateLabel } from './ui.js';

export const bookPickerMarkup = `<div class="book-picker">
  <label for="export-book" class="section-label">选择书籍</label>
  <div class="picker-field">${icon('search')}<input id="export-book" type="text" role="combobox"
    aria-autocomplete="list" aria-expanded="false" aria-controls="book-options" autocomplete="off"
    placeholder="输入书名或作者筛选"><span aria-hidden="true" class="picker-chevron"></span></div>
  <div class="picker-popup" hidden><ul id="book-options" role="listbox" aria-label="符合条件的藏书"></ul>
    <p class="picker-empty" hidden>没有匹配的藏书</p></div></div>`;

export function bindBookPicker(root, initialBooks, preferredId, onSelection) {
  const input = root.querySelector('#export-book');
  const popup = root.querySelector('.picker-popup');
  const list = root.querySelector('#book-options');
  const empty = root.querySelector('.picker-empty');
  let books = initialBooks;
  let committed = books.find((book) => String(book.id) === preferredId) || books.find((book) => book.status === 'ready') || books[0];
  let editing = false;
  let matches = [];
  let active = -1;
  let limit = 50;
  let locked = false;
  input.value = committed?.title ?? '';
  input.disabled = !books.length;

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
      data-index="${start + offset}" aria-selected="${!editing && book.id === committed?.id}" aria-setsize="${matches.length}" aria-posinset="${start+offset+1}">
      <strong>${escape(book.title)}</strong><small>${author(book)} · ${escape(label(book))}${book.status === 'ready' ? '' : ' · ' + escape(stateLabel(book))}</small></li>`);
    list.insertAdjacentHTML('beforeend', rows.join(''));
  }
  function filter(preferredActive, preserveScroll = false) {
    const scrollTop = preserveScroll ? list.scrollTop : 0;
    const words = (editing ? input.value : '').trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    matches = books.filter((book) => {
      const text = `${book.title} ${book.author || ''}`.toLocaleLowerCase();
      return words.every((word) => text.includes(word));
    });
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
    if (!popup.hidden || input.disabled) return;
    popup.hidden = false;
    input.setAttribute('aria-expanded','true');
    filter(editing ? undefined : committed?.id);
  }
  function close() {
    popup.hidden = true;
    input.setAttribute('aria-expanded','false');
    input.removeAttribute('aria-activedescendant');
  }
  function commit(book) {
    committed = book;
    editing = false;
    input.value = book?.title ?? '';
    close();
    onSelection();
  }
  input.addEventListener('focus', () => { open(); if (!editing) input.select(); });
  input.addEventListener('click', () => { open(); if (!editing) input.select(); });
  input.addEventListener('input', () => {
    editing = true;
    if (popup.hidden) open(); else filter();
    onSelection();
  });
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      if (!popup.hidden || editing) { event.preventDefault(); commit(committed); }
    } else if (event.key === 'Enter' && !popup.hidden) {
      event.preventDefault();
      if (matches[active]) commit(matches[active]);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (popup.hidden) { open(); return; }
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
  list.addEventListener('click', (event) => {
    const row = event.target.closest('[data-index]');
    if (row) commit(matches[Number(row.dataset.index)]);
  });
  return {
    selected: () => editing ? undefined : committed,
    update(updated) {
      books = updated;
      const previous = committed;
      committed = books.find((book) => book.id === previous?.id);
      if (!editing) {
        committed ??= books.find((book) => book.status === 'ready') || books[0];
        input.value = committed?.title ?? '';
      }
      input.disabled = locked || !books.length;
      if (!popup.hidden) filter(matches[active]?.id, true);
    },
    lock(value) { locked = value; input.disabled = locked || !books.length; if (locked) close(); },
  };
}
