// Google Books enrichment: fills only empty fields, never overwrites, audits every try.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closePool, mkUser, query, setupDatabase, startServer } from './helpers.js';
import { config } from '../src/config.js';
import { enrichAll, setFetchForTests } from '../src/services/enrich.js';

let server;
let librarian;
let as;
const volumes = new Map(); // isbn -> volumeInfo
const titles = new Map(); // title -> volumeInfo (title searches)
// A real JPEG header followed by padding, big enough to pass the stub check.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 1)]);
const calls = [];

before(async () => {
  await setupDatabase();
  config.googleBooksKey = 'test-key';
  setFetchForTests(async (url) => {
    calls.push(String(url));
    const u = String(url);
    if (u.includes('covers.openlibrary.org')) return new Response(null, { status: 404 });
    if (u.startsWith('https://books.google.com/')) return new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } });
    const q = decodeURIComponent(new URL(u).searchParams.get('q'));
    const info = q.startsWith('isbn:') ? volumes.get(q.slice(5)) : titles.get(/intitle:"([^"]+)"/.exec(q)[1]);
    return Response.json(info ? { totalItems: 1, items: [{ volumeInfo: info }] } : { totalItems: 0 });
  });
  server = await startServer();
  librarian = await mkUser('librarian');
  as = await server.client().loginAs(librarian);
});
after(async () => {
  setFetchForTests(null);
  await server.close();
  await closePool();
});

async function holding({ isbn, author = 'Andrew S. Tanenbaum', title = 'Modern operating systems', callNumber = '005.43 TAN-M', publisher = null, year = null }) {
  const book = (await query(`INSERT INTO book (title) VALUES ($1) RETURNING id`, [title])).rows[0];
  if (author) {
    const a = (await query(`INSERT INTO author (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [author])).rows[0];
    await query('INSERT INTO book_author (book_id, author_id, position) VALUES ($1, $2, 1)', [book.id, a.id]);
  }
  const e = (await query(`INSERT INTO edition (book_id, isbn, call_number, publisher, pub_year, record_status) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [book.id, isbn, callNumber, publisher, year, author ? 'ACTIVE' : 'NEEDS_REVIEW'])).rows[0];
  return { bookId: book.id, editionId: e.id };
}

test('fills empty year, publisher and description; strips HTML; audits the lookup', async () => {
  volumes.set('9780133591620', { title: 'Modern Operating Systems', authors: ['Andrew S. Tanenbaum', 'Herbert Bos'], publisher: 'Pearson', publishedDate: '2014-03-10', description: '<p>The <b>classic</b> text.</p>' });
  const h = await holding({ isbn: '9780133591620' });
  const res = await as.post(`/api/editions/${h.editionId}/enrich`);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body.filled, ['pub_year', 'publisher', 'description']);
  const row = (await query('SELECT e.pub_year, e.publisher, b.description FROM edition e JOIN book b ON b.id = e.book_id WHERE e.id = $1', [h.editionId])).rows[0];
  assert.deepEqual(row, { pub_year: 2014, publisher: 'Pearson', description: 'The classic text.' });
  const authors = (await query('SELECT count(*) AS n FROM book_author WHERE book_id = $1', [h.bookId])).rows[0].n;
  assert.equal(authors, 1, 'existing authors are not replaced');
  assert.ok(calls.some((u) => u.includes('key=test-key')));
  const audit = (await query(`SELECT detail FROM audit_log WHERE action = 'edition.enrich' AND entity_id = $1`, [h.editionId])).rows[0].detail;
  assert.deepEqual([audit.found, audit.filled], [true, ['pub_year', 'publisher', 'description']]);
});

test('never overwrites what a librarian entered', async () => {
  volumes.set('9780262033848', { publisher: 'Google Publisher', publishedDate: '1999', description: 'From Google' });
  const h = await holding({ isbn: '9780262033848', title: 'Introduction to Algorithms', author: 'Thomas H. Cormen', publisher: 'MIT Press', year: 2009 });
  await query(`UPDATE book SET description = 'Librarian text' WHERE id = $1`, [h.bookId]);
  const res = await as.post(`/api/editions/${h.editionId}/enrich`);
  assert.deepEqual(res.body.filled, []);
  const row = (await query('SELECT e.pub_year, e.publisher, b.description FROM edition e JOIN book b ON b.id = e.book_id WHERE e.id = $1', [h.editionId])).rows[0];
  assert.deepEqual(row, { pub_year: 2009, publisher: 'MIT Press', description: 'Librarian text' });
});

