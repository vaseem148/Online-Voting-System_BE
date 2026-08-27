/**
 * VoteSphere API - Express entrypoint.
 *
 * dotenv must load before anything else: ../middleware/auth.js reads JWT_SECRET
 * at import time, and ./lib/db.js opens (and seeds) the SQLite file on import.
 */
import 'dotenv/config';

import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';

import './lib/db.js'; // creates the schema + seeds demo data at boot
import authRoutes from './routes/auth.routes.js';
import electionRoutes from './routes/elections.routes.js';
import adminRoutes from './routes/admin.routes.js';
import { notFound, errorHandler } from './middleware/error.js';

const app = express();
const PORT = Number(process.env.PORT) || 4000;
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || true;

/* ------------------------------------------------------------------ core ---- */

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(cors({ origin: CLIENT_ORIGIN, credentials: false }));
app.use(morgan('dev'));

/* --------------------------------------------------------------- limiters ---- */

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down and try again in a few minutes.' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many sign-in attempts. Please wait 15 minutes and try again.' },
});

/* ----------------------------------------------------------------- health ---- */

// Registered ahead of the limiter so uptime probes are never throttled.
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.round(process.uptime() * 1000) / 1000,
    time: new Date().toISOString(),
  });
});

/* ----------------------------------------------------------------- routes ---- */

app.use('/api', generalLimiter);
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);

// Order matters: electionRoutes is mounted on the bare "/api" and calls
// router.use(requireAuth) for everything that reaches it, so the more specific
// prefixes have to be registered first or admin traffic would be authenticated
// twice by the voter-facing router before requireAdmin ever runs.
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api', electionRoutes);

app.use(notFound);
app.use(errorHandler);

/* ----------------------------------------------------------------- banner ---- */

function banner(url) {
  const lines = [
    'VoteSphere API is live',
    '',
    `URL      ${url}`,
    `Health   ${url}/api/health`,
    `Env      ${process.env.NODE_ENV || 'development'}`,
    '',
    'Seeded accounts',
    '  Admin   admin@vote.io / Admin@123',
    '  Voter   voter@vote.io / Voter@123',
  ];
  const width = lines.reduce((max, line) => Math.max(max, line.length), 0) + 4;
  const top = '\u250c' + '\u2500'.repeat(width) + '\u2510';
  const bottom = '\u2514' + '\u2500'.repeat(width) + '\u2518';
  const body = lines
    .map((line) => '\u2502  ' + line + ' '.repeat(width - line.length - 2) + '\u2502')
    .join('\n');
  return `\n${top}\n${body}\n${bottom}\n`;
}

const server = app.listen(PORT, () => {
  console.log(banner(`http://localhost:${PORT}`));
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n[VoteSphere] Port ${PORT} is already in use. Stop the other process or set PORT in .env.\n`);
    process.exit(1);
  }
  throw err;
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log('\n[VoteSphere] Shutting down...');
    server.close(() => process.exit(0));
  });
}

export default app;
