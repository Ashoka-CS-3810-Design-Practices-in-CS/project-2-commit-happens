// Filling in catalogue gaps from Google Books, by ISBN.
//
// The holdings register has titles, authors, ISBNs and call numbers but no
// publication years, publishers or descriptions. This looks each ISBN up in
// the Google Books API and fills ONLY fields that are empty:
//   edition.pub_year, edition.publisher, book.description,
//   book authors (only when the book has none, e.g. a NEEDS_REVIEW record)
// Nothing a librarian entered is ever overwritten. A missing cover is taken
// from Google Books (by ISBN, or by an exact title + author match when there is
// no ISBN), falling back to Open Library; it is downloaded and stored like an
// uploaded cover, so readers' browsers never call Google.
//
//   librarian, one edition:  POST /api/editions/:id/enrich
//   everything, in bulk:     npm run enrich:google [-- --limit 200]
//
// Every attempt is written to audit_log (action 'edition.enrich'), found or
// not, so the bulk run skips editions it has already tried and stays well
// inside the free daily quota (about 1,000 requests).

import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { query, withTx } from '../db.js';
import { AppError, log, notFound } from '../http.js';
import { fetchOpenLibraryCover, refreshEditions, saveCover, setBookAuthors } from './catalogue.js';

let fetchImpl = (...args) => fetch(...args);
export function setFetchForTests(fn) { fetchImpl = fn ?? ((...args) => fetch(...args)); }

const stripHtml = (s) => String(s || '')
  .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\n{3,}/g, '\n\n').trim();

const norm = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/^(the|a|an) /, '').trim();

// Google's cover links are http and carry a page-curl effect; ask for the plain https image.
function coverLink(imageLinks) {
  const raw = imageLinks?.thumbnail || imageLinks?.smallThumbnail;
  if (!raw) return null;
  return raw.replace(/^http:/, 'https:').replace(/&edge=curl/, '');
}

