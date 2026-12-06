// Hold queue (FR6-FR8, Algorithm 1, Workflow 1).
//
// Invariants kept by every function here:
//   I1  WAITING holds of an edition have positions exactly 1..n (no gaps, no duplicates).
//   I2  An edition has WAITING holds only when none of its copies is AVAILABLE.
//
// Locking: every operation first locks the edition row, then copy rows, then
// hold rows. Because the order is always the same, two conflicting requests
// queue up instead of deadlocking, and the second one sees the first one's
// result before it decides anything.

import { config } from '../config.js';
import { query, withTx } from '../db.js';
import { conflict, notFound } from '../http.js';
import { notify } from './notifications.js';

export async function lockEdition(client, editionId) {
  const { rows } = await client.query(
    `SELECT e.id, e.book_id, e.removed_at, e.record_status, b.title
       FROM edition e JOIN book b ON b.id = e.book_id
      WHERE e.id = $1 FOR UPDATE OF e`,
    [editionId],
  );
  if (!rows[0]) throw notFound('That edition does not exist.');
  return rows[0];
}

// PROMOTE_NEXT(e, c): give copy c to the first waiting user, or make it AVAILABLE.
// The caller holds the edition lock and has locked the copy row.
// `now` is injectable so tests can move the clock.
export async function promoteNext(client, edition, copyId, now = null) {
  const first = (await client.query(
    `SELECT id, user_id FROM hold
      WHERE edition_id = $1 AND status = 'WAITING'
      ORDER BY queue_position LIMIT 1 FOR UPDATE`,
    [edition.id],
  )).rows[0];

  if (!first) {
    await client.query(`UPDATE copy SET status = 'AVAILABLE' WHERE id = $1`, [copyId]);
    return null;
  }

  const ready = (await client.query(
    `UPDATE hold SET status = 'READY', queue_position = NULL, reserved_copy_id = $2,
            expires_at = COALESCE($3::timestamptz, now()) + make_interval(hours => $4)
      WHERE id = $1 RETURNING id, user_id, expires_at`,
    [first.id, copyId, now, config.pickupHours],
  )).rows[0];
  await client.query(`UPDATE copy SET status = 'RESERVED' WHERE id = $1`, [copyId]);
  await client.query(
    `UPDATE hold SET queue_position = queue_position - 1 WHERE edition_id = $1 AND status = 'WAITING'`,
    [edition.id],
  );
  await notify(
    client, ready.user_id, 'hold_ready',
    `Ready for pickup: ${edition.title}`,
    `A copy of "${edition.title}" is reserved for you at the library desk for ${config.pickupHours} hours. `
      + 'If it is not collected in time it passes to the next reader.',
  );
  return ready;
}

// Expires READY holds of one edition whose pickup window has passed (ER7).
// The caller holds the edition lock.
export async function expireHoldsLocked(client, edition, now = null) {
  const due = (await client.query(
    `SELECT id, user_id, reserved_copy_id FROM hold
      WHERE edition_id = $1 AND status = 'READY' AND expires_at <= COALESCE($2::timestamptz, now())
      ORDER BY id`,
    [edition.id, now],
  )).rows;
  if (!due.length) return 0;

  await client.query('SELECT id FROM copy WHERE id = ANY($1) ORDER BY id FOR UPDATE', [due.map((h) => h.reserved_copy_id)]);
  for (const h of due) {
    await client.query(`UPDATE hold SET status = 'EXPIRED' WHERE id = $1`, [h.id]);
    await notify(
      client, h.user_id, 'hold_expired',
      `Hold expired: ${edition.title}`,
      `Your reserved copy of "${edition.title}" was not collected within ${config.pickupHours} hours, so the hold has expired.`,
    );
    await promoteNext(client, edition, h.reserved_copy_id, now);
  }
  return due.length;
}

// The scheduled job: one short transaction per affected edition.
export async function expireDueHolds(now = null) {
  const { rows } = await query(
    `SELECT DISTINCT edition_id FROM hold
      WHERE status = 'READY' AND expires_at <= COALESCE($1::timestamptz, now())`,
    [now],
  );
  let expired = 0;
  for (const { edition_id: editionId } of rows) {
    expired += await withTx(async (client) => {
      const edition = await lockEdition(client, editionId);
      return expireHoldsLocked(client, edition, now);
    });
  }
  return expired;
}

