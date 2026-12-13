-- Nanotime D1 Schema (matches SqliteStorage 9-table contract)
-- Note: ns, seq, and deviation_ns are stored as TEXT to preserve 64-bit BigInt
-- nanosecond precision in Cloudflare D1 (which returns SQLite INTEGER as float64).

CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS races (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS race_athletes (
  race_id TEXT NOT NULL,
  athlete_id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (race_id, athlete_id)
);

CREATE TABLE IF NOT EXISTS incidents (
  unit_id INTEGER NOT NULL,
  year INTEGER NOT NULL,
  month INTEGER NOT NULL,
  day INTEGER NOT NULL,
  id INTEGER NOT NULL,
  incident_number INTEGER NOT NULL,
  post_code INTEGER NOT NULL,
  message_type TEXT NOT NULL,
  original_message TEXT NOT NULL,
  server_timestamp TEXT NOT NULL,
  incident_timestamp TEXT,
  transponder_number INTEGER,
  PRIMARY KEY (unit_id, year, month, day, id)
);

CREATE INDEX IF NOT EXISTS idx_incidents_day
  ON incidents (unit_id, year, month, day, id);

CREATE TABLE IF NOT EXISTS poll_checkpoints (
  serial INTEGER PRIMARY KEY,
  next_request TEXT NOT NULL,
  next_set TEXT,
  last_incident_id INTEGER,
  last_incident_number INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS race_tag_signals (
  race_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  timer TEXT NOT NULL,
  seq TEXT NOT NULL,
  ns TEXT NOT NULL,
  id TEXT,
  code INTEGER,
  PRIMARY KEY (race_id, tag, timer, seq)
);

CREATE INDEX IF NOT EXISTS idx_race_tag_signals_race_tag
  ON race_tag_signals (race_id, tag);

CREATE TABLE IF NOT EXISTS race_gate_signals (
  race_id TEXT NOT NULL,
  timer TEXT NOT NULL,
  id TEXT NOT NULL,
  prefix_0 INTEGER NOT NULL,
  prefix_1 INTEGER NOT NULL,
  ns TEXT NOT NULL,
  code INTEGER NOT NULL,
  seq TEXT NOT NULL,
  matched_athlete_id TEXT,
  deviation_ns TEXT,
  PRIMARY KEY (race_id, timer, id)
);

CREATE INDEX IF NOT EXISTS idx_race_gate_signals_race
  ON race_gate_signals (race_id);

CREATE TABLE IF NOT EXISTS race_results (
  race_id TEXT NOT NULL,
  athlete_id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (race_id, athlete_id)
);

CREATE TABLE IF NOT EXISTS race_signal_cursors (
  race_id TEXT PRIMARY KEY,
  cursor INTEGER NOT NULL DEFAULT 0
);
