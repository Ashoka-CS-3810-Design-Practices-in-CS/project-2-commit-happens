// In-person borrowing (FR4, FR5, Workflow 2). Librarian-only except renew.

import { config } from '../config.js';
import { query, withTx } from '../db.js';
import { conflict, notFound } from '../http.js';
import { expireHoldsLocked, lockEdition, promoteNext } from './holds.js';

async function findCopyByBarcode(barcode) {
  const { rows } = await query('SELECT id, edition_id FROM copy WHERE barcode = $1 AND removed_at IS NULL', [barcode]);
  if (!rows[0]) throw notFound(`No copy has the barcode "${barcode}".`);
  return rows[0];
}

// Due at the end of the day, campus time, loan_days after checkout (Q5).
const DUE_AT_SQL = `((date_trunc('day', now() AT TIME ZONE $1::text) + make_interval(days => $2::int + 1) - interval '1 second') AT TIME ZONE $1::text)`;

// CHECKOUT(b, c)
export async function checkout({ librarianId, borrowerEmail, barcode }) {
  const found = await findCopyByBarcode(barcode);

  return withTx(async (client) => {
    const edition = await lockEdition(client, found.edition_id);
    await expireHoldsLocked(client, edition);
    const copy = (await client.query('SELECT id, barcode, status, removed_at FROM copy WHERE id = $1 FOR UPDATE', [found.id])).rows[0];
    if (copy.removed_at) throw notFound(`No copy has the barcode "${barcode}".`);

    const borrower = (await client.query(
      'SELECT id, name, email, role, is_active FROM users WHERE email = $1',
      [borrowerEmail],
    )).rows[0];
    if (!borrower) throw notFound(`No account has the email "${borrowerEmail}".`);
    if (!borrower.is_active) throw conflict('borrower_inactive', 'This account is deactivated and cannot borrow.');

    if (copy.status === 'RESERVED') {
      const hold = (await client.query(
        `SELECT id, user_id FROM hold WHERE reserved_copy_id = $1 AND status = 'READY' FOR UPDATE`,
        [copy.id],
      )).rows[0];
      if (!hold || hold.user_id !== borrower.id) {
        throw conflict('copy_reserved', 'This copy is reserved for another reader and cannot be issued to this borrower.');
      }
      await client.query(`UPDATE hold SET status = 'FULFILLED' WHERE id = $1`, [hold.id]);
    } else if (copy.status !== 'AVAILABLE') {
      throw conflict('copy_unavailable', 'This copy is already on loan.');
    } else {
      // The borrower may have a different copy of this edition waiting for them.
      const reserved = (await client.query(
        `SELECT c.barcode FROM hold h JOIN copy c ON c.id = h.reserved_copy_id
          WHERE h.user_id = $1 AND h.edition_id = $2 AND h.status = 'READY'`,
        [borrower.id, edition.id],
      )).rows[0];
      if (reserved) {
        throw conflict('use_reserved_copy', `This borrower has copy ${reserved.barcode} reserved. Issue that copy instead.`);
      }
    }

    const policy = (await client.query('SELECT loan_days FROM loan_policy WHERE role = $1', [borrower.role])).rows[0];
    const loanDays = policy?.loan_days ?? config.defaultLoanDays;

    await client.query(`UPDATE copy SET status = 'ON_LOAN' WHERE id = $1`, [copy.id]);
    const loan = (await client.query(
      `INSERT INTO loan (copy_id, user_id, issued_by, due_at)
       VALUES ($3, $4, $5, ${DUE_AT_SQL})
       RETURNING id, copy_id, user_id, borrowed_at, due_at`,
      [config.campusTimeZone, loanDays, copy.id, borrower.id, librarianId],
    )).rows[0];

    return { loan, title: edition.title, barcode: copy.barcode, borrower: { id: borrower.id, name: borrower.name, email: borrower.email } };
  });
}

