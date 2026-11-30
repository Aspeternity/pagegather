import { api, author, bookLink, cover, empty, escape, icon, label, notice, pending, stateLabel } from './ui.js';

const formats = [
  ['epub','EPUB','通用电子书，保留目录、插图与排版'],
  ['txt','TXT','纯文本，适合摘录与二次整理'],
  ['azw3','AZW3','适合通过 USB 传至 Kindle 阅读'],
];

export async function showExports({main, current, later}, preferredId) {
  let books = await api('/books');
  if (!current()) return;
  main.innerHTML = `<header class="page-head"><h1>导出书籍</h1></header>
    <section class="export-panel panel"><form id="export-form">
    <div class="export-section"><label for="export-book" class="section-label">选择书籍</label><select id="export-book" name="book"></select>
    <div id="export-selection"></div></div><fieldset class="export-section"><legend>文件格式</legend>
    <div class="formats">${formats.map(([key,name,info], i) => `<label class="format"><input name="format" type="radio" value="${key}"${i === 0 ? ' checked' : ''}><span><strong>${name}</strong><small>${info}</small></span></label>`).join('')}</div></fieldset>
    <div class="export-foot"><button type="submit" class="primary">${icon('down')}导出文件</button><p role="status" id="export-status"></p></div>
    </form></section>`;
  const form = main.querySelector('#export-form');
  const select = form.elements.book;
  const button = form.querySelector('button');
  const status = form.querySelector('#export-status');
  const selected = () => books.find((book) => String(book.id) === select.value);
  let busy = false;
  function selection() {
    const book = selected();
    button.disabled = busy || book?.status !== 'ready';
    main.querySelector('#export-selection').innerHTML = book ? `<div class="chosen-book">${cover(book)}<div><h2><a href="${bookLink(book)}">${escape(book.title)}</a></h2>
      <p>${author(book)} · ${escape(label(book))}</p><small>${book.status === 'ready' ? `共 ${book.total} 章` : escape(stateLabel(book)) + ' · 完成入库后可导出'}</small></div></div>` : empty('library','书架还没有藏书','先在书架导入一本书，即可选择导出格式。');
  }
  function updateOptions(id) {
    select.innerHTML = books.length ? books.map((book) => `<option value="${book.id}">${escape(book.title)}${book.status !== 'ready' ? '（' + escape(stateLabel(book)) + '）' : ''}</option>`).join('') : '<option>暂无书籍</option>';
    const preferred = books.find((book) => String(book.id) === id) || books.find((book) => book.status === 'ready') || books[0];
    if (preferred) select.value = preferred.id;
    select.disabled = !books.length || busy;
    selection();
  }
  updateOptions(preferredId);
  form.onchange = () => { status.textContent = ''; selection(); };
  async function refresh() {
    const updated = await api('/books');
    if (!current()) return;
    books = updated;
    updateOptions(select.value);
    if (books.some(pending)) later(refresh);
  }
  if (books.some(pending)) later(refresh);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const book = selected();
    if (busy || book?.status !== 'ready') return;
    busy = true;
    const format = new FormData(form).get('format');
    form.querySelectorAll('button, input, select').forEach((el) => el.disabled = true);
    status.textContent = `正在生成 ${format.toUpperCase()}…`;
    try {
      const response = await fetch(`/api/books/${book.id}/export.${format}`);
      if (!response.ok) throw new Error((await response.json()).error ?? '导出失败。');
      const file = await response.blob();
      if (!current()) return;
      const objectUrl = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = objectUrl; link.download = `${book.title}.${format}`; link.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
      status.textContent = `已生成《${book.title}》的 ${format.toUpperCase()} 文件。`;
    } catch (error) { status.innerHTML = notice(error.message, 'warning'); }
    finally { busy = false; form.querySelectorAll('button, input, select').forEach((el) => el.disabled = false); selection(); }
  };
}
