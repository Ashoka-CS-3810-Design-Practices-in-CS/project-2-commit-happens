// Loads the library's holdings register ("Comp. Sc. Books.xlsx", kept as
// data/comp-sc-books.xlsx) into the catalogue.
//
//   npm run import:holdings                      # data/comp-sc-books.xlsx
//   npm run import:holdings -- path/to/file.xlsx
//
// Each spreadsheet row is ONE PHYSICAL COPY:
//   Accession Date | ISBN | Author | Title | Call Number | Barcode
//
// They are grouped into the book / edition / copy model of A4 section 7.1:
//   copy     one row; its barcode is the library's real barcode
//   edition  rows sharing a valid ISBN (else the same title, author and call number)
//   book     editions with the same normalised title and author surname
//
// Clean-up rules (each is visible in the code below):
//   - ISBN cells may hold several ISBNs or notes ("9780123848697 (pbk.)",
//     "a | b | c"): the first one whose check digit is valid is used.
//   - "Surname, Given" authors become "Given Surname"; "[et.al.]" is dropped.
//   - trailing " :", " /", "." in titles are trimmed.
//   - subjects come from the Dewey number at the start of the call number,
//     all under the parent subject "Computer Science".
//   - "0000-00-00" accession dates are stored as unknown.
//   - the register has no publication years, so year is left empty; a copy
//     with a call number is still a complete record (see refreshEditions).
//     Rows with no author become NEEDS_REVIEW and wait for a librarian.
//
// Re-running is safe: copies whose barcode already exists are skipped.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTx } from '../db.js';
import { normaliseIsbn, refreshEditions, setBookAuthors, setBookSubjects } from '../services/catalogue.js';
import { readXlsx } from './xlsx.js';

export const DEFAULT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'comp-sc-books.xlsx');
export const PARENT_SUBJECT = 'Computer Science';

// ------------------------------------------------------------ normalising

export function firstValidIsbn(cell) {
  for (const token of String(cell || '').split(/[|,;]/)) {
    const digits = token.replace(/\(.*$/, '').replace(/[^0-9Xx]/g, '');
    if (digits.length !== 10 && digits.length !== 13) continue;
    try {
      const isbn = normaliseIsbn(digits);
      if (isbn) return isbn;
    } catch { /* bad check digit: try the next token */ }
  }
  return null;
}

export function cleanAuthor(raw) {
  let s = String(raw || '').replace(/\[.*?\]/g, '').replace(/\s+/g, ' ').trim();
  s = s.replace(/[,;]+$/, '').trim();
  if (!s) return null;
  const comma = s.indexOf(',');
  if (comma > 0) {
    const surname = s.slice(0, comma).trim();
    let given = s.slice(comma + 1).trim().replace(/[,;]+$/, '').trim();
    // "Mark." -> "Mark", but keep the dot after an initial ("S." / "Brian W.").
    if (/[a-z]{2}\.$/i.test(given)) given = given.slice(0, -1);
    s = given ? `${given} ${surname}` : surname;
  }
  return s.replace(/\s+/g, ' ').trim();
}

export function cleanTitle(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/\s*[:/;,]\s*$/, '').replace(/(?<![A-Z])\.$/, '').trim();
  s = s.replace(/\s*;\s*:\s*/g, ': ').replace(/\s+:\s*/g, ': ').replace(/\s+;\s*/g, '; ');
  return s ? s[0].toUpperCase() + s.slice(1) : '';
}

