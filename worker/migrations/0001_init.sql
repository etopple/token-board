-- Token Board schema. Only handles, dates, tool names and token counts are kept.

CREATE TABLE IF NOT EXISTS people (
  handle     TEXT PRIMARY KEY,
  key_hash   TEXT NOT NULL UNIQUE,   -- SHA-256 of the person's key; the key itself is never stored
  color      TEXT NOT NULL,
  created_at TEXT NOT NULL           -- UTC timestamp
);

-- One row per person, UTC day, tool and source.
-- source = 'otel' (verified: native telemetry) or 'reporter' (self-reported backfill).
CREATE TABLE IF NOT EXISTS usage (
  handle      TEXT NOT NULL,
  date        TEXT NOT NULL,
  tool        TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('otel', 'reporter')),
  input       INTEGER NOT NULL DEFAULT 0,
  output      INTEGER NOT NULL DEFAULT 0,
  cache_read  INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (handle, date, tool, source)
);
CREATE INDEX IF NOT EXISTS usage_date ON usage (date);

-- Telemetry points already counted, so a replayed export is not counted twice.
-- stream is a one-way SHA-256 hash; rows older than 3 days are deleted by the cron.
CREATE TABLE IF NOT EXISTS otel_points (
  stream   TEXT NOT NULL,
  start_ns TEXT NOT NULL,
  time_ns  TEXT NOT NULL,
  value    INTEGER NOT NULL,
  seen_at  INTEGER NOT NULL,         -- unix ms
  PRIMARY KEY (stream, start_ns, time_ns)
);
CREATE INDEX IF NOT EXISTS otel_points_seen ON otel_points (seen_at);

-- Telemetry tokens per person per minute, for the per-minute ceiling.
CREATE TABLE IF NOT EXISTS minute_usage (
  handle TEXT NOT NULL,
  minute INTEGER NOT NULL,           -- unix minutes
  tokens INTEGER NOT NULL,
  PRIMARY KEY (handle, minute)
);

-- kind: ceiling_day, ceiling_minute (held from ranking until cleared) or mismatch (shown only).
CREATE TABLE IF NOT EXISTS flags (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  handle     TEXT NOT NULL,
  date       TEXT NOT NULL,
  kind       TEXT NOT NULL,
  detail     TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open',   -- open, cleared, resolved
  created_at TEXT NOT NULL,
  closed_at  TEXT,
  UNIQUE (handle, date, kind)
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,
  window INTEGER NOT NULL,
  count  INTEGER NOT NULL
);
