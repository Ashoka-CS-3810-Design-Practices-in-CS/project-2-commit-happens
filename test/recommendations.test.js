// FR12: hand-built data with a known answer; excluded books never appear.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closePool, mkBook, mkUser, query, setupDatabase } from './helpers.js';
import { recommend, scoreCandidates, topK } from '../src/services/recommendations.js';
import * as circulation from '../src/services/circulation.js';
import * as lists from '../src/services/lists.js';
import * as profile from '../src/services/profile.js';

let librarian;
before(async () => {
  await setupDatabase();
  librarian = await mkUser('librarian');
});
after(closePool);

test('topK keeps the k best, highest first, ties to the lower id', () => {
  const scores = new Map([[5, { score: 1 }], [2, { score: 7 }], [9, { score: 7 }], [4, { score: 3 }], [1, { score: 0 }]]);
  assert.deepEqual(topK(scores, 3).map((r) => r.bookId), [2, 9, 4]);
  assert.deepEqual(topK(scores, 10).map((r) => r.bookId), [2, 9, 4, 5, 1]);
  assert.deepEqual(topK(new Map(), 3), []);
});

test('scoring by hand: lists give 2 x overlap, subjects give w[t], reason is the largest part', async () => {
  // User has books 1, 2, 3. List L1 holds {1, 2, 10}; list L2 holds {3, 10, 11}.
  //   overlap[L1] = 2, overlap[L2] = 1
  //   book 10: 2*2 (L1) + 2*1 (L2) = 6        book 11: 2*1 = 2
  // Subjects: books 1 and 2 have subject 7 => w[7] = 2; subject 8 is declared => w[8] = 1.
  //   subject 7's top books {10, 12} => 10: +2 = 8, 12: 2      subject 8's {11, 1} => 11: +1 = 3, 1 is a seed
  const scores = await scoreCandidates({
    seeds: new Set([1, 2, 3]),
    listRows: [
      { list_id: 1, list_title: 'L1', book_id: 1 }, { list_id: 1, list_title: 'L1', book_id: 2 }, { list_id: 1, list_title: 'L1', book_id: 10 },
      { list_id: 2, list_title: 'L2', book_id: 3 }, { list_id: 2, list_title: 'L2', book_id: 10 }, { list_id: 2, list_title: 'L2', book_id: 11 },
    ],
    seedSubjects: [{ book_id: 1, subject_id: 7 }, { book_id: 2, subject_id: 7 }],
    interests: new Set([8]),
    subjectNames: new Map([[7, 'Seven'], [8, 'Eight']]),
    subjectBooks: async (subjectIds) => {
      assert.deepEqual(subjectIds, [7, 8]);
      return [{ subject_id: 7, book_id: 10 }, { subject_id: 7, book_id: 12 }, { subject_id: 8, book_id: 11 }, { subject_id: 8, book_id: 1 }];
    },
  });
  const ranked = topK(scores, 10);
  assert.deepEqual(ranked.map((r) => [r.bookId, r.score]), [[10, 8], [11, 3], [12, 2]]);
  assert.match(ranked[0].reason, /public list "L1" with 2 books/);
  assert.match(ranked[1].reason, /public list "L2"/);
  assert.match(ranked[2].reason, /subject Seven/);
});

test('end to end: known top result, borrowed and wishlisted books excluded, private lists ignored', async () => {
  const [user, curator, secretive] = [await mkUser(), await mkUser(), await mkUser()];
  const mk = (title, subjects = []) => mkBook(librarian, { title, subjects });
  const [b1, b2, b3] = [await mk('Seed One', ['Topology']), await mk('Seed Two', ['Topology']), await mk('Seed Three')];
  const [target, minor, hidden] = [await mk('The Expected Answer'), await mk('Runner Up', ['Topology']), await mk('Only On A Private List')];

  // The user borrowed b1 and b2 and wishlisted b3.
  for (const b of [b1, b2]) {
    await circulation.checkout({ librarianId: librarian.id, borrowerEmail: user.email, barcode: b.barcodes[0] });
    await circulation.returnCopy({ barcode: b.barcodes[0] });
  }
  await profile.setWishlist(user.id, b3.bookId, true);

  await lists.createList(curator, { title: 'Curated', visibility: 'public', books: [b1.bookId, b2.bookId, b3.bookId, target.bookId] });
  await lists.createList(secretive, { title: 'Secret', visibility: 'private', books: [b1.bookId, b2.bookId, b3.bookId, hidden.bookId] });
  // The user's own public list must not feed their own recommendations.
  await lists.createList(user, { title: 'Mine', visibility: 'public', books: [b1.bookId, hidden.bookId] });

  const result = await recommend(user.id, 10);
  assert.equal(result.basis, 'activity');
  // target: 2 * overlap(3) = 6.   minor: shares Topology with two seed books = 2.
  assert.deepEqual(result.items.map((i) => [i.title, i.score]), [['The Expected Answer', 6], ['Runner Up', 2]]);
  assert.match(result.items[0].reason, /public list "Curated" with 3 books/);

  const recommended = new Set(result.items.map((i) => i.book_id));
  for (const excluded of [b1, b2, b3, hidden]) assert.ok(!recommended.has(excluded.bookId));

  // Same input, same output.
  assert.deepEqual(await recommend(user.id, 10), result);
});

test('with little history and no interests, popular books are returned instead', async () => {
  const newcomer = await mkUser();
  const result = await recommend(newcomer.id, 3);
  assert.equal(result.basis, 'popular');
  assert.equal(result.items.length, 3);
  assert.ok(result.items.every((i) => i.reason === 'Popular with the Ashoka community'));
  // Most borrowers first.
  const top = (await query(
    `SELECT e.book_id, count(DISTINCT l.user_id) AS n FROM loan l JOIN copy c ON c.id = l.copy_id JOIN edition e ON e.id = c.edition_id
      GROUP BY e.book_id ORDER BY n DESC, e.book_id LIMIT 1`,
  )).rows[0];
  assert.equal(result.items[0].book_id, top.book_id);
});

test('a declared interest alone is enough to leave the popular fallback', async () => {
  const user = await mkUser();
  const subject = (await query(`SELECT id FROM subject WHERE name = 'Topology'`)).rows[0];
  await profile.setInterests(user.id, [subject.id]);
  const result = await recommend(user.id, 10);
  assert.equal(result.basis, 'activity');
  assert.deepEqual(result.items.map((i) => i.title).sort(), ['Runner Up', 'Seed One', 'Seed Two']);
  assert.ok(result.items.every((i) => i.reason === 'Matches your interest in Topology'));
});
