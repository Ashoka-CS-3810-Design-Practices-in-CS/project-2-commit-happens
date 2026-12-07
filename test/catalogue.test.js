// FR2, FR3: search, filters, pagination and catalogue management.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closePool, mkBook, mkUser, query, setupDatabase } from './helpers.js';
import * as catalogue from '../src/services/catalogue.js';
import * as circulation from '../src/services/circulation.js';
import * as holds from '../src/services/holds.js';

let librarian;
let reader;
const seedBooks = {};

before(async () => {
  await setupDatabase();
  librarian = await mkUser('librarian');
  reader = await mkUser();
  // Known data: every expected result below is read off this table.
  //   key        title                      author          subject      year  copies
  const rows = [
    ['graphs', 'Graph Algorithms', 'Shimon Even', 'Algorithms', 1979, 1],
    ['clrs', 'Introduction to Algorithms', 'Thomas Cormen', 'Algorithms', 2009, 1],
    ['skiena', 'The Algorithm Design Manual', 'Steven Skiena', 'Algorithms', 2008, 1],
    ['india', 'India After Gandhi', 'Ramachandra Guha', 'History', 2007, 1],
    ['gandhi', 'Gandhi Before India', 'Ramachandra Guha', 'History', 2013, 1],
  ];
  for (const [key, title, author, subject, year, copies] of rows) {
    seedBooks[key] = await mkBook(librarian, { title, authors: [author], subjects: [subject], year, copies });
  }
  // Make "clrs" unavailable.
  await circulation.checkout({ librarianId: librarian.id, borrowerEmail: reader.email, barcode: seedBooks.clrs.barcodes[0] });
});
after(closePool);

const ids = (result) => result.items.map((e) => e.id).sort((a, b) => a - b);
const editions = (...keys) => keys.map((k) => seedBooks[k].editionId).sort((a, b) => a - b);

test('text search matches title and author words, with prefixes', async () => {
  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: 'algorithm' })), editions('graphs', 'clrs', 'skiena'));
  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: 'guha' })), editions('india', 'gandhi'));
  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: 'gandhi india' })), editions('india', 'gandhi'));
  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: 'zzzz' })), []);
  // Punctuation and tsquery operators in user input are harmless.
  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: "algorithm & | ! :* ' ; --" })), editions('graphs', 'clrs', 'skiena'));
});

test('every filter combination returns exactly the expected editions (filters AND together)', async () => {
  const cases = [
    [{ subject: 'Algorithms' }, ['graphs', 'clrs', 'skiena']],
    [{ subject: 'algorithms', yearFrom: 2000 }, ['clrs', 'skiena']],
    [{ subject: 'Algorithms', yearFrom: 2000, available: 'true' }, ['skiena']],
    [{ author: 'guha', yearTo: 2010 }, ['india']],
    [{ q: 'india', author: 'guha', subject: 'History', yearFrom: 2010, yearTo: 2020 }, ['gandhi']],
    [{ q: 'algorithms', available: 'true' }, ['graphs', 'skiena']],
    [{ yearFrom: 2007, yearTo: 2009 }, ['clrs', 'skiena', 'india']],
    [{ q: 'algorithms', subject: 'History' }, []],
    [{ author: '%' }, []], // LIKE wildcards are literal text
  ];
  for (const [filters, expected] of cases) {
    assert.deepEqual(ids(await catalogue.searchCatalogue(filters)), editions(...expected), JSON.stringify(filters));
  }
});

test('results carry authors and live copy counts', async () => {
  const hit = (await catalogue.searchCatalogue({ q: 'introduction algorithms' })).items[0];
  assert.equal(hit.title, 'Introduction to Algorithms');
  assert.deepEqual(hit.authors, ['Thomas Cormen']);
  assert.equal(hit.available_copies, 0);
  assert.equal(hit.total_copies, 1);
});

test('invalid year ranges are rejected', async () => {
  await assert.rejects(catalogue.searchCatalogue({ yearFrom: 2010, yearTo: 2000 }), { status: 422 });
  await assert.rejects(catalogue.searchCatalogue({ yearFrom: 'abc' }), { status: 422 });
});

test('keyset pagination visits every edition once, even when rows are added mid-way', async () => {
  const all = ids(await catalogue.searchCatalogue({ limit: 50 }));
  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    const page = await catalogue.searchCatalogue({ limit: 2, cursor });
    seen.push(...page.items.map((e) => e.id));
    cursor = page.next_cursor;
    pages += 1;
    if (pages === 1) await mkBook(librarian, { title: 'Added While Paging', year: 2030 }); // sorts before page 1
  } while (cursor);
  assert.equal(new Set(seen).size, seen.length, 'no edition repeated');
  assert.deepEqual([...seen].sort((a, b) => a - b), all, 'no edition skipped');
  await assert.rejects(catalogue.searchCatalogue({ cursor: 'not-a-cursor' }), { status: 422 });
});

