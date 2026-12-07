// Authentication and role checks (FR1).
//
// Passwords: salted scrypt hashes. Sessions (A5 S8): an opaque random token in
// an HttpOnly cookie, looked up in app_session on every request together with
// the user row, so a role change or deactivation takes effect on the next request.

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.js';
import { query } from './db.js';
import { forbidden, unauthorized } from './http.js';

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'sid';

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored).split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// A5 S8: the cookie holds a random opaque token; the database keeps only its
// SHA-256 in app_session. Signing out deletes the row, so a copied cookie
// stops working at once, and role changes apply on the next request.
export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await query(
    `INSERT INTO app_session (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))`,
    [sha256(token), userId, config.sessionHours],
  );
  // Opportunistic clean-up of long-expired rows; cheap thanks to the expiry index.
  query(`DELETE FROM app_session WHERE expires_at < now() - interval '1 day'`).catch(() => {});
  return token;
}

export async function destroySession(req) {
  const token = cookieValue(req, COOKIE);
  if (token) await query('DELETE FROM app_session WHERE token_hash = $1', [sha256(token)]);
}

export async function setSessionCookie(res, userId) {
  // AWS-INTEGRATION [7: HTTPS at the load balancer]
  // "Secure" is set in production, so the cookie is only ever sent over the
  // HTTPS listener of the Application Load Balancer (certificate from ACM).
  const secure = config.env === 'production' && config.secureCookies ? '; Secure' : '';
  const token = await createSession(userId);
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${config.sessionHours * 3600}${secure}`);
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

// Attaches req.user (or null). Inactive accounts are treated as signed out.
export async function authenticate(req, _res, next) {
  req.user = null;
  const token = cookieValue(req, COOKIE);
  if (token && /^[A-Za-z0-9_-]{20,100}$/.test(token)) {
    const { rows } = await query(
      `SELECT u.id, u.email, u.name, u.role, u.is_active
         FROM app_session s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [sha256(token)],
    );
    if (rows[0]?.is_active) req.user = rows[0];
  }
  next();
}

export function requireAuth(req, _res, next) {
  if (!req.user) throw unauthorized();
  next();
}

// Server-side role check; the client hiding a button is never the control.
export function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.user) throw unauthorized();
    if (!roles.includes(req.user.role)) throw forbidden();
    next();
  };
}
