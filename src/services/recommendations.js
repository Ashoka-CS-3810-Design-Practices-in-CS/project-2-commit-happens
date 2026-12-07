// Recommendations (FR12, Algorithm 3): list co-occurrence plus subject overlap.
//
// Deterministic and explainable: fixed weights, no model, no randomness. Only
// PUBLIC lists owned by other people are read, so a private or shared list can
// never influence (or leak into) someone else's recommendations.

import { query } from '../db.js';
import { coverUrl } from '../aws/storage.js';

const MIN_SEEDS = 3; // below this, with no declared interests, fall back to popular books
const SUBJECT_CAP = 10; // c: at most this many subjects are considered
const PER_SUBJECT = 50; // the most-borrowed books looked at per subject
const LIST_WEIGHT = 2;

// Returns the k highest-scoring entries using a size-k min-heap: O(M log k).
// Ties break towards the lower book id so the output order is fully defined.
export function topK(scores, k) {
  const worse = (a, b) => a.score < b.score || (a.score === b.score && a.bookId > b.bookId);
  const heap = []; // heap[0] is the worst candidate kept so far
  const swap = (i, j) => { [heap[i], heap[j]] = [heap[j], heap[i]]; };
  const up = (i) => {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!worse(heap[i], heap[parent])) break;
      swap(i, parent);
      i = parent;
    }
  };
  const down = (i) => {
    for (;;) {
      let min = i;
      for (const child of [2 * i + 1, 2 * i + 2]) {
        if (child < heap.length && worse(heap[child], heap[min])) min = child;
      }
      if (min === i) break;
      swap(i, min);
      i = min;
    }
  };

  for (const [bookId, entry] of scores) {
    const item = { bookId, ...entry };
    if (heap.length < k) {
      heap.push(item);
      up(heap.length - 1);
    } else if (worse(heap[0], item)) {
      heap[0] = item;
      down(0);
    }
  }
  return heap.sort((a, b) => (worse(a, b) ? 1 : -1));
}

// The pure scoring step of RECOMMEND(u, k). Kept free of SQL so the
// hand-built example in the tests exercises exactly this code.
//   seeds          Set of book ids the user borrowed or wishlisted (S)
//   listRows       [{ list_id, list_title, book_id }] entries of other people's public lists that contain a seed
//   seedSubjects   [{ book_id, subject_id }] subjects of the seed books
//   interests      Set of subject ids the user declared (I)
//   subjectNames   Map subject_id -> name
//   subjectBooks   (subjectIds) => [{ subject_id, book_id }], the top books per subject
export async function scoreCandidates({ seeds, listRows, seedSubjects, interests, subjectNames, subjectBooks }) {
  const scores = new Map(); // bookId -> { score, best, reason }
  const add = (bookId, amount, reason) => {
    if (seeds.has(bookId)) return;
    const entry = scores.get(bookId) ?? { score: 0, best: 0, reason: '' };
    entry.score += amount;
    if (amount > entry.best) {
      entry.best = amount;
      entry.reason = reason;
    }
    scores.set(bookId, entry);
  };

  // Step 1: overlap[L] = how many of the user's books list L contains.
  const overlap = new Map();
  const titles = new Map();
  for (const row of listRows) {
    titles.set(row.list_id, row.list_title);
    if (seeds.has(row.book_id)) overlap.set(row.list_id, (overlap.get(row.list_id) ?? 0) + 1);
  }
  // Step 2: every other book on such a list gains 2 * overlap[L].
  for (const row of listRows) {
    const shared = overlap.get(row.list_id);
    if (!shared) continue;
    add(row.book_id, LIST_WEIGHT * shared,
      `On the public list "${titles.get(row.list_id)}" with ${shared} book${shared === 1 ? '' : 's'} you have read or saved`);
  }

  // Step 3: w[t] = number of seed books with subject t, plus 1 if t is a declared interest.
  const weight = new Map();
  for (const row of seedSubjects) weight.set(row.subject_id, (weight.get(row.subject_id) ?? 0) + 1);
  for (const t of interests) weight.set(t, (weight.get(t) ?? 0) + 1);
  const considered = [...weight.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, SUBJECT_CAP);

  if (considered.length) {
    const rows = await subjectBooks(considered.map(([t]) => t));
    const w = new Map(considered);
    for (const row of rows) {
      const name = subjectNames.get(row.subject_id) ?? 'a subject you read';
      add(row.book_id, w.get(row.subject_id),
        interests.has(row.subject_id) ? `Matches your interest in ${name}` : `Shares the subject ${name} with books you have read or saved`);
    }
  }
  return scores;
}

