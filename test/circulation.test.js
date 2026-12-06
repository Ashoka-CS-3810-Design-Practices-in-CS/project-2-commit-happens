// FR4, FR5: checkout, return, renewal, overdue.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closePool, mkBook, mkUser, query, setupDatabase } from './helpers.js';
import * as circulation from '../src/services/circulation.js';
import * as holds from '../src/services/holds.js';

let librarian;
before(async () => {
  await setupDatabase();
  librarian = await mkUser('librarian');
});
after(closePool);

const lend = (user, barcode) => circulation.checkout({ librarianId: librarian.id, borrowerEmail: user.email, barcode });
const copyStatus = async (barcode) => (await query('SELECT status FROM copy WHERE barcode = $1', [barcode])).rows[0].status;

test('state: AVAILABLE -> ON_LOAN -> AVAILABLE, and the loan row becomes history', async () => {
  const book = await mkBook(librarian);
  const user = await mkUser();
  assert.equal(await copyStatus(book.barcodes[0]), 'AVAILABLE');

  const out = await lend(user, book.barcodes[0]);
  assert.equal(await copyStatus(book.barcodes[0]), 'ON_LOAN');
  await assert.rejects(lend(await mkUser(), book.barcodes[0]), { code: 'copy_unavailable' });

  const back = await circulation.returnCopy({ barcode: book.barcodes[0] });
  assert.equal(back.copy_status, 'AVAILABLE');
  assert.equal(await copyStatus(book.barcodes[0]), 'AVAILABLE');
  const loan = (await query('SELECT returned_at FROM loan WHERE id = $1', [out.loan.id])).rows[0];
  assert.ok(loan.returned_at, 'loan is closed, not deleted');

  await assert.rejects(circulation.returnCopy({ barcode: book.barcodes[0] }), { code: 'no_open_loan' });
  await assert.rejects(circulation.returnCopy({ barcode: 'NO-SUCH-BARCODE' }), { status: 404 });
});

test('concurrency: two simultaneous checkouts of the last copy, exactly one succeeds', async () => {
  for (let round = 0; round < 5; round += 1) {
    const book = await mkBook(librarian);
    const [a, b] = [await mkUser(), await mkUser()];
    const results = await Promise.allSettled([lend(a, book.barcodes[0]), lend(b, book.barcodes[0])]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const loser = results.find((r) => r.status === 'rejected');
    assert.equal(loser.reason.code, 'copy_unavailable');
    const open = await query(
      'SELECT count(*) AS n FROM loan l JOIN copy c ON c.id = l.copy_id WHERE c.barcode = $1 AND l.returned_at IS NULL',
      [book.barcodes[0]],
    );
    assert.equal(open.rows[0].n, 1);
  }
});

test('the database itself refuses a second open loan on one copy', async () => {
  const book = await mkBook(librarian);
  const [a, b] = [await mkUser(), await mkUser()];
  const out = await lend(a, book.barcodes[0]);
  await assert.rejects(
    query(`INSERT INTO loan (copy_id, user_id, due_at) VALUES ($1, $2, now() + interval '1 day')`, [out.loan.copy_id, b.id]),
    { code: '23505' },
  );
});

test('due date is role-based and falls at the end of the day in campus time', async () => {
  const [student, professor] = [await mkUser('student'), await mkUser('professor')];
  const s = await lend(student, (await mkBook(librarian)).barcodes[0]);
  const p = await lend(professor, (await mkBook(librarian)).barcodes[0]);

  const rows = (await query(
    `SELECT id, (due_at AT TIME ZONE 'Asia/Kolkata')::date - (borrowed_at AT TIME ZONE 'Asia/Kolkata')::date AS days,
            to_char(due_at AT TIME ZONE 'Asia/Kolkata', 'HH24:MI:SS') AS at
       FROM loan WHERE id = ANY($1)`,
    [[s.loan.id, p.loan.id]],
  )).rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.equal(byId.get(s.loan.id).days, 14);
  assert.equal(byId.get(p.loan.id).days, 30);
  assert.equal(byId.get(s.loan.id).at, '23:59:59');
});

test('inactive borrowers and unknown borrowers are rejected without changes (ER3)', async () => {
  const book = await mkBook(librarian);
  const inactive = await mkUser('student', { is_active: false });
  await assert.rejects(lend(inactive, book.barcodes[0]), { code: 'borrower_inactive' });
  await assert.rejects(lend({ email: 'nobody@ashoka.edu.in' }, book.barcodes[0]), { status: 404 });
  assert.equal(await copyStatus(book.barcodes[0]), 'AVAILABLE');
});

test('renewal: once, only by the borrower or a librarian, and not while someone waits', async () => {
  const book = await mkBook(librarian);
  const [borrower, other] = [await mkUser(), await mkUser()];
  const out = await lend(borrower, book.barcodes[0]);

  await assert.rejects(circulation.renewLoan({ actor: other, loanId: out.loan.id }), { status: 404 });
  const renewed = await circulation.renewLoan({ actor: borrower, loanId: out.loan.id });
  assert.equal(Math.round((renewed.due_at - out.loan.due_at) / 86_400_000), 14);
  await assert.rejects(circulation.renewLoan({ actor: borrower, loanId: out.loan.id }), { code: 'renewal_limit' });

  const second = await mkBook(librarian);
  const out2 = await lend(borrower, second.barcodes[0]);
  await holds.placeHold(other.id, second.editionId);
  await assert.rejects(circulation.renewLoan({ actor: borrower, loanId: out2.loan.id }), { code: 'others_waiting' });
});

test('overdue is computed from dates and sorted by days overdue', async () => {
  const [a, b] = [await mkUser(), await mkUser()];
  const la = await lend(a, (await mkBook(librarian)).barcodes[0]);
  const lb = await lend(b, (await mkBook(librarian)).barcodes[0]);
  await query(`UPDATE loan SET due_at = now() - interval '3 days 2 hours' WHERE id = $1`, [la.loan.id]);
  await query(`UPDATE loan SET due_at = now() - interval '10 days 2 hours' WHERE id = $1`, [lb.loan.id]);

  const overdue = (await circulation.listOverdue({ limit: 50, offset: 0 })).filter((l) => [la.loan.id, lb.loan.id].includes(l.id));
  assert.deepEqual(overdue.map((l) => [l.id, l.days_overdue]), [[lb.loan.id, 10], [la.loan.id, 3]]);

  const mine = await circulation.listLoansForUser(a.id, { open: true });
  assert.equal(mine[0].overdue, true);
});
