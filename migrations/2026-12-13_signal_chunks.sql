-- Immutable signal chunk manifest & operator/external event log per race.
-- Byte-identical raw sources live on R2 at v0/race/{race_id}/raw/emit/{raw_name}.
-- Nanotime-sorted interpreted signals (all sources) live at v0/race/{race_id}/signal/{name}.

CREATE TABLE IF NOT EXISTS race_signal_chunks (
  race_id    TEXT    NOT NULL,
  seq        INTEGER NOT NULL,
  name       TEXT    NOT NULL,
  line_count INTEGER NOT NULL,
  from_ns    TEXT,
  until_ns   TEXT,
  raw_name   TEXT,
  created_at TEXT    NOT NULL,
  PRIMARY KEY (race_id, seq)
);

CREATE TABLE IF NOT EXISTS race_events (
  race_id    TEXT NOT NULL,
  id         TEXT NOT NULL,
  ns         TEXT NOT NULL,
  at         TEXT NOT NULL,
  op         TEXT NOT NULL,
  by         TEXT NOT NULL,
  src        TEXT NOT NULL,
  data       TEXT NOT NULL,
  PRIMARY KEY (race_id, id)
);

CREATE INDEX IF NOT EXISTS idx_race_events_race_ns
  ON race_events (race_id, ns);
