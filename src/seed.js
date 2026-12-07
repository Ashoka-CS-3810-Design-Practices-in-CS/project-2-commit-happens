// Sample data:  npm run seed            (refuses if data already exists)
//               npm run seed -- --reset (wipes every table first)
//
// The catalogue is the library's real Computer Science holdings register
// (data/comp-sc-books.xlsx); all users, loans, holds, lists, reviews and
// messages are invented (Assignment 4, assumption 5). Current loans, holds and
// lists are created through the same service functions the API uses, so the
// seeded state obeys every invariant.

import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { closePool, query } from './db.js';
import { hashPassword } from './auth.js';
import { migrate } from './migrate.js';
import * as circulation from './services/circulation.js';
import * as holds from './services/holds.js';
import * as lists from './services/lists.js';
import * as profile from './services/profile.js';
import * as reviews from './services/reviews.js';
import { importHoldings } from './import/holdings.js';

const DOMAIN = 'ashoka.edu.in';
const USERS = [
  ['admin', 'Asha Menon', 'admin'],
  ['librarian', 'Vikram Sethi', 'librarian'],
  ['prof.rao', 'Prof. Nandini Rao', 'professor'],
  ['researcher', 'Imran Qureshi', 'researcher'],
  ['staff', 'Leela Thomas', 'staff'],
  ['aarav', 'Aarav Shah', 'student'],
  ['diya', 'Diya Kapoor', 'student'],
  ['kabir', 'Kabir Anand', 'student'],
  ['meera', 'Meera Iyer', 'student'],
  ['rohan', 'Rohan Das', 'student'],
  ['sara', 'Sara Fernandes', 'student'],
];

const email = (local) => `${local}@${DOMAIN}`;

// Finds a book from the holdings register by title (and author surname).
// Returns its id and its active editions, each with its copies' barcodes,
// the edition with the fewest copies first (so scenarios can lend them all).
async function pick(title, author) {
  const { rows } = await query(
    `SELECT b.id AS book_id, e.id AS edition_id,
            (SELECT array_agg(c.barcode ORDER BY c.barcode) FROM copy c WHERE c.edition_id = e.id AND c.removed_at IS NULL) AS barcodes
       FROM book b JOIN edition e ON e.book_id = b.id
      WHERE lower(b.title) = lower($1) AND e.record_status = 'ACTIVE' AND e.removed_at IS NULL
        AND EXISTS (SELECT 1 FROM book_author ba JOIN author a ON a.id = ba.author_id
                     WHERE ba.book_id = b.id AND a.name ILIKE $2)
      ORDER BY (SELECT count(*) FROM copy c WHERE c.edition_id = e.id), e.id`,
    [title, `%${author}%`],
  );
  if (!rows.length) throw new Error(`Seed: "${title}" by ${author} is not in the holdings register.`);
  return { bookId: rows[0].book_id, editions: rows.map((r) => ({ id: r.edition_id, barcodes: r.barcodes })), edition: { id: rows[0].edition_id, barcodes: rows[0].barcodes } };
}

