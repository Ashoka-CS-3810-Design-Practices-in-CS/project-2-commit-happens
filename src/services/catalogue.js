// Catalogue: search (FR2, Algorithm 2) and librarian management (FR3, Q4, Q12).

import crypto from 'node:crypto';
import { config } from '../config.js';
import { query, withTx } from '../db.js';
import { AppError, badRequest, cleanString, conflict, log, notFound } from '../http.js';
import { coverUrl, sniffImageType, storage } from '../aws/storage.js';
import { lockEdition, promoteNext } from './holds.js';
import { reviewSummary } from './reviews.js';

// ------------------------------------------------------------------ helpers

function check13(first12) {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(first12[i]) * (i % 2 ? 3 : 1);
  return String((10 - (sum % 10)) % 10);
}

// Accepts ISBN-10 or ISBN-13 with spaces or hyphens; stores one ISBN-13 format.
export function normaliseIsbn(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const s = String(raw).replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{9}[\dX]$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 10; i += 1) sum += (10 - i) * (s[i] === 'X' ? 10 : Number(s[i]));
    if (sum % 11 !== 0) throw badRequest('The ISBN check digit is wrong.', { isbn: 'Check digit does not match; please re-type the ISBN.' });
    const core = `978${s.slice(0, 9)}`;
    return core + check13(core);
  }
  if (/^\d{13}$/.test(s)) {
    if (check13(s.slice(0, 12)) !== s[12]) throw badRequest('The ISBN check digit is wrong.', { isbn: 'Check digit does not match; please re-type the ISBN.' });
    return s;
  }
  throw badRequest('The ISBN must have 10 or 13 digits.', { isbn: 'Must be a 10 or 13 digit ISBN.' });
}

function parseYear(value, field) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1000 || n > 2100) throw badRequest('The year is not valid.', { [field]: 'Must be a year between 1000 and 2100.' });
  return n;
}

function cleanNames(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const name = cleanString(raw, { max: 200 });
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      out.push(name);
    }
  }
  return out;
}

async function audit(client, actorId, action, entity, entityId, detail = {}) {
  await client.query(
    'INSERT INTO audit_log (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5)',
    [actorId, action, entity, entityId, JSON.stringify(detail)],
  );
}

export async function setBookAuthors(client, bookId, names) {
  await client.query('DELETE FROM book_author WHERE book_id = $1', [bookId]);
  for (const [i, name] of names.entries()) {
    const { rows } = await client.query(
      'INSERT INTO author (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id',
      [name],
    );
    await client.query('INSERT INTO book_author (book_id, author_id, position) VALUES ($1, $2, $3)', [bookId, rows[0].id, i + 1]);
  }
}

export async function setBookSubjects(client, bookId, names) {
  await client.query('DELETE FROM book_subject WHERE book_id = $1', [bookId]);
  for (const name of names) {
    const { rows } = await client.query(
      'INSERT INTO subject (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id',
      [name],
    );
    await client.query('INSERT INTO book_subject (book_id, subject_id) VALUES ($1, $2)', [bookId, rows[0].id]);
  }
}

// Rebuilds the full-text document and completeness flag of every edition of a
// book. Called in the same transaction as any edit, so search never lags.
export async function refreshEditions(client, bookId) {
  await client.query(
    `UPDATE edition e SET
        search_doc = setweight(to_tsvector('english', b.title), 'A')
          || setweight(to_tsvector('english', COALESCE(
               (SELECT string_agg(a.name, ' ') FROM book_author ba JOIN author a ON a.id = ba.author_id WHERE ba.book_id = b.id), '')), 'B'),
        -- Complete = an author, something that identifies the edition (ISBN,
        -- publisher or shelf call number) and a year. A shelved holding with a
        -- call number counts as dated by its accession record, because the
        -- library's own holdings list has no publication years.
        record_status = CASE
          WHEN (e.pub_year IS NOT NULL OR COALESCE(btrim(e.call_number), '') <> '')
           AND (e.isbn IS NOT NULL OR COALESCE(btrim(e.publisher), '') <> '' OR COALESCE(btrim(e.call_number), '') <> '')
           AND EXISTS (SELECT 1 FROM book_author ba WHERE ba.book_id = b.id)
          THEN 'ACTIVE' ELSE 'NEEDS_REVIEW' END
       FROM book b
      WHERE b.id = e.book_id AND b.id = $1`,
    [bookId],
  );
}