async function popularFallback(seeds, k) {
  const { rows } = await query(
    `SELECT b.id, count(DISTINCT l.user_id) AS borrowers
       FROM book b
       LEFT JOIN edition e ON e.book_id = b.id
       LEFT JOIN copy c ON c.edition_id = e.id
       LEFT JOIN loan l ON l.copy_id = c.id
      WHERE b.removed_at IS NULL AND b.id <> ALL($1)
        AND EXISTS (SELECT 1 FROM edition v WHERE v.book_id = b.id AND v.removed_at IS NULL AND v.record_status = 'ACTIVE')
      GROUP BY b.id ORDER BY borrowers DESC, b.id LIMIT $2`,
    [[...seeds], k],
  );
  return rows.map((r) => ({ bookId: r.id, score: r.borrowers, reason: 'Popular with the Ashoka community' }));
}

export async function recommend(userId, k = 10) {
  const seedRows = (await query(
    `SELECT DISTINCT e.book_id FROM loan l JOIN copy c ON c.id = l.copy_id JOIN edition e ON e.id = c.edition_id WHERE l.user_id = $1
     UNION
     SELECT book_id FROM wishlist_item WHERE user_id = $1`,
    [userId],
  )).rows;
  const seeds = new Set(seedRows.map((r) => r.book_id));
  const interests = new Set((await query('SELECT subject_id FROM user_interest WHERE user_id = $1', [userId])).rows.map((r) => r.subject_id));

  let ranked;
  let basis = 'activity';
  if (seeds.size < MIN_SEEDS && interests.size === 0) {
    ranked = await popularFallback(seeds, k);
    basis = 'popular';
  } else {
    const seedList = [...seeds];
    const listRows = (await query(
      `SELECT le.list_id, l.title AS list_title, le.book_id
         FROM list_entry le JOIN reading_list l ON l.id = le.list_id
        WHERE l.visibility = 'public' AND l.owner_id <> $1
          AND le.list_id IN (SELECT s.list_id FROM list_entry s WHERE s.book_id = ANY($2))`,
      [userId, seedList],
    )).rows;
    const seedSubjects = (await query('SELECT book_id, subject_id FROM book_subject WHERE book_id = ANY($1)', [seedList])).rows;
    const subjectNames = new Map((await query('SELECT id, name FROM subject')).rows.map((r) => [r.id, r.name]));

    const subjectBooks = async (subjectIds) => (await query(
      `SELECT subject_id, book_id FROM (
          SELECT bs.subject_id, bs.book_id,
                 row_number() OVER (PARTITION BY bs.subject_id ORDER BY count(l.id) DESC, bs.book_id) AS rn
            FROM book_subject bs
            LEFT JOIN edition e ON e.book_id = bs.book_id
            LEFT JOIN copy c ON c.edition_id = e.id
            LEFT JOIN loan l ON l.copy_id = c.id
           WHERE bs.subject_id = ANY($1)
           GROUP BY bs.subject_id, bs.book_id) ranked
        WHERE rn <= $2`,
      [subjectIds, PER_SUBJECT],
    )).rows;

    const scores = await scoreCandidates({ seeds, listRows, seedSubjects, interests, subjectNames, subjectBooks });

    // Drop anything no longer in the catalogue before choosing the top k.
    const candidateIds = [...scores.keys()];
    const visible = new Set((await query(
      `SELECT b.id FROM book b
        WHERE b.id = ANY($1) AND b.removed_at IS NULL
          AND EXISTS (SELECT 1 FROM edition e WHERE e.book_id = b.id AND e.removed_at IS NULL AND e.record_status = 'ACTIVE')`,
      [candidateIds],
    )).rows.map((r) => r.id));
    for (const id of candidateIds) if (!visible.has(id)) scores.delete(id);

    ranked = topK(scores, k);
    if (!ranked.length) {
      ranked = await popularFallback(seeds, k);
      basis = 'popular';
    }
  }

  if (!ranked.length) return { basis, items: [] };
  const details = new Map((await query(
    `SELECT b.id, b.title,
            (SELECT COALESCE(json_agg(a.name ORDER BY ba.position), '[]'::json)
               FROM book_author ba JOIN author a ON a.id = ba.author_id WHERE ba.book_id = b.id) AS authors,
            (SELECT ci.object_key FROM edition e JOIN cover_image ci ON ci.id = e.cover_image_id WHERE e.book_id = b.id AND e.removed_at IS NULL ORDER BY e.id LIMIT 1) AS cover_key
       FROM book b WHERE b.id = ANY($1)`,
    [ranked.map((r) => r.bookId)],
  )).rows.map((r) => [r.id, r]));

  return {
    basis,
    items: ranked.map((r) => {
      const d = details.get(r.bookId);
      return { book_id: r.bookId, title: d.title, authors: d.authors, cover_url: coverUrl(d.cover_key), score: r.score, reason: r.reason };
    }),
  };
}