test('ISBNs are normalised to ISBN-13 and check digits are verified', () => {
  assert.equal(catalogue.normaliseIsbn('0-262-03384-4'), '9780262033848');
  assert.equal(catalogue.normaliseIsbn('978 0262033848'), '9780262033848');
  assert.equal(catalogue.normaliseIsbn('080442957X'), '9780804429573');
  assert.equal(catalogue.normaliseIsbn(''), null);
  assert.throws(() => catalogue.normaliseIsbn('9780262033849'), { status: 422 });
  assert.throws(() => catalogue.normaliseIsbn('12345'), { status: 422 });
});

test('adding a book: validation, exact duplicate, probable duplicate, forced new (ER4)', async () => {
  await assert.rejects(catalogue.createBook(librarian, { title: '', authors: [] }), (err) => err.status === 422
    && ['title', 'authors', 'pub_year', 'isbn'].every((f) => f in err.extra.fields));

  const input = { title: 'Compilers: Principles and Techniques', authors: ['Alfred Aho'], isbn: '9780321486813', pub_year: 2006, copies: 2 };
  const first = await catalogue.createBook(librarian, input);
  const copies = await query('SELECT barcode FROM copy WHERE edition_id = $1', [first.edition_id]);
  assert.equal(copies.rowCount, 2);

  // Tier 1: the same ISBN is blocked and points at the existing record.
  await assert.rejects(catalogue.createBook(librarian, { ...input, title: 'Something Else', force_new: true }),
    (err) => err.code === 'duplicate_isbn' && err.extra.existing.edition_id === first.edition_id);

  // Tier 2: near-identical title, same first author, similar year => warning with the candidate.
  const lookalike = { title: 'Compilers: Principles & Techniques', authors: ['Alfred Aho'], publisher: 'Pearson', pub_year: 2007 };
  await assert.rejects(catalogue.createBook(librarian, lookalike),
    (err) => err.code === 'probable_duplicate' && err.extra.candidates[0].book_id === first.book_id);
  // The librarian may still decide it is a different book; nothing is merged automatically.
  const forced = await catalogue.createBook(librarian, { ...lookalike, force_new: true });
  assert.notEqual(forced.book_id, first.book_id);
  // A different first author is not a probable duplicate.
  await catalogue.createBook(librarian, { ...lookalike, authors: ['Someone Else'] });
});

test('edits update search in the same transaction and are written to the audit log', async () => {
  const book = await mkBook(librarian, { title: 'Provisional Title', authors: ['Old Name'] });
  await catalogue.updateBook(librarian, book.bookId, { title: 'Quantum Fields', authors: ['Anthony Zee'] });
  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: 'quantum zee' })), [book.editionId]);
  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: 'provisional' })), []);
  const log = await query(`SELECT action FROM audit_log WHERE entity = 'book' AND entity_id = $1 ORDER BY id`, [book.bookId]);
  assert.deepEqual(log.rows.map((r) => r.action), ['book.create', 'book.update']);
});

test('removal is a soft delete and is blocked while a copy is on loan or reserved (ER4)', async () => {
  const book = await mkBook(librarian, { title: 'Removable Volume' });
  await circulation.checkout({ librarianId: librarian.id, borrowerEmail: reader.email, barcode: book.barcodes[0] });
  await assert.rejects(catalogue.removeEdition(librarian, book.editionId), { code: 'copies_in_use' });

  const waiting = await mkUser();
  await holds.placeHold(waiting.id, book.editionId);
  await circulation.returnCopy({ barcode: book.barcodes[0] }); // now RESERVED for `waiting`
  await assert.rejects(catalogue.removeEdition(librarian, book.editionId), { code: 'copies_in_use' });
  const copyId = (await query('SELECT id FROM copy WHERE barcode = $1', [book.barcodes[0]])).rows[0].id;
  await assert.rejects(catalogue.removeCopy(librarian, copyId), { code: 'copy_in_use' });

  await circulation.checkout({ librarianId: librarian.id, borrowerEmail: waiting.email, barcode: book.barcodes[0] });
  await circulation.returnCopy({ barcode: book.barcodes[0] });
  await catalogue.removeEdition(librarian, book.editionId);

  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: 'removable' })), []);
  await assert.rejects(catalogue.getBook(book.bookId, reader), { status: 404 });
  const history = await query('SELECT count(*) AS n FROM loan l JOIN copy c ON c.id = l.copy_id WHERE c.edition_id = $1', [book.editionId]);
  assert.equal(history.rows[0].n, 2, 'loan history survives removal');
});

test('incomplete records are NEEDS_REVIEW and hidden from search until completed', async () => {
  // What an import with no year produces.
  const b = (await query(`INSERT INTO book (title) VALUES ('Undated Pamphlet') RETURNING id`)).rows[0];
  const e = (await query(`INSERT INTO edition (book_id, publisher, record_status) VALUES ($1, 'Unknown', 'NEEDS_REVIEW') RETURNING id`, [b.id])).rows[0];
  await catalogue.updateBook(librarian, b.id, { authors: ['A. Nonymous'] });
  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: 'pamphlet' })), []);
  assert.ok((await catalogue.listNeedsReview({ limit: 50, offset: 0 })).some((x) => x.id === e.id));

  await catalogue.updateEdition(librarian, e.id, { pub_year: 1931 });
  assert.deepEqual(ids(await catalogue.searchCatalogue({ q: 'pamphlet' })), [e.id]);
});
