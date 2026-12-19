CREATE TABLE IF NOT EXISTS scoped_poll_checkpoints (
  scope TEXT NOT NULL,
  serial INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope, serial)
);