async function nextBarcode(client, editionId) {
  const { rows } = await client.query('SELECT count(*) AS n FROM copy WHERE edition_id = $1', [editionId]);
  return `ASH-${String(editionId).padStart(5, '0')}-${String(rows[0].n + 1).padStart(2, '0')}`;
}

// Columns shared by search results and book pages. Availability is always
// derived from copy rows at read time; there is no stored counter to drift.
const EDITION_COLUMNS = `
  e.id, e.book_id, b.title, e.isbn, e.publisher, e.pub_year, e.call_number, e.record_status,
  (SELECT ci.object_key FROM cover_image ci WHERE ci.id = e.cover_image_id) AS cover_key,
  (SELECT COALESCE(json_agg(a.name ORDER BY ba.position), '[]'::json)
     FROM book_author ba JOIN author a ON a.id = ba.author_id WHERE ba.book_id = b.id) AS authors,
  (SELECT COALESCE(json_agg(s.name ORDER BY s.name), '[]'::json)
     FROM book_subject bs JOIN subject s ON s.id = bs.subject_id WHERE bs.book_id = b.id) AS subjects,
  (SELECT count(*) FROM copy c WHERE c.edition_id = e.id AND c.removed_at IS NULL AND c.status = 'AVAILABLE') AS available_copies,
  (SELECT count(*) FROM copy c WHERE c.edition_id = e.id AND c.removed_at IS NULL) AS total_copies,
  (SELECT count(*) FROM hold h WHERE h.edition_id = e.id AND h.status = 'WAITING') AS queue_length`;

function presentEdition(row) {
  const { cover_key: coverKey, ...rest } = row;
  return { ...rest, cover_url: coverUrl(coverKey) };
}

// ------------------------------------------------------------------- search

const encodeCursor = (row) => Buffer.from(JSON.stringify([row.rank, row.sort_year, row.id])).toString('base64url');
function decodeCursor(cursor) {
  try {
    const [rank, year, id] = JSON.parse(Buffer.from(String(cursor), 'base64url').toString());
    if ([rank, year, id].every(Number.isInteger)) return { rank, year, id };
  } catch { /* fall through */ }
  throw badRequest('The page cursor is not valid.');
}

