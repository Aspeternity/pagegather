import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { downloadAsset } from './assets.mjs';
import { ManuscriptError } from './manuscript.mjs';
import { createBookSearch } from './book-search.mjs';
import { load } from 'cheerio';
import { readingBlockSelector } from '../public/reading-passages.js';

export function openLibrary(directory) {
  const assets = join(directory, 'assets');
  mkdirSync(assets, { recursive: true });
  const db = new DatabaseSync(join(directory, 'library.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS collection_settings (id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS books (
      id INTEGER PRIMARY KEY, uuid TEXT NOT NULL, source TEXT NOT NULL, source_key TEXT NOT NULL,
      url TEXT NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL, cover_url TEXT, cover TEXT,
      status TEXT NOT NULL DEFAULT 'queued', reading_chapter INTEGER, reading_position REAL NOT NULL DEFAULT 0,
      UNIQUE(source, source_key)
    );
    CREATE TABLE IF NOT EXISTS chapters (
      id INTEGER PRIMARY KEY, book_id INTEGER NOT NULL REFERENCES books(id), source_key TEXT NOT NULL,
      part TEXT NOT NULL, part_index INTEGER NOT NULL, position INTEGER NOT NULL,
      title TEXT NOT NULL, url TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT,
      UNIQUE(book_id, source_key), UNIQUE(book_id, position)
    );
    CREATE TABLE IF NOT EXISTS chapter_revisions (
      chapter_id INTEGER NOT NULL REFERENCES chapters(id), version INTEGER NOT NULL, content TEXT NOT NULL,
      PRIMARY KEY(chapter_id, version)
    );
    CREATE VIEW IF NOT EXISTS book_progress AS SELECT books.*,
      COUNT(chapters.id) AS total, SUM(CASE WHEN chapters.status='ready' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN chapters.status='error' THEN 1 ELSE 0 END) AS failed
      FROM books LEFT JOIN chapters ON chapters.book_id=books.id GROUP BY books.id;
  `);
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  transaction(() => {
    if (db.prepare('PRAGMA user_version').get().user_version === 0) db.exec(`
      ALTER TABLE books ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE books ADD COLUMN indent INTEGER NOT NULL DEFAULT 2;
      ALTER TABLE books ADD COLUMN line_height REAL NOT NULL DEFAULT 1.7;
      ALTER TABLE books ADD COLUMN paragraph_gap REAL NOT NULL DEFAULT 0.65;
      ALTER TABLE chapter_revisions ADD COLUMN title TEXT;
      ALTER TABLE chapter_revisions ADD COLUMN created_at TEXT;
      UPDATE chapter_revisions SET title=(SELECT title FROM chapters WHERE id=chapter_id);
      PRAGMA user_version = 1;
    `);
    if (db.prepare('PRAGMA user_version').get().user_version === 1) db.exec(`
      ALTER TABLE books ADD COLUMN last_read_at TEXT;
      PRAGMA user_version = 2;
    `);
    if (db.prepare('PRAGMA user_version').get().user_version === 2) db.exec(`
      ALTER TABLE books ADD COLUMN reading_anchor TEXT;
      CREATE TABLE bookmarks (
        id INTEGER PRIMARY KEY, chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
        paragraph INTEGER NOT NULL, excerpt TEXT NOT NULL, UNIQUE(chapter_id, paragraph)
      );
      PRAGMA user_version = 3;
    `);
    if (db.prepare('PRAGMA user_version').get().user_version === 3) db.exec(`
      ALTER TABLE books ADD COLUMN finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0,1));
      PRAGMA user_version = 4;
    `);
  });
  const book = (id) => db.prepare('SELECT * FROM book_progress WHERE id = ?').get(id);
  const chapterRows = (id) => db.prepare('SELECT * FROM chapters WHERE book_id = ? ORDER BY position').all(id);
  const savedChapter = (id, chapterId) => db.prepare(`SELECT c.*, r.content, r.version,
    (SELECT id FROM chapters WHERE book_id=c.book_id AND position=c.position-1 AND status='ready') AS previous,
    (SELECT id FROM chapters WHERE book_id=c.book_id AND position=c.position+1 AND status='ready') AS next
    FROM chapters c JOIN chapter_revisions r ON r.chapter_id=c.id
    WHERE c.book_id=? AND c.id=? AND c.status='ready' ORDER BY r.version DESC LIMIT 1`).get(id, chapterId);
  const bump = (id) => db.prepare('UPDATE books SET revision=revision+1 WHERE id=?').run(id);
  const revision = (id, chapterId, version) => db.prepare(`SELECT r.title,r.content,r.version,r.created_at FROM chapter_revisions r JOIN chapters c ON r.chapter_id=c.id
    WHERE c.book_id=? AND c.id=? AND r.version=?`).get(id, chapterId, version);
  function editable(id, version) {
    const current = db.prepare('SELECT * FROM books WHERE id=?').get(id);
    if (!current) throw new ManuscriptError('书籍不存在。', 404);
    if (current.status !== 'ready') throw new ManuscriptError('整本书入库后即可编辑。', 409);
    if (version !== undefined && version !== current.revision) throw new ManuscriptError('书稿已在其他页面更新，请刷新后重试。', 409);
    return current;
  }
  function saveRevision(id, chapterId, version, replacement) {
    editable(id);
    const chapter = savedChapter(id, chapterId);
    if (!chapter) throw new ManuscriptError('章节不存在。', 404);
    if (version !== chapter.version) throw new ManuscriptError('本章已在其他页面更新，请刷新后重试。', 409);
    if (chapter.title === replacement.title && chapter.content === replacement.content) return chapter;
    db.prepare('INSERT INTO chapter_revisions (chapter_id,version,content,title,created_at) VALUES (?,?,?,?,?)')
      .run(chapterId, version + 1, replacement.content, replacement.title, new Date().toISOString());
    db.prepare('UPDATE chapters SET title=? WHERE id=?').run(replacement.title, chapterId);
    bump(id);
    return savedChapter(id, chapterId);
  }
  function insertChapters(id, rows, local) {
    const insert = db.prepare('INSERT INTO chapters (book_id,source_key,part,part_index,position,title,url,status) VALUES (?,?,?,?,?,?,?,?)');
    const initial = db.prepare('INSERT INTO chapter_revisions (chapter_id,version,content,title) VALUES (?,1,?,?)');
    for (const chapter of rows) {
      const result = insert.run(id, chapter.key, chapter.part, chapter.partIndex, chapter.position, chapter.title, chapter.url, local ? 'ready' : 'pending');
      if (local) initial.run(result.lastInsertRowid, chapter.content, chapter.title);
    }
  }

  return {
    assets, book, chapterRows, revision,
    engineSettings: () => JSON.parse(db.prepare('SELECT config FROM collection_settings WHERE id=1').get()?.config ?? 'null'),
    saveEngineSettings: (config) => db.prepare('INSERT INTO collection_settings VALUES (1,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config').run(JSON.stringify(config)),
    readerState: (id) => db.prepare('SELECT revision,status,reading_chapter,reading_position,reading_anchor FROM books WHERE id=?').get(id),
    close: () => db.close(),
    list: () => db.prepare(`SELECT b.*, c.title AS bookmark_title, c.position AS bookmark_position
      FROM book_progress b LEFT JOIN chapters c ON c.id=b.reading_chapter AND c.book_id=b.id
      ORDER BY b.id DESC`).all(),
    find: (source, key) => db.prepare('SELECT * FROM book_progress WHERE source = ? AND source_key = ?').get(source, key),
    add(source, catalog) {
      return transaction(() => {
        const existing = db.prepare('SELECT id FROM books WHERE source = ? AND source_key = ?').get(source, catalog.key);
        if (existing) return book(existing.id);
        const result = db.prepare('INSERT INTO books (uuid,source,source_key,url,title,author,cover_url) VALUES (?,?,?,?,?,?,?)')
          .run(randomUUID(), source, catalog.key, catalog.url, catalog.title, catalog.author, catalog.cover ?? null);
        const id = Number(result.lastInsertRowid);
        insertChapters(id, catalog.chapters, false);
        return book(id);
      });
    },
    addLocal(document) {
      return transaction(() => {
        const existing = db.prepare("SELECT id FROM books WHERE source='local' AND source_key=?").get(document.key);
        if (existing) return book(existing.id);
        const result = db.prepare("INSERT INTO books (uuid,source,source_key,url,title,author,cover,status) VALUES (?,'local',?,'',?,?,?,'ready')")
          .run(randomUUID(), document.key, document.title, document.author, document.cover ?? null);
        const id = Number(result.lastInsertRowid);
        insertChapters(id, document.chapters, true);
        return book(id);
      });
    },
    editBook(id, version, changes) {
      return transaction(() => {
        editable(id, version);
        db.prepare('UPDATE books SET title=?,author=?,indent=?,line_height=?,paragraph_gap=?,revision=revision+1 WHERE id=?')
          .run(changes.title, changes.author, changes.indent, changes.line_height, changes.paragraph_gap, id);
        return book(id);
      });
    },
    replaceCover(id, version, cover) {
      return transaction(() => {
        editable(id, version);
        db.prepare('UPDATE books SET cover=?,revision=revision+1 WHERE id=?').run(cover, id);
        return book(id);
      });
    },
    revisions(id, chapterId) {
      return db.prepare(`SELECT r.version,r.title,r.created_at FROM chapter_revisions r JOIN chapters c ON r.chapter_id=c.id
        WHERE c.book_id=? AND c.id=? ORDER BY r.version DESC`).all(id, chapterId);
    },
    editChapter(id, chapterId, version, replacement) {
      return transaction(() => saveRevision(id, chapterId, version, replacement));
    },
    restoreChapter(id, chapterId, version, historicalVersion) {
      return transaction(() => {
        const previous = revision(id, chapterId, historicalVersion);
        if (!previous) throw new ManuscriptError('这个历史版本不存在。', 404);
        return saveRevision(id, chapterId, version, previous);
      });
    },
    moveChapter(id, chapterId, version, position) {
      return transaction(() => {
        editable(id, version);
        const chapter = savedChapter(id, chapterId);
        if (!chapter) throw new ManuscriptError('章节不存在。', 404);
        if (chapter.position === position) return book(id);
        const rows = db.prepare('SELECT id,part_index,position FROM chapters WHERE book_id=? AND position BETWEEN ? AND ? ORDER BY position')
          .all(id, Math.min(chapter.position, position), Math.max(chapter.position, position));
        if (rows.length !== Math.abs(chapter.position - position) + 1 || rows.some((row) => row.part_index !== chapter.part_index)) {
          throw new ManuscriptError('请选择同一卷内的章节位置。');
        }
        const update = db.prepare('UPDATE chapters SET position=? WHERE id=?');
        for (const row of rows) update.run(-row.position, row.id);
        const shift = position > chapter.position ? -1 : 1;
        for (const row of rows) update.run(row.id === chapterId ? position : row.position + shift, row.id);
        bump(id);
        return book(id);
      });
    },
    recover: () => db.prepare("UPDATE books SET status='queued' WHERE status='importing'").run(),
    next: () => db.prepare("SELECT * FROM books WHERE status='queued' ORDER BY id LIMIT 1").get(),
    status: (id, status) => db.prepare('UPDATE books SET status=? WHERE id=?').run(status, id),
    pending: (id) => db.prepare("SELECT * FROM chapters WHERE book_id=? AND status='pending' ORDER BY position").all(id),
    setCover: (id, cover) => db.prepare('UPDATE books SET cover=? WHERE id=?').run(cover, id),
    saveChapter(id, content) {
      transaction(() => {
        db.prepare('INSERT OR IGNORE INTO chapter_revisions (chapter_id,version,content,title) SELECT id,1,?,title FROM chapters WHERE id=?').run(content, id);
        db.prepare("UPDATE chapters SET status='ready', error=NULL WHERE id=?").run(id);
      });
    },
    fail: (id, error) => db.prepare("UPDATE chapters SET status='error', error=? WHERE id=?").run(error, id),
    retry(id) {
      return transaction(() => {
        const result = db.prepare("UPDATE chapters SET status='pending',error=NULL WHERE book_id=? AND status='error'").run(id);
        if (result.changes) db.prepare("UPDATE books SET status='queued' WHERE id=?").run(id);
        return book(id);
      });
    },
    chapter: savedChapter,
    search: createBookSearch(db),
    setFinished(id, finished) {
      const result = db.prepare('UPDATE books SET finished=? WHERE id=?').run(Number(finished),id);
      if (!result.changes) throw new ManuscriptError('书籍不存在。',404);
    },
    readPosition(id, chapterId, position, anchor = null) {
      db.prepare(`UPDATE books SET reading_chapter=?,reading_position=?,reading_anchor=?,last_read_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?
        AND EXISTS (SELECT 1 FROM chapters WHERE id=? AND book_id=? AND status='ready')`).run(chapterId, position, anchor && JSON.stringify(anchor), id, chapterId, id);
    },
    bookmarks(id) {
      const rows=db.prepare(`SELECT b.*,c.title FROM bookmarks b JOIN chapters c ON c.id=b.chapter_id
        WHERE c.book_id=? ORDER BY c.position,b.paragraph`).all(id);
      let chapterId, blocks;
      for (const row of rows) {
        if (row.excerpt.trim()) continue;
        if (chapterId!==row.chapter_id) {
          chapterId=row.chapter_id;
          const $=load(savedChapter(id,chapterId)?.content || '',{},false);
          const leaves=$(readingBlockSelector).filter((_,el)=>!$(el).find(readingBlockSelector).length);
          blocks=(leaves.length ? leaves : $.root()).toArray().map(el=>({
            text:$(el).text().trim().slice(0,100), image:$(el).find('img').length>0
          }));
        }
        const block=blocks[row.paragraph];
        if (!block) continue;
        if (block.text) row.context_excerpt=block.text;
        else if (block.image) row.context_label='插图';
        else {
          const next=blocks.find((b,i)=>i>row.paragraph && b.text);
          const neighbour=next || blocks.findLast((b,i)=>i<row.paragraph && b.text);
          if (neighbour) {
            row.context_label=next ? '下文' : '上文';
            row.context_excerpt=neighbour.text;
          }
        }
      }
      return rows;
    },
    addBookmark(id, chapter, paragraph, excerpt) {
      const row = db.prepare(`INSERT INTO bookmarks(chapter_id,paragraph,excerpt)
        SELECT id,?,? FROM chapters WHERE book_id=? AND id=? AND status='ready'
        ON CONFLICT(chapter_id,paragraph) DO UPDATE SET excerpt=excluded.excerpt RETURNING id`).get(paragraph, excerpt, id, chapter);
      if (!row) throw new ManuscriptError('章节尚未入库。',404);
      return row;
    },
    removeBookmark(id, bookmark) {
      db.prepare('DELETE FROM bookmarks WHERE id=? AND chapter_id IN (SELECT id FROM chapters WHERE book_id=?)').run(bookmark,id);
    },
    manuscript(id) {
      return db.prepare(`SELECT c.*, (SELECT content FROM chapter_revisions WHERE chapter_id=c.id ORDER BY version DESC LIMIT 1) AS content
        FROM chapters c WHERE c.book_id=? ORDER BY c.position`).all(id);
    },
  };
}

export function createImporter(library, sources, { workers = 4, retryDelay = 1500 } = {}) {
  let active;
  const saveImage = async (source, url) => downloadAsset(library.assets, await source.image(url));
  async function fill(book) {
    const source = sources.get(book.source);
    library.status(book.id, 'importing');
    if (book.cover_url && !book.cover) {
      try { library.setCover(book.id, await saveImage(source, book.cover_url)); }
      catch (error) { console.warn(`Cover for ${book.id}: ${error.message}`); }
    }
    const chapters = library.pending(book.id);
    let index = 0;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (index < chapters.length) {
        const chapter = chapters[index++];
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const result = await source.chapter({ ...chapter, key: chapter.source_key });
            let content = result.content;
            for (const [marker, url] of result.images ?? []) {
              content = content.replaceAll(`src="${marker}"`, `src="/assets/${await saveImage(source, url)}"`);
            }
            library.saveChapter(chapter.id, content);
            break;
          } catch (error) {
            if (attempt === 0) await delay(retryDelay);
            else library.fail(chapter.id, error.message.slice(0, 300));
          }
        }
      }
    }));
    library.status(book.id, library.book(book.id).failed ? 'attention' : 'ready');
  }
  return {
    kick() {
      if (active) return active;
      active = (async () => {
        let book;
        while ((book = library.next())) await fill(book);
      })().finally(() => { active = undefined; });
      return active;
    },
  };
}
