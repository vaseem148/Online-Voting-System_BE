/**
 * Shared helpers for election lifecycle + response shaping.
 *
 * `status` is what the admin sets (draft | published | closed).
 * `phase` is what the voter sees, derived from status plus the clock:
 *   draft    - not visible to voters yet
 *   upcoming - published, but the start time has not arrived
 *   live     - published and inside the voting window
 *   ended    - closed by an admin, or past its end time
 */

/** SQLite stores naive UTC strings ("2026-01-01 10:00:00"); parse them as UTC. */
export function parseDbDate(value) {
  if (!value) return null;
  const normalised = String(value).trim().replace(' ', 'T');
  const withZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(normalised) ? normalised : normalised + 'Z';
  const date = new Date(withZone);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Convert any incoming date (ISO from the browser) into the DB's storage format. */
export function toDbDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export function phaseOf(election, now = new Date()) {
  if (election.status === 'draft') return 'draft';
  if (election.status === 'closed') return 'ended';
  const start = parseDbDate(election.starts_at);
  const end = parseDbDate(election.ends_at);
  if (start && now < start) return 'upcoming';
  if (end && now > end) return 'ended';
  return 'live';
}

/** Results are public once voting is over; admins can always inspect them. */
export function resultsVisible(election, user) {
  return phaseOf(election) === 'ended' || user?.role === 'admin';
}

export function shapeElection(row, extra = {}) {
  return {
    ...row,
    starts_at: parseDbDate(row.starts_at)?.toISOString() ?? row.starts_at,
    ends_at: parseDbDate(row.ends_at)?.toISOString() ?? row.ends_at,
    created_at: parseDbDate(row.created_at)?.toISOString() ?? row.created_at,
    phase: phaseOf(row),
    ...extra,
  };
}

/** Tally rows -> sorted results with percentages and a winner (null when tied or empty). */
export function buildResults(rows) {
  const total = rows.reduce((sum, r) => sum + r.votes, 0);
  const results = rows
    .map((r) => ({ ...r, percent: total ? Math.round((r.votes / total) * 1000) / 10 : 0 }))
    .sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name));

  const top = results[0];
  const isTie = results.length > 1 && results[1].votes === top?.votes;
  const winner = total > 0 && top && !isTie ? top : null;
  return { results, total_votes: total, winner, is_tie: total > 0 && isTie };
}

/** Tiny validation helper - throws an ApiError the error middleware understands. */
export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function assert(condition, message, status = 400) {
  if (!condition) throw new ApiError(status, message);
}

export function requiredString(value, field, { min = 1, max = 500 } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  assert(text.length >= min, `${field} must be at least ${min} character${min === 1 ? '' : 's'}.`);
  assert(text.length <= max, `${field} must be under ${max} characters.`);
  return text;
}
