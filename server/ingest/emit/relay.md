# Local Emit polling, production ingestion

`nt emit poll --env=production` fetches Emit **on the computer running the CLI**.
It does not ask Cloudflare to fetch Emit. The Worker only accepts uploaded incidents,
derives timing signals/results, and publishes changed public data to R2.

```text
Emit GET → local SQLite outbox → POST /api/admin/emit → D1 + R2 → ACK
```

Before using this version in production, apply the D1 migrations and deploy the Worker:

```sh
npm run d1:migrate:remote
npm run deploy
nt emit poll --env=production --race-id <race-id> --interval-ms 3000
```

The CLI reads `NANOTIME_POLL_SECRET` from the environment (`nt` loads the repo `.env`).
The Worker must have the same secret, including for local Worker testing. This is
a machine-to-machine endpoint; browser admin cookies are not used.
Omit `--race-id` to follow today's active races.
`--once` drains available Emit pages and uploads before exiting. A busy upload (HTTP
409) retries with backoff, honoring `Retry-After`, for up to six minutes so an
abandoned five-minute lease can expire. Other errors exit nonzero with the queue retained.
For a local Worker, run `node server/cli/emit_relay.ts --env=local ...`.
`nt emit poll` without production continues to use the local race database.

The old `/api/admin/poll` trigger and scheduled Worker poller are removed. Stop old
poller processes before deploying. On-demand race sync/import remains available.
Do not use the old trigger URL as `--url`.

## Progress and recovery

- Initial requests use numeric `MinDate=YYYYMMDDHHMMSS`. Subsequent requests keep
  Emit's continuation. Existing bounded tag/gate gap recovery runs on the local machine.
- A valid, fully processed production checkpoint seeds the first run. Thereafter the
  local checkpoint takes precedence. Namespacing includes destination, race and dates.
- Incoming incidents are committed to `server/emit-relay.db` before the local cursor
  advances. Keep this file (and its SQLite WAL while running); `--state` selects another
  location. A process lock prevents two pollers sharing the same state simultaneously.
- Uploads contain at most 500 incidents and 1 MiB. An ACK is sent only after timing
  processing and publication finish. Only then does the CLI mark those rows delivered.
- A timeout/lost ACK resends the batch. Raw incidents and derived signals deduplicate;
  persistent processing/publication markers recover interrupted work. Gates retained
  before interrupted matching are retried too. A failed publication may require a full
  snapshot rebuild once; it does not cause a new Emit history download.
- A per-race D1 lease covers uploaded batches and operator-triggered sync. If a Worker is killed,
  its lease expires after five minutes. A busy response tells the CLI to retry later.
- On-demand sync is bounded to four concurrent receivers and one main page per
  receiver. It does not dirty checkpoints on empty replies or fetch failures.
  Successfully processed stations clear their markers even if another receiver fails.
- Production checkpoints advance only with a batch containing all remaining local
  incidents through those cursors. Idle polls do not upload checkpoints or empty batches.
- Empty Emit responses print `.` without a newline. Other messages show received,
  queued, accepted and remaining counts. Cloudflare HTML errors become short messages
  with HTTP status and Ray ID. Transient failures retain the queue and back off while
  Emit collection continues; authentication/validation failures stop without discarding it.
- Station configuration is fetched once per minute. Cached stations allow collection
  during a temporary production outage. The sole normal interval setting is
  `--interval-ms` / `POLL_INTERVAL_MS`; catch-up pages drain immediately.

## Regression checks (offline)

```sh
node --test --test-isolation=none server/cli/emit_relay_test.ts server/api/emit_ingest_test.ts
npm test
npm run build
```

Tests cover interrupted/lost acknowledgements, restart cursors, duplicate uploads,
zero uploads on idle, bounded batches, gate recovery from captured API responses,
BigInt timing storage, missing PostCode, authentication, validation, processing and
publication failures, and a 533-athlete D1 request-budget fixture. They do not modify
production or call the live Emit API. The Worker still recomputes the race after
changed signals and publishes its snapshots synchronously. Batching removes network
fan-out from production polling; it does not make that computation constant-time.