const titleKey = (title) => title.toLowerCase()
  .replace(/['’`]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ')
  .replace(/^(the|a|an) /, '')
  .trim();
const authorKey = (author) => (author ? author.split(' ').pop().toLowerCase().replace(/[^\p{L}]/gu, '') : '');

// Dewey Decimal Classification (23rd ed.) ranges present in the register.
export function deweySubject(callNumber) {
  const m = /^\s*(\d{3})(?:\.(\d+))?/.exec(String(callNumber || ''));
  if (!m) return null;
  const n = Number(`${m[1]}.${m[2] || '0'}`);
  const ranges = [
    [3.54, 3.6, 'Information Theory'],
    [3, 4, 'Systems Theory and Modelling'],
    [4.2, 4.4, 'Computer Architecture'],
    [4.6, 4.7, 'Computer Networks'],
    [4, 5, 'Computing (General)'],
    [5.13, 5.14, 'Programming Languages'],
    [5.4, 5.5, 'Operating Systems'],
    [5.7, 5.8, 'Databases and Data'],
    [5.8, 5.9, 'Security and Cryptography'],
    [5, 6, 'Programming and Software Engineering'],
    [6.3, 6.5, 'Artificial Intelligence and Machine Learning'],
    [6.6, 6.7, 'Computer Graphics'],
    [6.7, 6.8, 'Web and Multimedia'],
    [6, 7, 'Special Computing Methods'],
  ];
  // "005.133" -> 5.133; the first matching range wins, so narrow ranges come first.
  const hit = ranges.find(([lo, hi]) => n >= lo && n < hi);
  return hit ? hit[2] : null;
}

function parseDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!m || m[1] === '0000' || m[2] === '00' || m[3] === '00') return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

// Most frequent non-empty value; ties go to the longer (usually fuller) spelling.
const mostCommon = (values) => {
  const counts = new Map();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0]?.[0] ?? null;
};

// rows: the sheet as arrays. Finds the header row, then groups copies.
export function parseHoldings(rows) {
  const headerIndex = rows.findIndex((r) => r.some((c) => /^barcode$/i.test(String(c).trim())));
  if (headerIndex < 0) throw new Error('No header row with a "Barcode" column was found.');
  const header = rows[headerIndex].map((c) => String(c).trim().toLowerCase());
  const col = (name) => header.findIndex((h) => h.startsWith(name));
  const at = { date: col('accession'), isbn: col('isbn'), author: col('author'), title: col('title'), call: col('call'), barcode: col('barcode') };

  const books = new Map(); // bookKey -> { titles, authors, subjects, editions: Map(editionKey -> edition) }
  const bookOfIsbn = new Map(); // an ISBN always lands in one book, whatever spelling the row used
  const skipped = [];
  for (const [i, r] of rows.slice(headerIndex + 1).entries()) {
    const barcode = String(r[at.barcode] ?? '').trim();
    const title = cleanTitle(r[at.title]);
    if (!barcode || !title) {
      if (r.some((c) => String(c).trim())) skipped.push({ row: headerIndex + 2 + i, reason: !barcode ? 'no barcode' : 'no title' });
      continue;
    }
    const author = cleanAuthor(r[at.author]);
    const callNumber = String(r[at.call] ?? '').replace(/\s+/g, ' ').trim() || null;
    const isbn = firstValidIsbn(r[at.isbn]);

    const bookKey = (isbn && bookOfIsbn.get(isbn)) || `${titleKey(title)}|${authorKey(author)}`;
    let book = books.get(bookKey);
    if (!book) {
      book = { titles: [], authors: [], subjects: new Set(), editions: new Map() };
      books.set(bookKey, book);
    }
    if (isbn) bookOfIsbn.set(isbn, bookKey);
    book.titles.push(title);
    book.authors.push(author);
    const subject = deweySubject(callNumber);
    if (subject) book.subjects.add(subject);

    const editionKey = isbn ?? `noisbn|${(callNumber || '').toLowerCase()}`;
    let edition = book.editions.get(editionKey);
    if (!edition) {
      edition = { isbn, callNumbers: [], copies: [] };
      book.editions.set(editionKey, edition);
    }
    edition.callNumbers.push(callNumber);
    edition.copies.push({ barcode, accessionedOn: parseDate(r[at.date]) });
  }

  return {
    books: [...books.values()].map((b) => ({
      title: mostCommon(b.titles),
      authors: [mostCommon(b.authors)].filter(Boolean),
      subjects: [...b.subjects],
      editions: [...b.editions.values()].map((e) => ({ isbn: e.isbn, callNumber: mostCommon(e.callNumbers), copies: e.copies })),
    })),
    skipped,
  };
}

