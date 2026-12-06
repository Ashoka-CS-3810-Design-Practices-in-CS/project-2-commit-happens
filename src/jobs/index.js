// Scheduled work: hold expiry (ER7) and email delivery/retry (ER8).
//
// runJobs() is idempotent and safe to run from several processes at once
// (expiry runs under the edition lock; emails are claimed with SKIP LOCKED).
// It has three callers, one per way of triggering it:
//   1. startInProcessJobs()       timers inside the web server (local development)
//   2. POST /internal/jobs/run    in src/routes.js   (EventBridge -> HTTP)
//   3. src/jobs/run.js            one-shot CLI       (EventBridge -> ECS task)

import { config } from '../config.js';
import { log } from '../http.js';
import { expireDueHolds } from '../services/holds.js';
import { deliverPendingEmails } from '../services/notifications.js';

export async function runJobs() {
  const expired = await expireDueHolds();
  const email = await deliverPendingEmails();
  if (expired || email.sent || email.failed) log('info', 'jobs ran', { expired_holds: expired, ...email });
  return { expired_holds: expired, emails_sent: email.sent, emails_failed: email.failed };
}

const EXPIRY_INTERVAL_MS = 15 * 60_000; // "every 15 minutes" (ER7)
const EMAIL_INTERVAL_MS = 60_000;

// AWS-INTEGRATION [6: Amazon EventBridge Scheduler]
// These timers are for a single local process only. On AWS set
// JOBS_DRIVER=external so they do not start, and create an EventBridge
// schedule with rate(15 minutes) (or shorter, for faster email) that either
//   (a) calls POST https://<your-domain>/internal/jobs/run through an
//       EventBridge API destination, sending the header  x-jobs-token: <JOBS_TOKEN>, or
//   (b) runs the container command  `node src/jobs/run.js`  as an ECS task.
// Either way the schedule, not a web server's uptime, guarantees expiry runs.
export function startInProcessJobs() {
  if (config.jobsDriver !== 'inprocess') return () => {};
  const safely = (fn, name) => () => fn().catch((err) => log('error', `${name} job failed`, { err: err.message }));
  const timers = [
    setInterval(safely(expireDueHolds, 'hold expiry'), EXPIRY_INTERVAL_MS),
    setInterval(safely(deliverPendingEmails, 'email'), EMAIL_INTERVAL_MS),
  ];
  timers.forEach((t) => t.unref());
  safely(runJobs, 'startup')();
  return () => timers.forEach(clearInterval);
}
