const paths = {
  settings: '<path d="M3 6h7m4 0h7M3 12h11m4 0h3M3 18h3m4 0h11"/><circle cx="12" cy="6" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="8" cy="18" r="2"/>',
  library: '<path d="M3 4h4v16H3zm6 0h4v16H9zm5.8 1.4 3.7-.9 3.6 14.7-3.7.9z"/>',
  book: '<path d="M12 6c-3-2-6-2-10-2v14c4 0 7 0 10 2 3-2 6-2 10-2V4c-4 0-7 0-10 2zm0 0v14"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m16 8-2.7 5.3L8 16l2.7-5.3z"/>',
  down: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  arrow: '<path d="M4 12h15m-5-5 5 5-5 5"/>',
  back: '<path d="M20 12H5m5-5-5 5 5 5"/>',
  right: '<path d="m9 5 7 7-7 7"/>',
  bookmark: '<path d="M6 4h12v17l-6-4-6 4z"/>',
  external: '<path d="M13 4h7v7m0-7L10 14m0-9H4v15h15v-6"/>',
  file: '<path d="M5 3h9l5 5v13H5zm9 0v6h5M8 13h8m-8 4h6"/>',
  link: '<path d="m10 14 4-4m-5 7-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m0 8a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-1 1"/>',
  pen: '<path d="m13.5 6.5 4 4M4 20l4.8-1 12-12-4-4-12 12z"/>',
  upload: '<path d="M12 16V3m-5 5 5-5 5 5M4 16v5h16v-5"/>',
  check: '<path d="m5 12 4 4 10-10"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.1m-.1 6h.1m-.1 6h.1"/>',
};
export const icon = (name) => `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
export const escape = (value) => String(value ?? '').replace(/[&<>"']/gu, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
export const bookLink = (book) => `#book/${book.id}`;
export const chapterLink = (book, chapter) => `#read/${book.id}/${chapter}`;
export const notice = (text, kind = '') => `<p class="notice ${kind}" role="status">${escape(text)}</p>`;
export const stateLabel = (book) => ({ queued:'等待导入', importing:'正在导入', attention:'有章节待补抓', ready:'已入库' })[book.status] ?? book.status;
export const pending = (book) => book.status === 'queued' || book.status === 'importing';
export const sourceNames = new Map();
export const label = (book) => book.source === 'local' ? '本地文件' : (sourceNames.get(book.source) ?? book.source);
export const author = (book) => escape(book.author || '作者未知');
export const empty = (symbol, title, hint) => `<div class="empty">${icon(symbol)}<h3>${escape(title)}</h3><p>${escape(hint)}</p></div>`;
export const searchField = (id, placeholder, value = '') => `<label class="field-icon">${icon('search')}<input type="search" id="${id}" name="q" aria-label="${escape(placeholder)}" placeholder="${escape(placeholder)}" value="${escape(value)}"></label>`;

export function cover(book, remote = false) {
  const src = remote ? book.cover : (book.cover && `/assets/${book.cover}`);
  const image = src ? `<img loading="lazy" src="${escape(src)}" alt="">` : '';
  return `<span class="cover" aria-hidden="true"><span>${escape(book.title)}</span>${image}</span>`;
}

export async function api(path, method = 'GET', body, signal) {
  const options = { method, signal };
  if (body !== undefined) {
    options.headers = { 'Content-Type':'application/json' };
    options.body = JSON.stringify(body);
    options.keepalive = path.endsWith('/position');
  }
  const response = await fetch(`/api${path}`, options);
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '请求失败。');
  return data;
}

export async function upload(path, file, method = 'POST') {
  const response = await fetch(`/api${path}`, { method, headers:{ 'Content-Type':'application/octet-stream', 'X-File-Name':encodeURIComponent(file.name) }, body:file });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '导入失败。');
  return data;
}
