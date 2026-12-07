// FR6-FR8: hold queue, fulfilment and expiry (Assignment 4, Section 4.4 plan).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closePool, mkBook, mkUser, query, queueOf, setupDatabase } from './helpers.js';
import * as holds from '../src/services/holds.js';
import * as circulation from '../src/services/circulation.js';
import * as catalogue from '../src/services/catalogue.js';
import { deliverPendingEmails } from '../src/services/notifications.js';
import { setMailerForTests } from '../src/aws/mailer.js';

let librarian;
before(async () => {
  await setupDatabase();
  librarian = await mkUser('librarian');
});
after(closePool);

const lend = (user, barcode) => circulation.checkout({ librarianId: librarian.id, borrowerEmail: user.email, barcode });
const hoursFromNow = (h) => new Date(Date.now() + h * 3600_000);
const holdRow = async (id) => (await query('SELECT * FROM hold WHERE id = $1', [id])).rows[0];
const copyStatus = async (barcode) => (await query('SELECT status FROM copy WHERE barcode = $1', [barcode])).rows[0].status;

// A book whose only copy is on loan to a fresh borrower.
async function unavailableBook() {
  const book = await mkBook(librarian);
  const borrower = await mkUser();
  await lend(borrower, book.barcodes[0]);
  return { ...book, borrower };
}

test('hand-worked example: A, B, C hold; B cancels; positions stay 1..n', async () => {
  const book = await unavailableBook();
  const [a, b, c] = [await mkUser(), await mkUser(), await mkUser()];
  const ha = await holds.placeHold(a.id, book.editionId);
  const hb = await holds.placeHold(b.id, book.editionId);
  const hc = await holds.placeHold(c.id, book.editionId);
  assert.deepEqual([ha.queue_position, hb.queue_position, hc.queue_position], [1, 2, 3]);

  await holds.cancelHold(b.id, hb.id);
  assert.deepEqual(await queueOf(book.editionId), [[a.id, 1], [c.id, 2]]);
  assert.equal((await holdRow(hb.id)).status, 'CANCELLED');

  // The next hold joins at the end, n + 1.
  const d = await mkUser();
  assert.equal((await holds.placeHold(d.id, book.editionId)).queue_position, 3);
});

test('a hold is rejected when a copy is available, already held, or already borrowed (ER2)', async () => {
  const free = await mkBook(librarian);
  const user = await mkUser();
  await assert.rejects(holds.placeHold(user.id, free.editionId), { code: 'copy_available' });

  const book = await unavailableBook();
  await holds.placeHold(user.id, book.editionId);
  await assert.rejects(holds.placeHold(user.id, book.editionId), (err) => err.code === 'already_held' && err.extra.hold.queue_position === 1);
  await assert.rejects(holds.placeHold(book.borrower.id, book.editionId), { code: 'already_borrowed' });
  assert.equal((await queueOf(book.editionId)).length, 1, 'rejected requests changed nothing');
});

test('the sixth active hold is refused', async () => {
  const user = await mkUser();
  for (let i = 0; i < 5; i += 1) await holds.placeHold(user.id, (await unavailableBook()).editionId);
  await assert.rejects(holds.placeHold(user.id, (await unavailableBook()).editionId), { code: 'hold_limit' });
});

test('two users placing a hold at the same moment get positions 1 and 2', async () => {
  const book = await unavailableBook();
  const [a, b] = [await mkUser(), await mkUser()];
  const placed = await Promise.all([holds.placeHold(a.id, book.editionId), holds.placeHold(b.id, book.editionId)]);
  assert.deepEqual(placed.map((h) => h.queue_position).sort(), [1, 2]);
});

test('return with a queue: first hold READY for 48 h, copy RESERVED, user notified, others move up', async () => {
  const book = await unavailableBook();
  const [a, b] = [await mkUser(), await mkUser()];
  const ha = await holds.placeHold(a.id, book.editionId);
  await holds.placeHold(b.id, book.editionId);

  const result = await circulation.returnCopy({ barcode: book.barcodes[0] });
  assert.equal(result.copy_status, 'RESERVED');
  assert.equal(result.reserved_for.email, a.email);

  const ready = await holdRow(ha.id);
  assert.equal(ready.status, 'READY');
  assert.equal(ready.queue_position, null);
  const windowHours = (ready.expires_at - Date.now()) / 3600_000;
  assert.ok(windowHours > 47.9 && windowHours <= 48, `pickup window was ${windowHours} h`);
  assert.deepEqual(await queueOf(book.editionId), [[b.id, 1]]);
  assert.equal(await copyStatus(book.barcodes[0]), 'RESERVED');

  const notes = await query(`SELECT kind FROM notification WHERE user_id = $1`, [a.id]);
  assert.deepEqual(notes.rows.map((n) => n.kind), ['hold_ready']);

  // Availability reads 0 while someone is waiting (invariant I2).
  const found = await catalogue.getBook(book.bookId, a);
  assert.equal(found.editions[0].available_copies, 0);
});