export async function seed({ password = process.env.SEED_PASSWORD || 'ashoka-demo-1', quiet = false } = {}) {
  const say = (...args) => { if (!quiet) console.log(...args); };

  // ---- users
  const hash = await hashPassword(password);
  const user = {};
  for (const [local, name, role] of USERS) {
    const { rows } = await query(
      'INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id, email, name, role',
      [email(local), name, hash, role],
    );
    user[local] = rows[0];
  }
  const librarian = user.librarian;

  // ---- catalogue: the library's own holdings register (data/comp-sc-books.xlsx)
  const holdings = await importHoldings({ actorId: librarian.id, quiet });

  const b = {
    clrs: await pick('Introduction to Algorithms', 'Cormen'),
    kleinberg: await pick('Algorithm design', 'Kleinberg'),
    sen: await pick('Design and Analysis of Algorithms: a contemporary perspective', 'Sen'),
    hein: await pick('Discrete Structures, Logic, and Computability', 'Hein'),
    sicp: await pick('Structure and Interpretation of Computer Programs', 'Abelson'),
    osc: await pick('Operating system concepts', 'Silberschatz'),
    mos: await pick('Modern operating systems', 'Tanenbaum'),
    elmasri: await pick('Database systems', 'Elmasri'),
    dbconcepts: await pick('Database system concepts', 'Silberschatz'),
    date: await pick('Introduction to database systems', 'Date'),
    aima: await pick('Artificial intelligence: a modern approach', 'Russell'),
    deep: await pick('Deep learning', 'Goodfellow'),
    bishop: await pick('Pattern Recognition and Machine Learning', 'Bishop'),
    thinkpy: await pick('Think Python', 'Downey'),
    nltk: await pick('Natural Language Processing with Python', 'Bird'),
    kr: await pick('The C programming language', 'Kernighan'),
    pragmatics: await pick('Programming language pragmatics', 'Scott'),
    compilers: await pick('Compilers', 'Aho'),
    tanenbaumNet: await pick('Computer Networks', 'Tanenbaum'),
    kurose: await pick('Computer Networking', 'Kurose'),
    katz: await pick('Introduction to modern cryptography', 'Katz'),
    cover: await pick('Elements of information theory', 'Cover'),
    gleick: await pick('Chaos', 'Gleick'),
    patterson: await pick('Computer organization and design', 'Patterson'),
    headfirst: await pick('Head First Design Patterns', 'Freeman'),
  };

  // ---- borrowing history (closed loans over the last five months, for trends)
  const pool = [b.clrs, b.kleinberg, b.sen, b.sicp, b.thinkpy, b.kr, b.aima, b.deep, b.bishop, b.mos, b.dbconcepts, b.kurose, b.nltk, b.pragmatics];
  const students = ['aarav', 'diya', 'kabir', 'meera', 'rohan', 'sara', 'researcher', 'staff'];
  let history = 0;
  for (let month = 5; month >= 1; month -= 1) {
    for (const [i, local] of students.entries()) {
      for (const pickIndex of [(i * 5 + month * 3) % pool.length, (i * 2 + month * 7 + 1) % pool.length, (i + month) % 6]) {
        const target = pool[pickIndex].editions.at(-1); // the edition with the most copies
        await query(
          `INSERT INTO loan (copy_id, user_id, issued_by, borrowed_at, due_at, returned_at)
           SELECT c.id, $2, $3, t.at, t.at + interval '14 days', t.at + interval '9 days'
             FROM copy c, (SELECT now() - make_interval(months => $4, days => $5) AS at) t
            WHERE c.barcode = $1`,
          [target.barcodes.at(-1), user[local].id, librarian.id, month, i + (pickIndex % 5)],
        );
        history += 1;
      }
    }
  }

  // ---- current state, through the real services
  const lend = (local, barcode) => circulation.checkout({ librarianId: librarian.id, borrowerEmail: email(local), barcode });

  // Every copy of "Operating system concepts" is out, and two readers are queueing.
  const borrowers = ['aarav', 'diya', 'rohan', 'staff'];
  for (const [i, barcode] of b.osc.edition.barcodes.entries()) await lend(borrowers[i % borrowers.length], barcode);
  await holds.placeHold(user.kabir.id, b.osc.edition.id);
  await holds.placeHold(user.meera.id, b.osc.edition.id);

  // A returned copy that is now READY for the next reader.
  const ready = b.elmasri.edition;
  for (const barcode of ready.barcodes.slice(1)) await lend('researcher', barcode);
  await lend('rohan', ready.barcodes[0]);
  await holds.placeHold(user.sara.id, ready.id);
  await circulation.returnCopy({ barcode: ready.barcodes[0] });

  // An overdue loan (back-dated after checkout so the due date is in the past).
  const late = await lend('kabir', b.aima.edition.barcodes[0]);
  await query(`UPDATE loan SET borrowed_at = now() - interval '20 days', due_at = now() - interval '6 days' WHERE id = $1`, [late.loan.id]);

  await lend('prof.rao', b.deep.edition.barcodes[0]);
  await lend('meera', b.thinkpy.edition.barcodes[0]);

  // ---- reading lists
  const course = await lists.createList(user['prof.rao'], {
    title: 'CS-1203 Data Structures and Algorithms: course readings',
    description: 'Required and suggested reading for the Monsoon semester. Required books are on 2-hour reserve at the desk.',
    visibility: 'shared', course_code: 'CS-1203',
    books: [b.clrs.bookId, b.kleinberg.bookId, b.sen.bookId, b.hein.bookId],
    required: [b.clrs.bookId, b.kleinberg.bookId],
  });
  await lists.setContributors(user['prof.rao'], course.id, {
    invites: [{ email: email('aarav'), role: 'editor' }, { email: email('diya'), role: 'viewer' }, { email: email('kabir'), role: 'viewer' }],
  });

  // A public course list whose discussion room the professor moderates.
  const osCourse = await lists.createList(user['prof.rao'], {
    title: 'CS-2340 Operating Systems: reading list',
    description: 'Public so that anyone auditing the course can follow along. Questions go to the moderated discussion.',
    visibility: 'public', course_code: 'CS-2340', chat_mode: 'moderated',
    books: [b.osc.bookId, b.mos.bookId, b.patterson.bookId, b.kr.bookId],
    required: [b.osc.bookId],
  });

  const publicLists = [
    ['diya', 'Algorithms interview prep', 'What I actually used.', [b.clrs, b.sen, b.kleinberg, b.sicp]],
    ['kabir', 'Building real systems', 'Beyond the syllabus.', [b.dbconcepts, b.date, b.mos, b.headfirst, b.tanenbaumNet]],
    ['meera', 'Getting started with Python', 'From zero to useful scripts.', [b.thinkpy, b.nltk, b.sicp]],
    ['rohan', 'Networks and security', '', [b.kurose, b.tanenbaumNet, b.katz, b.cover]],
    ['sara', 'Machine learning from first principles', '', [b.bishop, b.deep, b.aima, b.clrs]],
    ['researcher', 'Languages and compilers', '', [b.pragmatics, b.compilers, b.kr, b.sicp]],
  ];
  const listId = {};
  for (const [owner, title, description, picks] of publicLists) {
    listId[owner] = (await lists.createList(user[owner], { title, description, visibility: 'public', books: picks.map((x) => x.bookId) })).id;
  }
  await lists.createList(user.aarav, { title: 'Summer reading (private)', visibility: 'private', books: [b.gleick.bookId, b.cover.bookId] });

  // ---- discussion rooms
  const say1 = (local, id, body) => lists.postMessage(user[local], id, { body });
  await say1('aarav', listId.diya, 'Is CLRS worth it for interviews, or is it too much theory?');
  await say1('diya', listId.diya, 'Do chapters 15-16 (DP and greedy) properly, skim the rest. Kleinberg is friendlier for the proofs.');
  await say1('kabir', listId.diya, 'Sen is great for the randomised stuff, it is on the shelf at 005.1.');
  await say1('meera', listId.meera, 'Think Python has 5 copies, so you rarely have to wait for it.');
  await say1('prof.rao', osCourse.id, 'Welcome. Read chapters 1-3 of Silberschatz before the first lecture.');
  const q = await say1('sara', osCourse.id, 'Is the 10th edition of the Silberschatz book fine, or do we need the latest?');
  await lists.moderateMessage(user['prof.rao'], osCourse.id, q.id, 'approve');
  await say1('rohan', osCourse.id, 'Will the midterm cover scheduling?'); // left pending for the professor

  // ---- reviews
  const review = (local, x, rating, body) => reviews.createReview(user[local], x.bookId, { rating, body });
  await review('diya', b.clrs, 5, 'The reference. Dense, but every proof is there when you need it.');
  await review('aarav', b.clrs, 4, 'Heavy for a first course; pair it with lecture notes.');
  await review('kabir', b.clrs, 4, 'Exercises are excellent.');
  await review('meera', b.thinkpy, 5, 'Best first programming book I have read. Short chapters, good exercises.');
  await review('rohan', b.thinkpy, 4, '');
  await review('sara', b.thinkpy, 5, 'Clear and friendly.');
  await review('sara', b.bishop, 5, 'Hard going but worth it for the probabilistic view.');
  await review('researcher', b.sicp, 5, 'Changes how you think about programs.');
  await review('kabir', b.mos, 3, 'Good on concepts, a bit dated on examples.');

  // ---- wishlists and interests
  await profile.setWishlist(user.aarav.id, b.dbconcepts.bookId, true);
  await profile.setWishlist(user.aarav.id, b.deep.bookId, true);
  await profile.setWishlist(user.diya.id, b.katz.bookId, true);
  const subjectId = async (name) => (await query('SELECT id FROM subject WHERE name = $1', [name])).rows[0].id;
  await profile.setInterests(user.aarav.id, [await subjectId('Programming and Software Engineering'), await subjectId('Databases and Data')]);
  await profile.setInterests(user.meera.id, [await subjectId('Artificial Intelligence and Machine Learning')]);

  say(`seeded ${USERS.length} users, ${holdings.books} books / ${holdings.editions} editions / ${holdings.copies} copies from the holdings register, ${history} past loans, active loans, holds, 9 reading lists, discussions and reviews`);
  say(`sign in as any of: ${USERS.map(([l]) => email(l)).join(', ')}`);
  say(`password for every sample account: ${password}`);
  return { user, book: b };
}

export async function resetData() {
  await query(
    `TRUNCATE audit_log, notification, user_interest, wishlist_item, list_activity, list_bookmark, list_contributor,
              list_message, review, app_session, list_entry, reading_list, hold, loan, copy, cover_image, edition,
              book_subject, book_author, book, subject, author, users
     RESTART IDENTITY CASCADE`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await loadConfig();
  try {
    await migrate({ quiet: true });
    if (process.argv.includes('--reset')) await resetData();
    const existing = (await query('SELECT count(*) AS n FROM users')).rows[0].n;
    if (existing > 0) {
      console.error('The database already has data. Run "npm run seed -- --reset" to wipe it and seed again.');
      process.exitCode = 1;
    } else {
      await seed();
    }
  } finally {
    await closePool();
  }
}
