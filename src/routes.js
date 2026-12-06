// API layer (REST/JSON). Each route authenticates, checks the role, parses
// input and calls one service function; the library rules live in src/services.
//
// Role matrix (FR1). "member" = any signed-in, active account.
//   catalogue search, book pages, holds, wishlist, profile,
//   reading lists, recommendations, analytics, notifications     member
//   catalogue management, covers, checkout, return, overdue      librarian
//   accounts and roles, list reassignment                        admin

import crypto from 'node:crypto';
import express from 'express';
import { config } from './config.js';
import { clearSessionCookie, requireAuth, requireRole, setSessionCookie } from './auth.js';
import { cleanString, forbidden, notFound, pageParams, toId } from './http.js';
import * as catalogue from './services/catalogue.js';
import * as circulation from './services/circulation.js';
import * as holds from './services/holds.js';
import * as lists from './services/lists.js';
import * as notifications from './services/notifications.js';
import * as profile from './services/profile.js';
import * as users from './services/users.js';
import { recommend } from './services/recommendations.js';
import { runJobs } from './jobs/index.js';

export const api = express.Router();
const librarian = requireRole('librarian');
const admin = requireRole('admin');

// --------------------------------------------------------------------- auth
api.post('/auth/register', async (req, res) => {
  const user = await users.register(req.body ?? {});
  setSessionCookie(res, user.id);
  res.status(201).json({ user });
});

api.post('/auth/login', async (req, res) => {
  const user = await users.login(req.body ?? {});
  setSessionCookie(res, user.id);
  res.json({ user });
});