test('a reserved copy can only be issued to the reader it is reserved for', async () => {
  const book = await unavailableBook();
  const [a, stranger] = [await mkUser(), await mkUser()];
  const ha = await holds.placeHold(a.id, book.editionId);
  await circulation.returnCopy({ barcode: book.barcodes[0] });

  await assert.rejects(lend(stranger, book.barcodes[0]), { code: 'copy_reserved' });
  await lend(a, book.barcodes[0]);
  assert.equal((await holdRow(ha.id)).status, 'FULFILLED');
  assert.equal(await copyStatus(book.barcodes[0]), 'ON_LOAN');
});

test('pickup window expiry (test clock): hold EXPIRED, next reader promoted, then copy AVAILABLE', async () => {
  const book = await unavailableBook();
  const [a, b] = [await mkUser(), await mkUser()];
  const ha = await holds.placeHold(a.id, book.editionId);
  const hb = await holds.placeHold(b.id, book.editionId);
  await circulation.returnCopy({ barcode: book.barcodes[0] });

  assert.equal(await holds.expireDueHolds(hoursFromNow(47)), 0, 'nothing expires before 48 h');
  assert.equal((await holdRow(ha.id)).status, 'READY');

  // The job is global, so earlier tests' READY holds may expire too: check this edition's rows.
  assert.ok(await holds.expireDueHolds(hoursFromNow(49)) >= 1);
  assert.equal((await holdRow(ha.id)).status, 'EXPIRED');
  const promoted = await holdRow(hb.id);
  assert.equal(promoted.status, 'READY');
  assert.equal(await copyStatus(book.barcodes[0]), 'RESERVED');
  assert.deepEqual(await queueOf(book.editionId), []);

  // B does not collect either; with nobody left, the copy becomes AVAILABLE.
  assert.ok(await holds.expireDueHolds(hoursFromNow(49 + 49)) >= 1);
  assert.equal((await holdRow(hb.id)).status, 'EXPIRED');
  assert.equal(await copyStatus(book.barcodes[0]), 'AVAILABLE');
});

test('cancelling a READY hold passes the copy to the next reader', async () => {
  const book = await unavailableBook();
  const [a, b] = [await mkUser(), await mkUser()];
  const ha = await holds.placeHold(a.id, book.editionId);
  const hb = await holds.placeHold(b.id, book.editionId);
  await circulation.returnCopy({ barcode: book.barcodes[0] });

  await holds.cancelHold(a.id, ha.id);
  assert.equal((await holdRow(hb.id)).status, 'READY');
  await assert.rejects(holds.cancelHold(a.id, ha.id), { code: 'hold_not_active' });
});

test("another user's hold looks like a missing hold (ER5)", async () => {
  const book = await unavailableBook();
  const [a, other] = [await mkUser(), await mkUser()];
  const ha = await holds.placeHold(a.id, book.editionId);
  await assert.rejects(holds.cancelHold(other.id, ha.id), { status: 404 });
  await assert.rejects(holds.cancelHold(other.id, 999999), { status: 404 });
  assert.equal((await holdRow(ha.id)).status, 'WAITING');
});

test('adding a copy to an edition with waiting readers reserves it for the first one', async () => {
  const book = await unavailableBook();
  const a = await mkUser();
  const ha = await holds.placeHold(a.id, book.editionId);
  const added = await catalogue.addCopy(librarian, book.editionId);
  assert.equal(added.status, 'RESERVED');
  assert.equal((await holdRow(ha.id)).reserved_copy_id, added.copy_id);
});

test('a failed email leaves the reservation in place and is retried a limited number of times (ER8)', async () => {
  const book = await unavailableBook();
  const a = await mkUser();
  const ha = await holds.placeHold(a.id, book.editionId);
  await circulation.returnCopy({ barcode: book.barcodes[0] });
  await query('UPDATE notification SET sent_at = now() WHERE user_id <> $1', [a.id]);

  setMailerForTests({ send: async () => { throw new Error('SES timeout'); } });
  await deliverPendingEmails();
  // A failure schedules the retry later (exponential back-off), so an
  // immediate second run does not resend.
  const backoff = (await query('SELECT attempts, next_attempt_at > now() AS later FROM notification WHERE user_id = $1', [a.id])).rows[0];
  assert.deepEqual([backoff.attempts, backoff.later], [1, true]);
  await deliverPendingEmails();
  assert.equal((await query('SELECT attempts FROM notification WHERE user_id = $1', [a.id])).rows[0].attempts, 1);
  for (let i = 0; i < 7; i += 1) {
    await query('UPDATE notification SET next_attempt_at = now() WHERE user_id = $1', [a.id]);
    await deliverPendingEmails();
  }
  const note = (await query('SELECT sent_at, attempts, last_error FROM notification WHERE user_id = $1', [a.id])).rows[0];
  assert.equal(note.sent_at, null);
  assert.equal(note.attempts, 5);
  assert.equal(note.last_error, 'SES timeout');
  assert.equal((await holdRow(ha.id)).status, 'READY');

  const sent = [];
  setMailerForTests({ send: async (m) => { sent.push(m); } });
  await query('UPDATE notification SET attempts = 0, next_attempt_at = now() WHERE user_id = $1', [a.id]);
  assert.deepEqual(await deliverPendingEmails(), { sent: 1, failed: 0 });
  assert.equal(sent[0].to, a.email);
  assert.match(sent[0].text, /ref\. N\d+/);
});
