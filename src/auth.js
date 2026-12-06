// Authentication and role checks (FR1).
//
// Passwords: salted scrypt hashes. Sessions: a signed token in an HttpOnly
// cookie that holds only the user id; the user row is re-read on every
// request, so a role change or deactivation takes effect on the next request.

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

const hmac = (payload) => crypto.createHmac('sha256', config.sessionSecret).update(payload).digest('base64url');

function signSession(userId) {
  const payload = Buffer.from(JSON.stringify({ uid: userId, exp: Date.now() + config.sessionHours * 3600_000 })).toString('base64url');
  return `${payload}.${hmac(payload)}`;
}

function readSession(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return null;
  const expected = hmac(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

export function setSessionCookie(res, userId) {
  // AWS-INTEGRATION [7: HTTPS at the load balancer]
  // "Secure" is set in production, so the cookie is only ever sent over the
  // HTTPS listener of the Application Load Balancer (certificate from ACM).
  const secure = config.env === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${signSession(userId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${config.sessionHours * 3600}${secure}`);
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
  const session = readSession(cookieValue(req, COOKIE));
  if (session) {
    const { rows } = await query('SELECT id, email, name, role, is_active FROM users WHERE id = $1', [session.uid]);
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
