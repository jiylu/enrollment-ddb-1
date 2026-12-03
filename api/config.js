const path = require('path');
const dotenv = require('dotenv');

// Load api/.env first, falling back to repo-root .env for legacy local setups.
dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

function int(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

const table = process.env.DB_TABLE || 'course_sections';
// The table name is interpolated into SQL, so only allow a plain identifier.
if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
  throw new Error(`DB_TABLE "${table}" is not a valid table name`);
}

const defaultLabels = { 1: 'Central · all rows', 2: 'Fragment A', 3: 'Fragment B' };

function nodeConfig(n) {
  const p = `NODE${n}_`;
  return {
    id: n,
    name: `Node ${n}`,
    label: process.env[`${p}LABEL`] || defaultLabels[n],
    connection: {
      host: process.env[`${p}HOST`] || '127.0.0.1',
      port: int(process.env[`${p}PORT`], 3306),
      user: process.env[`${p}USER`] || 'root',
      password: process.env[`${p}PASSWORD`] || '',
      database: process.env[`${p}DATABASE`] || 'enlistment',
    },
  };
}

const FRAGMENT_BOUNDARY = 1000;

function fragmentIdFor(id) {
  return id < FRAGMENT_BOUNDARY ? 2 : 3;
}

module.exports = {
  port: int(process.env.PORT || process.env.API_PORT, 3001),
  corsOrigin: (process.env.CORS_ORIGIN || '*').trim().replace(/\/+$/, '') || '*',
  table,
  outboxTable: 'replication_outbox',
  recoveryLogTable: 'recovery_log',
  timeoutMs: int(process.env.NODE_TIMEOUT_MS, 3000),
  syncIntervalMs: int(process.env.REPLICATION_SYNC_INTERVAL_MS, 3000),
  fragmentBoundary: FRAGMENT_BOUNDARY,
  fragmentIdFor,
  nodes: [nodeConfig(1), nodeConfig(2), nodeConfig(3)],
};