// Algorithm 2. Filters combine with AND. Results are ordered by relevance,
// then year, then edition id; the id tie-break makes the order total, so
// keyset pagination can neither skip nor repeat an edition.
export async function searchCatalogue({ q, author, subject, yearFrom, yearTo, available, cursor, limit = 20 }) {
  const from = parseYear(yearFrom, 'year_from');
  const to = parseYear(yearTo, 'year_to');
  if (from != null && to != null && from > to) {
    throw badRequest('The year range is the wrong way round.', { year_from: 'Must not be later than the "to" year.' });
  }
  const pageSize = Math.min(Math.max(Number(limit) || 20, 1), 50);

  const params = [];
  const p = (value) => `$${params.push(value)}`;
  const where = [`e.removed_at IS NULL`, `b.removed_at IS NULL`, `e.record_status = 'ACTIVE'`];
  let rank = '0';

  const terms = (cleanString(q, { max: 200 }).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).slice(0, 10);
  if (terms.length) {
    // Terms contain only letters and digits, so this is a safe tsquery; ":*" gives prefix matching
    // and the 'english' configuration stems, so "algorithms" finds "Algorithm".
    const tsq = `to_tsquery('english', ${p(terms.map((t) => `${t}:*`).join(' & '))})`;
    const isbnDigits = cleanString(q).replace(/[\s-]/g, '');
    const isbnMatch = /^\d{13}$/.test(isbnDigits) ? ` OR e.isbn = ${p(isbnDigits)}` : '';
    where.push(`(e.search_doc @@ ${tsq}${isbnMatch})`);
    rank = `(ts_rank(e.search_doc, ${tsq}) * 1000000)::int`;
  }
  const authorText = cleanString(author, { max: 200 });
  if (authorText) {
    const like = `%${authorText.replace(/[\\%_]/g, '\\$&')}%`;
    where.push(`EXISTS (SELECT 1 FROM book_author ba JOIN author a ON a.id = ba.author_id
                         WHERE ba.book_id = b.id AND a.name ILIKE ${p(like)})`);
  }
  const subjectText = cleanString(subject, { max: 200 });
  if (subjectText) {
    // A parent subject also matches books filed under its children.
    where.push(`EXISTS (SELECT 1 FROM book_subject bs JOIN subject s ON s.id = bs.subject_id
                         LEFT JOIN subject parent ON parent.id = s.parent_id
                        WHERE bs.book_id = b.id AND ${p(subjectText.toLowerCase())} IN (lower(s.name), lower(parent.name)))`);
  }
  if (from != null) where.push(`e.pub_year >= ${p(from)}`);
  if (to != null) where.push(`e.pub_year <= ${p(to)}`);
  if (available === true || available === 'true' || available === '1') {
    where.push(`EXISTS (SELECT 1 FROM copy c WHERE c.edition_id = e.id AND c.removed_at IS NULL AND c.status = 'AVAILABLE')`);
  }

  let keyset = '';
  if (cursor) {
    const c = decodeCursor(cursor);
    const [r, y, i] = [p(c.rank), p(c.year), p(c.id)];
    keyset = `WHERE (s.rank < ${r}) OR (s.rank = ${r} AND s.sort_year < ${y}) OR (s.rank = ${r} AND s.sort_year = ${y} AND s.id > ${i})`;
  }

  const { rows } = await query(
    `SELECT * FROM (
        SELECT ${EDITION_COLUMNS}, ${rank} AS rank, COALESCE(e.pub_year, 0) AS sort_year
          FROM edition e JOIN book b ON b.id = e.book_id
         WHERE ${where.join(' AND ')}
     ) s ${keyset}
     ORDER BY s.rank DESC, s.sort_year DESC, s.id ASC
     LIMIT ${p(pageSize + 1)}`,
    params,
  );

  const page = rows.slice(0, pageSize);
  const next = rows.length > pageSize ? encodeCursor(page[page.length - 1]) : null;
  return {
    items: page.map(({ rank: _r, sort_year: _y, ...row }) => presentEdition(row)),
    next_cursor: next,
  };
}

export async function listSubjects() {
  const { rows } = await query(
    `SELECT s.id, s.name, s.parent_id, (SELECT count(*) FROM book_subject bs WHERE bs.subject_id = s.id) AS books
       FROM subject s ORDER BY s.name`,
  );
  return rows;
}

// A book page: the work, all its editions, and what this user has on it.
export async function getBook(bookId, user) {
  const book = (await query('SELECT id, title, description, removed_at FROM book WHERE id = $1', [bookId])).rows[0];
  const staff = user.role === 'librarian';
  if (!book || (book.removed_at && !staff)) throw notFound('That book is not in the catalogue.');

  const editions = (await query(
    `SELECT ${EDITION_COLUMNS}, e.removed_at,
            (SELECT json_build_object('id', h.id, 'status', h.status, 'queue_position', h.queue_position, 'expires_at', h.expires_at)
               FROM hold h WHERE h.edition_id = e.id AND h.user_id = $2 AND h.status IN ('WAITING', 'READY')) AS my_hold
       FROM edition e JOIN book b ON b.id = e.book_id
      WHERE e.book_id = $1 AND ($3 OR (e.removed_at IS NULL AND e.record_status = 'ACTIVE'))
      ORDER BY e.pub_year DESC NULLS LAST, e.id`,
    [bookId, user.id, staff],
  )).rows.map(presentEdition);

  if (staff) {
    // Librarians also see individual copies and who has them.
    const copies = (await query(
      `SELECT c.id, c.edition_id, c.barcode, c.status, c.removed_at, c.accessioned_on,
              (SELECT u.email FROM loan l JOIN users u ON u.id = l.user_id WHERE l.copy_id = c.id AND l.returned_at IS NULL) AS borrower_email,
              (SELECT u.email FROM hold h JOIN users u ON u.id = h.user_id WHERE h.reserved_copy_id = c.id AND h.status = 'READY') AS reserved_for_email
         FROM copy c JOIN edition e ON e.id = c.edition_id
        WHERE e.book_id = $1 AND c.removed_at IS NULL ORDER BY c.barcode`,
      [bookId],
    )).rows;
    for (const e of editions) e.copies = copies.filter((c) => c.edition_id === e.id);
  }

  const first = editions[0];
  const wish = await query('SELECT 1 FROM wishlist_item WHERE user_id = $1 AND book_id = $2', [user.id, bookId]);
  // "Holds used: 3 of 5" next to the hold button (A5 9.1, observation 2).
  const holdsUsed = (await query(`SELECT count(*) AS n FROM hold WHERE user_id = $1 AND status IN ('WAITING', 'READY')`, [user.id])).rows[0].n;
  return {
    id: book.id,
    title: book.title,
    description: book.description,
    removed: Boolean(book.removed_at),
    authors: first?.authors ?? (await bookNames(bookId)).authors,
    subjects: first?.subjects ?? (await bookNames(bookId)).subjects,
    editions,
    on_wishlist: wish.rowCount > 0,
    holds_used: holdsUsed,
    hold_limit: config.holdLimit,
    loan_days: (await query('SELECT loan_days FROM loan_policy WHERE role = $1', [user.role])).rows[0]?.loan_days ?? config.defaultLoanDays,
    reviews: await reviewSummary(bookId),
  };
}

