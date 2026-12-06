// Accounts: registration, login and administrator role management (FR1, ER1).

import { config } from '../config.js';
import { query } from '../db.js';
import { hashPassword, verifyPassword } from '../auth.js';
import { AppError, badRequest, cleanString, conflict, notFound } from '../http.js';

export const ROLES = ['student', 'professor', 'researcher', 'staff', 'librarian', 'admin'];
const MIN_PASSWORD = 8;

function validateAccount({ email, password, name }) {
  const fields = {};
  const cleanEmail = cleanString(email, { max: 200 }).toLowerCase();
  const cleanName = cleanString(name, { max: 120 });
  if (!/^[^\s@]+@[^\s@]+$/.test(cleanEmail) || !cleanEmail.endsWith(`@${config.emailDomain}`)) {
    fields.email = `Use your @${config.emailDomain} email address.`;
  }
  if (!cleanName) fields.name = 'Name is required.';
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) fields.password = `Password must be at least ${MIN_PASSWORD} characters.`;
  if (Object.keys(fields).length) throw badRequest('Some details are missing or invalid.', fields);
  return { email: cleanEmail, name: cleanName };
}

async function insertUser({ email, name, password, role }) {
  try {
    const { rows } = await query(
      'INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id, email, name, role',
      [email, name, await hashPassword(password), role],
    );
    return rows[0];
  } catch (err) {
    if (err.code === '23505') {
      throw conflict('duplicate_email', 'An account with this email already exists.', { fields: { email: 'An account with this email already exists.' } });
    }
    throw err;
  }
}

// Self-registration always creates a student; other roles are assigned by an administrator.
export function register(input) {
  const { email, name } = validateAccount(input);
  return insertUser({ email, name, password: input.password, role: 'student' });
}

// Failed sign-ins per email address, kept in memory.
// AWS-INTEGRATION [7: load balancer / AWS WAF]
// With more than one instance behind the load balancer this counter is per
// instance. Attach an AWS WAF rate-based rule to the ALB for /api/auth/login
// to get a limit that holds across instances.
const failures = new Map();
const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60_000;

export async function login({ email, password }) {
  const cleanEmail = cleanString(email, { max: 200 }).toLowerCase();
  const recent = failures.get(cleanEmail);
  if (recent && recent.count >= MAX_FAILURES && Date.now() - recent.first < WINDOW_MS) {
    throw new AppError(429, 'too_many_attempts', 'Too many failed sign-in attempts. Please wait a few minutes and try again.');
  }

  const user = (await query('SELECT id, email, name, role, is_active, password_hash FROM users WHERE email = $1', [cleanEmail])).rows[0];
  const ok = user ? await verifyPassword(String(password ?? ''), user.password_hash) : false;
  if (!ok || !user.is_active) {
    const entry = recent && Date.now() - recent.first < WINDOW_MS ? recent : { count: 0, first: Date.now() };
    entry.count += 1;
    failures.set(cleanEmail, entry);
    // One generic message, so the form does not reveal which emails are registered.
    throw new AppError(401, 'invalid_credentials', 'The email or password is incorrect.');
  }
  failures.delete(cleanEmail);
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

// ------------------------------------------------------------ administrator

export async function listUsers({ q, limit, offset }) {
  const text = cleanString(q, { max: 100 });
  const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  const { rows } = await query(
    `SELECT id, email, name, role, is_active, created_at FROM users
      WHERE $1 = '%%' OR email ILIKE $1 OR name ILIKE $1
      ORDER BY name, id LIMIT $2 OFFSET $3`,
    [like, limit, offset],
  );
  return rows;
}

// Administrators create accounts for librarians and other non-student roles.
export function createUser(input) {
  const { email, name } = validateAccount(input);
  if (!ROLES.includes(input.role)) throw badRequest('That role does not exist.', { role: 'Choose a valid role.' });
  return insertUser({ email, name, password: input.password, role: input.role });
}

export async function updateUser(admin, userId, input) {
  const sets = [];
  const params = [userId];
  if (input.role !== undefined) {
    if (!ROLES.includes(input.role)) throw badRequest('That role does not exist.', { role: 'Choose a valid role.' });
    if (userId === admin.id && input.role !== 'admin') throw conflict('self_demotion', 'You cannot remove your own administrator role.');
    sets.push(`role = $${params.push(input.role)}`);
  }
  if (input.is_active !== undefined) {
    if (userId === admin.id && !input.is_active) throw conflict('self_deactivation', 'You cannot deactivate your own account.');
    sets.push(`is_active = $${params.push(Boolean(input.is_active))}`);
  }
  if (!sets.length) throw badRequest('Nothing to change.');

  const { rows } = await query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1 RETURNING id, email, name, role, is_active`, params);
  if (!rows[0]) throw notFound('That account does not exist.');
  await query(
    'INSERT INTO audit_log (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5)',
    [admin.id, 'user.update', 'user', userId, JSON.stringify({ role: input.role, is_active: input.is_active })],
  );
  return rows[0];
}

// Lets a librarian find a borrower at the desk. Returns no reading activity.
export async function findBorrowers(q) {
  const text = cleanString(q, { max: 100 });
  if (text.length < 2) return [];
  const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  const { rows } = await query(
    `SELECT id, email, name, role FROM users
      WHERE is_active AND (email ILIKE $1 OR name ILIKE $1) ORDER BY name LIMIT 8`,
    [like],
  );
  return rows;
}
