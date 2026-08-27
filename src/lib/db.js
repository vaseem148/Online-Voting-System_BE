import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'votesphere.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL,
  email       TEXT    NOT NULL UNIQUE,
  voter_id    TEXT    NOT NULL UNIQUE,
  password    TEXT    NOT NULL,
  role        TEXT    NOT NULL DEFAULT 'voter' CHECK (role IN ('admin','voter')),
  is_blocked  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS elections (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT    NOT NULL,
  description TEXT    NOT NULL DEFAULT '',
  starts_at   TEXT    NOT NULL,
  ends_at     TEXT    NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','closed')),
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS candidates (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  election_id INTEGER NOT NULL REFERENCES elections(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  party       TEXT    NOT NULL DEFAULT 'Independent',
  symbol      TEXT    NOT NULL DEFAULT 'BALLOT',
  bio         TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS votes (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  election_id  INTEGER NOT NULL REFERENCES elections(id) ON DELETE CASCADE,
  candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receipt      TEXT    NOT NULL UNIQUE,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (election_id, user_id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action     TEXT NOT NULL,
  details    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_candidates_election ON candidates(election_id);
CREATE INDEX IF NOT EXISTS idx_votes_election     ON votes(election_id);
CREATE INDEX IF NOT EXISTS idx_votes_candidate    ON votes(candidate_id);
`);

export function logAction(userId, action, details = '') {
  db.prepare('INSERT INTO audit_logs (user_id, action, details) VALUES (?, ?, ?)').run(userId ?? null, action, details);
}

export function generateVoterId() {
  for (let i = 0; i < 10; i++) {
    const id = 'VTR-' + Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, 'X');
    const clash = db.prepare('SELECT 1 FROM users WHERE voter_id = ?').get(id);
    if (!clash) return id;
  }
  return 'VTR-' + Date.now().toString(36).toUpperCase();
}

export function newReceipt() {
  return 'RCPT-' + Math.random().toString(36).slice(2, 12).toUpperCase();
}

/** Datetime `days` from now, in the same format SQLite's datetime('now') produces. */
function offsetDays(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 19).replace('T', ' ');
}

export function seed() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (existing > 0) return false;

  const insertUser = db.prepare(
    'INSERT INTO users (name, email, voter_id, password, role) VALUES (?, ?, ?, ?, ?)'
  );
  const hash = (p) => bcrypt.hashSync(p, 10);

  const adminId = insertUser.run('Election Commissioner', 'admin@vote.io', 'VTR-ADMIN', hash('Admin@123'), 'admin').lastInsertRowid;
  const demoVoterId = insertUser.run('Demo Voter', 'voter@vote.io', 'VTR-DEMO01', hash('Voter@123'), 'voter').lastInsertRowid;

  const extras = [
    ['Aarthi Raman', 'aarthi@vote.io'], ['Karthik Selvam', 'karthik@vote.io'],
    ['Priya Nair', 'priya@vote.io'], ['Rahul Menon', 'rahul@vote.io'],
    ['Sneha Iyer', 'sneha@vote.io'], ['Vikram Das', 'vikram@vote.io'],
  ];
  const extraIds = extras.map(([name, email], i) =>
    insertUser.run(name, email, 'VTR-D' + String(i + 10).padStart(5, '0'), hash('Voter@123'), 'voter').lastInsertRowid
  );

  const insertElection = db.prepare(
    'INSERT INTO elections (title, description, starts_at, ends_at, status, created_by) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const insertCandidate = db.prepare(
    'INSERT INTO candidates (election_id, name, party, symbol, bio) VALUES (?, ?, ?, ?, ?)'
  );

  // A live election the demo voter can actually vote in.
  const live = insertElection.run(
    'Student Council President 2026',
    'Elect the president who will represent every student for the 2026 academic year. One vote per registered voter, and the ballot is sealed the moment it is cast.',
    offsetDays(-1), offsetDays(6), 'published', adminId
  ).lastInsertRowid;
  const liveCandidates = [
    ['Meera Krishnan', 'Progress Alliance', '\u{1F305}', 'Campaigning for 24/7 library access and a fully transparent fee structure.'],
    ['Arjun Prasad', 'Unity Front', '⚡', 'Focused on sports infrastructure, hostel food quality and mental-health support.'],
    ['Divya Ramesh', 'Green Campus', '\u{1F33F}', 'A zero-waste campus, solar rooftops and free cycle sharing for every student.'],
    ['Sanjay Kumar', 'Independent', '\u{1F3AF}', 'Placement-first agenda: more industry tie-ups and weekly mock interviews.'],
  ].map((c) => insertCandidate.run(live, ...c).lastInsertRowid);

  // An upcoming election, to show the scheduled state.
  const upcoming = insertElection.run(
    'Cultural Secretary Election',
    'Choose the student who will lead every cultural festival, club and inter-college event next semester.',
    offsetDays(3), offsetDays(10), 'published', adminId
  ).lastInsertRowid;
  [
    ['Nithya Balan', 'Rhythm Collective', '\u{1F3AD}', 'A bigger cultural fest, more inter-college slots and fair club budgets.'],
    ['Imran Sheikh', 'Stage Crew', '\u{1F3AC}', 'Professional sound and lighting at every event, no exceptions.'],
    ['Lakshmi Suresh', 'Independent', '\u{1F3A8}', 'A permanent art studio and monthly open-mic nights.'],
  ].forEach((c) => insertCandidate.run(upcoming, ...c));

  // A finished election so results and charts have real data on first load.
  const closed = insertElection.run(
    'Sports Captain 2025',
    'Completed election for the 2025 sports captaincy. Results are final and published.',
    offsetDays(-30), offsetDays(-23), 'closed', adminId
  ).lastInsertRowid;
  const closedCandidates = [
    ['Rohit Varma', 'Athletics Union', '\u{1F3C6}', 'Two-time state-level champion in the 400m sprint.'],
    ['Anjali Pillai', 'Court Kings', '\u{1F3F8}', 'Led the badminton team to three consecutive zonal titles.'],
    ['Faisal Ahmed', 'Independent', '⚽', 'Football captain, campaigning for a real inter-department league.'],
  ].map((c) => insertCandidate.run(closed, ...c).lastInsertRowid);

  const insertVote = db.prepare(
    'INSERT INTO votes (election_id, candidate_id, user_id, receipt) VALUES (?, ?, ?, ?)'
  );

  const allVoters = [demoVoterId, ...extraIds];
  const closedDistribution = [0, 0, 0, 1, 1, 2, 0];
  allVoters.forEach((uid, i) => insertVote.run(closed, closedCandidates[closedDistribution[i]], uid, newReceipt()));

  // Votes already cast in the live election, deliberately not by the demo voter.
  [0, 1, 0, 2].forEach((cIdx, i) => insertVote.run(live, liveCandidates[cIdx], extraIds[i], newReceipt()));

  logAction(adminId, 'SEED', 'Initial demo data created');
  return true;
}

seed();

if (process.argv.includes('--reseed')) {
  db.exec('DELETE FROM votes; DELETE FROM candidates; DELETE FROM elections; DELETE FROM audit_logs; DELETE FROM users;');
  seed();
  console.log('Database reseeded.');
}
