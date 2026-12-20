-- Retire legacy `device` JSON key in `race_events.data` in favor of `timer`.
-- Safe and idempotent: preserves any existing `timer`, copies `device` when absent, and removes `device`.

UPDATE race_events
SET data = json_remove(
  json_set(
    data,
    '$.timer',
    COALESCE(json_extract(data, '$.timer'), json_extract(data, '$.device'))
  ),
  '$.device'
)
WHERE json_extract(data, '$.device') IS NOT NULL;
