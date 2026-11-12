import { chmodSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { privateDir } from './config.ts'

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  stream INTEGER NOT NULL,
  status INTEGER NOT NULL,
  error TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  reasoning_tokens INTEGER,
  usage_estimated INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  credits REAL,
  ttft_ms INTEGER,
  total_ms INTEGER NOT NULL,
  file TEXT NOT NULL,
  byte_offset INTEGER NOT NULL,
  byte_length INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS calls_ts ON calls (ts);
CREATE INDEX IF NOT EXISTS calls_provider_model ON calls (provider, model, ts);
CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS blobs_created ON blobs (created);
CREATE TABLE IF NOT EXISTS catalog (
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  json TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (provider, model_id)
);
CREATE TABLE IF NOT EXISTS catalog_events (
  ts INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('added', 'removed', 'changed'))
);
CREATE INDEX IF NOT EXISTS catalog_events_ts ON catalog_events (ts);
CREATE TABLE IF NOT EXISTS provider_state (
  provider TEXT PRIMARY KEY,
  last_refresh INTEGER,
  last_error TEXT,
  last_error_at INTEGER
);
CREATE TABLE IF NOT EXISTS disabled_models (
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  disabled_at INTEGER NOT NULL,
  PRIMARY KEY (provider, model_id)
);
CREATE TABLE IF NOT EXISTS disabled_providers (
  provider TEXT PRIMARY KEY,
  disabled_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS routes (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`

export function openDb(path: string): DatabaseSync {
  privateDir(dirname(path))
  const db = new DatabaseSync(path)
  db.exec(SCHEMA)
  // The database, its write-ahead log and shared memory all carry prompts; keep them private.
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600)
  }
  // Columns added after the first schema: CREATE TABLE IF NOT EXISTS leaves an existing database behind.
  const columns = new Set((db.prepare(`SELECT name FROM pragma_table_info('calls')`).all() as Array<{ name: string }>).map(c => c.name))
  if (!columns.has('credits')) db.exec(`ALTER TABLE calls ADD COLUMN credits REAL`)
  if (!columns.has('session_id')) db.exec(`ALTER TABLE calls ADD COLUMN session_id TEXT`)
  db.exec(`CREATE INDEX IF NOT EXISTS calls_session ON calls (session_id, ts)`)
  return db
}