// ---------------------------------------------------------------- loading

export async function importHoldings({ actorId = null, file = DEFAULT_FILE, quiet = false } = {}) {
  const say = (...a) => { if (!quiet) console.log(...a); };
  const { books, skipped } = parseHoldings(await readXlsx(file));

  return withTx(async (client) => {
    await client.query('INSERT INTO subject (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [PARENT_SUBJECT]);
    const existingBarcodes = new Set((await client.query('SELECT barcode FROM copy')).rows.map((r) => r.barcode));
    const stats = { books: 0, editions: 0, copies: 0, skippedExisting: 0, needsReview: 0 };

    for (const book of books) {
      const fresh = book.editions.map((e) => ({ ...e, copies: e.copies.filter((c) => !existingBarcodes.has(c.barcode)) }))
        .filter((e) => e.copies.length);
      stats.skippedExisting += book.editions.reduce((n, e) => n + e.copies.length, 0) - fresh.reduce((n, e) => n + e.copies.length, 0);
      if (!fresh.length) continue;

      // Re-runs: attach to an edition that already has this ISBN, if any.
      let bookId = null;
      for (const e of fresh) {
        if (!e.isbn) continue;
        const found = (await client.query('SELECT id, book_id FROM edition WHERE isbn = $1', [e.isbn])).rows[0];
        if (found) { bookId = found.book_id; e.editionId = found.id; }
      }
      if (!bookId) {
        bookId = (await client.query('INSERT INTO book (title, description) VALUES ($1, $2) RETURNING id', [book.title, ''])).rows[0].id;
        await setBookAuthors(client, bookId, book.authors);
        await setBookSubjects(client, bookId, book.subjects);
        stats.books += 1;
      }
      for (const e of fresh) {
        if (!e.editionId) {
          e.editionId = (await client.query(
            'INSERT INTO edition (book_id, isbn, call_number) VALUES ($1, $2, $3) RETURNING id',
            [bookId, e.isbn, e.callNumber],
          )).rows[0].id;
          stats.editions += 1;
        }
        for (const c of e.copies) {
          await client.query('INSERT INTO copy (edition_id, barcode, accessioned_on) VALUES ($1, $2, $3)', [e.editionId, c.barcode, c.accessionedOn]);
          existingBarcodes.add(c.barcode);
          stats.copies += 1;
        }
      }
      await refreshEditions(client, bookId);
      if (!book.authors.length) stats.needsReview += 1;
    }

    await client.query(
      `UPDATE subject SET parent_id = (SELECT id FROM subject WHERE name = $1)
        WHERE name <> $1 AND parent_id IS NULL AND id IN (SELECT subject_id FROM book_subject)`,
      [PARENT_SUBJECT],
    );
    await client.query(
      'INSERT INTO audit_log (actor_id, action, entity, detail) VALUES ($1, $2, $3, $4)',
      [actorId, 'catalogue.import_holdings', 'catalogue', JSON.stringify({ file: path.basename(file), ...stats, skipped_rows: skipped.length })],
    );
    say(`holdings: ${stats.books} books, ${stats.editions} editions, ${stats.copies} copies imported`
      + `${stats.skippedExisting ? `, ${stats.skippedExisting} copies already present` : ''}`
      + `${stats.needsReview ? `, ${stats.needsReview} books without an author left for librarian review` : ''}`
      + `${skipped.length ? `, ${skipped.length} rows skipped (no barcode or title)` : ''}`);
    return { ...stats, skipped };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { loadConfig } = await import('../config.js');
  const { closePool } = await import('../db.js');
  const { migrate } = await import('../migrate.js');
  await loadConfig();
  try {
    await migrate({ quiet: true });
    await importHoldings({ file: process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_FILE });
  } finally {
    await closePool();
  }
}
