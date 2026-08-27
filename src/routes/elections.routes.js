import express from 'express';
import { db, logAction, newReceipt } from '../lib/db.js';
import {
  ApiError,
  assert,
  buildResults,
  parseDbDate,
  phaseOf,
  resultsVisible,
  shapeElection,
} from '../lib/helpers.js';
import { requireAuth } from '../middleware/auth.js';

/**
 * Voter-facing election routes. Mounted at "/api", because this router owns both
 * the /elections tree and the /votes/mine receipt list. Every route requires auth.
 */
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

const NOT_FOUND = 'Election not found.';
const ALREADY_VOTED = 'You have already cast your vote in this election.';

/** Live first, then upcoming, then ended, then drafts (which only admins ever see). */
const PHASE_ORDER = { live: 0, upcoming: 1, ended: 2, draft: 3 };

function toIso(value) {
  return parseDbDate(value)?.toISOString() ?? value ?? null;
}

/** Route params arrive as strings; anything that is not a positive integer is a 404. */
function parseId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function shapeCandidate(row) {
  return { ...row, created_at: toIso(row.created_at) };
}

function byPhaseThenStart(a, b) {
  const rank = (PHASE_ORDER[a.phase] ?? 9) - (PHASE_ORDER[b.phase] ?? 9);
  if (rank !== 0) return rank;
  const aStart = parseDbDate(a.starts_at)?.getTime() ?? 0;
  const bStart = parseDbDate(b.starts_at)?.getTime() ?? 0;
  return bStart - aStart || b.id - a.id;
}

/** The row every handler starts from. A draft is invisible - a 404, not a 403 - to voters. */
function loadElection(rawId, user) {
  const id = parseId(rawId);
  const row = id === null ? null : db.prepare('SELECT * FROM elections WHERE id = ?').get(id);
  assert(row, NOT_FOUND, 404);
  assert(row.status !== 'draft' || user.role === 'admin', NOT_FOUND, 404);
  return row;
}

