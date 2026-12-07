// Reading profile (FR11, Q9) and community analytics (FR13, Q11).
//
// The profile is a page, not a table: every panel reads the same loan, hold,
// wishlist and list rows the rest of the system uses, so it cannot disagree
// with them. It is only ever built for the signed-in user.

import { query, withTx } from '../db.js';
import { badRequest, notFound } from '../http.js';
import { coverUrl } from '../aws/storage.js';
import { listLoansForUser } from './circulation.js';
import { expireDueHolds } from './holds.js';
import { reviewsByUser } from './reviews.js';
import { config } from '../config.js';

export async function getProfile(user) {
  // "Check on access": never show a pickup window that has already passed.
  await expireDueHolds();

  const [activeLoans, history, holds, wishlist, interests, lists, myReviews] = await Promise.all([
    listLoansForUser(user.id, { open: true }),
    listLoansForUser(user.id, { open: false }),
    query(
      `SELECT h.id, h.status, h.queue_position, h.expires_at, h.created_at, e.id AS edition_id, b.id AS book_id, b.title,
              (SELECT count(*) FROM hold q WHERE q.edition_id = h.edition_id AND q.status = 'WAITING') AS queue_length
         FROM hold h JOIN edition e ON e.id = h.edition_id JOIN book b ON b.id = e.book_id
        WHERE h.user_id = $1 AND h.status IN ('WAITING', 'READY')
        ORDER BY (h.status = 'READY') DESC, h.created_at`,
      [user.id],
    ),
    query(
      `SELECT b.id AS book_id, b.title, w.added_at,
              (SELECT COALESCE(json_agg(a.name ORDER BY ba.position), '[]'::json)
                 FROM book_author ba JOIN author a ON a.id = ba.author_id WHERE ba.book_id = b.id) AS authors,
              (SELECT ci.object_key FROM edition e JOIN cover_image ci ON ci.id = e.cover_image_id WHERE e.book_id = b.id AND e.removed_at IS NULL ORDER BY e.id LIMIT 1) AS cover_key
         FROM wishlist_item w JOIN book b ON b.id = w.book_id
        WHERE w.user_id = $1 ORDER BY w.added_at DESC`,
      [user.id],
    ),
    query(
      `SELECT s.id, s.name FROM user_interest ui JOIN subject s ON s.id = ui.subject_id WHERE ui.user_id = $1 ORDER BY s.name`,
      [user.id],
    ),
    query(
      `SELECT l.id, l.title, l.visibility, l.course_code,
              CASE WHEN l.owner_id = $1 THEN 'owner'
                   WHEN lc.role IS NOT NULL AND l.visibility <> 'private' THEN lc.role
                   ELSE 'bookmarked' END AS relation
         FROM reading_list l
         LEFT JOIN list_contributor lc ON lc.list_id = l.id AND lc.user_id = $1
         LEFT JOIN list_bookmark lb ON lb.list_id = l.id AND lb.user_id = $1
        WHERE l.owner_id = $1
           OR (lc.user_id IS NOT NULL AND l.visibility <> 'private')
           OR (lb.user_id IS NOT NULL AND l.visibility = 'public')
        ORDER BY l.title`,
      [user.id],
    ),
    reviewsByUser(user.id),
  ]);

  return {
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
    active_loans: activeLoans,
    history,
    holds: holds.rows,
    hold_limit: config.holdLimit,
    reviews: myReviews,
    wishlist: wishlist.rows.map(({ cover_key: key, ...w }) => ({ ...w, cover_url: coverUrl(key) })),
    interests: interests.rows,
    lists: lists.rows,
  };
}

