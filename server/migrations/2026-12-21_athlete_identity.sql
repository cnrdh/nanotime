-- Nanotime Global Athlete Identity Registry, External Bindings & In-App Notifications

CREATE TABLE IF NOT EXISTS global_athletes (
  ulid TEXT PRIMARY KEY,
  canonical_name TEXT NOT NULL,
  gn TEXT NOT NULL,
  fn TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  birth_year INTEGER,
  gender TEXT,
  club TEXT,
  country TEXT,
  merged_into_ulid TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_global_athletes_norm_name
  ON global_athletes (normalized_name);

CREATE INDEX IF NOT EXISTS idx_global_athletes_merged
  ON global_athletes (merged_into_ulid);

CREATE TABLE IF NOT EXISTS athlete_race_links (
  race_id TEXT NOT NULL,
  local_athlete_id TEXT NOT NULL,
  athlete_ulid TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'auto',
  match_confidence TEXT NOT NULL DEFAULT 'new',
  gn TEXT NOT NULL,
  fn TEXT NOT NULL,
  club TEXT,
  birth_year INTEGER,
  gender TEXT,
  country TEXT,
  tags_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (race_id, local_athlete_id)
);

CREATE INDEX IF NOT EXISTS idx_athlete_race_links_ulid
  ON athlete_race_links (athlete_ulid);

CREATE INDEX IF NOT EXISTS idx_athlete_race_links_local
  ON athlete_race_links (local_athlete_id);

CREATE TABLE IF NOT EXISTS athlete_external_bindings (
  id TEXT PRIMARY KEY,
  athlete_ulid TEXT NOT NULL,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  external_label TEXT,
  status TEXT NOT NULL,
  submitted_by_user_id TEXT,
  submitted_by_email TEXT,
  submitted_by_name TEXT,
  note TEXT,
  reviewed_by_email TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider, external_id, athlete_ulid)
);

CREATE INDEX IF NOT EXISTS idx_athlete_bindings_ulid
  ON athlete_external_bindings (athlete_ulid);

CREATE INDEX IF NOT EXISTS idx_athlete_bindings_provider_ext
  ON athlete_external_bindings (provider, external_id, status);

CREATE INDEX IF NOT EXISTS idx_athlete_bindings_status
  ON athlete_external_bindings (status);

CREATE TABLE IF NOT EXISTS app_notifications (
  id TEXT PRIMARY KEY,
  audience_role TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  actor_name TEXT,
  athlete_ulid TEXT NOT NULL,
  binding_id TEXT,
  provider TEXT,
  external_id TEXT,
  message_data TEXT NOT NULL,
  read_by_json TEXT NOT NULL DEFAULT '[]',
  dismissed_by_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_app_notifications_created
  ON app_notifications (audience_role, created_at DESC);
