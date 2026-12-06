// Sample data:  npm run seed            (refuses if data already exists)
//               npm run seed -- --reset (wipes every table first)
//
// Book metadata is public bibliographic data; all users, loans, holds and
// lists are invented (Assignment 4, assumption 5). Current loans, holds and
// lists are created through the same service functions the API uses, so the
// seeded state obeys every invariant.

import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { closePool, query } from './db.js';
import { hashPassword } from './auth.js';
import { migrate } from './migrate.js';
import * as catalogue from './services/catalogue.js';
import * as circulation from './services/circulation.js';
import * as holds from './services/holds.js';
import * as lists from './services/lists.js';
import * as profile from './services/profile.js';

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

// [title, authors, subjects, isbn, publisher, year, copies]
const BOOKS = [
  ['Introduction to Algorithms', ['Thomas H. Cormen', 'Charles E. Leiserson', 'Ronald L. Rivest', 'Clifford Stein'], ['Algorithms', 'Computer Science'], '9780262033848', 'MIT Press', 2009, 2],
  ['Algorithm Design', ['Jon Kleinberg', 'Éva Tardos'], ['Algorithms', 'Computer Science'], '9780321295354', 'Pearson', 2005, 2],
  ['Algorithms', ['Robert Sedgewick', 'Kevin Wayne'], ['Algorithms', 'Computer Science'], '9780321573513', 'Addison-Wesley', 2011, 1],
  ['Algorithms', ['Sanjoy Dasgupta', 'Christos Papadimitriou', 'Umesh Vazirani'], ['Algorithms', 'Computer Science'], '9780073523408', 'McGraw-Hill', 2006, 2],
  ['Concrete Mathematics', ['Ronald L. Graham', 'Donald E. Knuth', 'Oren Patashnik'], ['Mathematics', 'Computer Science'], '9780201558029', 'Addison-Wesley', 1994, 1],
  ['Structure and Interpretation of Computer Programs', ['Harold Abelson', 'Gerald Jay Sussman'], ['Programming', 'Computer Science'], '9780262510875', 'MIT Press', 1996, 2],
  ['Introduction to the Theory of Computation', ['Michael Sipser'], ['Theory of Computation', 'Computer Science'], '9781133187790', 'Cengage', 2012, 2],
  ['Designing Data-Intensive Applications', ['Martin Kleppmann'], ['Databases', 'Computer Science'], '9781449373320', "O'Reilly", 2017, 2],
  ['Database System Concepts', ['Abraham Silberschatz', 'Henry F. Korth', 'S. Sudarshan'], ['Databases', 'Computer Science'], '9780078022159', 'McGraw-Hill', 2019, 2],
  ['Design Patterns', ['Erich Gamma', 'Richard Helm', 'Ralph Johnson', 'John Vlissides'], ['Software Engineering', 'Computer Science'], '9780201633610', 'Addison-Wesley', 1994, 1],
  ['Clean Code', ['Robert C. Martin'], ['Software Engineering', 'Computer Science'], '9780132350884', 'Prentice Hall', 2008, 2],
  ['The Pragmatic Programmer', ['Andrew Hunt', 'David Thomas'], ['Software Engineering', 'Computer Science'], '9780201616224', 'Addison-Wesley', 1999, 1],
  ['The Mythical Man-Month', ['Frederick P. Brooks Jr.'], ['Software Engineering'], '9780201835953', 'Addison-Wesley', 1995, 1],
  ['Artificial Intelligence: A Modern Approach', ['Stuart Russell', 'Peter Norvig'], ['Artificial Intelligence', 'Computer Science'], '9780136042594', 'Pearson', 2009, 2],
  ['Deep Learning', ['Ian Goodfellow', 'Yoshua Bengio', 'Aaron Courville'], ['Artificial Intelligence', 'Computer Science'], '9780262035613', 'MIT Press', 2016, 1],
  ['Pattern Recognition and Machine Learning', ['Christopher M. Bishop'], ['Artificial Intelligence', 'Mathematics'], '9780387310732', 'Springer', 2006, 1],
  ['Sapiens: A Brief History of Humankind', ['Yuval Noah Harari'], ['History'], '9780062316097', 'Harper', 2015, 2],
  ['India After Gandhi', ['Ramachandra Guha'], ['History', 'Politics'], '9780060958589', 'Ecco', 2007, 2],
  ['The Discovery of India', ['Jawaharlal Nehru'], ['History', 'Politics'], '9780195623598', 'Oxford University Press', 1989, 1],
  ['The Argumentative Indian', ['Amartya Sen'], ['History', 'Philosophy', 'Politics'], '9780312426026', 'Picador', 2006, 2],
  ['Orientalism', ['Edward W. Said'], ['History', 'Literature'], '9780394740676', 'Vintage', 1979, 1],
  ['Poor Economics', ['Abhijit V. Banerjee', 'Esther Duflo'], ['Economics'], '9781610390934', 'PublicAffairs', 2012, 2],
  ['Capital in the Twenty-First Century', ['Thomas Piketty'], ['Economics'], '9780674430006', 'Harvard University Press', 2014, 1],
  ['Thinking, Fast and Slow', ['Daniel Kahneman'], ['Psychology', 'Economics'], '9780374533557', 'Farrar, Straus and Giroux', 2013, 2],
  ['Freakonomics', ['Steven D. Levitt', 'Stephen J. Dubner'], ['Economics'], '9780060731335', 'William Morrow', 2005, 1],
  ['The Republic', ['Plato'], ['Philosophy'], '9780140455113', 'Penguin Classics', 2007, 2],
  ['Meditations', ['Marcus Aurelius'], ['Philosophy'], '9780812968255', 'Modern Library', 2003, 1],
  ['The Structure of Scientific Revolutions', ['Thomas S. Kuhn'], ['Philosophy', 'Science'], '9780226458120', 'University of Chicago Press', 2012, 1],
  ['A Brief History of Time', ['Stephen Hawking'], ['Science'], '9780553380163', 'Bantam', 1998, 2],
  ['The Selfish Gene', ['Richard Dawkins'], ['Science'], '9780198788607', 'Oxford University Press', 2016, 1],
  ['The God of Small Things', ['Arundhati Roy'], ['Literature'], '9780812979657', 'Random House', 2008, 2],
  ["Midnight's Children", ['Salman Rushdie'], ['Literature'], '9780812976533', 'Random House', 2006, 1],
  ['Nineteen Eighty-Four', ['George Orwell'], ['Literature', 'Politics'], '9780451524935', 'Signet Classics', 1961, 2],
  ['Pride and Prejudice', ['Jane Austen'], ['Literature'], '9780141439518', 'Penguin Classics', 2002, 1],
  ['To Kill a Mockingbird', ['Harper Lee'], ['Literature'], '9780061120084', 'Harper Perennial', 2006, 1],
  ['Gitanjali', ['Rabindranath Tagore'], ['Literature', 'Poetry'], null, 'Macmillan', 1913, 1],
];