export async function setWishlist(userId, bookId, on) {
  if (on) {
    const book = await query('SELECT 1 FROM book WHERE id = $1 AND removed_at IS NULL', [bookId]);
    if (!book.rowCount) throw notFound('That book is not in the catalogue.');
    await query('INSERT INTO wishlist_item (user_id, book_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, bookId]);
  } else {
    await query('DELETE FROM wishlist_item WHERE user_id = $1 AND book_id = $2', [userId, bookId]);
  }
  return { book_id: bookId, on_wishlist: on };
}

export async function setInterests(userId, subjectIds) {
  const ids = [...new Set((Array.isArray(subjectIds) ? subjectIds : []).map(Number))];
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw badRequest('Subject ids must be positive integers.');
  return withTx(async (client) => {
    const known = await client.query('SELECT id FROM subject WHERE id = ANY($1)', [ids]);
    if (known.rowCount !== ids.length) throw badRequest('One of those subjects does not exist.');
    await client.query('DELETE FROM user_interest WHERE user_id = $1', [userId]);
    for (const id of ids) await client.query('INSERT INTO user_interest (user_id, subject_id) VALUES ($1, $2)', [userId, id]);
    return { subject_ids: ids };
  });
}

// Aggregate counts only: no query here returns a user id, name or loan row.
const TREND_MIN_BORROWERS = 3;

export async function getAnalytics() {
  const [popular, curated, trends, rated] = await Promise.all([
    // Distinct borrowers, so one keen reader cannot inflate a count.
    query(
      `SELECT b.id AS book_id, b.title, count(DISTINCT l.user_id) AS borrowers
         FROM loan l JOIN copy c ON c.id = l.copy_id JOIN edition e ON e.id = c.edition_id JOIN book b ON b.id = e.book_id
        WHERE l.borrowed_at >= now() - interval '90 days' AND b.removed_at IS NULL
        GROUP BY b.id ORDER BY borrowers DESC, b.title LIMIT 10`,
    ),
    query(
      `SELECT b.id AS book_id, b.title, count(DISTINCT le.list_id) AS lists
         FROM list_entry le JOIN reading_list l ON l.id = le.list_id JOIN book b ON b.id = le.book_id
        WHERE l.visibility = 'public' AND b.removed_at IS NULL
        GROUP BY b.id ORDER BY lists DESC, b.title LIMIT 10`,
    ),
    // A month/subject cell appears only when at least 3 different people contribute to it.
    query(
      `SELECT to_char(date_trunc('month', l.borrowed_at), 'YYYY-MM') AS month, s.name AS subject,
              count(DISTINCT l.user_id) AS borrowers
         FROM loan l JOIN copy c ON c.id = l.copy_id JOIN edition e ON e.id = c.edition_id
         JOIN book_subject bs ON bs.book_id = e.book_id JOIN subject s ON s.id = bs.subject_id
        WHERE l.borrowed_at >= date_trunc('month', now()) - interval '5 months'
        GROUP BY 1, 2 HAVING count(DISTINCT l.user_id) >= $1
        ORDER BY 1, 3 DESC, 2`,
      [TREND_MIN_BORROWERS],
    ),
    // Average of reader reviews; a book needs reviews from 3 different people.
    query(
      `SELECT b.id AS book_id, b.title, round(avg(r.rating)::numeric, 1)::float AS average, count(*) AS reviews
         FROM review r JOIN book b ON b.id = r.book_id
        WHERE b.removed_at IS NULL
        GROUP BY b.id HAVING count(*) >= $1
        ORDER BY average DESC, reviews DESC, b.title LIMIT 10`,
      [TREND_MIN_BORROWERS],
    ),
  ]);
  return {
    popular: popular.rows,
    frequently_curated: curated.rows,
    trends: trends.rows,
    top_rated: rated.rows,
    notes: {
      top_rated: `Average reader rating; a book appears once at least ${TREND_MIN_BORROWERS} people have reviewed it.`,
      popular: 'Distinct borrowers per book over the last 90 days.',
      frequently_curated: 'Number of public reading lists that include the book.',
      trends: `Distinct borrowers per month and subject over six months; shown only when at least ${TREND_MIN_BORROWERS} people contribute.`,
    },
  };
}