// PLACE_HOLD(u, e)
export async function placeHold(userId, editionId) {
  return withTx(async (client) => {
    const edition = await lockEdition(client, editionId);
    if (edition.removed_at || edition.record_status !== 'ACTIVE') throw notFound('That edition does not exist.');
    await expireHoldsLocked(client, edition);
    // Serialises this user's hold requests on other editions, for the five-hold limit.
    await client.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);

    const copies = (await client.query(
      `SELECT count(*) AS total, count(*) FILTER (WHERE status = 'AVAILABLE') AS available
         FROM copy WHERE edition_id = $1 AND removed_at IS NULL`,
      [editionId],
    )).rows[0];
    if (copies.total === 0) {
      throw conflict('no_copies', 'The library has no copies of this edition, so it cannot be held.');
    }
    // UC1 A1: a copy became available since the page loaded.
    if (copies.available > 0) {
      throw conflict('copy_available', 'A copy is available right now, so no hold is needed. Ask at the library desk to borrow it.');
    }

    const existing = (await client.query(
      `SELECT id, status, queue_position, expires_at FROM hold
        WHERE user_id = $1 AND edition_id = $2 AND status IN ('WAITING', 'READY')`,
      [userId, editionId],
    )).rows[0];
    if (existing) {
      const where = existing.status === 'READY' ? 'a copy is ready for you to collect' : `you are number ${existing.queue_position} in the queue`;
      throw conflict('already_held', `You already have a hold on this edition: ${where}.`, { hold: existing });
    }

    const onLoan = (await client.query(
      `SELECT 1 FROM loan l JOIN copy c ON c.id = l.copy_id
        WHERE l.user_id = $1 AND c.edition_id = $2 AND l.returned_at IS NULL`,
      [userId, editionId],
    )).rowCount;
    if (onLoan) throw conflict('already_borrowed', 'You currently have a copy of this edition on loan.');

    const active = (await client.query(
      `SELECT count(*) AS n FROM hold WHERE user_id = $1 AND status IN ('WAITING', 'READY')`,
      [userId],
    )).rows[0].n;
    if (active >= config.holdLimit) {
      throw conflict('hold_limit', `You already have ${config.holdLimit} active holds, which is the limit. Cancel one from your profile first.`);
    }

    const { rows } = await client.query(
      `INSERT INTO hold (user_id, edition_id, status, queue_position)
       SELECT $1, $2, 'WAITING', 1 + COALESCE(max(queue_position), 0)
         FROM hold WHERE edition_id = $2 AND status = 'WAITING'
       RETURNING id, edition_id, status, queue_position, created_at`,
      [userId, editionId],
    );
    return rows[0];
  });
}

// CANCEL_HOLD(u, h)
export async function cancelHold(userId, holdId) {
  // Another user's hold is reported exactly like a missing one (ER5).
  const found = (await query('SELECT id, user_id, edition_id FROM hold WHERE id = $1', [holdId])).rows[0];
  if (!found || found.user_id !== userId) throw notFound('That hold does not exist.');

  return withTx(async (client) => {
    const edition = await lockEdition(client, found.edition_id);
    await expireHoldsLocked(client, edition);
    const hold = (await client.query(
      'SELECT id, status, queue_position, reserved_copy_id FROM hold WHERE id = $1',
      [holdId],
    )).rows[0];

    if (hold.status === 'WAITING') {
      await client.query(`UPDATE hold SET status = 'CANCELLED', queue_position = NULL WHERE id = $1`, [holdId]);
      await client.query(
        `UPDATE hold SET queue_position = queue_position - 1
          WHERE edition_id = $1 AND status = 'WAITING' AND queue_position > $2`,
        [edition.id, hold.queue_position],
      );
    } else if (hold.status === 'READY') {
      await client.query('SELECT id FROM copy WHERE id = $1 FOR UPDATE', [hold.reserved_copy_id]);
      await client.query(`UPDATE hold SET status = 'CANCELLED' WHERE id = $1`, [holdId]);
      await promoteNext(client, edition, hold.reserved_copy_id);
    } else {
      throw conflict('hold_not_active', `This hold is already ${hold.status.toLowerCase()}.`);
    }
    return { id: holdId, status: 'CANCELLED' };
  });
}

// The queue for one edition, without names: other readers only see positions.
export async function queueLength(editionId) {
  const { rows } = await query(`SELECT count(*) AS n FROM hold WHERE edition_id = $1 AND status = 'WAITING'`, [editionId]);
  return rows[0].n;
}
