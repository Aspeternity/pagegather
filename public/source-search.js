import { api, author, bookLink, cover, empty, escape, icon, notice, searchField, sourceNames } from './ui.js';

const search = { query: '', source: '', results: null };

export function markSaved(book) {
  const source = search.results?.find(item => item.id === book.source);
  const hit = source?.books.find(item => item.key === book.source_key);
  if (hit) hit.bookId = book.id;
}

function appendBooks(existing, incoming) {
  const seen = new Set(existing.map(book => book.key));
  const books = [...existing];
  for (const book of incoming) {
    if (!seen.has(book.key)) {
      seen.add(book.key);
      books.push(book);
    }
  }
  return books;
}

export function showSearch({ main, current }) {
  main.innerHTML = `<header class="page-head"><h1>搜书</h1></header>
    <form id="search-form" class="panel search-panel"><label class="section-label" for="query">按书名或作者搜索</label>
    <div class="input-row">${searchField('query','输入书名或作者',search.query)}
    <select name="source" aria-label="数据源"><option value="">全部书源</option>${[...sourceNames].map(([id,name]) => `<option value="${escape(id)}"${id === search.source ? ' selected' : ''}>${escape(name)}</option>`).join('')}</select>
    <button class="primary" type="submit">搜索${icon('arrow')}</button></div></form>
    <section id="results" class="results" aria-label="搜索结果" aria-live="polite"></section>`;
  const form = main.querySelector('#search-form');
  const query = form.querySelector('#query');
  const source = form.elements.source;
  const submit = form.querySelector('[type="submit"]');
  const results = main.querySelector('#results');
  query.required = true;
  query.maxLength = 100;
  let controller;

  function cancelPending() {
    controller?.abort();
    controller = undefined;
    for (const group of search.results ?? []) group.loading = false;
  }

  function updateCount() {
    results.querySelector('[data-search-count]').textContent = search.results.reduce((total, group) => total + group.books.length, 0);
  }

  function renderGroup(section, group) {
    const name = escape(group.name);
    const loaded = group.totalCount == null ? `${group.books.length} 本` : `${group.books.length} / ${group.totalCount} 本`;
    section.innerHTML = `<div class="section-head search-source-head">
        <h3 tabindex="-1">${name}</h3><span class="count">已加载 ${loaded}</span></div>
      ${group.error ? notice(group.error, 'warning') : ''}
      ${group.books.length ? `<div class="shelf-grid">${group.books.map((book,index) => `<article class="result-card">
        <span class="bookplate tone-${index%4}">${cover(book,true)}</span><div class="card-copy">
        <span class="source-label">${name}</span><h3>${escape(book.title)}</h3><p class="byline">${author(book)}</p>
        ${book.bookId ? `<a class="text-action" href="#book/${book.bookId}">查看藏书${icon('arrow')}</a>` : `<button type="button" class="text-action" data-result="${index}">${icon('plus')}加入书架</button>`}</div></article>`).join('')}</div>` : ''}
      ${group.hasMore ? `<div class="search-page-actions"><div data-page-error>${group.pageError ? notice(group.pageError, 'warning') : ''}</div>
        <button type="button" data-load-more aria-label="${group.pageError ? '重试加载' : '加载更多'}${name}"${group.loading ? ' disabled' : ''}>${group.loading ? '正在加载…' : group.pageError ? '重试加载' : '加载更多'}</button></div>` : ''}`;
  }

  function render() {
    if (!search.results) {
      results.innerHTML = empty('compass','搜索书源','找到想读的书后，可以直接加入书架。');
      return;
    }
    const anyBooks = search.results.some(group => group.books.length || group.hasMore);
    const anyErrors = search.results.some(group => group.error);
    results.innerHTML = `<div class="section-head"><h2>搜索结果 <span class="count" data-search-count></span></h2></div>
      ${search.results.map((_, index) => `<section class="search-source" data-search-source="${index}"></section>`).join('')}
      ${anyBooks ? '' : empty('search', anyErrors ? '暂时没有可显示的结果' : '没有搜到匹配的书', anyErrors ? '请稍后再试。' : '试试更短的书名，或输入作者姓名。')}`;
    updateCount();
    results.querySelectorAll('[data-search-source]').forEach((section, index) => renderGroup(section, search.results[index]));
  }

  async function loadMore(group, section, button) {
    if (group.loading || !group.hasMore || !group.nextCursor) return;
    const request = controller ??= new AbortController();
    const cursor = group.nextCursor;
    group.loading = true;
    group.pageError = '';
    section.querySelector('[data-page-error]').textContent = '';
    button.disabled = true;
    button.textContent = '正在加载…';
    try {
      const pages = await api(`/search?${new URLSearchParams({ q: search.query, source: group.id, cursor })}`, 'GET', undefined, request.signal);
      if (controller !== request || !current()) return;
      const page = pages.find(item => item.id === group.id);
      if (!page || page.error) throw new Error(page?.error ?? '没有收到这个书源的下一页。');
      group.books = appendBooks(group.books, page.books);
      group.totalCount = page.totalCount ?? group.totalCount;
      if (page.pageId) group.visitedPages.add(page.pageId);
      group.nextCursor = page.nextCursor;
      group.hasMore = Boolean(page.hasMore && page.nextCursor && !group.visitedPages.has(page.nextPageId));
    } catch (error) {
      if (controller === request && current()) group.pageError = error.message;
    } finally {
      if (controller === request && current()) {
        group.loading = false;
        const focus = document.activeElement === button;
        renderGroup(section, group);
        updateCount();
        if (focus) (section.querySelector('[data-load-more]') ?? section.querySelector('h3')).focus();
      }
    }
  }

  results.onclick = async event => {
    const button = event.target.closest('[data-result],[data-load-more]');
    if (!button) return;
    const section = button.closest('[data-search-source]');
    const group = search.results[Number(section.dataset.searchSource)];
    if (button.hasAttribute('data-load-more')) return loadMore(group, section, button);
    const book = group.books[Number(button.dataset.result)];
    button.disabled = true;
    button.textContent = '正在加入…';
    try {
      const saved = await api('/books', 'POST', { url: book.url });
      markSaved(saved);
      if (current() && search.results?.includes(group)) location.hash = bookLink(saved);
    } catch (error) {
      if (button.isConnected) {
        button.closest('article').querySelector('.warning')?.remove();
        button.parentElement.insertAdjacentHTML('beforeend', notice(error.message,'warning'));
        button.disabled = false;
        button.textContent = '重新加入';
      }
    }
  };

  function resetIfChanged() {
    if (query.value.trim() === search.query && source.value === search.source) return;
    cancelPending();
    search.query = query.value.trim();
    search.source = source.value;
    search.results = null;
    submit.disabled = false;
    render();
  }
  query.oninput = resetIfChanged;
  source.onchange = resetIfChanged;
  form.onsubmit = async event => {
    event.preventDefault();
    resetIfChanged();
    if (!search.query) return;
    cancelPending();
    const request = controller = new AbortController();
    search.results = null;
    submit.disabled = true;
    results.innerHTML = notice('正在搜索…');
    try {
      const data = await api(`/search?${new URLSearchParams({ q: search.query, source: search.source })}`, 'GET', undefined, request.signal);
      if (controller === request && current()) {
        search.results = data.map(group => ({
          ...group, books: appendBooks([], group.books), visitedPages: new Set(group.pageId ? [group.pageId] : []),
        }));
        render();
      }
    } catch (error) {
      if (controller === request && current()) results.innerHTML = notice(error.message, 'warning');
    } finally {
      if (controller === request && current()) submit.disabled = false;
    }
  };
  render();
  return cancelPending;
}