const email = (local) => `${local}@${DOMAIN}`;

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

  // ---- catalogue
  await query(`INSERT INTO subject (name) VALUES ('Computer Science') ON CONFLICT DO NOTHING`);
  const book = {}; // title|firstAuthor -> { bookId, editionId, barcodes }
  const ordered = [];
  for (const [title, authors, subjects, isbn, publisher, year, copies] of BOOKS) {
    let validIsbn = isbn;
    try {
      catalogue.normaliseIsbn(isbn);
    } catch {
      say(`  note: ISBN ${isbn} for "${title}" failed its check digit; stored without ISBN`);
      validIsbn = null;
    }
    const created = await catalogue.createBook(librarian, {
      title, authors, subjects, isbn: validIsbn, publisher, pub_year: year, copies, force_new: true,
      description: `${title} by ${authors.join(', ')}.`,
    });
    const barcodes = (await query('SELECT barcode FROM copy WHERE edition_id = $1 ORDER BY barcode', [created.edition_id])).rows.map((r) => r.barcode);
    const entry = { title, bookId: created.book_id, editionId: created.edition_id, barcodes };
    book[`${title}|${authors[0]}`] = entry;
    ordered.push(entry);
  }
  // Subject hierarchy: a search for "Computer Science" also finds its children.
  await query(
    `UPDATE subject SET parent_id = (SELECT id FROM subject WHERE name = 'Computer Science')
      WHERE name IN ('Algorithms', 'Databases', 'Software Engineering', 'Artificial Intelligence', 'Theory of Computation', 'Programming')`,
  );
  // A second edition of one book, to show book / edition / copy as separate things.
  const clrs = book['Introduction to Algorithms|Thomas H. Cormen'];
  const clrs4 = await catalogue.addEdition(librarian, clrs.bookId, { isbn: '9780262046305', publisher: 'MIT Press', pub_year: 2022, copies: 1 });

  // ---- borrowing history (closed loans over the last five months, for trends)
  const students = ['aarav', 'diya', 'kabir', 'meera', 'rohan', 'sara', 'researcher', 'staff'];
  let history = 0;
  for (let month = 5; month >= 1; month -= 1) {
    for (const [i, local] of students.entries()) {
      for (const pick of [(i * 5 + month * 3) % ordered.length, (i * 2 + month * 7 + 1) % ordered.length, (i + month) % 6]) {
        const target = ordered[pick];
        await query(
          `INSERT INTO loan (copy_id, user_id, issued_by, borrowed_at, due_at, returned_at)
           SELECT c.id, $2, $3, t.at, t.at + interval '14 days', t.at + interval '9 days'
             FROM copy c, (SELECT now() - make_interval(months => $4, days => $5) AS at) t
            WHERE c.barcode = $1`,
          [target.barcodes[0], user[local].id, librarian.id, month, i + pick % 5],
        );
        history += 1;
      }
    }
  }

  // ---- current state, through the real services
  const lend = (local, barcode) => circulation.checkout({ librarianId: librarian.id, borrowerEmail: email(local), barcode });

  // Both third-edition copies of CLRS are out, and two readers are queueing.
  await lend('aarav', clrs.barcodes[0]);
  await lend('diya', clrs.barcodes[1]);
  await holds.placeHold(user.kabir.id, clrs.editionId);
  await holds.placeHold(user.meera.id, clrs.editionId);

  // A returned copy that is now READY for the next reader.
  const sedgewick = book['Algorithms|Robert Sedgewick'];
  await lend('rohan', sedgewick.barcodes[0]);
  await holds.placeHold(user.sara.id, sedgewick.editionId);
  await circulation.returnCopy({ barcode: sedgewick.barcodes[0] });

  // An overdue loan (back-dated after checkout so the due date is in the past).
  const sapiens = book['Sapiens: A Brief History of Humankind|Yuval Noah Harari'];
  const late = await lend('kabir', sapiens.barcodes[0]);
  await query(`UPDATE loan SET borrowed_at = now() - interval '20 days', due_at = now() - interval '6 days' WHERE id = $1`, [late.loan.id]);

  await lend('prof.rao', book['Deep Learning|Ian Goodfellow'].barcodes[0]);
  await lend('meera', book['Poor Economics|Abhijit V. Banerjee'].barcodes[0]);

  // ---- reading lists
  const id = (key) => book[key].bookId;
  const course = await lists.createList(user['prof.rao'], {
    title: 'CS-1203 Data Structures and Algorithms: course readings',
    description: 'Required and recommended reading for the Monsoon semester.',
    visibility: 'shared', course_code: 'CS-1203',
    books: [id('Introduction to Algorithms|Thomas H. Cormen'), id('Algorithm Design|Jon Kleinberg'), id('Algorithms|Sanjoy Dasgupta'), id('Concrete Mathematics|Ronald L. Graham')],
  });
  await lists.setContributors(user['prof.rao'], course.id, {
    invites: [{ email: email('aarav'), role: 'editor' }, { email: email('diya'), role: 'viewer' }, { email: email('kabir'), role: 'viewer' }],
  });

  const publicLists = [
    ['diya', 'Algorithms interview prep', 'What I actually used.', ['Introduction to Algorithms|Thomas H. Cormen', 'Algorithms|Robert Sedgewick', 'Algorithm Design|Jon Kleinberg', 'Structure and Interpretation of Computer Programs|Harold Abelson']],
    ['kabir', 'Building real systems', 'Beyond the syllabus.', ['Designing Data-Intensive Applications|Martin Kleppmann', 'Clean Code|Robert C. Martin', 'The Pragmatic Programmer|Andrew Hunt', 'Design Patterns|Erich Gamma', 'Database System Concepts|Abraham Silberschatz']],
    ['meera', 'Understanding modern India', 'History and argument.', ['India After Gandhi|Ramachandra Guha', 'The Argumentative Indian|Amartya Sen', 'The Discovery of India|Jawaharlal Nehru', "Midnight's Children|Salman Rushdie", 'The God of Small Things|Arundhati Roy']],
    ['rohan', 'Economics without the equations', '', ['Poor Economics|Abhijit V. Banerjee', 'Thinking, Fast and Slow|Daniel Kahneman', 'Freakonomics|Steven D. Levitt', 'Capital in the Twenty-First Century|Thomas Piketty']],
    ['sara', 'Machine learning from first principles', '', ['Pattern Recognition and Machine Learning|Christopher M. Bishop', 'Deep Learning|Ian Goodfellow', 'Artificial Intelligence: A Modern Approach|Stuart Russell', 'Introduction to Algorithms|Thomas H. Cormen']],
    ['researcher', 'Philosophy of science starter', '', ['The Structure of Scientific Revolutions|Thomas S. Kuhn', 'The Selfish Gene|Richard Dawkins', 'A Brief History of Time|Stephen Hawking', 'The Republic|Plato']],
  ];
  for (const [owner, title, description, keys] of publicLists) {
    await lists.createList(user[owner], { title, description, visibility: 'public', books: keys.map(id) });
  }
  await lists.createList(user.aarav, { title: 'Summer reading (private)', visibility: 'private', books: [id('Nineteen Eighty-Four|George Orwell'), id('Meditations|Marcus Aurelius')] });

  // ---- wishlists and interests
  await profile.setWishlist(user.aarav.id, id('Designing Data-Intensive Applications|Martin Kleppmann'), true);
  await profile.setWishlist(user.aarav.id, id('Deep Learning|Ian Goodfellow'), true);
  await profile.setWishlist(user.diya.id, id('The Argumentative Indian|Amartya Sen'), true);
  const subjectId = async (name) => (await query('SELECT id FROM subject WHERE name = $1', [name])).rows[0].id;
  await profile.setInterests(user.aarav.id, [await subjectId('Algorithms'), await subjectId('Databases')]);
  await profile.setInterests(user.meera.id, [await subjectId('History')]);

  say(`seeded ${USERS.length} users, ${ordered.length} books (${ordered.length + 1} editions), ${history} past loans, 5 current loans, 3 active holds, 8 reading lists`);
  say(`sign in as any of: ${USERS.map(([l]) => email(l)).join(', ')}`);
  say(`password for every sample account: ${password}`);
  return { user, book, clrs4 };
}

export async function resetData() {
  await query(
    `TRUNCATE audit_log, notification, user_interest, wishlist_item, list_activity, list_bookmark, list_contributor,
              list_entry, reading_list, hold, loan, copy, edition, book_subject, book_author, book, subject, author, users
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
