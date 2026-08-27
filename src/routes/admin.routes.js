/**
 * Admin API - every route below is protected by requireAuth + requireAdmin.
 *
 * Mounted in the app as:  app.use('/api/admin', adminRoutes)
 *
 * All dates leave this file as ISO strings; the database stores naive UTC.
 */

import { Router } from 'express';
import { db, logAction } from '../lib/db.js';
import {
  assert,
  parseDbDate,
  requiredString,
  shapeElection,
  phaseOf,
  toDbDate,
} from '../lib/helpers.js';
import { requireAuth, requireAdmin, publicUser } from '../middleware/auth.js';

const router = Router();

router.use(requireAuth, requireAdmin);

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const STATUSES = ['draft', 'published', 'closed'];
const DEFAULT_SYMBOL = '\u{1F5F3}\u{FE0F}'; // ballot box with ballot
const STATUS_MESSAGE = 'Status must be one of draft, published or closed.';

/** Synchronous route wrapper - forwards thrown ApiErrors to the error middleware. */
function wrap(handler) {
  return (req, res, next) => {
    try {
      handler(req, res);
    } catch (err) {
      next(err);
    }
  };
}

/** Route params are strings; reject anything that is not a positive integer. */
function readId(value, label = 'record') {
  const id = Number.parseInt(String(value ?? ''), 10);
  assert(Number.isInteger(id) && id > 0 && String(id) === String(value).trim(), `That ${label} could not be found.`, 404);
  return id;
}

