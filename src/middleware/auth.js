import jwt from 'jsonwebtoken';
import { db } from '../lib/db.js';

const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

export function signToken(user) {
  return jwt.sign({ id: user.id, role: user.role }, SECRET, { expiresIn: EXPIRES_IN });
}

export function publicUser(row) {
  if (!row) return null;
  const { password, ...rest } = row;
  return { ...rest, is_blocked: Boolean(rest.is_blocked) };
}

/** Requires a valid Bearer token; attaches the fresh DB row to req.user. */
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'You need to sign in to continue.' });

  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch {
    return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.id);
  if (!user) return res.status(401).json({ error: 'This account no longer exists.' });
  if (user.is_blocked) return res.status(403).json({ error: 'This account has been suspended by the administrator.' });

  req.user = user;
  next();
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator access is required for this action.' });
  }
  next();
}
