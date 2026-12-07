// Loading the library's holdings register (data/comp-sc-books.xlsx).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closePool, mkUser, query, setupDatabase } from './helpers.js';
import { cleanAuthor, cleanTitle, deweySubject, firstValidIsbn, importHoldings, parseHoldings } from '../src/import/holdings.js';
import { readXlsx } from '../src/import/xlsx.js';
import * as catalogue from '../src/services/catalogue.js';

before(setupDatabase);
after(closePool);

test('messy ISBN cells: the first ISBN with a valid check digit wins', () => {
  assert.equal(firstValidIsbn('978 8131774472'), '9788131774472');
  assert.equal(firstValidIsbn('9780123848697 (pbk.)'), '9780123848697');
  assert.equal(firstValidIsbn('9781937785734 | 1937785734 (Tr'), '9781937785734');
  assert.equal(firstValidIsbn('809252023'), null, 'nine digits is not an ISBN');
  assert.equal(firstValidIsbn('9780262033849'), null, 'bad check digit');
  assert.equal(firstValidIsbn(''), null);
});

test('authors are turned round and tidied; titles lose cataloguing punctuation', () => {
  assert.deepEqual(
    ['Bertalanffy, Ludwig von', 'Sengupta,Sankar', 'Lindholm, Tim[et.al.]', 'Kelbert, Mark.', 'Radhakrishnan, S.', 'Katz, Jonathan,', 'Jquery Community Experts', '  '].map(cleanAuthor),
    ['Ludwig von Bertalanffy', 'Sankar Sengupta', 'Tim Lindholm', 'Mark Kelbert', 'S. Radhakrishnan', 'Jonathan Katz', 'Jquery Community Experts', null],
  );
  assert.deepEqual(
    ['Introduction to java programming :', 'Modeling and Simulation.', 'Chaos : making a new science', 'The Relevance of general systems theory; : papers', 'ASP.NET 3.5'].map(cleanTitle),
    ['Introduction to java programming', 'Modeling and Simulation', 'Chaos: making a new science', 'The Relevance of general systems theory: papers', 'ASP.NET 3.5'],
  );
});

test('Dewey call numbers map to subjects, narrow ranges first', () => {
  assert.equal(deweySubject('003.54 COV - E'), 'Information Theory');
  assert.equal(deweySubject('003 BER-G'), 'Systems Theory and Modelling');
  assert.equal(deweySubject('004.6 TAN-C'), 'Computer Networks');
  assert.equal(deweySubject('005.133 KER-C'), 'Programming Languages');
  assert.equal(deweySubject('005.1 COR-I'), 'Programming and Software Engineering');
  assert.equal(deweySubject('005.74 ELM-D'), 'Databases and Data');
  assert.equal(deweySubject('006.31 BIS-P'), 'Artificial Intelligence and Machine Learning');
  assert.equal(deweySubject('006.7882 SHE-A'), 'Web and Multimedia');
  assert.equal(deweySubject('REF'), null);
});

test('rows group into books, editions and copies; one ISBN never lands in two books', async () => {
  const rows = [
    ['', '', 'List of Books', ''],
    ['Accession Date', 'ISBN', 'Author', 'Title', 'Call Number', 'Barcode'],
    ['2014-12-01', '978 8120340077', 'Cormen, Thomas H.', 'Introduction to Algorithms', '005.1 COR-I', '1'],
    ['2014-12-01', '978 8120340077', 'Cormen Thomas', 'Introduction To Algorithms', '005.1 COR-I', '2'],
    ['2025-01-01', '9780262046305', 'Cormen, Thomas H.', 'Introduction to algorithms', '005.13 COR-I', '3'],
    ['0000-00-00', '', '', 'Clean code:', '005.1 MAR - C', '4'],
    ['2020-01-01', '', 'Somebody', '', '005', ''],
  ];
  const { books, skipped } = parseHoldings(rows);
  assert.equal(books.length, 2);
  const clrs = books.find((b) => b.title === 'Introduction to Algorithms');
  assert.deepEqual(clrs.authors, ['Thomas H. Cormen']);
  assert.deepEqual(clrs.editions.map((e) => [e.isbn, e.copies.map((c) => c.barcode)]), [['9788120340077', ['1', '2']], ['9780262046305', ['3']]]);
  const clean = books.find((b) => b.title === 'Clean code');
  assert.deepEqual([clean.authors, clean.editions[0].copies[0].accessionedOn], [[], null]);
  assert.deepEqual(skipped, [{ row: 7, reason: 'no barcode' }]);
});

test('the real register loads completely, searchably and idempotently', async () => {
  const sheet = await readXlsx('data/comp-sc-books.xlsx');
  const copyRows = sheet.filter((r) => /^\d+$/.test(String(r[5] ?? '').trim())).length;
  const librarian = await mkUser('librarian');

  const first = await importHoldings({ actorId: librarian.id, quiet: true });
  assert.equal(first.copies, copyRows, 'one copy per spreadsheet row');
  assert.equal((await query('SELECT count(*) AS n FROM copy')).rows[0].n, copyRows);
  assert.equal((await query(`SELECT count(*) AS n FROM copy WHERE barcode = '71319'`)).rows[0].n, 1, 'real barcodes are kept');

  // Rows without an author are held back for a librarian; the rest are searchable.
  const review = (await query(`SELECT count(DISTINCT book_id) AS n FROM edition WHERE record_status = 'NEEDS_REVIEW'`)).rows[0].n;
  assert.equal(review, first.needsReview);
  const found = await catalogue.searchCatalogue({ q: 'introduction algorithms', author: 'Cormen' });
  assert.ok(found.items.length >= 2);
  assert.ok(found.items.every((e) => e.call_number && e.call_number.includes('COR')));
  const subject = await catalogue.searchCatalogue({ subject: 'Computer Science', limit: 50 });
  assert.equal(subject.items.length, 50, 'the parent subject finds books filed under its children');

  const again = await importHoldings({ actorId: librarian.id, quiet: true });
  assert.deepEqual([again.books, again.copies, again.skippedExisting], [0, 0, copyRows]);
});
