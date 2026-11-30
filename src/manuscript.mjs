import { load } from 'cheerio';
import sanitize from 'sanitize-html';
import { assetPath } from './assets.mjs';

export class ManuscriptError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export const escapeMarkup = (value) => String(value)
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/gu, '')
  .replace(/[&<>"']/gu, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;' })[char]);

export function prose(html) {
  return sanitize(html.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/gu, ''), {
    allowedTags: ['p', 'div', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'hr', 'b', 'strong', 'em', 'i', 'u', 's', 'small', 'sub', 'sup', 'ruby', 'rt', 'rp', 'img', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li'],
    allowedAttributes: { img: ['src', 'alt'] },
    allowedClasses: { p: ['chapter', 'center', 'right', 'divider'], div: ['chapter', 'center', 'right', 'divider'] },
    exclusiveFilter: (frame) => frame.tag === 'img' && !assetPath.test(frame.attribs.src ?? ''),
  });
}

export function validateProse(html) {
  if (typeof html !== 'string' || html.length > 1024 * 1024) throw new ManuscriptError('单章正文最多 1 MB。');
  const clean = prose(html);
  const $ = load(clean, {}, false);
  if (!$.root().text().trim() && !$('img').length) throw new ManuscriptError('章节正文不能为空。');
  return clean;
}

export function layoutFor(book) {
  return {
    indent: book.indent === 0 ? 0 : 2,
    line_height: [1.5, 1.7, 1.9].includes(book.line_height) ? book.line_height : 1.7,
    paragraph_gap: [0.35, 0.65, 1].includes(book.paragraph_gap) ? book.paragraph_gap : 0.65,
  };
}

export function createText(book, chapters, {paragraphs = 'single'} = {}) {
  const sections = [[book.title, book.author].filter(Boolean).join('\n')];
  let partIndex;
  for (const chapter of chapters) {
    if (chapter.part && partIndex !== chapter.part_index) sections.push(chapter.part);
    partIndex = chapter.part_index;
    const $ = load(chapter.content, {}, false);
    $('rt,rp').remove();
    $('img').each((_, node) => $(node).replaceWith($('<span>').text($(node).attr('alt') || '')));
    // NUL cannot occur in sanitized prose. Keep block boundaries distinct from a line break.
    $('p,div,h2,h3,h4,h5,h6,li,blockquote,pre').after($('<span>').text('\u0000'));
    $('br').replaceWith('\n');
    const text = $.root().text().split('\u0000')
      .map((block) => block.split('\n').map((line) => line.trim()).filter(Boolean).join('\n'))
      .filter(Boolean).join(paragraphs === 'blank' ? '\n\n' : '\n');
    sections.push(`${chapter.title}\n\n${text}`.trimEnd());
  }
  return Buffer.from(`${sections.join('\n\n')}\n`, 'utf8');
}