// Looks a book up by ISBN, or (when there is no ISBN) by title and author.
// Returns { title, authors, publisher, year, description, image } or null.
// A title search only counts when the titles really match, and is used for
// the cover alone (never for metadata), so a near miss cannot corrupt a record.
export async function lookupGoogleBooks(isbnOrQuery) {
  if (!config.googleBooksKey) {
    throw new AppError(503, 'enrich_unavailable', 'Google Books is not set up on this server (GOOGLE_BOOKS_API_KEY).');
  }
  const byTitle = typeof isbnOrQuery === 'object';
  const q = byTitle
    ? `intitle:"${String(isbnOrQuery.title).replace(/"/g, '').slice(0, 120)}"${isbnOrQuery.author ? `+inauthor:"${isbnOrQuery.author.split(' ').pop().replace(/"/g, '')}"` : ''}`
    : `isbn:${isbnOrQuery}`;
  const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=${byTitle ? 5 : 1}&key=${encodeURIComponent(config.googleBooksKey)}`;
  let res;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
  } catch (err) {
    throw new AppError(502, 'enrich_unreachable', `Google Books could not be reached (${err.message}). Try again later.`);
  }
  if (res.status === 429) throw new AppError(503, 'enrich_quota', 'The daily Google Books quota is used up. Try again tomorrow.');
  if (!res.ok) throw new AppError(502, 'enrich_failed', `Google Books answered with HTTP ${res.status}.`);
  const data = await res.json();
  let info = data.items?.[0]?.volumeInfo;
  if (byTitle) {
    const want = norm(isbnOrQuery.title);
    info = (data.items || []).map((i) => i.volumeInfo).find((v) => {
      const got = norm(v?.title);
      return got && want && (got === want || got.startsWith(`${want} `) || want.startsWith(`${got} `)) && v.imageLinks;
    });
  }
  if (!info) return null;
  const year = /\b(1[0-9]{3}|20[0-9]{2}|2100)\b/.exec(String(info.publishedDate || ''))?.[1];
  return {
    title: info.title || null,
    authors: (info.authors || []).map((a) => String(a).trim()).filter(Boolean).slice(0, 10),
    publisher: info.publisher ? String(info.publisher).trim().slice(0, 200) : null,
    year: year ? Number(year) : null,
    description: info.description ? stripHtml(info.description).slice(0, 4000) : null,
    image: coverLink(info.imageLinks),
  };
}

// Downloads the Google Books cover and stores it like any other cover (ER6 checks apply).
async function saveGoogleCover(actor, editionId, imageUrl) {
  try {
    const res = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return 'none';
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 1000) return 'none'; // a 1x1 or "no image" stub
    await saveCover(actor, editionId, { buffer, source: 'books.google.com', licence: 'Google Books cover image; see Google Books API terms' });
    return 'saved';
  } catch (err) {
    log('warn', 'google cover failed; trying Open Library', { edition: editionId, err: err.message });
    return 'failed';
  }
}

export async function enrichEdition(actor, editionId, { cover = true } = {}) {
  const ed = (await query(
    `SELECT e.id, e.isbn, e.book_id, e.cover_image_id, b.title,
            (SELECT a.name FROM book_author ba JOIN author a ON a.id = ba.author_id WHERE ba.book_id = b.id ORDER BY ba.position LIMIT 1) AS author
       FROM edition e JOIN book b ON b.id = e.book_id WHERE e.id = $1 AND e.removed_at IS NULL`,
    [editionId],
  )).rows[0];
  if (!ed) throw notFound('That edition does not exist.');

  // Metadata only from an exact ISBN match; a title match may supply the cover.
  const found = ed.isbn ? await lookupGoogleBooks(ed.isbn) : null;
  const coverMatch = found?.image ? found : (!ed.cover_image_id && cover ? await lookupGoogleBooks({ title: ed.title, author: ed.author }) : null);

  const filled = await withTx(async (client) => {
    const e = (await client.query('SELECT pub_year, publisher FROM edition WHERE id = $1 FOR UPDATE', [editionId])).rows[0];
    const b = (await client.query('SELECT description FROM book WHERE id = $1 FOR UPDATE', [ed.book_id])).rows[0];
    const hasAuthors = (await client.query('SELECT 1 FROM book_author WHERE book_id = $1 LIMIT 1', [ed.book_id])).rowCount > 0;
    const changes = [];
    if (found) {
      if (e.pub_year == null && found.year) {
        await client.query('UPDATE edition SET pub_year = $2 WHERE id = $1', [editionId, found.year]);
        changes.push('pub_year');
      }
      if (!e.publisher && found.publisher) {
        await client.query('UPDATE edition SET publisher = $2 WHERE id = $1', [editionId, found.publisher]);
        changes.push('publisher');
      }
      if (!b.description && found.description) {
        await client.query('UPDATE book SET description = $2 WHERE id = $1', [ed.book_id, found.description]);
        changes.push('description');
      }
      if (!hasAuthors && found.authors.length) {
        await setBookAuthors(client, ed.book_id, found.authors);
        changes.push('authors');
      }
      if (changes.length) await refreshEditions(client, ed.book_id);
    }
    await client.query(
      'INSERT INTO audit_log (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5)',
      [actor?.id ?? null, 'edition.enrich', 'edition', editionId, JSON.stringify({ source: 'books.google.com', isbn: ed.isbn, found: Boolean(found), cover_match: coverMatch ? (coverMatch === found ? 'isbn' : 'title') : null, filled: changes })],
    );
    return changes;
  });

  let coverResult = ed.cover_image_id ? 'kept' : 'skipped';
  let coverSource = null;
  if (cover && !ed.cover_image_id) {
    coverResult = coverMatch?.image ? await saveGoogleCover(actor, editionId, coverMatch.image) : 'none';
    if (coverResult === 'saved') coverSource = 'books.google.com';
    else if (ed.isbn) {
      coverResult = await fetchOpenLibraryCover(actor, editionId, ed.isbn, { fetchImpl });
      if (coverResult === 'saved') coverSource = 'covers.openlibrary.org';
    }
  }
  const status = (await query('SELECT record_status FROM edition WHERE id = $1', [editionId])).rows[0].record_status;
  return { edition_id: editionId, book_id: ed.book_id, found: Boolean(found), filled, cover: coverResult, cover_source: coverSource, record_status: status };
}

// Bulk: every active edition with an ISBN and a gap that has not been tried yet.
export async function enrichAll({ actorId = null, limit = 900, delayMs = 250, cover = true, quiet = false } = {}) {
  const say = (...a) => { if (!quiet) console.log(...a); };
  const { rows } = await query(
    `SELECT e.id FROM edition e JOIN book b ON b.id = e.book_id
      WHERE e.removed_at IS NULL
        AND (e.cover_image_id IS NULL OR (e.isbn IS NOT NULL AND (e.pub_year IS NULL OR e.publisher IS NULL OR b.description = '' OR e.cover_image_id IS NULL
             OR NOT EXISTS (SELECT 1 FROM book_author ba WHERE ba.book_id = b.id))))
        AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'edition.enrich' AND a.entity_id = e.id)
      ORDER BY e.id LIMIT $1`,
    [limit],
  );
  const stats = { tried: 0, found: 0, filled: 0, covers: 0, errors: 0 };
  for (const { id } of rows) {
    try {
      const r = await enrichEdition(actorId ? { id: actorId } : null, id, { cover });
      stats.tried += 1;
      if (r.found) stats.found += 1;
      if (r.filled.length) stats.filled += 1;
      if (r.cover === 'saved') stats.covers += 1;
    } catch (err) {
      stats.errors += 1;
      log('warn', 'enrich failed', { edition: id, err: err.message });
      if (err.code === 'enrich_quota' || err.code === 'enrich_unavailable') { say(err.message); break; }
    }
    if (stats.tried % 50 === 0 && stats.tried) say(`  ${stats.tried} of ${rows.length} looked up...`);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  }
  say(`google books: ${stats.tried} editions looked up, ${stats.found} found, ${stats.filled} filled in, ${stats.covers} covers saved, ${stats.errors} errors`);
  return stats;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { loadConfig } = await import('../config.js');
  const { closePool } = await import('../db.js');
  await loadConfig();
  const at = process.argv.indexOf('--limit');
  try {
    await enrichAll({ limit: at > 0 ? Number(process.argv[at + 1]) : 900, cover: !process.argv.includes('--no-covers') });
  } finally {
    await closePool();
  }
}
