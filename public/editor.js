import { escape, icon } from './ui.js';
const labels = { indent: '首行缩进', line_height: '行距', paragraph_gap: '段间距' };
const values = {
  indent: [[0, '无缩进'], [2, '两个字']],
  line_height: [[1.5, '紧凑'], [1.7, '标准'], [1.9, '宽松']],
  paragraph_gap: [[0.35, '紧凑'], [0.65, '标准'], [1, '宽松']],
};
const markup = new Set('P DIV H2 H3 H4 H5 H6 BR HR B STRONG EM I U S SMALL SUB SUP RUBY RT RP IMG BLOCKQUOTE PRE CODE UL OL LI'.split(' '));
const localImage = /^\/assets\/[a-f0-9]{64}\.(?:jpg|png|gif|webp)$/u;

export function layoutClass(layout) {
  return `indent-${layout.indent === 0 ? 0 : 2} lines-${layout.line_height === 1.5 ? 'tight' : (layout.line_height === 1.9 ? 'loose' : 'normal')} gaps-${layout.paragraph_gap === 0.35 ? 'tight' : (layout.paragraph_gap === 1 ? 'loose' : 'normal')}`;
}

function safePreview(source) {
  const copy = source.cloneNode(true);
  copy.querySelectorAll('script,style,iframe,object,template,svg,math').forEach((node) => node.remove());
  for (const child of copy.querySelectorAll('*')) {
    if (!markup.has(child.tagName)) { child.replaceWith(...child.childNodes); continue; }
    if (child.tagName === 'IMG' && !localImage.test(child.getAttribute('src') ?? '')) { child.remove(); continue; }
    for (const attribute of [...child.attributes]) {
      if (child.tagName === 'IMG' && ['src','alt'].includes(attribute.name)) continue;
      if (attribute.name === 'class' && ['chapter','center','right','divider'].includes(attribute.value)) continue;
      child.removeAttribute(attribute.name);
    }
  }
  return [...copy.childNodes];
}

function pasteText(event, editor) {
  event.preventDefault();
  const text = event.clipboardData?.getData('text/plain');
  const selection = document.getSelection();
  if (!text || !selection?.rangeCount || !editor.contains(selection.anchorNode)) return;
  const fragment = document.createDocumentFragment();
  text.split(/\r\n?|\n/u).forEach((line, index) => {
    if (index) fragment.append(document.createElement('br'));
    fragment.append(document.createTextNode(line));
  });
  const last = fragment.lastChild;
  const range = selection.getRangeAt(0);
  range.deleteContents();
  range.insertNode(fragment);
  range.setStartAfter(last);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  editor.dispatchEvent(new Event('input'));
}

