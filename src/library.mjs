import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const imageTypes = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };
export const assetName = /^[a-f0-9]{64}\.(?:jpg|png|gif|webp)$/u;

export function openLibrary(directory) {
  const assets = join(directory, 'assets');
  mkdirSync(assets, { recursive: true });
  const db = new DatabaseSync(join(directory, 'library.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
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
  const book = (id) => db.prepare('SELECT * FROM book_progress WHERE id = ?').get(id);
  const chapterRows = (id) => db.prepare('SELECT * FROM chapters WHERE book_id = ? ORDER BY position').all(id);

  return {
    assets, book, chapterRows,
    close: () => db.close(),
    list: () => db.prepare('SELECT * FROM book_progress ORDER BY id DESC').all(),
    find: (source, key) => db.prepare('SELECT * FROM book_progress WHERE source = ? AND source_key = ?').get(source, key),
    add(source, catalog) {
      return transaction(() => {
        const existing = db.prepare('SELECT id FROM books WHERE source = ? AND source_key = ?').get(source, catalog.key);
        if (existing) return book(existing.id);
        const result = db.prepare('INSERT INTO books (uuid,source,source_key,url,title,author,cover_url) VALUES (?,?,?,?,?,?,?)')
          .run(randomUUID(), source, catalog.key, catalog.url, catalog.title, catalog.author, catalog.cover ?? null);
        const id = Number(result.lastInsertRowid);
        const insert = db.prepare('INSERT INTO chapters (book_id,source_key,part,part_index,position,title,url) VALUES (?,?,?,?,?,?,?)');
        for (const chapter of catalog.chapters) insert.run(id, chapter.key, chapter.part, chapter.partIndex, chapter.position, chapter.title, chapter.url);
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
        db.prepare('INSERT OR IGNORE INTO chapter_revisions (chapter_id,version,content) VALUES (?,1,?)').run(id, content);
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
    chapter(id, chapterId) {
      return db.prepare(`SELECT c.*, (SELECT content FROM chapter_revisions WHERE chapter_id=c.id ORDER BY version DESC LIMIT 1) AS content,
        (SELECT id FROM chapters WHERE book_id=c.book_id AND position=c.position-1 AND status='ready') AS previous,
        (SELECT id FROM chapters WHERE book_id=c.book_id AND position=c.position+1 AND status='ready') AS next
        FROM chapters c WHERE c.book_id=? AND c.id=? AND c.status='ready'`).get(id, chapterId);
    },
    readPosition(id, chapterId, position) {
      db.prepare(`UPDATE books SET reading_chapter=?,reading_position=? WHERE id=?
        AND EXISTS (SELECT 1 FROM chapters WHERE id=? AND book_id=? AND status='ready')`).run(chapterId, position, id, chapterId, id);
    },
    manuscript(id) {
      return db.prepare(`SELECT c.*, (SELECT content FROM chapter_revisions WHERE chapter_id=c.id ORDER BY version DESC LIMIT 1) AS content
        FROM chapters c WHERE c.book_id=? ORDER BY c.position`).all(id);
    },
  };
}

async function saveImage(library, source, url) {
  const response = await source.image(url);
  const extension = imageTypes[response.headers.get('content-type')?.split(';')[0]];
  if (!extension || !response.body) { await response.body?.cancel(); throw new Error('图片格式不受支持。'); }
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 10 * 1024 * 1024) throw new Error('图片超过 10 MB。');
    parts.push(chunk);
  }
  if (!size) throw new Error('图片为空。');
  const bytes = Buffer.concat(parts);
  const filename = `${createHash('sha256').update(bytes).digest('hex')}.${extension}`;
  const temporary = join(library.assets, `${filename}.${randomUUID()}.tmp`);
  await writeFile(temporary, bytes, { flag: 'wx' });
  await rename(temporary, join(library.assets, filename));
  return filename;
}

export function createImporter(library, sources, { workers = 4, retryDelay = 1500 } = {}) {
  let active;
  async function fill(book) {
    const source = sources.get(book.source);
    library.status(book.id, 'importing');
    if (book.cover_url && !book.cover) {
      try { library.setCover(book.id, await saveImage(library, source, book.cover_url)); }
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
              content = content.replaceAll(`src="${marker}"`, `src="/assets/${await saveImage(library, source, url)}"`);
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
