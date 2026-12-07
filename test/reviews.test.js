// A5 FR14 / ER10 / T14: book reviews, through the HTTP API.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closePool, mkBook, mkUser, query, setupDatabase, startServer } from './helpers.js';

let server;
let librarian;
const people = {};
const as = {};

before(async () => {
  await setupDatabase();
  server = await startServer();
  librarian = await mkUser('librarian');
  as.librarian = await server.client().loginAs(librarian);
  for (const key of ['a', 'b', 'c']) {
    people[key] = await mkUser('student');
    as[key] = await server.client().loginAs(people[key]);
  }
});
after(async () => {
  await server.close();
  await closePool();
});

test('T14: ratings 0 and 6 are rejected (422), 1 and 5 accepted; a second review is 409 "edit instead"', async () => {
  const book = await mkBook(librarian);
  const url = `/api/books/${book.bookId}/reviews`;

  for (const rating of [0, 6, 2.5, 'five', null]) {
    const res = await as.a.post(url, { rating, body: 'x' });
    assert.equal(res.status, 422, `rating ${rating}`);
    assert.ok(res.body.error.fields.rating);
  }
  assert.equal((await as.a.post(url, { rating: 1, body: 'Not for me.' })).status, 201);
  assert.equal((await as.b.post(url, { rating: 5 })).status, 201);

  const dup = await as.a.post(url, { rating: 4 });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'duplicate_review');
  assert.match(dup.body.error.message, /already reviewed this book\. Edit your review/);
  assert.ok(dup.body.error.review_id);
  assert.equal((await query('SELECT count(*) AS n FROM review WHERE book_id = $1', [book.bookId])).rows[0].n, 2);
});

test('the database itself refuses an out-of-range rating and a duplicate (second line of defence)', async () => {
  const book = await mkBook(librarian);
  await assert.rejects(query('INSERT INTO review (user_id, book_id, rating) VALUES ($1, $2, 7)', [people.a.id, book.bookId]), { code: '23514' });
  await query('INSERT INTO review (user_id, book_id, rating) VALUES ($1, $2, 3)', [people.a.id, book.bookId]);
  await assert.rejects(query('INSERT INTO review (user_id, book_id, rating) VALUES ($1, $2, 4)', [people.a.id, book.bookId]), { code: '23505' });
});

test('the average is derived, and the book page shows it with the reader\'s own review', async () => {
  const book = await mkBook(librarian);
  const url = `/api/books/${book.bookId}/reviews`;
  await as.a.post(url, { rating: 4, body: 'Clear and well paced.' });
  await as.b.post(url, { rating: 5 });
  await as.c.post(url, { rating: 2 });

  const list = await as.a.get(url);
  assert.equal(list.status, 200);
  assert.deepEqual([list.body.summary.count, list.body.summary.average], [3, 3.7]);
  assert.equal(list.body.summary.stars[5], 1);
  assert.equal(list.body.my_review.rating, 4);
  assert.equal(list.body.items.filter((r) => r.mine).length, 1);
  assert.ok(list.body.items.every((r) => !('user_id' in r) && !('email' in r)), 'no ids or emails of other readers');

  const page = await as.a.get(`/api/books/${book.bookId}`);
  assert.deepEqual([page.body.reviews.count, page.body.reviews.average], [3, 3.7]);
});

test('only the author edits; the author or a librarian deletes; others get "not found"', async () => {
  const book = await mkBook(librarian);
  const mine = (await as.a.post(`/api/books/${book.bookId}/reviews`, { rating: 3, body: 'OK' })).body;

  assert.equal((await as.b.patch(`/api/reviews/${mine.id}`, { rating: 1 })).status, 404);
  assert.equal((await as.b.del(`/api/reviews/${mine.id}`)).status, 404);
  assert.equal((await as.a.patch(`/api/reviews/${mine.id}`, { rating: 9 })).status, 422);

  const edited = await as.a.patch(`/api/reviews/${mine.id}`, { rating: 4, body: 'Better on a second read.' });
  assert.equal(edited.status, 200);
  assert.deepEqual([edited.body.rating, edited.body.body], [4, 'Better on a second read.']);

  assert.equal((await as.librarian.del(`/api/reviews/${mine.id}`)).status, 200);
  assert.equal((await query('SELECT count(*) AS n FROM review WHERE id = $1', [mine.id])).rows[0].n, 0);
  // After deletion the reader may review again.
  assert.equal((await as.a.post(`/api/books/${book.bookId}/reviews`, { rating: 5 })).status, 201);
});

test('reviews are keyset-paged newest first without repeats; a removed book cannot be reviewed', async () => {
  const book = await mkBook(librarian);
  const readers = [];
  for (let i = 0; i < 7; i += 1) readers.push(await server.client().loginAs(await mkUser()));
  for (const [i, r] of readers.entries()) await r.post(`/api/books/${book.bookId}/reviews`, { rating: 1 + (i % 5) });

  const seen = [];
  let cursor = '';
  for (let pages = 0; pages < 10; pages += 1) {
    const res = await as.a.get(`/api/books/${book.bookId}/reviews?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
    seen.push(...res.body.items.map((r) => r.id));
    if (!res.body.next_cursor) break;
    cursor = res.body.next_cursor;
  }
  assert.equal(seen.length, 7);
  assert.equal(new Set(seen).size, 7);
  assert.deepEqual(seen, [...seen].sort((x, y) => y - x));
  assert.equal((await as.a.get(`/api/books/${book.bookId}/reviews?cursor=junk`)).status, 422);

  await as.librarian.del(`/api/editions/${book.editionId}`);
  assert.equal((await as.c.post(`/api/books/${book.bookId}/reviews`, { rating: 3 })).status, 404);
});

test('the community page lists top-rated books only once three people have reviewed them', async () => {
  const book = await mkBook(librarian, { title: 'Rated By Many' });
  await as.a.post(`/api/books/${book.bookId}/reviews`, { rating: 5 });
  await as.b.post(`/api/books/${book.bookId}/reviews`, { rating: 4 });
  let stats = (await as.a.get('/api/analytics')).body;
  assert.ok(!stats.top_rated.some((r) => r.book_id === book.bookId));
  await as.c.post(`/api/books/${book.bookId}/reviews`, { rating: 4 });
  stats = (await as.a.get('/api/analytics')).body;
  const row = stats.top_rated.find((r) => r.book_id === book.bookId);
  assert.deepEqual([row.average, row.reviews], [4.3, 3]);
  assert.ok(!('user_id' in row));
});
