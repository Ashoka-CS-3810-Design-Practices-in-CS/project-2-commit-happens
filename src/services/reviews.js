// Book reviews (A5 FR14, ER10, S9).
//
// Rules:
//   - any signed-in reader may review a book that is in the catalogue
//   - rating is a whole number 1..5, checked here AND by a CHECK constraint
//     (a client-side check alone can be bypassed: A5 4.4, review sequence)
//   - one review per reader per book; a second one is ER10 -> 409 "edit instead"
//   - only the author edits a review; the author or a librarian may delete it
//   - the average rating is derived on every read, never stored
//
// Reviews are paged with a keyset cursor on (created_at, id), newest first.

import { query, withTx } from '../db.js';
import { badRequest, cleanString, conflict, notFound } from '../http.js';

const MAX_BODY = 2000;

function parseRating(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 5) {
    throw badRequest('The rating must be a whole number from 1 to 5.', { rating: 'Choose 1 to 5 stars.' });
  }
  return n;
}

function parseBody(value) {
  const body = cleanString(value, { max: MAX_BODY + 1 });
  if (body.length > MAX_BODY) throw badRequest(`A review can be at most ${MAX_BODY} characters.`, { body: `At most ${MAX_BODY} characters.` });
  return body;
}

const encodeCursor = (row) => Buffer.from(JSON.stringify([new Date(row.created_at).toISOString(), row.id])).toString('base64url');
function decodeCursor(cursor) {
  try {
    const [at, id] = JSON.parse(Buffer.from(String(cursor), 'base64url').toString());
    if (Number.isInteger(id) && !Number.isNaN(Date.parse(at))) return { at, id };
  } catch { /* fall through */ }
  throw badRequest('The page cursor is not valid.');
}

async function assertBookVisible(client, bookId) {
  const { rowCount } = await client.query('SELECT 1 FROM book WHERE id = $1 AND removed_at IS NULL', [bookId]);
  if (!rowCount) throw notFound('That book is not in the catalogue.');
}

// Average and count per star, for the book page header.
export async function reviewSummary(bookId) {
  const { rows } = await query(
    `SELECT count(*) AS count, round(avg(rating)::numeric, 1)::float AS average,
            count(*) FILTER (WHERE rating = 5) AS s5, count(*) FILTER (WHERE rating = 4) AS s4,
            count(*) FILTER (WHERE rating = 3) AS s3, count(*) FILTER (WHERE rating = 2) AS s2,
            count(*) FILTER (WHERE rating = 1) AS s1
       FROM review WHERE book_id = $1`,
    [bookId],
  );
  const r = rows[0];
  return { count: r.count, average: r.average, stars: { 5: r.s5, 4: r.s4, 3: r.s3, 2: r.s2, 1: r.s1 } };
}

export async function listReviews(user, bookId, { cursor, limit = 10 } = {}) {
  await assertBookVisible({ query }, bookId);
  const pageSize = Math.min(Math.max(Number(limit) || 10, 1), 50);
  const params = [bookId, user.id];
  let keyset = '';
  if (cursor) {
    const c = decodeCursor(cursor);
    params.push(c.at, c.id);
    keyset = 'AND (r.created_at, r.id) < ($3::timestamptz, $4::bigint)';
  }
  params.push(pageSize + 1);
  const { rows } = await query(
    `SELECT r.id, r.rating, r.body, r.created_at, r.updated_at, u.name AS author_name,
            (r.user_id = $2) AS mine
       FROM review r JOIN users u ON u.id = r.user_id
      WHERE r.book_id = $1 ${keyset}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, pageSize);
  const mine = (await query('SELECT id, rating, body, created_at, updated_at FROM review WHERE book_id = $1 AND user_id = $2', [bookId, user.id])).rows[0] ?? null;
  return {
    summary: await reviewSummary(bookId),
    my_review: mine,
    items: page,
    next_cursor: rows.length > pageSize ? encodeCursor(page[page.length - 1]) : null,
  };
}

export async function createReview(user, bookId, input) {
  const rating = parseRating(input.rating);
  const body = parseBody(input.body);
  return withTx(async (client) => {
    await assertBookVisible(client, bookId);
    const existing = (await client.query('SELECT id FROM review WHERE user_id = $1 AND book_id = $2', [user.id, bookId])).rows[0];
    if (existing) {
      // ER10
      throw conflict('duplicate_review', 'You already reviewed this book. Edit your review instead.', { review_id: existing.id });
    }
    const { rows } = await client.query(
      `INSERT INTO review (user_id, book_id, rating, body) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, book_id) DO NOTHING
       RETURNING id, book_id, rating, body, created_at, updated_at`,
      [user.id, bookId, rating, body],
    );
    // Two simultaneous first reviews: the unique constraint picks one winner.
    if (!rows[0]) throw conflict('duplicate_review', 'You already reviewed this book. Edit your review instead.');
    return rows[0];
  });
}

export async function updateReview(user, reviewId, input) {
  return withTx(async (client) => {
    const review = (await client.query('SELECT id, user_id, rating, body FROM review WHERE id = $1 FOR UPDATE', [reviewId])).rows[0];
    // Someone else's review is reported like a missing one.
    if (!review || review.user_id !== user.id) throw notFound('That review does not exist.');
    const rating = input.rating === undefined ? review.rating : parseRating(input.rating);
    const body = input.body === undefined ? review.body : parseBody(input.body);
    const { rows } = await client.query(
      `UPDATE review SET rating = $2, body = $3, updated_at = now() WHERE id = $1
       RETURNING id, book_id, rating, body, created_at, updated_at`,
      [reviewId, rating, body],
    );
    return rows[0];
  });
}

export async function deleteReview(user, reviewId) {
  const review = (await query('SELECT id, user_id FROM review WHERE id = $1', [reviewId])).rows[0];
  if (!review) throw notFound('That review does not exist.');
  if (review.user_id !== user.id) {
    // Librarians may take down abusive reviews; to anyone else it does not exist.
    if (user.role !== 'librarian') throw notFound('That review does not exist.');
  }
  await query('DELETE FROM review WHERE id = $1', [reviewId]);
  return { id: reviewId, deleted: true };
}

// For profile: the reader's own reviews.
export async function reviewsByUser(userId) {
  const { rows } = await query(
    `SELECT r.id, r.book_id, b.title, r.rating, r.body, r.updated_at
       FROM review r JOIN book b ON b.id = r.book_id
      WHERE r.user_id = $1 ORDER BY r.updated_at DESC LIMIT 100`,
    [userId],
  );
  return rows;
}
