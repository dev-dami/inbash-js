/**
 * Ordered migrations. Index i upgrades schema version i to i + 1; never edit a
 * shipped entry, append a new one. `meta.schema_version` records the version.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE kv (
    ns TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    expires_at INTEGER,
    rev INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (ns, key)
  ) WITHOUT ROWID;
  CREATE INDEX kv_expires ON kv (expires_at) WHERE expires_at IS NOT NULL;

  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    schedule TEXT NOT NULL,
    command TEXT NOT NULL,
    next_run INTEGER,
    last_run INTEGER,
    status TEXT NOT NULL,
    retries INTEGER DEFAULT 0,
    tz TEXT,
    catch_up TEXT NOT NULL DEFAULT 'false',
    max_retries INTEGER NOT NULL DEFAULT 2,
    backoff_ms INTEGER NOT NULL DEFAULT 30000,
    timeout_ms INTEGER NOT NULL DEFAULT 600000,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE runs (
    job_id TEXT NOT NULL,
    scheduled_for INTEGER NOT NULL,
    attempt INTEGER NOT NULL,
    status TEXT NOT NULL,
    process_id TEXT,
    lease_tab TEXT,
    lease_until INTEGER,
    started_at INTEGER,
    ended_at INTEGER,
    exit_code INTEGER,
    PRIMARY KEY (job_id, scheduled_for, attempt)
  ) WITHOUT ROWID;
  CREATE INDEX runs_lease ON runs (status, lease_until);

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    source TEXT NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE jobs ADD COLUMN missed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE jobs ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE runs ADD COLUMN retry_at INTEGER;
  CREATE INDEX runs_retry ON runs (status, job_id, scheduled_for, attempt) WHERE status IN ('failed', 'interrupted');
  `,
  // v3: the report outbox. One row per confirmed settle (key = job|scheduled_for|attempt),
  // or one compacted summary of succeeded runs (kind 'summary', count, scheduled_for..last_scheduled_for).
  `
  CREATE TABLE IF NOT EXISTS outbox (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'run',
    job_id TEXT NOT NULL,
    scheduled_for INTEGER NOT NULL,
    last_scheduled_for INTEGER,
    attempt INTEGER NOT NULL,
    status TEXT NOT NULL,
    exit_code INTEGER,
    started_at INTEGER,
    ended_at INTEGER,
    duration_ms INTEGER,
    count INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    next_try_at INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS outbox_order ON outbox (created_at, key);
  `,
  // v4 (§11): each job's fire trust and grants. Rows from before default to an ungranted agent.
  `
  ALTER TABLE jobs ADD COLUMN trust TEXT NOT NULL DEFAULT 'agent';
  ALTER TABLE jobs ADD COLUMN grants TEXT;
  `,
];

export const SCHEMA_VERSION: number = MIGRATIONS.length;

export const META_DDL = "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";
