# VoteSphere — Backend API

REST API for **VoteSphere**, a secure online voting system. Built with Node.js, Express and SQLite.

> Frontend repo: [Online-Voting-System_FE](https://github.com/vaseem148/Online-Voting-System_FE)

---

## Features

- **JWT authentication** — bcrypt-hashed passwords, 7-day signed sessions
- **Role-based access** — `voter` and `admin`, enforced by middleware on every route
- **One person, one vote** — guaranteed by a `UNIQUE(election_id, user_id)` constraint at the database level, not just in application code
- **Election lifecycle** — `draft` → `published` → `closed`, with a derived phase (`draft` / `upcoming` / `live` / `ended`) computed from the clock
- **Sealed results** — tallies are only readable once voting has ended (admins can always inspect)
- **Vote receipts** — every ballot returns a unique receipt ID the voter can keep
- **Audit log** — every login, registration, vote and admin action is recorded
- **Rate limiting** — general throttling on `/api`, strict limits on login and registration
- **Zero setup** — SQLite file database, seeded automatically on first boot

---

## Quick start

```bash
npm install
npm start          # http://localhost:4000
```

The database is created and seeded automatically at `data/votesphere.db` on first run.

```bash
npm run dev        # auto-restart on file changes
npm run seed       # wipe and reseed the demo data
```

### Environment

Copy `.env.example` to `.env` (already done for local dev):

| Variable         | Default                 | Purpose                          |
| ---------------- | ----------------------- | -------------------------------- |
| `PORT`           | `4000`                  | HTTP port                        |
| `JWT_SECRET`     | —                       | Token signing key (**change in production**) |
| `JWT_EXPIRES_IN` | `7d`                    | Session lifetime                 |
| `CLIENT_ORIGIN`  | `http://localhost:5173` | Allowed CORS origin              |

---

## Seeded accounts

| Role  | Email             | Password    |
| ----- | ----------------- | ----------- |
| Admin | `admin@vote.io`   | `Admin@123` |
| Voter | `voter@vote.io`   | `Voter@123` |

Six additional demo voters share the password `Voter@123`. The seed also creates three elections — one **live**, one **upcoming** and one **closed** with results — so every screen has real data on first load.

---

## API

Base URL: `/api`. All errors return `{ "error": "human readable sentence" }`.

### Auth

| Method | Endpoint         | Auth | Description                       |
| ------ | ---------------- | ---- | --------------------------------- |
| `POST` | `/auth/register` | —    | Create a voter account, returns a token |
| `POST` | `/auth/login`    | —    | Sign in, returns a token          |
| `GET`  | `/auth/me`       | ✓    | Current user                      |

### Elections & voting

| Method | Endpoint                 | Auth | Description                                  |
| ------ | ------------------------ | ---- | -------------------------------------------- |
| `GET`  | `/elections`             | ✓    | Visible elections with counts and `has_voted` |
| `GET`  | `/elections/:id`         | ✓    | One election plus its candidates             |
| `GET`  | `/elections/:id/results` | ✓    | Tally — `403` until voting closes            |
| `POST` | `/elections/:id/vote`    | ✓    | Cast a ballot, returns a receipt             |
| `GET`  | `/votes/mine`            | ✓    | The signed-in voter's own receipts           |

### Admin (`admin` role required)

| Method   | Endpoint                        | Description                    |
| -------- | ------------------------------- | ------------------------------ |
| `GET`    | `/admin/stats`                  | Dashboard totals and activity  |
| `GET`    | `/admin/elections`              | Every election                 |
| `POST`   | `/admin/elections`              | Create an election             |
| `PUT`    | `/admin/elections/:id`          | Update an election             |
| `DELETE` | `/admin/elections/:id`          | Delete an election (cascades)  |
| `POST`   | `/admin/elections/:id/status`   | Change the lifecycle status    |
| `POST`   | `/admin/elections/:id/candidates` | Add a candidate              |
| `PUT`    | `/admin/candidates/:id`         | Update a candidate             |
| `DELETE` | `/admin/candidates/:id`         | Remove a candidate             |
| `GET`    | `/admin/voters`                 | All accounts with vote counts  |
| `POST`   | `/admin/voters/:id/block`       | Suspend / reinstate a voter    |
| `GET`    | `/admin/audit`                  | Recent audit log entries       |

`GET /api/health` returns uptime for monitoring.

---

## Data model

```
users      id, name, email*, voter_id*, password, role, is_blocked, created_at
elections  id, title, description, starts_at, ends_at, status, created_by, created_at
candidates id, election_id→, name, party, symbol, bio, created_at
votes      id, election_id→, candidate_id→, user_id→, receipt*, created_at
           UNIQUE(election_id, user_id)   ← the one-vote guarantee
audit_logs id, user_id→, action, details, created_at
```

`*` unique · `→` foreign key with `ON DELETE CASCADE`

---

## Design notes

**Ballot secrecy.** The `votes` table links a voter to a candidate so double voting can be blocked, but no endpoint ever exposes another user's choice. Results are returned only as aggregate counts.

**Race conditions.** Vote insertion runs inside a transaction, and the unique constraint is the real backstop — two simultaneous requests from the same voter cannot both succeed.

**Time handling.** SQLite stores naive UTC strings; `parseDbDate` / `toDbDate` in `src/lib/helpers.js` convert at the boundary so the API always speaks ISO 8601.

**Candidate locking.** Once a single vote is cast, candidates can no longer be added, edited or removed, and the election cannot return to draft.

---

## Project structure

```
src/
├── server.js              Express app, middleware, route mounting
├── lib/
│   ├── db.js              Schema, migrations, demo seed
│   └── helpers.js         Phase logic, validation, result building
├── middleware/
│   ├── auth.js            JWT signing, requireAuth, requireAdmin
│   └── error.js           404 + centralised error handler
└── routes/
    ├── auth.routes.js
    ├── elections.routes.js
    └── admin.routes.js
```

---

## Tech stack

Node.js 22 · Express 4 · better-sqlite3 · jsonwebtoken · bcryptjs · express-rate-limit · morgan · cors