/** Accepts only real date input - `new Date(null)` would silently become 1970. */
function toStorageDate(value) {
  if (!(value instanceof Date) && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return toDbDate(value);
}

function isoOf(value) {
  return parseDbDate(value)?.toISOString() ?? value ?? null;
}

function shapeCandidate(row) {
  if (!row) return null;
  return { ...row, created_at: isoOf(row.created_at) };
}

function shapeLog(row) {
  return {
    id: row.id,
    action: row.action,
    details: row.details ?? '',
    created_at: isoOf(row.created_at),
    user_name: row.user_name ?? null,
  };
}

const ELECTION_SELECT = `
  SELECT e.*,
         (SELECT COUNT(*) FROM candidates c WHERE c.election_id = e.id) AS candidate_count,
         (SELECT COUNT(*) FROM votes v     WHERE v.election_id = e.id) AS total_votes,
         (SELECT COUNT(*) FROM votes v2    WHERE v2.election_id = e.id AND v2.user_id = ?) AS my_votes
  FROM elections e
`;

function getElectionRow(id, userId) {
  return db.prepare(`${ELECTION_SELECT} WHERE e.id = ?`).get(userId, id);
}

function listElectionRows(userId) {
  return db
    .prepare(`${ELECTION_SELECT} ORDER BY datetime(e.created_at) DESC, e.id DESC`)
    .all(userId);
}

/** Row (with the count columns) -> API Election. */
function toElection(row) {
  const { my_votes: myVotes, candidate_count: candidateCount, total_votes: totalVotes, ...rest } = row;
  return shapeElection(rest, {
    candidate_count: candidateCount ?? 0,
    total_votes: totalVotes ?? 0,
    has_voted: Boolean(myVotes),
  });
}

function countVotes(electionId) {
  return db.prepare('SELECT COUNT(*) AS c FROM votes WHERE election_id = ?').get(electionId).c;
}

/**
 * Shared validation for create + update.
 *
 * `fallback` is the existing row on an update, so a payload that omits (or blanks) a
 * field keeps what is already stored - in particular a missing status must never
 * silently drop a published election back to draft.
 */
function readElectionPayload(body = {}, fallback = {}) {
  const title = requiredString(body.title ?? fallback.title, 'Title', { min: 3, max: 120 });
  const description = requiredString(
    body.description ?? fallback.description ?? '',
    'Description',
    { min: 0, max: 1000 }
  );

  // Fallback dates come back in SQLite storage format, so normalise them to ISO first -
  // `new Date('2026-01-01 10:00:00')` would otherwise be read as local time.
  const startsAt = toStorageDate(body.starts_at ?? isoOf(fallback.starts_at));
  const endsAt = toStorageDate(body.ends_at ?? isoOf(fallback.ends_at));
  assert(startsAt && endsAt, 'Please provide a valid start and end date.');

  const start = parseDbDate(startsAt);
  const end = parseDbDate(endsAt);
  assert(start && end && end > start, 'The end time must be after the start time.');

  const requested = body.status ?? fallback.status;
  const status = requested === undefined || requested === null || requested === ''
    ? (fallback.status ?? 'draft')
    : String(requested);
  assert(STATUSES.includes(status), STATUS_MESSAGE);

  return { title, description, starts_at: startsAt, ends_at: endsAt, status };
}

/** An election that already has ballots in it can never go back to being a draft. */
function guardDraftReturn(electionId, nextStatus) {
  if (nextStatus !== 'draft') return;
  assert(
    countVotes(electionId) === 0,
    'Votes have already been cast, so this election cannot return to draft.',
    409
  );
}

/* ------------------------------------------------------------------ */
/* GET /admin/stats                                                    */
/* ------------------------------------------------------------------ */

router.get(
  '/stats',
  wrap((req, res) => {
    const voters = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'voter'").get().c;
    const electionsCount = db.prepare('SELECT COUNT(*) AS c FROM elections').get().c;
    const votesCount = db.prepare('SELECT COUNT(*) AS c FROM votes').get().c;
    const votedVoters = db
      .prepare(
        `SELECT COUNT(DISTINCT v.user_id) AS c
         FROM votes v
         JOIN users u ON u.id = v.user_id
         WHERE u.role = 'voter'`
      )
      .get().c;

    const rows = listElectionRows(req.user.id);
    const now = new Date();
    const live = rows.filter((row) => phaseOf(row, now) === 'live').length;

    const turnoutPercent = voters > 0 ? Math.round((votedVoters / voters) * 1000) / 10 : 0;

    const recent = db
      .prepare(
        `SELECT a.id, a.action, a.details, a.created_at, u.name AS user_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         ORDER BY a.id DESC
         LIMIT 8`
      )
      .all();

    res.json({
      totals: {
        voters,
        elections: electionsCount,
        live,
        votes: votesCount,
      },
      turnout_percent: turnoutPercent,
      elections: rows.slice(0, 6).map(toElection),
      recent_activity: recent.map(shapeLog),
    });
  })
);

/* ------------------------------------------------------------------ */
/* Elections                                                           */
/* ------------------------------------------------------------------ */

router.get(
  '/elections',
  wrap((req, res) => {
    res.json({ elections: listElectionRows(req.user.id).map(toElection) });
  })
);

router.post(
  '/elections',
  wrap((req, res) => {
    const payload = readElectionPayload(req.body);

    const info = db
      .prepare(
        `INSERT INTO elections (title, description, starts_at, ends_at, status, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(payload.title, payload.description, payload.starts_at, payload.ends_at, payload.status, req.user.id);

    const row = db.prepare('SELECT * FROM elections WHERE id = ?').get(info.lastInsertRowid);
    logAction(req.user.id, 'ELECTION_CREATE', `Created election "${row.title}" (#${row.id}) as ${row.status}`);

    res.status(201).json({
      election: shapeElection(row, { candidate_count: 0, total_votes: 0, has_voted: false }),
    });
  })
);

router.put(
  '/elections/:id',
  wrap((req, res) => {
    const id = readId(req.params.id, 'election');
    const existing = db.prepare('SELECT * FROM elections WHERE id = ?').get(id);
    assert(existing, 'That election could not be found.', 404);

    const payload = readElectionPayload(req.body, existing);
    guardDraftReturn(id, payload.status);

    db.prepare(
      `UPDATE elections
       SET title = ?, description = ?, starts_at = ?, ends_at = ?, status = ?
       WHERE id = ?`
    ).run(payload.title, payload.description, payload.starts_at, payload.ends_at, payload.status, id);

    logAction(req.user.id, 'ELECTION_UPDATE', `Updated election "${payload.title}" (#${id})`);

    res.json({ election: toElection(getElectionRow(id, req.user.id)) });
  })
);

router.delete(
  '/elections/:id',
  wrap((req, res) => {
    const id = readId(req.params.id, 'election');
    const existing = db.prepare('SELECT * FROM elections WHERE id = ?').get(id);
    assert(existing, 'That election could not be found.', 404);

    // ON DELETE CASCADE clears candidates and votes with it.
    db.prepare('DELETE FROM elections WHERE id = ?').run(id);
    logAction(req.user.id, 'ELECTION_DELETE', `Deleted election "${existing.title}" (#${id})`);

    res.json({ success: true });
  })
);

router.post(
  '/elections/:id/status',
  wrap((req, res) => {
    const id = readId(req.params.id, 'election');
    const existing = db.prepare('SELECT * FROM elections WHERE id = ?').get(id);
    assert(existing, 'That election could not be found.', 404);

    const status = String(req.body?.status ?? '');
    assert(STATUSES.includes(status), STATUS_MESSAGE);
    guardDraftReturn(id, status);

    db.prepare('UPDATE elections SET status = ? WHERE id = ?').run(status, id);
    logAction(req.user.id, 'ELECTION_STATUS', `Election "${existing.title}" (#${id}) set to ${status}`);

    res.json({ election: toElection(getElectionRow(id, req.user.id)) });
  })
);

/* ------------------------------------------------------------------ */
/* Candidates                                                          */
/* ------------------------------------------------------------------ */

function readCandidatePayload(body = {}, fallback = {}) {
  const name = requiredString(body.name ?? fallback.name, 'Candidate name', { min: 2, max: 80 });

  const rawParty = body.party ?? fallback.party;
  const party = typeof rawParty === 'string' && rawParty.trim() ? rawParty.trim().slice(0, 60) : 'Independent';

  const rawSymbol = body.symbol ?? fallback.symbol;
  const symbol = typeof rawSymbol === 'string' && rawSymbol.trim()
    ? rawSymbol.trim().slice(0, 8)
    : DEFAULT_SYMBOL;

  const bio = requiredString(body.bio ?? fallback.bio ?? '', 'Bio', { min: 0, max: 400 });

  return { name, party, symbol, bio };
}

router.post(
  '/elections/:id/candidates',
  wrap((req, res) => {
    const electionId = readId(req.params.id, 'election');
    const election = db.prepare('SELECT * FROM elections WHERE id = ?').get(electionId);
    assert(election, 'That election could not be found.', 404);
    assert(countVotes(electionId) === 0, 'Candidates cannot be added once voting has begun.', 409);

    const payload = readCandidatePayload(req.body);

    const info = db
      .prepare('INSERT INTO candidates (election_id, name, party, symbol, bio) VALUES (?, ?, ?, ?, ?)')
      .run(electionId, payload.name, payload.party, payload.symbol, payload.bio);

    const row = db.prepare('SELECT * FROM candidates WHERE id = ?').get(info.lastInsertRowid);
    logAction(req.user.id, 'CANDIDATE_ADD', `Added "${row.name}" to election "${election.title}" (#${electionId})`);

    res.status(201).json({ candidate: shapeCandidate(row) });
  })
);

router.put(
  '/candidates/:id',
  wrap((req, res) => {
    const id = readId(req.params.id, 'candidate');
    const existing = db.prepare('SELECT * FROM candidates WHERE id = ?').get(id);
    assert(existing, 'That candidate could not be found.', 404);

    const payload = readCandidatePayload(req.body, existing);

    db.prepare('UPDATE candidates SET name = ?, party = ?, symbol = ?, bio = ? WHERE id = ?')
      .run(payload.name, payload.party, payload.symbol, payload.bio, id);

    const row = db.prepare('SELECT * FROM candidates WHERE id = ?').get(id);
    logAction(req.user.id, 'CANDIDATE_UPDATE', `Updated candidate "${row.name}" (#${id})`);

    res.json({ candidate: shapeCandidate(row) });
  })
);

router.delete(
  '/candidates/:id',
  wrap((req, res) => {
    const id = readId(req.params.id, 'candidate');
    const existing = db.prepare('SELECT * FROM candidates WHERE id = ?').get(id);
    assert(existing, 'That candidate could not be found.', 404);
    assert(
      countVotes(existing.election_id) === 0,
      'Candidates cannot be removed once voting has begun.',
      409
    );

    db.prepare('DELETE FROM candidates WHERE id = ?').run(id);
    logAction(req.user.id, 'CANDIDATE_DELETE', `Removed candidate "${existing.name}" (#${id})`);

    res.json({ success: true });
  })
);

/* ------------------------------------------------------------------ */
/* Voters                                                              */
/* ------------------------------------------------------------------ */

router.get(
  '/voters',
  wrap((req, res) => {
    const rows = db
      .prepare(
        `SELECT u.*,
                (SELECT COUNT(*) FROM votes v WHERE v.user_id = u.id) AS votes_cast
         FROM users u
         ORDER BY datetime(u.created_at) DESC, u.id DESC`
      )
      .all();

    res.json({
      voters: rows.map((row) => {
        const safe = publicUser(row);
        return { ...safe, created_at: isoOf(safe.created_at), votes_cast: row.votes_cast ?? 0 };
      }),
    });
  })
);

router.post(
  '/voters/:id/block',
  wrap((req, res) => {
    const id = readId(req.params.id, 'account');
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    assert(target, 'That account could not be found.', 404);
    assert(target.id !== req.user.id, 'You cannot suspend your own account.', 403);
    assert(target.role !== 'admin', 'Administrator accounts cannot be suspended.', 403);

    const next = target.is_blocked ? 0 : 1;
    db.prepare('UPDATE users SET is_blocked = ? WHERE id = ?').run(next, id);

    logAction(
      req.user.id,
      next ? 'VOTER_BLOCK' : 'VOTER_UNBLOCK',
      `${next ? 'Suspended' : 'Restored'} ${target.name} (${target.voter_id})`
    );

    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const votesCast = db.prepare('SELECT COUNT(*) AS c FROM votes WHERE user_id = ?').get(id).c;
    const safe = publicUser(row);

    res.json({ voter: { ...safe, created_at: isoOf(safe.created_at), votes_cast: votesCast } });
  })
);

/* ------------------------------------------------------------------ */
/* Audit trail                                                         */
/* ------------------------------------------------------------------ */

router.get(
  '/audit',
  wrap((_req, res) => {
    const rows = db
      .prepare(
        `SELECT a.id, a.action, a.details, a.created_at, u.name AS user_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         ORDER BY a.id DESC
         LIMIT 50`
      )
      .all();

    res.json({ logs: rows.map(shapeLog) });
  })
);

export default router;