async function bookNames(bookId) {
  const { rows } = await query(
    `SELECT (SELECT COALESCE(json_agg(a.name ORDER BY ba.position), '[]'::json)
               FROM book_author ba JOIN author a ON a.id = ba.author_id WHERE ba.book_id = $1) AS authors,
            (SELECT COALESCE(json_agg(s.name ORDER BY s.name), '[]'::json)
               FROM book_subject bs JOIN subject s ON s.id = bs.subject_id WHERE bs.book_id = $1) AS subjects`,
    [bookId],
  );
  return rows[0];
}

// Records hidden from search until a librarian completes them (Q4 "Incomplete").
export async function listNeedsReview({ limit, offset }) {
  const { rows } = await query(
    `SELECT ${EDITION_COLUMNS} FROM edition e JOIN book b ON b.id = e.book_id
      WHERE e.record_status = 'NEEDS_REVIEW' AND e.removed_at IS NULL
      ORDER BY e.id LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
  return rows.map(presentEdition);
}

// --------------------------------------------------------------- management

function validateEditionFields(input, fields) {
  const isbn = normaliseIsbn(input.isbn);
  const publisher = cleanString(input.publisher, { max: 200 }) || null;
  const pubYear = parseYear(input.pub_year, 'pub_year');
  const callNumber = cleanString(input.call_number, { max: 60 }) || null;
  if (pubYear == null && !callNumber) fields.pub_year = 'Publication year is required (or a shelf call number).';
  if (!isbn && !publisher && !callNumber) fields.isbn = 'Give an ISBN, a publisher or a shelf call number.';
  return { isbn, publisher, pubYear, callNumber };
}

async function assertIsbnFree(client, isbn, exceptEditionId = null) {
  if (!isbn) return;
  const dup = (await client.query(
    `SELECT e.id AS edition_id, e.book_id, b.title FROM edition e JOIN book b ON b.id = e.book_id
      WHERE e.isbn = $1 AND e.id IS DISTINCT FROM $2`,
    [isbn, exceptEditionId],
  )).rows[0];
  if (dup) {
    // Tier 1 (exact): blocked, with a link to the existing record.
    throw conflict('duplicate_isbn', `ISBN ${isbn} is already in the catalogue as "${dup.title}". Add a copy to that edition instead.`, {
      fields: { isbn: 'This ISBN is already in the catalogue.' },
      existing: dup,
    });
  }
}

async function insertEdition(client, bookId, { isbn, publisher, pubYear, callNumber = null }, copies) {
  const edition = (await client.query(
    'INSERT INTO edition (book_id, isbn, publisher, pub_year, call_number) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [bookId, isbn, publisher, pubYear, callNumber],
  )).rows[0];
  for (let i = 0; i < copies; i += 1) {
    await client.query('INSERT INTO copy (edition_id, barcode) VALUES ($1, $2)', [edition.id, await nextBarcode(client, edition.id)]);
  }
  return edition.id;
}

function copyCount(value) {
  const n = value == null || value === '' ? 1 : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 50) throw badRequest('The number of copies is not valid.', { copies: 'Must be a whole number from 0 to 50.' });
  return n;
}

export async function createBook(actor, input) {
  const fields = {};
  const title = cleanString(input.title, { max: 300 });
  const description = cleanString(input.description, { max: 4000 });
  const authors = cleanNames(input.authors);
  const subjects = cleanNames(input.subjects);
  if (!title) fields.title = 'Title is required.';
  if (!authors.length) fields.authors = 'At least one author is required.';
  const ed = validateEditionFields(input, fields);
  const copies = copyCount(input.copies);
  if (Object.keys(fields).length) throw badRequest('Some details are missing or invalid.', fields);

  return withTx(async (client) => {
    await assertIsbnFree(client, ed.isbn);

    if (!input.force_new) {
      // Tier 2 (probable): same title and first author with a similar year or
      // publisher. The librarian decides; nothing is ever merged automatically.
      const { rows: candidates } = await client.query(
        `SELECT b.id AS book_id, b.title, round(similarity(lower(b.title), lower($1))::numeric, 2) AS similarity,
                (SELECT json_agg(json_build_object('edition_id', e.id, 'isbn', e.isbn, 'publisher', e.publisher, 'pub_year', e.pub_year))
                   FROM edition e WHERE e.book_id = b.id AND e.removed_at IS NULL) AS editions
           FROM book b
          WHERE b.removed_at IS NULL
            AND lower(b.title) % lower($1) AND similarity(lower(b.title), lower($1)) >= 0.8
            AND EXISTS (SELECT 1 FROM book_author ba JOIN author a ON a.id = ba.author_id
                         WHERE ba.book_id = b.id AND ba.position = 1 AND lower(a.name) = lower($2))
            AND EXISTS (SELECT 1 FROM edition e WHERE e.book_id = b.id
                          AND (abs(e.pub_year - $3) <= 2 OR lower(e.publisher) = lower($4)))
          ORDER BY similarity DESC, b.id LIMIT 5`,
        [title, authors[0], ed.pubYear, ed.publisher],
      );
      if (candidates.length) {
        throw conflict('probable_duplicate', 'This looks like a book that is already in the catalogue.', {
          candidates,
          options: ['Add a copy to an existing edition', 'Add this as a new edition of the existing book', 'Create it as a new book anyway (resubmit with force_new)'],
        });
      }
    }

    const book = (await client.query('INSERT INTO book (title, description) VALUES ($1, $2) RETURNING id', [title, description])).rows[0];
    await setBookAuthors(client, book.id, authors);
    await setBookSubjects(client, book.id, subjects);
    const editionId = await insertEdition(client, book.id, ed, copies);
    await refreshEditions(client, book.id);
    await audit(client, actor.id, 'book.create', 'book', book.id, { title, isbn: ed.isbn, copies });
    return { book_id: book.id, edition_id: editionId };
  });
}

export async function addEdition(actor, bookId, input) {
  const fields = {};
  const ed = validateEditionFields(input, fields);
  const copies = copyCount(input.copies);
  if (Object.keys(fields).length) throw badRequest('Some details are missing or invalid.', fields);

  return withTx(async (client) => {
    const book = (await client.query('SELECT id FROM book WHERE id = $1 AND removed_at IS NULL FOR UPDATE', [bookId])).rows[0];
    if (!book) throw notFound('That book is not in the catalogue.');
    await assertIsbnFree(client, ed.isbn);
    const editionId = await insertEdition(client, bookId, ed, copies);
    await refreshEditions(client, bookId);
    await audit(client, actor.id, 'edition.create', 'edition', editionId, { isbn: ed.isbn, copies });
    return { book_id: bookId, edition_id: editionId };
  });
}

export async function updateBook(actor, bookId, input) {
  return withTx(async (client) => {
    const book = (await client.query('SELECT id, title, description FROM book WHERE id = $1 AND removed_at IS NULL FOR UPDATE', [bookId])).rows[0];
    if (!book) throw notFound('That book is not in the catalogue.');

    const fields = {};
    const title = input.title === undefined ? book.title : cleanString(input.title, { max: 300 });
    const description = input.description === undefined ? book.description : cleanString(input.description, { max: 4000 });
    if (!title) fields.title = 'Title is required.';
    const authors = input.authors === undefined ? null : cleanNames(input.authors);
    if (authors && !authors.length) fields.authors = 'At least one author is required.';
    if (Object.keys(fields).length) throw badRequest('Some details are missing or invalid.', fields);

    await client.query('UPDATE book SET title = $2, description = $3 WHERE id = $1', [bookId, title, description]);
    if (authors) await setBookAuthors(client, bookId, authors);
    if (input.subjects !== undefined) await setBookSubjects(client, bookId, cleanNames(input.subjects));
    await refreshEditions(client, bookId);
    await audit(client, actor.id, 'book.update', 'book', bookId, { before: { title: book.title }, after: { title } });
    return { book_id: bookId };
  });
}

export async function updateEdition(actor, editionId, input) {
  return withTx(async (client) => {
    const edition = (await client.query(
      'SELECT id, book_id, isbn, publisher, pub_year, call_number FROM edition WHERE id = $1 AND removed_at IS NULL FOR UPDATE',
      [editionId],
    )).rows[0];
    if (!edition) throw notFound('That edition does not exist.');

    const fields = {};
    const ed = validateEditionFields({
      isbn: input.isbn === undefined ? edition.isbn : input.isbn,
      publisher: input.publisher === undefined ? edition.publisher : input.publisher,
      pub_year: input.pub_year === undefined ? edition.pub_year : input.pub_year,
      call_number: input.call_number === undefined ? edition.call_number : input.call_number,
    }, fields);
    if (Object.keys(fields).length) throw badRequest('Some details are missing or invalid.', fields);
    await assertIsbnFree(client, ed.isbn, editionId);

    await client.query('UPDATE edition SET isbn = $2, publisher = $3, pub_year = $4, call_number = $5 WHERE id = $1', [editionId, ed.isbn, ed.publisher, ed.pubYear, ed.callNumber]);
    await refreshEditions(client, edition.book_id);
    await audit(client, actor.id, 'edition.update', 'edition', editionId, {
      before: { isbn: edition.isbn, publisher: edition.publisher, pub_year: edition.pub_year },
      after: { isbn: ed.isbn, publisher: ed.publisher, pub_year: ed.pubYear },
    });
    return { edition_id: editionId, book_id: edition.book_id };
  });
}

async function assertNoCopiesOut(client, editionId) {
  const busy = (await client.query(
    `SELECT count(*) AS n FROM copy WHERE edition_id = $1 AND removed_at IS NULL AND status IN ('ON_LOAN', 'RESERVED')`,
    [editionId],
  )).rows[0].n;
  if (busy > 0) {
    // ER4
    throw conflict('copies_in_use', `This edition cannot be removed while ${busy} of its copies ${busy === 1 ? 'is' : 'are'} on loan or reserved.`);
  }
}

// Soft delete: the rows stay so loan and hold history keep their references.
export async function removeEdition(actor, editionId) {
  return withTx(async (client) => {
    const edition = await lockEdition(client, editionId);
    if (edition.removed_at) throw notFound('That edition does not exist.');
    await assertNoCopiesOut(client, editionId);
    await client.query('UPDATE copy SET removed_at = now() WHERE edition_id = $1 AND removed_at IS NULL', [editionId]);
    await client.query('UPDATE edition SET removed_at = now() WHERE id = $1', [editionId]);
    // A book with no editions left leaves the catalogue too.
    await client.query(
      `UPDATE book SET removed_at = now()
        WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM edition e WHERE e.book_id = $1 AND e.removed_at IS NULL)`,
      [edition.book_id],
    );
    await audit(client, actor.id, 'edition.remove', 'edition', editionId, { title: edition.title });
    return { edition_id: editionId, removed: true };
  });
}

export async function addCopy(actor, editionId, input = {}) {
  return withTx(async (client) => {
    const edition = await lockEdition(client, editionId);
    if (edition.removed_at) throw notFound('That edition does not exist.');
    const barcode = cleanString(input.barcode, { max: 60 }) || await nextBarcode(client, editionId);
    const taken = await client.query('SELECT 1 FROM copy WHERE barcode = $1', [barcode]);
    if (taken.rowCount) throw conflict('duplicate_barcode', `Barcode ${barcode} is already in use.`, { fields: { barcode: 'Already in use.' } });

    const copy = (await client.query('INSERT INTO copy (edition_id, barcode) VALUES ($1, $2) RETURNING id, barcode', [editionId, barcode])).rows[0];
    // A new copy goes straight to the first waiting reader, if there is one.
    const ready = await promoteNext(client, edition, copy.id);
    await audit(client, actor.id, 'copy.create', 'copy', copy.id, { barcode, edition_id: editionId });
    return { copy_id: copy.id, barcode: copy.barcode, status: ready ? 'RESERVED' : 'AVAILABLE' };
  });
}

export async function removeCopy(actor, copyId) {
  const found = (await query('SELECT id, edition_id FROM copy WHERE id = $1 AND removed_at IS NULL', [copyId])).rows[0];
  if (!found) throw notFound('That copy does not exist.');
  return withTx(async (client) => {
    await lockEdition(client, found.edition_id);
    const copy = (await client.query('SELECT id, barcode, status, removed_at FROM copy WHERE id = $1 FOR UPDATE', [copyId])).rows[0];
    if (copy.removed_at) throw notFound('That copy does not exist.');
    if (copy.status !== 'AVAILABLE') throw conflict('copy_in_use', 'A copy that is on loan or reserved cannot be removed.');
    await client.query('UPDATE copy SET removed_at = now() WHERE id = $1', [copyId]);
    await audit(client, actor.id, 'copy.remove', 'copy', copyId, { barcode: copy.barcode });
    return { copy_id: copyId, removed: true };
  });
}

// ------------------------------------------------------------------- covers
// Q12 upload flow: (1) server validates and issues a short-lived signed URL
// under pending/, (2) the browser uploads directly to object storage, (3) the
// server verifies the object, copies it to covers/ and only then writes the
// cover_image row (A5 S7). Object first, reference last: a failure in between leaves an
// unused object (cleaned by the bucket lifecycle rule), never a dangling row.

const COVER_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png' };

export async function createCoverUpload(editionId, input) {
  const edition = (await query('SELECT id FROM edition WHERE id = $1 AND removed_at IS NULL', [editionId])).rows[0];
  if (!edition) throw notFound('That edition does not exist.');
  const contentType = cleanString(input.content_type).toLowerCase();
  const size = Number(input.size);
  // ER6
  if (!COVER_TYPES[contentType]) throw badRequest('Covers must be JPEG or PNG images.', { cover: 'Choose a JPEG or PNG image.' });
  if (!Number.isInteger(size) || size <= 0 || size > config.coverMaxBytes) {
    throw badRequest('Covers must be 2 MB or smaller.', { cover: 'The image must be 2 MB or smaller.' });
  }
  const pendingKey = `pending/${editionId}/${crypto.randomUUID()}`;
  // AWS-INTEGRATION [3: Amazon S3] presigned PUT URL when STORAGE_DRIVER=s3.
  const upload = await storage().createUploadUrl(pendingKey, contentType);
  return { pending_key: pendingKey, upload };
}

export async function saveCover(actor, editionId, { pendingKey, buffer, source, licence }) {
  const store = storage();
  let info;
  if (buffer) {
    info = { size: buffer.length, head: buffer.subarray(0, 16) };
  } else {
    if (!String(pendingKey).startsWith(`pending/${editionId}/`)) throw badRequest('That upload does not belong to this edition.');
    info = await store.inspect(pendingKey);
    if (!info) throw badRequest('The upload was not received. Please try again.', { cover: 'Upload not received; please retry.' });
  }
  const type = sniffImageType(info.head);
  if (!type || info.size > config.coverMaxBytes) {
    if (pendingKey) await store.remove(pendingKey).catch(() => {});
    throw badRequest('The file is not a JPEG or PNG image of 2 MB or less.', { cover: 'Must be a JPEG or PNG image of 2 MB or less.' });
  }
  // A5 6.6 step 3: hash the bytes that were actually stored.
  const bytes = buffer ?? await store.read(pendingKey);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');

  const imageId = crypto.randomUUID();
  const coverKey = `covers/${editionId}/${imageId}.${type.ext}`;
  if (buffer) await store.put(coverKey, buffer, type.contentType);
  else await store.copy(pendingKey, coverKey, type.contentType);

  // Object first, reference last (A4 Q12): the cover_image row and the
  // edition pointer are written only after the object exists.
  const previous = await withTx(async (client) => {
    const edition = (await client.query(
      `SELECT e.cover_image_id, ci.object_key FROM edition e LEFT JOIN cover_image ci ON ci.id = e.cover_image_id
        WHERE e.id = $1 AND e.removed_at IS NULL FOR UPDATE OF e`,
      [editionId],
    )).rows[0];
    if (!edition) throw notFound('That edition does not exist.');
    await client.query(
      `INSERT INTO cover_image (id, edition_id, object_key, content_type, size_bytes, content_sha256, source, licence, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [imageId, editionId, coverKey, type.contentType, info.size, sha, source, licence, actor?.id ?? null],
    );
    await client.query('UPDATE edition SET cover_image_id = $2 WHERE id = $1', [editionId, imageId]);
    if (edition.cover_image_id) await client.query('DELETE FROM cover_image WHERE id = $1', [edition.cover_image_id]);
    await audit(client, actor?.id ?? null, 'edition.cover', 'edition', editionId, { cover_key: coverKey, size: info.size, sha256: sha, source });
    return edition.object_key;
  });

  // Best-effort clean-up; the lifecycle rule covers anything missed here.
  if (pendingKey) await store.remove(pendingKey).catch(() => {});
  if (previous) await store.remove(previous).catch(() => {});
  return { edition_id: editionId, cover_url: coverUrl(coverKey) };
}