api.post('/auth/logout', (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

api.get('/auth/me', (req, res) => {
  const u = req.user;
  res.json({ user: u ? { id: u.id, email: u.email, name: u.name, role: u.role } : null });
});

// ---------------------------------------------------------------- catalogue
api.get('/catalogue', requireAuth, async (req, res) => {
  const q = req.query;
  res.json(await catalogue.searchCatalogue({
    q: q.q, author: q.author, subject: q.subject, yearFrom: q.year_from, yearTo: q.year_to,
    available: q.available, cursor: q.cursor, limit: q.limit,
  }));
});

api.get('/subjects', requireAuth, async (_req, res) => res.json({ items: await catalogue.listSubjects() }));

api.get('/books/:id', requireAuth, async (req, res) => res.json(await catalogue.getBook(toId(req.params.id), req.user)));

api.get('/catalogue/review', librarian, async (req, res) => res.json({ items: await catalogue.listNeedsReview(pageParams(req.query)) }));
api.post('/catalogue/import', librarian, async (req, res) => res.status(201).json(await catalogue.importFromOpenLibrary(req.user, req.body ?? {})));

api.post('/books', librarian, async (req, res) => res.status(201).json(await catalogue.createBook(req.user, req.body ?? {})));
api.patch('/books/:id', librarian, async (req, res) => res.json(await catalogue.updateBook(req.user, toId(req.params.id), req.body ?? {})));
api.post('/books/:id/editions', librarian, async (req, res) => res.status(201).json(await catalogue.addEdition(req.user, toId(req.params.id), req.body ?? {})));

api.patch('/editions/:id', librarian, async (req, res) => res.json(await catalogue.updateEdition(req.user, toId(req.params.id), req.body ?? {})));
api.delete('/editions/:id', librarian, async (req, res) => res.json(await catalogue.removeEdition(req.user, toId(req.params.id))));
api.post('/editions/:id/copies', librarian, async (req, res) => res.status(201).json(await catalogue.addCopy(req.user, toId(req.params.id), req.body ?? {})));
api.delete('/copies/:id', librarian, async (req, res) => res.json(await catalogue.removeCopy(req.user, toId(req.params.id))));

api.post('/editions/:id/cover/upload-url', librarian, async (req, res) => res.json(await catalogue.createCoverUpload(toId(req.params.id), req.body ?? {})));
api.post('/editions/:id/cover/confirm', librarian, async (req, res) => res.json(await catalogue.confirmCoverUpload(req.user, toId(req.params.id), req.body ?? {})));

// -------------------------------------------------------------------- holds
api.post('/editions/:id/holds', requireAuth, async (req, res) => res.status(201).json(await holds.placeHold(req.user.id, toId(req.params.id))));
api.delete('/holds/:id', requireAuth, async (req, res) => res.json(await holds.cancelHold(req.user.id, toId(req.params.id))));

// -------------------------------------------------------------- circulation
api.post('/loans/checkout', librarian, async (req, res) => {
  const body = req.body ?? {};
  res.status(201).json(await circulation.checkout({
    librarianId: req.user.id,
    borrowerEmail: cleanString(body.borrower_email).toLowerCase(),
    barcode: cleanString(body.barcode),
  }));
});
api.post('/loans/return', librarian, async (req, res) => res.json(await circulation.returnCopy({ barcode: cleanString(req.body?.barcode) })));
api.get('/loans/overdue', librarian, async (req, res) => res.json({ items: await circulation.listOverdue(pageParams(req.query)) }));
api.get('/loans/open', librarian, async (req, res) => res.json({ items: await circulation.listOpenLoans(pageParams(req.query)) }));
api.get('/borrowers', librarian, async (req, res) => res.json({ items: await users.findBorrowers(req.query.q) }));
// The borrower (or a librarian) may renew; the service checks which.
api.post('/loans/:id/renew', requireAuth, async (req, res) => res.json(await circulation.renewLoan({ actor: req.user, loanId: toId(req.params.id) })));

// ------------------------------------------------------------ reading lists
api.get('/lists', requireAuth, async (req, res) => {
  const q = req.query;
  res.json({ items: await lists.browseLists(req.user, { scope: q.scope, q: q.q, course: q.course, sort: q.sort, ...pageParams(q) }) });
});
api.get('/lists/editable', requireAuth, async (req, res) => res.json({ items: await lists.editableLists(req.user) }));
api.post('/lists', requireAuth, async (req, res) => res.status(201).json(await lists.createList(req.user, req.body ?? {})));
api.get('/lists/:id', requireAuth, async (req, res) => res.json(await lists.getList(req.user, toId(req.params.id))));
api.patch('/lists/:id', requireAuth, async (req, res) => res.json(await lists.updateList(req.user, toId(req.params.id), req.body ?? {})));
api.delete('/lists/:id', requireAuth, async (req, res) => res.json(await lists.deleteList(req.user, toId(req.params.id))));
api.post('/lists/:id/entries', requireAuth, async (req, res) => res.status(201).json(await lists.addEntry(req.user, toId(req.params.id), req.body ?? {})));
api.put('/lists/:id/entries/order', requireAuth, async (req, res) => res.json(await lists.reorderEntries(req.user, toId(req.params.id), req.body ?? {})));
api.delete('/lists/:id/entries/:bookId', requireAuth, async (req, res) => res.json(await lists.removeEntry(req.user, toId(req.params.id), toId(req.params.bookId, 'bookId'))));
api.post('/lists/:id/contributors', requireAuth, async (req, res) => res.json(await lists.setContributors(req.user, toId(req.params.id), req.body ?? {})));
api.delete('/lists/:id/contributors/:userId', requireAuth, async (req, res) => res.json(await lists.removeContributor(req.user, toId(req.params.id), toId(req.params.userId, 'userId'))));
api.put('/lists/:id/bookmark', requireAuth, async (req, res) => res.json(await lists.setBookmark(req.user, toId(req.params.id), true)));
api.delete('/lists/:id/bookmark', requireAuth, async (req, res) => res.json(await lists.setBookmark(req.user, toId(req.params.id), false)));

// ---------------------------------------------- profile, discovery, activity
api.get('/profile', requireAuth, async (req, res) => res.json(await profile.getProfile(req.user)));
api.put('/profile/interests', requireAuth, async (req, res) => res.json(await profile.setInterests(req.user.id, req.body?.subject_ids)));
api.put('/wishlist/:bookId', requireAuth, async (req, res) => res.json(await profile.setWishlist(req.user.id, toId(req.params.bookId, 'bookId'), true)));
api.delete('/wishlist/:bookId', requireAuth, async (req, res) => res.json(await profile.setWishlist(req.user.id, toId(req.params.bookId, 'bookId'), false)));
api.get('/recommendations', requireAuth, async (req, res) => res.json(await recommend(req.user.id, 10)));
api.get('/analytics', requireAuth, async (_req, res) => res.json(await profile.getAnalytics()));
api.get('/notifications', requireAuth, async (req, res) => res.json(await notifications.listNotifications(req.user.id, pageParams(req.query))));
api.post('/notifications/read', requireAuth, async (req, res) => {
  await notifications.markAllRead(req.user.id);
  res.json({ ok: true });
});

// -------------------------------------------------------------------- admin
api.get('/admin/users', admin, async (req, res) => res.json({ items: await users.listUsers({ q: req.query.q, ...pageParams(req.query, { defaultLimit: 50, maxLimit: 100 }) }) }));
api.post('/admin/users', admin, async (req, res) => res.status(201).json({ user: await users.createUser(req.body ?? {}) }));
api.patch('/admin/users/:id', admin, async (req, res) => res.json({ user: await users.updateUser(req.user, toId(req.params.id), req.body ?? {}) }));
api.post('/admin/lists/:id/reassign', admin, async (req, res) => res.json(await lists.reassignList(toId(req.params.id), cleanString(req.body?.email).toLowerCase())));

api.use((_req, _res) => {
  throw notFound('No such API endpoint.');
});

// ----------------------------------------------------------------- internal
// AWS-INTEGRATION [6: Amazon EventBridge Scheduler]
// Option (a): an EventBridge API destination calls this endpoint on a
// rate(15 minutes) schedule with the header  x-jobs-token: <JOBS_TOKEN>.
// It is not under /api and has no session; the shared token is the only way in.
export const internal = express.Router();
internal.post('/jobs/run', async (req, res) => {
  const given = Buffer.from(String(req.headers['x-jobs-token'] || ''));
  const expected = Buffer.from(config.jobsToken);
  if (!expected.length || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw forbidden();
  res.json(await runJobs());
});