export async function showEditor({ main, id, chapterId, api, upload, current }) {
  let book = await api(`/books/${id}`);
  if (!current()) return;
  if (book.status !== 'ready') throw new Error('整本书入库后即可编辑。');
  const cid = chapterId || book.chapters[0]?.id;
  if (!cid) throw new Error('书架中没有可编辑的章节。');
  const endpoint = `/books/${id}/chapters/${cid}`;
  let section = 'chapter';

  async function draw(message = '') {
    const [chapter, revisions] = await Promise.all([api(endpoint), api(`${endpoint}/revisions`)]);
    if (!current()) return;
    const choices = book.chapters.filter((row) => row.part_index === chapter.part_index);
    const options = book.chapters.map((row) => `<option value="${row.id}"${row.id === chapter.id ? ' selected' : ''}>${row.position} · ${escape(row.title)}</option>`).join('');
    const layout = Object.entries(values).map(([key, choices]) => `<label><span>${labels[key]}</span><select name="${key}">${choices.map(([value, label]) => `<option value="${value}"${book[key] === value ? ' selected' : ''}>${label}</option>`).join('')}</select></label>`).join('');
    const versions = revisions.map((row) => `<option value="${row.version}">版本 ${row.version} · ${escape(row.created_at ? new Date(row.created_at).toLocaleString('zh-CN') : '原始导入')}</option>`).join('');
    document.title = `编辑《${book.title}》 · 拾页`;
    main.innerHTML = `<a class="back" href="#book/${id}">${icon('back')}${escape(book.title)}</a><header class="page-head"><h1>编辑书稿</h1><a class="button" href="#read/${id}/${cid}">${icon('book')}阅读本章</a></header>
      <div class="editor-tabs" role="group" aria-label="编辑工具"><button data-section="chapter">章节编辑</button><button data-section="settings">书籍与排版</button><button data-section="history">版本历史</button></div>
      <p id="editor-status" class="editor-status" role="status">${escape(message)}</p>
      <section class="editor-panel" id="panel-settings" hidden><h2>书籍与排版</h2><form id="book-settings" class="settings-grid">
      <label><span>书名</span><input name="title" maxlength="160" required value="${escape(book.title)}"></label>
      <label><span>作者</span><input name="author" maxlength="160" value="${escape(book.author)}"></label>${layout}<button type="submit">保存书籍设置</button></form>
      <form id="cover-form" class="input-row editor-cover"><label class="grow"><span>更换封面</span><input type="file" name="cover" accept="image/jpeg,image/png,image/gif,image/webp" required></label><button type="submit">上传封面</button></form></section>
      <section class="editor-panel" id="panel-chapter"><div class="editor-chapter-bar"><label><span>编辑章节</span><select id="editing-chapter">${options}</select></label>
      <form id="chapter-order" class="input-row"><label><span>${chapter.part ? '卷内位置' : '目录位置'}</span><select name="position">${choices.map((row) => `<option value="${row.position}"${row.id === chapter.id ? ' selected' : ''}>${row.position} · ${escape(row.title)}</option>`).join('')}</select></label><button type="submit"${choices.length < 2 ? ' disabled' : ''}>移动章节</button></form></div>
      <div class="editor-columns"><form id="chapter-form" class="editor-form"><label><span>章名</span><input name="title" maxlength="160" required value="${escape(chapter.title)}"></label>
      <div class="edit-label"><span id="body-label">正文</span><span class="minor">版本 ${chapter.version}</span></div><div id="chapter-editor" class="editable chapter-text" role="textbox" aria-multiline="true" aria-labelledby="body-label" contenteditable="true" spellcheck="false"></div>
      <button type="submit" class="primary">保存章节</button></form>
      <section class="preview-panel" aria-label="排版预览"><h2>排版预览</h2><h3 id="preview-title"></h3><div class="chapter-text" id="chapter-preview"></div></section></div>
      </section>
      <section class="editor-panel" id="panel-history" hidden><h2>${escape(chapter.title)}</h2><div class="input-row revision-bar"><label class="grow"><span>历史版本</span><select id="revision-list">${versions}</select></label>
      <button id="preview-revision" type="button">查看版本</button><button id="restore-revision" type="button"${revisions.length < 2 ? ' disabled' : ''}>恢复为新版本</button></div>
      <div id="historical-preview" hidden></div><p id="revision-status" class="editor-status" role="status"></p></section>`;

    const sectionButtons = [...main.querySelectorAll('[data-section]')];
    function selectSection(name) {
      section = name;
      for (const button of sectionButtons) {
        const key = button.dataset.section;
        main.querySelector(`#panel-${key}`).hidden = key !== name;
        button.setAttribute('aria-controls', `panel-${key}`);
        button.setAttribute('aria-pressed', String(key === name));
      }
    }
    sectionButtons.forEach((button) => button.onclick = () => selectSection(button.dataset.section));
    selectSection(section);
    const bookSettings = document.querySelector('#book-settings');
    const chapterForm = document.querySelector('#chapter-form');
    const editor = document.querySelector('#chapter-editor');
    const select = document.querySelector('#editing-chapter');
    const history = document.querySelector('#revision-list');
    const restore = document.querySelector('#restore-revision');
    editor.innerHTML = chapter.content;
    const initial = editor.innerHTML;
    const fields = () => {
      const form = new FormData(bookSettings);
      return { title:form.get('title'), author:form.get('author'), ...Object.fromEntries(Object.keys(values).map((key) => [key, Number(form.get(key))])) };
    };
    const chapterDirty = () => initial !== editor.innerHTML || chapter.title !== chapterForm.elements.title.value;
    const settingsDirty = () => Object.entries(fields()).some(([key, value]) => book[key] !== value);
    const status = (message, isError = false, target = '#editor-status') => {
      const node = document.querySelector(target);
      if (!current() || !node) return;
      node.textContent = message;
      node.classList.toggle('warning-text', isError);
    };
    function preview() {
      const target = document.querySelector('#chapter-preview');
      const layout = layoutClass(fields());
      editor.className = `editable chapter-text ${layout}`;
      target.className = `chapter-text ${layout}`;
      target.replaceChildren(...safePreview(editor));
      document.querySelector('#preview-title').textContent = chapterForm.elements.title.value || '未命名章节';
    }
    preview();
    bookSettings.addEventListener('change', preview);
    editor.addEventListener('input', preview);
    chapterForm.elements.title.addEventListener('input', preview);
    editor.addEventListener('paste', (event) => pasteText(event, editor));
    editor.addEventListener('drop', (event) => event.preventDefault());
    select.addEventListener('change', () => {
      if (chapterDirty() || settingsDirty()) { select.value = chapter.id; status('请先保存当前章节和书籍设置，再切换章节。', true); return; }
      location.hash = `#edit/${id}/${select.value}`;
    });
    function syncRestore() { restore.disabled = Number(history.value) === chapter.version; }
    history.addEventListener('change', syncRestore);
    syncRestore();

    async function run(button, action, target) {
      button.disabled = true;
      try { await action(); }
      catch (error) { status(error.message, true, target); }
      finally { button.disabled = false; }
    }
    async function refresh(message) {
      book = await api(`/books/${id}`);
      if (current()) await draw(message);
    }
    bookSettings.addEventListener('submit', (event) => {
      event.preventDefault();
      const button = event.submitter;
      void run(button, async () => {
        const saved = await api(`/books/${id}`, 'PUT', { ...fields(), version:book.revision });
        Object.assign(book, saved);
        bookSettings.elements.title.value = saved.title;
        bookSettings.elements.author.value = saved.author;
        status('书籍设置已保存。');
      });
    });
    document.querySelector('#cover-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const file = form.elements.cover.files[0];
      if (!file) return;
      void run(event.submitter, async () => {
        Object.assign(book, await upload(`/books/${id}/cover?version=${book.revision}`, file, 'PUT'));
        form.reset();
        status('封面已更新。');
      });
    });
    chapterForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (settingsDirty()) { status('请先保存书籍设置。', true); return; }
      void run(event.submitter, async () => {
        await api(endpoint, 'PUT', { title:chapterForm.elements.title.value, content:editor.innerHTML, version:chapter.version });
        await refresh('章节已保存。');
      });
    });
    document.querySelector('#chapter-order').addEventListener('submit', (event) => {
      event.preventDefault();
      if (chapterDirty() || settingsDirty()) { status('请先保存当前编辑内容。', true); return; }
      const position = Number(event.currentTarget.elements.position.value);
      void run(event.submitter, async () => {
        await api(`${endpoint}/position`, 'PUT', { version:book.revision, position });
        await refresh('章节顺序已更新。');
      });
    });
    document.querySelector('#preview-revision').addEventListener('click', (event) => {
      void run(event.currentTarget, async () => {
        const version = await api(`${endpoint}/revisions/${history.value}`);
        if (!current()) return;
        const target = document.querySelector('#historical-preview');
        target.className = `historical chapter-text ${layoutClass(book)}`;
        target.innerHTML = `<h3>${escape(version.title)}</h3>${version.content}`;
        target.hidden = false;
      }, '#revision-status');
    });
    restore.addEventListener('click', (event) => {
      if (chapterDirty() || settingsDirty()) { status('请先保存当前编辑内容。', true, '#revision-status'); return; }
      const version = Number(history.value);
      void run(event.currentTarget, async () => {
        await api(`${endpoint}/restore`, 'POST', { version:chapter.version, restore:version });
        await refresh(`已恢复版本 ${version} 的内容，并保留现有历史。`);
      }, '#revision-status');
    });
  }
  await draw();
}
