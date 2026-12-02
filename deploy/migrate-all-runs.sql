-- One-off: every run becomes its own row (name_key no longer UNIQUE, run_key added). The old table is kept as runs_v1.
ALTER TABLE runs RENAME TO runs_v1;
DROP INDEX IF EXISTS runs_rank;
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  run_key TEXT NOT NULL UNIQUE, -- random per-run id chosen by the client; re-posting it renames that run
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  ticks INTEGER NOT NULL,
  physics TEXT NOT NULL,
  replay BLOB NOT NULL,
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_rank ON runs (physics, ticks, id);
CREATE INDEX IF NOT EXISTS runs_name ON runs (name_key, physics, ticks, id);
INSERT INTO runs (id, run_key, name, name_key, ticks, physics, replay, ip_hash, created_at)
  SELECT id, lower(hex(randomblob(16))), name, name_key, ticks, physics, replay, ip_hash, created_at FROM runs_v1;
