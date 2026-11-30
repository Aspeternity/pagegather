import { api, author, bookLink, cover, empty, escape, icon, label, notice, pending, stateLabel } from './ui.js';
import { bookPickerMarkup, bindBookPicker } from './book-picker.js';
import { exportFields } from './export-layout.js';

const formats = [
  ['epub','EPUB','通用电子书，保留目录、插图与排版'],
  ['txt','TXT','纯文本，适合摘录与二次整理'],
  ['azw3','AZW3','适合通过 USB 传至 Kindle 阅读'],
];

export async function showExports({main, current, later}, preferredId) {
  let books = await api('/books');
  if (!current()) return;
  main.innerHTML = `<header class="page-head"><h1>导出书籍</h1></header>
    <section class="export-panel panel"><form id="export-form" autocomplete="off">
    <div class="export-section">${bookPickerMarkup}
    <div id="export-selection"></div></div><fieldset class="export-section"><legend>文件格式</legend>
    <div class="formats">${formats.map(([key,name,info], i) => `<label class="format"><input name="format" type="radio" value="${key}"${i === 0 ? ' checked' : ''}><span><strong>${name}</strong><small>${info}</small></span></label>`).join('')}</div></fieldset>
    <details id="layout-settings"><summary><strong>导出排版</strong><span id="layout-summary"></span></summary>
      <div id="layout-fields"></div></details>
    <div class="export-foot"><button type="submit" class="primary">${icon('down')}导出文件</button><p role="status" id="export-status"></p></div>
    </form></section>`;
  const form = main.querySelector('#export-form');
  const button = form.querySelector('[type=submit]');
  const status = form.querySelector('#export-status');
  let busy = false;
  const picker = bindBookPicker(form.querySelector('.book-picker'), books, preferredId, () => {
    status.textContent = '';
    selection();
  });
  const details = form.querySelector('#layout-settings');
  const fields = form.querySelector('#layout-fields');
  let displayedFields;
  function showLayout() {
    displayedFields = exportFields(form.elements.format.value);
    fields.innerHTML = displayedFields.map(({name,label,choices}) =>
      `<label>${label}<select name="${name}">${choices.map(([key,caption]) => `<option value="${key}">${caption}</option>`).join('')}</select></label>`).join('');
    summarizeLayout();
  }
  function summarizeLayout() {
    form.querySelector('#layout-summary').textContent = exportFields(form.elements.format.value).map(({name,label}) => {
      const select = form.elements[name];
      return label + '：' + select.selectedOptions[0].textContent;
    }).join(' · ');
  }
  function selection() {
    const book = picker.selected();
    button.disabled = busy || book?.status !== 'ready';
    main.querySelector('#export-selection').innerHTML = book ? `<div class="chosen-book">${cover(book)}<div><h2><a href="${bookLink(book)}">${escape(book.title)}</a></h2>
      <p>${author(book)} · ${escape(label(book))}</p><small>${book.status === 'ready' ? `共 ${book.total} 章` : escape(stateLabel(book)) + ' · 完成入库后可导出'}</small></div></div>`
      : books.length ? '<p class="picker-hint">请从搜索结果中选择要导出的书。</p>' : empty('library','书架还没有藏书','先在书架导入一本书，即可选择导出格式。');
  }
  selection();
  showLayout();
  form.onchange = (event) => {
    if (event.target.name === 'format') {
      if (exportFields(form.elements.format.value) !== displayedFields) showLayout();
    }
    else if (fields.contains(event.target)) summarizeLayout();
    else return;
    status.textContent = '';
  };
  async function refresh() {
    const updated = await api('/books');
    if (!current()) return;
    books = updated;
    picker.update(books);
    selection();
    if (books.some(pending)) later(refresh);
  }
  if (books.some(pending)) later(refresh);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const book = picker.selected();
    if (busy || book?.status !== 'ready') return;
    busy = true;
    const format = form.elements.format.value;
    const params = new URLSearchParams(exportFields(format).map(({name}) => [name, form.elements[name].value]));
    picker.lock(true);
    form.querySelectorAll('button, input, select').forEach((el) => el.disabled = true);
    status.textContent = `正在生成 ${format.toUpperCase()}…`;
    try {
      const response = await fetch(`/api/books/${book.id}/export.${format}?${params}`);
      if (!response.ok) throw new Error((await response.json()).error ?? '导出失败。');
      const file = await response.blob();
      if (!current()) return;
      const objectUrl = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = objectUrl; link.download = `${book.title}.${format}`; link.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
      status.textContent = `已生成《${book.title}》的 ${format.toUpperCase()} 文件。`;
      form.elements.format.value = 'epub';
      showLayout();
      details.open = false;
    } catch (error) { status.innerHTML = notice(error.message, 'warning'); }
    finally {
      busy = false;
      form.querySelectorAll('button, input, select').forEach((el) => el.disabled = false);
      picker.lock(false);
      selection();
    }
  };
}
