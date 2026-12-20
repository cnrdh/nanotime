-- Include message_type in incidents PRIMARY KEY so PortMessage (BP) and
-- TagPassMessage (BM) with identical Emit Id on the same day never collide.
CREATE TABLE IF NOT EXISTS incidents_v2 (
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
  PRIMARY KEY (unit_id, year, month, day, message_type, id)
);

INSERT OR IGNORE INTO incidents_v2 (
  unit_id, year, month, day, id, incident_number, post_code,
  message_type, original_message, server_timestamp,
  incident_timestamp, transponder_number
)
SELECT
  unit_id, year, month, day, id, incident_number, post_code,
  message_type, original_message, server_timestamp,
  incident_timestamp, transponder_number
FROM incidents;

DROP TABLE incidents;
ALTER TABLE incidents_v2 RENAME TO incidents;

CREATE INDEX IF NOT EXISTS idx_incidents_day
  ON incidents (unit_id, year, month, day, id);
