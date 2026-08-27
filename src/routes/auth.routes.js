import express from 'express';
import bcrypt from 'bcryptjs';
import { db, logAction, generateVoterId } from '../lib/db.js';
import { signToken, publicUser, requireAuth } from '../middleware/auth.js';
import { ApiError, assert, requiredString } from '../lib/helpers.js';

const router = express.Router();

/**
 * better-sqlite3 is fully synchronous, so handlers never return promises.
 * This wrapper simply funnels any thrown ApiError into Express' error middleware.
 */
const wrap = (fn) => (req, res, next) => {
  try {
    fn(req, res, next);
  } catch (e) {
    next(e);
  }
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/;
const GENERIC_CREDENTIALS_ERROR = 'Incorrect email or password.';

/**
 * Trim + lowercase + shape-check an email address.
 * The shape check runs before any length rule so a short-but-invalid entry
 * ("nope") reports "not a valid email" rather than a confusing character count.
 */
function normaliseEmail(value, field = 'Email') {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  assert(raw.length > 0, `${field} is required.`);
  assert(raw.length <= 160, `${field} must be under 160 characters.`);
  assert(EMAIL_RE.test(raw), 'Please enter a valid email address.');
  return raw;
}

function readPassword(value) {
  assert(typeof value === 'string' && value.length > 0, 'Password is required.');
  assert(value.length >= 6, 'Password must be at least 6 characters long.');
  assert(value.length <= 128, 'Password must be under 128 characters.');
  return value;
}

/** POST /api/auth/register - always creates a plain voter, never an admin. */
router.post(
  '/register',
  wrap((req, res) => {
    const body = req.body || {};
    const name = requiredString(body.name, 'Name', { min: 2, max: 60 });
    const email = normaliseEmail(body.email);
    const password = readPassword(body.password);

    const existing = db.prepare('SELECT 1 FROM users WHERE email = ?').get(email);
    if (existing) throw new ApiError(409, 'An account with this email already exists.');

    const hashed = bcrypt.hashSync(password, 10);
    const voterId = generateVoterId();

    // Role is hard-coded: a self-service signup can never mint an administrator.
    const info = db
      .prepare('INSERT INTO users (name, email, voter_id, password, role) VALUES (?, ?, ?, ?, ?)')
      .run(name, email, voterId, hashed, 'voter');

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    logAction(user.id, 'REGISTER', email);

    res.status(201).json({ token: signToken(user), user: publicUser(user) });
  })
);

/** POST /api/auth/login - identical error for unknown email and wrong password. */
router.post(
  '/login',
  wrap((req, res) => {
    const body = req.body || {};
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    assert(email.length > 0, 'Email is required.');
    assert(password.length > 0, 'Password is required.');

    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user) throw new ApiError(401, GENERIC_CREDENTIALS_ERROR);

    const ok = bcrypt.compareSync(password, user.password);
    if (!ok) throw new ApiError(401, GENERIC_CREDENTIALS_ERROR);

    if (user.is_blocked) {
      throw new ApiError(403, 'This account has been suspended by the administrator.');
    }

    logAction(user.id, 'LOGIN');
    res.json({ token: signToken(user), user: publicUser(user) });
  })
);

/** GET /api/auth/me - the signed-in user, refreshed from the database. */
router.get(
  '/me',
  requireAuth,
  wrap((req, res) => {
    res.json({ user: publicUser(req.user) });
  })
);

export default router;
