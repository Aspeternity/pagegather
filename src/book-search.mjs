import { load } from 'cheerio';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { readingPassages } from '../public/reading-passages.js';

const pageSize = 30;
const cacheLimit = 12_000_000;

export function createBookSearch(db) {
  const chapters = db.prepare(`SELECT c.id,c.title,c.position,
    (SELECT MAX(version) FROM chapter_revisions WHERE chapter_id=c.id) AS version
    FROM chapters c WHERE c.book_id=? AND c.status='ready' AND c.position>=? ORDER BY c.position`);
  const content = db.prepare('SELECT content FROM chapter_revisions WHERE chapter_id=? AND version=?');
  const cache = new Map();
  let cachedSize = 0;

  function paragraphs(row) {
    const key = row.id+':'+row.version;
    let entry = cache.get(key);
    if (entry) {
      cache.delete(key);
    } else {
      const html = content.get(row.id,row.version)?.content || '';
      const texts = readingPassages(load(html,{},false).root()[0]).map(p => p.text);
      entry = {texts, size:html.length + texts.length*32 + 1};
      while (cache.size && cachedSize+entry.size>cacheLimit) {
        const oldest = cache.keys().next().value;
        cachedSize -= cache.get(oldest).size;
        cache.delete(oldest);
      }
      cachedSize += entry.size;
    }
    cache.set(key,entry);
    return entry.texts;
  }

  return async function search(book,query,after,signal) {
    const [start,previous] = after ? after.split(':').map(Number) : [1,-1];
    const results = [];
    let next = null, lastYield = performance.now();
    for (const row of chapters.all(book,start)) {
      if (performance.now()-lastYield>=12) {
        await yieldTurn();
        lastYield = performance.now();
      }
      if (signal?.aborted) break;
      const texts = paragraphs(row);
      for (let i=row.position===start ? previous+1 : 0; i<texts.length; i++) {
        const text = texts[i];
        const at = text.indexOf(query);
        if (at<0) continue;
        if (results.length===pageSize) return {results,next};
        results.push({chapter:row.id,title:row.title,version:row.version,passage:i,
          before:(at>30?'…':'')+text.slice(Math.max(0,at-30),at),
          match:query, after:text.slice(at+query.length,at+query.length+45)+(at+query.length+45<text.length?'…':'')});
        next = row.position+':'+i;
      }
    }
    return {results,next:null};
  };
}
