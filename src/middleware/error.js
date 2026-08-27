/**
 * Centralised error plumbing for the VoteSphere API.
 *
 * Every failure leaves the server as JSON: { error: "<human readable sentence>" }.
 * Routes throw `ApiError` (from ../lib/helpers.js) for expected problems; anything
 * else is treated as a bug, logged with its stack, and reported as a generic 500 so
 * we never leak internals to the browser.
 */

/** Friendly copy for the SQLite constraints we can actually hit. */
const UNIQUE_MESSAGES = [
  { match: 'users.email', message: 'An account with that email address already exists.' },
  { match: 'users.voter_id', message: 'That voter ID is already taken. Please try again.' },
  { match: 'votes.receipt', message: 'Could not generate a unique receipt. Please try again.' },
  { match: 'votes.election_id', message: 'You have already cast your vote in this election.' },
  { match: 'votes.user_id', message: 'You have already cast your vote in this election.' },
];

function uniqueMessageFor(err) {
  const detail = `${err?.message || ''}`.toLowerCase();
  const hit = UNIQUE_MESSAGES.find((entry) => detail.includes(entry.match));
  return hit ? hit.message : 'That record already exists.';
}

/** 404 for anything that did not match a mounted route. */
export function notFound(req, res) {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl}` });
}

/**
 * Express error handler - the 4-argument signature is required for Express to
 * register this as an error handler, so `next` must stay in the list.
 */
export function errorHandler(err, req, res, next) {
  // If the response already began streaming we cannot rewrite the status line;
  // res.status()/res.json() would throw ERR_HTTP_HEADERS_SENT on top of the
  // original failure. Hand back to Express' default handler, which aborts the
  // socket cleanly.
  if (res.headersSent) return next(err);

  // Malformed JSON body from express.json()
  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in err)) {
    return res.status(400).json({ error: 'The request body was not valid JSON.' });
  }

  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That request is too large. Please send less data.' });
  }

  // better-sqlite3 surfaces constraint failures via err.code
  const code = err?.code || '';
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return res.status(409).json({ error: uniqueMessageFor(err) });
  }
  if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
    return res.status(400).json({ error: 'That item refers to something that no longer exists.' });
  }
  if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) {
    return res.status(400).json({ error: 'That change was rejected by the database rules.' });
  }

  // A thrown value can carry any `status`; res.status() throws on non-integers
  // and on codes outside the HTTP range, so anything unexpected becomes a 500.
  const claimed = Number(err?.status) || Number(err?.statusCode) || 500;
  const status = Number.isInteger(claimed) && claimed >= 400 && claimed <= 599 ? claimed : 500;

  if (status >= 500) {
    console.error('\n[VoteSphere] Unhandled error on %s %s', req.method, req.originalUrl);
    console.error(err?.stack || err);
  }

  const message =
    status >= 500 || !err?.message
      ? 'Something went wrong on our side. Please try again.'
      : err.message;

  res.status(status).json({ error: message });
}

export default errorHandler;
