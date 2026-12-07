// Notifications (FR8, ER8).
//
// A notification row is written inside the same transaction as the change it
// announces, so a status change cannot happen without it. Email is sent later
// by deliverPendingEmails(); the in-app copy is visible immediately.

import { config } from '../config.js';
import { query } from '../db.js';
import { mailer } from '../aws/mailer.js';
import { log } from '../http.js';

export async function notify(client, userId, kind, title, body) {
  await client.query(
    'INSERT INTO notification (user_id, kind, title, body) VALUES ($1, $2, $3, $4)',
    [userId, kind, title, body],
  );
}

export async function listNotifications(userId, { limit, offset }) {
  const { rows } = await query(
    `SELECT id, kind, title, body, created_at, read_at
       FROM notification WHERE user_id = $1
      ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
    [userId, limit, offset],
  );
  const unread = await query('SELECT count(*) AS n FROM notification WHERE user_id = $1 AND read_at IS NULL', [userId]);
  return { items: rows, unread: unread.rows[0].n };
}

export async function markAllRead(userId) {
  await query('UPDATE notification SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [userId]);
}

// Sends email for saved notifications and retries failures a limited number of
// times. Safe to run from several processes: each row is claimed by bumping
// attempts under FOR UPDATE SKIP LOCKED before the (slow) send happens.
export async function deliverPendingEmails({ batch = 50 } = {}) {
  const claimed = await query(
    `UPDATE notification n SET attempts = attempts + 1
      WHERE n.id IN (SELECT id FROM notification
                      WHERE sent_at IS NULL AND attempts < $1 AND next_attempt_at <= now()
                      ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING n.id, n.attempts, n.title, n.body, (SELECT email FROM users u WHERE u.id = n.user_id) AS email`,
    [config.maxEmailAttempts, batch],
  );
  let sent = 0;
  let failed = 0;
  for (const n of claimed.rows) {
    try {
      // AWS-INTEGRATION [5: Amazon SES] the only place email leaves the system.
      // The notification id is in the text, so a rare duplicate (worker crash
      // after sending, before sent_at) is recognisable (A5 section 13, obs. 1).
      await mailer().send({ to: n.email, subject: n.title, text: `${n.body}\n\n— Ashoka CatalogIQ (ref. N${n.id})` });
      await query('UPDATE notification SET sent_at = now(), last_error = NULL WHERE id = $1', [n.id]);
      sent += 1;
    } catch (err) {
      // ER8: the reservation stands and the READY status stays visible in-app.
      // Exponential back-off: 2, 4, 8, 16 ... minutes until maxEmailAttempts.
      await query(
        `UPDATE notification SET last_error = $2, next_attempt_at = now() + make_interval(mins => power(2, $3)::int) WHERE id = $1`,
        [n.id, String(err?.message || err).slice(0, 500), n.attempts],
      );
      log('warn', 'email delivery failed', { notification: n.id, err: err?.message });
      failed += 1;
    }
  }
  return { sent, failed };
}