/** candidate_count / total_votes / has_voted for a single election, in one round trip. */
function countsFor(electionId, userId) {
  const row = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM candidates c WHERE c.election_id = ?) AS candidate_count,
         (SELECT COUNT(*) FROM votes v      WHERE v.election_id = ?) AS total_votes,
         (SELECT COUNT(*) FROM votes v      WHERE v.election_id = ? AND v.user_id = ?) AS my_votes`
    )
    .get(electionId, electionId, electionId, userId);

  return {
    candidate_count: row.candidate_count,
    total_votes: row.total_votes,
    has_voted: Boolean(row.my_votes),
  };
}

router.use(requireAuth);

/* ------------------------------------------------------------------ *
 * GET /api/elections - the list every voter and admin lands on
 * ------------------------------------------------------------------ */

router.get(
  '/elections',
  wrap((req, res) => {
    const isAdmin = req.user.role === 'admin';

    const rows = db
      .prepare(
        `SELECT e.*,
                (SELECT COUNT(*) FROM candidates c WHERE c.election_id = e.id) AS candidate_count,
                (SELECT COUNT(*) FROM votes v      WHERE v.election_id = e.id) AS total_votes,
                (SELECT COUNT(*) FROM votes v      WHERE v.election_id = e.id AND v.user_id = ?) AS my_votes
           FROM elections e
          ${isAdmin ? '' : "WHERE e.status IN ('published','closed')"}`
      )
      .all(req.user.id);

    // Sorting happens in JS because "phase" is derived from status + the clock.
    const elections = rows
      .map(({ my_votes, ...row }) => shapeElection(row, { has_voted: Boolean(my_votes) }))
      .sort(byPhaseThenStart);

    res.json({ elections });
  })
);

/* ------------------------------------------------------------------ *
 * GET /api/elections/:id - the voting booth
 * ------------------------------------------------------------------ */

router.get(
  '/elections/:id',
  wrap((req, res) => {
    const election = loadElection(req.params.id, req.user);
    const { candidate_count, total_votes, has_voted } = countsFor(election.id, req.user.id);

    const candidates = db
      .prepare('SELECT * FROM candidates WHERE election_id = ? ORDER BY id ASC')
      .all(election.id)
      .map(shapeCandidate);

    // Only ever the requester's own ballot - never anybody else's.
    const vote = db
      .prepare(
        `SELECT v.candidate_id, c.name AS candidate_name, v.receipt, v.created_at
           FROM votes v
           JOIN candidates c ON c.id = v.candidate_id
          WHERE v.election_id = ? AND v.user_id = ?`
      )
      .get(election.id, req.user.id);

    res.json({
      election: shapeElection(election, { candidate_count, total_votes }),
      candidates,
      has_voted,
      my_vote: vote
        ? {
            candidate_id: vote.candidate_id,
            candidate_name: vote.candidate_name,
            receipt: vote.receipt,
            created_at: toIso(vote.created_at),
          }
        : null,
      results_visible: resultsVisible(election, req.user),
    });
  })
);

/* ------------------------------------------------------------------ *
 * GET /api/elections/:id/results - tally, winner and turnout
 * ------------------------------------------------------------------ */

router.get(
  '/elections/:id/results',
  wrap((req, res) => {
    const election = loadElection(req.params.id, req.user);
    assert(resultsVisible(election, req.user), 'Results are published once voting closes.', 403);

    // LEFT JOIN so candidates who received zero votes still appear in the tally.
    const tally = db
      .prepare(
        `SELECT c.id AS candidate_id, c.name, c.party, c.symbol, COUNT(v.id) AS votes
           FROM candidates c
           LEFT JOIN votes v ON v.candidate_id = c.id
          WHERE c.election_id = ?
          GROUP BY c.id
          ORDER BY c.id ASC`
      )
      .all(election.id);

    const { results, total_votes, winner, is_tie } = buildResults(tally);

    const eligible = db
      .prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'voter' AND is_blocked = 0")
      .get().c;
    const percent = eligible > 0 ? Math.round((total_votes / eligible) * 1000) / 10 : 0;

    res.json({
      election: shapeElection(election, { candidate_count: tally.length, total_votes }),
      results,
      total_votes,
      winner,
      is_tie,
      turnout: { voted: total_votes, eligible, percent },
    });
  })
);

/* ------------------------------------------------------------------ *
 * POST /api/elections/:id/vote - the one irreversible action in the system
 * ------------------------------------------------------------------ */

/**
 * Only UNIQUE/PRIMARY KEY collisions are ours to interpret here. A FOREIGN KEY or
 * CHECK failure is a different bug entirely, so it must fall through untouched and
 * let the error middleware report it accurately instead of as "already voted".
 */
function isUniqueViolation(err) {
  const code = String(err?.code || '');
  return (
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    String(err?.message || '').includes('UNIQUE constraint failed')
  );
}

/**
 * Writes the ballot inside a transaction. The eligibility check is repeated here so it
 * shares the write lock, and UNIQUE(election_id, user_id) is the final backstop against
 * two ballots racing each other - that collision is reported as the ordinary 409.
 */
function castBallot(electionId, candidateId, userId) {
  const tx = db.transaction((receipt) => {
    const existing = db
      .prepare('SELECT 1 FROM votes WHERE election_id = ? AND user_id = ?')
      .get(electionId, userId);
    assert(!existing, ALREADY_VOTED, 409);

    db.prepare(
      'INSERT INTO votes (election_id, candidate_id, user_id, receipt) VALUES (?, ?, ?, ?)'
    ).run(electionId, candidateId, userId, receipt);

    return receipt;
  });

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return tx(newReceipt());
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A duplicate receipt is cosmetic: mint a new one and try again.
      if (String(err.message).includes('votes.receipt')) continue;
      throw new ApiError(409, ALREADY_VOTED);
    }
  }

  throw new ApiError(500, 'Could not issue a unique vote receipt. Please try again.');
}

router.post(
  '/elections/:id/vote',
  wrap((req, res) => {
    const election = loadElection(req.params.id, req.user);

    assert(req.user.role !== 'admin', 'Administrator accounts cannot cast votes.', 403);
    assert(phaseOf(election) === 'live', 'This election is not open for voting right now.');

    const candidateId = parseId((req.body || {}).candidate_id);
    assert(candidateId, 'Please choose a candidate before submitting your ballot.');

    const candidate = db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidateId);
    assert(
      candidate && candidate.election_id === election.id,
      'That candidate is not standing in this election.'
    );

    const already = db
      .prepare('SELECT 1 FROM votes WHERE election_id = ? AND user_id = ?')
      .get(election.id, req.user.id);
    assert(!already, ALREADY_VOTED, 409);

    const receipt = castBallot(election.id, candidate.id, req.user.id);

    // The ballot is secret: the audit trail records that a vote happened, never for whom.
    logAction(req.user.id, 'VOTE', `election #${election.id}`);

    res.status(201).json({ success: true, receipt, candidate: shapeCandidate(candidate) });
  })
);

/* ------------------------------------------------------------------ *
 * GET /api/votes/mine - the signed-in voter's own receipts
 * ------------------------------------------------------------------ */

router.get(
  '/votes/mine',
  wrap((req, res) => {
    const rows = db
      .prepare(
        `SELECT e.id AS election_id, e.title AS election_title,
                e.status, e.starts_at, e.ends_at,
                c.id AS candidate_id, c.name AS candidate_name, c.party, c.symbol,
                v.receipt, v.created_at
           FROM votes v
           JOIN elections e  ON e.id = v.election_id
           JOIN candidates c ON c.id = v.candidate_id
          WHERE v.user_id = ?
          ORDER BY v.created_at DESC, v.id DESC`
      )
      .all(req.user.id);

    const votes = rows.map((row) => ({
      election_id: row.election_id,
      election_title: row.election_title,
      phase: phaseOf({ status: row.status, starts_at: row.starts_at, ends_at: row.ends_at }),
      candidate_id: row.candidate_id,
      candidate_name: row.candidate_name,
      party: row.party,
      symbol: row.symbol,
      receipt: row.receipt,
      created_at: toIso(row.created_at),
    }));

    res.json({ votes });
  })
);

export default router;
