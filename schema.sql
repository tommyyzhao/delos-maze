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