test('a record missing its author becomes searchable once Google Books supplies one', async () => {
  volumes.set('9780132350884', { authors: ['Robert C. Martin'], publishedDate: '2008' });
  const h = await holding({ isbn: '9780132350884', title: 'Clean code', author: null, callNumber: '005.1 MAR-C' });
  const res = await as.post(`/api/editions/${h.editionId}/enrich`);
  assert.deepEqual(res.body.filled, ['pub_year', 'authors']);
  assert.equal(res.body.record_status, 'ACTIVE');
});

test('only librarians may enrich; no ISBN or no key is reported clearly', async () => {
  const student = await server.client().loginAs(await mkUser('student'));
  const h = await holding({ isbn: '9780131103627', title: 'The C Programming Language', author: 'Brian W. Kernighan' });
  assert.equal((await student.post(`/api/editions/${h.editionId}/enrich`)).status, 403);
  config.googleBooksKey = '';
  const off = await as.post(`/api/editions/${h.editionId}/enrich`);
  assert.equal(off.status, 503);
  assert.equal(off.body.error.code, 'enrich_unavailable');
  config.googleBooksKey = 'test-key';
});

test('the bulk run skips editions already tried and records "not found" too', async () => {
  const h = await holding({ isbn: '9781593279288', title: 'Eloquent JavaScript', author: 'Marijn Haverbeke' });
  const first = await enrichAll({ delayMs: 0, quiet: true, cover: false });
  assert.ok(first.tried >= 1);
  const audit = (await query(`SELECT detail FROM audit_log WHERE action = 'edition.enrich' AND entity_id = $1`, [h.editionId])).rows[0].detail;
  assert.equal(audit.found, false);
  const again = await enrichAll({ delayMs: 0, quiet: true, cover: false });
  assert.equal(again.tried, 0, 'nothing is looked up twice');
});

test('covers come from Google Books by ISBN, are stored locally, and fall back to a strict title match', async () => {
  volumes.set('9780596516253', { title: 'Learning Python', publishedDate: '2009', imageLinks: { thumbnail: 'http://books.google.com/books/content?id=abc&printsec=frontcover&img=1&zoom=1&edge=curl&source=gbs_api' } });
  const h = await holding({ isbn: '9780596516253', title: 'Learning Python', author: 'Mark Lutz' });
  const res = await as.post(`/api/editions/${h.editionId}/enrich`);
  assert.deepEqual([res.body.cover, res.body.cover_source], ['saved', 'books.google.com']);
  assert.ok(calls.some((u) => u === 'https://books.google.com/books/content?id=abc&printsec=frontcover&img=1&zoom=1&source=gbs_api'), 'https, no page curl');
  const ci = (await query('SELECT ci.source, ci.object_key FROM edition e JOIN cover_image ci ON ci.id = e.cover_image_id WHERE e.id = $1', [h.editionId])).rows[0];
  assert.equal(ci.source, 'books.google.com');
  const page = await as.get(`/api/books/${h.bookId}`);
  assert.match(page.body.editions[0].cover_url, /^\/media\/covers\//, 'served from our own storage, not from Google');

  // No ISBN: a title search supplies the cover only when the titles match.
  titles.set('Beautiful Code', { title: 'Beautiful Code: Leading Programmers Explain How They Think', publisher: 'Should not be used', imageLinks: { thumbnail: 'http://books.google.com/books/content?id=bc' } });
  const nb = await holding({ isbn: null, title: 'Beautiful Code', author: 'Andy Oram', callNumber: '005.1 BEA-B' });
  const r2 = await as.post(`/api/editions/${nb.editionId}/enrich`);
  assert.deepEqual([r2.body.cover_source, r2.body.filled], ['books.google.com', []], 'cover yes, metadata no');
  titles.set('Some Other Book', { title: 'A Completely Different Title', imageLinks: { thumbnail: 'http://books.google.com/x' } });
  const miss = await holding({ isbn: null, title: 'Some Other Book', author: 'Nobody', callNumber: '005 NOB-S' });
  assert.equal((await as.post(`/api/editions/${miss.editionId}/enrich`)).body.cover, 'none');
});