// RETURN(c)
export async function returnCopy({ barcode }) {
  const found = await findCopyByBarcode(barcode);

  return withTx(async (client) => {
    const edition = await lockEdition(client, found.edition_id);
    const copy = (await client.query('SELECT id, barcode FROM copy WHERE id = $1 FOR UPDATE', [found.id])).rows[0];
    const loan = (await client.query(
      'SELECT id, user_id FROM loan WHERE copy_id = $1 AND returned_at IS NULL FOR UPDATE',
      [copy.id],
    )).rows[0];
    if (!loan) throw conflict('no_open_loan', 'This copy is not on loan, so it cannot be returned.');

    await client.query('UPDATE loan SET returned_at = now() WHERE id = $1', [loan.id]);
    const ready = await promoteNext(client, edition, copy.id);

    let reservedFor = null;
    if (ready) {
      reservedFor = (await client.query('SELECT name, email FROM users WHERE id = $1', [ready.user_id])).rows[0];
      reservedFor.expires_at = ready.expires_at;
    }
    return { loan_id: loan.id, title: edition.title, barcode: copy.barcode, copy_status: ready ? 'RESERVED' : 'AVAILABLE', reserved_for: reservedFor };
  });
}

// One renewal, and only while nobody is waiting (assumption 2).
export async function renewLoan({ actor, loanId }) {
  const found = (await query(
    `SELECT l.id, l.user_id, c.edition_id FROM loan l JOIN copy c ON c.id = l.copy_id WHERE l.id = $1`,
    [loanId],
  )).rows[0];
  if (!found || (found.user_id !== actor.id && actor.role !== 'librarian')) throw notFound('That loan does not exist.');

  return withTx(async (client) => {
    const edition = await lockEdition(client, found.edition_id);
    const loan = (await client.query(
      `SELECT l.id, l.returned_at, l.renewed_count, u.role
         FROM loan l JOIN users u ON u.id = l.user_id WHERE l.id = $1 FOR UPDATE OF l`,
      [loanId],
    )).rows[0];
    if (loan.returned_at) throw conflict('loan_closed', 'This loan has already been returned.');
    if (loan.renewed_count >= config.maxRenewals) throw conflict('renewal_limit', 'This loan has already been renewed once.');
    const waiting = (await client.query(
      `SELECT 1 FROM hold WHERE edition_id = $1 AND status = 'WAITING' LIMIT 1`,
      [edition.id],
    )).rowCount;
    if (waiting) throw conflict('others_waiting', 'Another reader is waiting for this book, so it cannot be renewed.');

    const policy = (await client.query('SELECT loan_days FROM loan_policy WHERE role = $1', [loan.role])).rows[0];
    const { rows } = await client.query(
      `UPDATE loan SET due_at = due_at + make_interval(days => $2), renewed_count = renewed_count + 1
        WHERE id = $1 RETURNING id, due_at, renewed_count`,
      [loanId, policy?.loan_days ?? config.defaultLoanDays],
    );
    return rows[0];
  });
}

const LOAN_ROW_SQL = `
  SELECT l.id, l.borrowed_at, l.due_at, l.returned_at, l.renewed_count,
         c.barcode, e.id AS edition_id, b.id AS book_id, b.title,
         u.id AS user_id, u.name AS borrower_name, u.email AS borrower_email,
         -- Overdue is computed from dates on every read, never stored (FR5).
         (l.returned_at IS NULL AND l.due_at < now()) AS overdue,
         GREATEST(0, floor(extract(epoch FROM now() - l.due_at) / 86400))::int AS days_overdue
    FROM loan l
    JOIN copy c ON c.id = l.copy_id
    JOIN edition e ON e.id = c.edition_id
    JOIN book b ON b.id = e.book_id
    JOIN users u ON u.id = l.user_id`;

export async function listOverdue({ limit, offset }) {
  const { rows } = await query(
    `${LOAN_ROW_SQL} WHERE l.returned_at IS NULL AND l.due_at < now()
      ORDER BY l.due_at ASC, l.id LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
  return rows;
}

export async function listOpenLoans({ limit, offset }) {
  const { rows } = await query(
    `${LOAN_ROW_SQL} WHERE l.returned_at IS NULL ORDER BY l.due_at ASC, l.id LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
  return rows;
}

export async function listLoansForUser(userId, { open }) {
  const { rows } = await query(
    `${LOAN_ROW_SQL} WHERE l.user_id = $1 AND (l.returned_at IS NULL) = $2
      ORDER BY ${open ? 'l.due_at ASC' : 'l.returned_at DESC'}, l.id LIMIT 200`,
    [userId, open],
  );
  return rows;
}