export function confirmCoverUpload(actor, editionId, input) {
  return saveCover(actor, editionId, { pendingKey: cleanString(input.pending_key), source: 'librarian upload', licence: null });
}

// ----------------------------------------------------- Open Library import
// Seeds a record from public book data. The result is stored locally, so
// catalogue search never depends on the external API being reachable.

export async function importFromOpenLibrary(actor, input) {
  const isbn = normaliseIsbn(input.isbn);
  if (!isbn) throw badRequest('An ISBN is required.', { isbn: 'Enter the ISBN to import.' });
  await withTx((client) => assertIsbnFree(client, isbn));

  let data;
  try {
    const res = await fetch(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = (await res.json())[`ISBN:${isbn}`];
  } catch (err) {
    log('warn', 'open library lookup failed', { isbn, err: err.message });
    throw new AppError(502, 'import_unavailable', 'Open Library could not be reached. Add the book by hand or try again later.');
  }
  if (!data) throw notFound(`Open Library has no record for ISBN ${isbn}.`);

  const title = cleanString(data.title, { max: 300 });
  if (!title) throw notFound(`Open Library has no usable record for ISBN ${isbn}.`);
  const authors = cleanNames((data.authors || []).map((a) => a.name));
  const subjects = cleanNames((data.subjects || []).map((s) => s.name)).slice(0, 5);
  const publisher = cleanString(data.publishers?.[0]?.name, { max: 200 }) || null;
  const yearMatch = /\b(1[5-9]\d\d|20\d\d)\b/.exec(String(data.publish_date || ''));
  const pubYear = yearMatch ? Number(yearMatch[1]) : null;

  const created = await withTx(async (client) => {
    await assertIsbnFree(client, isbn);
    const book = (await client.query('INSERT INTO book (title) VALUES ($1) RETURNING id', [title])).rows[0];
    await setBookAuthors(client, book.id, authors);
    await setBookSubjects(client, book.id, subjects);
    const editionId = await insertEdition(client, book.id, { isbn, publisher, pubYear }, copyCount(input.copies));
    // Missing author or year => NEEDS_REVIEW, hidden from search until completed.
    await refreshEditions(client, book.id);
    await audit(client, actor.id, 'book.import', 'book', book.id, { isbn, source: 'openlibrary.org' });
    const status = (await client.query('SELECT record_status FROM edition WHERE id = $1', [editionId])).rows[0].record_status;
    return { book_id: book.id, edition_id: editionId, record_status: status };
  });

  const cover = await fetchOpenLibraryCover(actor, created.edition_id, isbn);
  return { ...created, title, cover };
}

// ER6: a cover problem never blocks the record; it just keeps the placeholder.
// Returns 'saved', 'none' (Open Library has no cover) or 'failed'.
export async function fetchOpenLibraryCover(actor, editionId, isbn, { fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(`https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return 'none';
    const buffer = Buffer.from(await res.arrayBuffer());
    await saveCover(actor, editionId, { buffer, source: 'covers.openlibrary.org', licence: 'See Open Library cover terms' });
    return 'saved';
  } catch (err) {
    log('warn', 'cover import failed; placeholder kept', { isbn, err: err.message });
    return 'failed';
  }
}

