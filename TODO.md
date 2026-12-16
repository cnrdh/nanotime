# Nanotime @todo

```
● Explored 1 file (architecture_review.md)
● Ran 1 command, checked 1 task (git -C /home/che/@cnrdh/nanotime log -n 10 --oneline · task-5613) (ctrl+o to expand)
  All four feature branches (+ the All stations resolution wiring fix) are merged to main, pushed to origin/main (c16644b), and deployed live to nanotime.app:

  • Worker Version ID: e062d9a0-23da-4ff9-9faf-7767b509e92f
  • Shipped tonight:
      • Gap infographic & compact hover speed/pace (km/h · mm:ss /km)
      • Per-race race.timing.resolutionMs wired into Results, Live, Athlete dialog, and All stations split matrix + nt race config CLI
      • Grouped (Klasse) / ungrouped (Alle klasser) Live stream + compact Live table
      • Double active-filter tooltip fix + bib badge before name across all 4 views
      • Print PDF polish: top-level 18–20 mm margins, colorful top-left nanotime, no all-caps, {racename}_nanotime_{tab}.pdf filename
      • Results Alle stasjoner per-pass splits matrix table
  • Verified: npm run typecheck (0 errors), npm test (62/62 passed, 1 DenoKv skipped), npm run build (clean), git push origin main, wrangler deploy.
  ──────
  Outstanding Issues (from today + ~/.gemini/antigravity-cli/brain/0e544d76-0b86-4a77-895c-1053b4f2ab1f/architecture_review.md)

  Batch 1 (P0s) and Batch 2 (single-source reducer & timing hardening) are done. Still open:

  1. Security & API hardening (Batch 3 — P1B):
      • CSRF Origin / Sec-Fetch-Site + JSON body size caps on cookie-authenticated POST routes (server/api/signal_chunks_handler.ts, server/worker.ts) — especially important right before building the Operator UI!
      • Stop trusting raw X-Forwarded-Host/Proto in server/api/auth.ts; fail closed if NANOTIME_AUTH_SECRET is unset in prod; require email_verified === true.
      • Block unauthenticated D1 DoS on random R2-miss /signal/:name requests, clamp/gate live_sim_handler.ts, add AbortSignal.timeout(5000) on Emit fetches in server/worker.ts, validate raceId/chunk names.
  2. Storage, D1/R2 sync & CLI safety (Batch 3 — P1C):
      • Atomic seq allocation in appendLiveSignalChunk + check { inserted } before writing chunks + refresh R2 meta.json on operator writes so completed races never lose live chunks.
      • server/cli/race_delete.ts doesn't yet delete signal/*.ndjson / raw/emit/*.txt from R2.
      • server/cli/export_sqlite_to_d1.ts still omits race_signal_chunks and race_events; server/cli/seed_r2.ts --remote doesn't sync race_signal_chunks to D1; server/cli/prune.ts should use --file for D1 SQL.
      • Pass reverse: true to listRaces so races >100 aren't dropped.
  3. Frontend polish, browser compat & dead-code cleanup (Batch 4 — P2/P3):
      • Gate the Debug tab behind operator/admin role (now that Live has ungrouped live-scroll for spectators!).
      • Visual browser check on nanotime.app for tonight's changes (PDF print preview margins + colorful wordmark + filename, Alle stasjoner matrix on mobile & desktop, bib-first alignment, Live Alle klasser compact stream).
      • Fix app/helpers/country.ts IOC→ISO2 mapping (GER/AUT/NED), replace ES2023 .toSorted()/.findLast(), guard t0-race.ts post-await disconnect, fix <h1> inside <button> in t0-race.ts, port 2 orphaned Deno test files, and sweep ~30 MB of dead legacy files (app/_qui/, etc.).
  ──────
  Suggested Plan for Tomorrow
  1. Quick live QA pass (10 min): Verify tonight's deploy on desktop + iPhone (PDF export, Alle stasjoner, Live ungrouped compact, bib-first).
  2. Batch 3 — Security + D1/R2 Sync (foundation for Operator UI):
      • Harden cookie-auth POST endpoints (CSRF/Origin, size caps, auth fail-closed, R2-miss DoS guard).
      • Fix appendLiveSignalChunk atomic seq + meta.json refresh + race_delete / export_sqlite_to_d1 / seed_r2 sync gaps.
  3. Operator UI v1 (first vertical slice):
      • Gate Debug tab to operators/admins + add inline operator actions right in Debug / Athlete dialog / Race settings:
          • Link unknown chip → athlete (op: "tag")
          • Set/clear athlete status flags (DNS/DNF/DSQ/LPD/COM, op: "flag")
	  • Manual / tap-to-time pass & void pass (op: "pass" / op: "void")
	  • Race config panel (resolutionMs + FIS metadata like TD, Chief of Results, temps, codex)

  4. Batch 4 cleanup (as time permits): IOC country map fix, ES2022 compat, port remaining 2 tests, delete app/_qui/ dead code.
```

## PDF & Official Results Export

- [ ] **Live clickable links in exported PDFs:**
  - Replace `<a href="#">` on athlete names with real deep links
    (`https://nanotime.app/race/{id}/results?athlete={athleteId}`) and handle
    `?athlete=<id>` in `t0-race.ts` to auto-open the athlete dialog.
  - Turn the print header URL (`nanotime.app/race/{id}`), brand wordmark, and
    footer URL into real `<a href="https://...">` links (browsers preserve
    `<a href>` as clickable PDF link annotations automatically).
- [ ] **Dedicated "Export / Save PDF" action:**
  - Add a subtle print/export button in the race header/toolbar (triggering
    `window.print()` with the `{racename}_nanotime_{tab}.pdf` filename + option
    to print compact/all-stations).
  - Optional QR code in the print header linking straight to
    `https://nanotime.app/race/{id}`.
- [ ] **Optional immutable official PDF snapshot:**
  - Server-side PDF generation (e.g. Cloudflare Browser Rendering or `pdf-lib`)
    published to R2 at `v0/race/{id}/results.pdf` for 1-click official result
    downloads with clickable links and QR code.

## Operator UI

- [ ] Gate the **Debug** tab behind `operator` / `admin` role (spectators use
      Live's grouped / ungrouped `Alle klasser` stream).
- [ ] Inline operator actions in Debug / Athlete dialog / Race settings:
  - Link unknown chip → athlete (`op: "tag"`)
  - Set / clear athlete status flags (`DNS`, `DNF`, `DSQ`, `LPD`, `COM`,
    `op: "flag"`)
  - Manual / tap-to-time pass & camera finish (`op: "pass"`, `op: "camera"`) +
    void pass (`op: "void"`)
  - Race settings panel (`timing.resolutionMs` + FIS metadata: codex,
    discipline, technique, HD/MC/TC, temps, TD, Chief of Results)

## Security & API Hardening (Batch 3A)

- [ ] Enforce `Origin` / `Sec-Fetch-Site: same-origin`,
      `Content-Type: application/json`, and body size caps on
      cookie-authenticated `POST` routes.
- [ ] Stop trusting raw `X-Forwarded-Host` / `X-Forwarded-Proto` in
      `server/api/auth.ts`; fail closed (`503`) if `NANOTIME_AUTH_SECRET` is
      unset in prod; require `email_verified === true`.
- [ ] Prevent unauthenticated D1/Worker DoS on random R2-miss
      `/api/race/:id/signal/:name` requests; clamp/gate `live_sim_handler.ts`;
      add `AbortSignal.timeout(5000)` on Emit fetches in `worker.ts`; validate
      `raceId` and chunk names.

## Storage, D1/R2 Sync & CLI Safety (Batch 3B)

- [ ] Atomic `seq` allocation in `appendLiveSignalChunk` + check `{ inserted }`
      before writing chunks + refresh R2 `meta.json` on operator writes so
      completed races never drop live chunks.
- [ ] Update `nt race delete` (`server/cli/race_delete.ts`) to also delete
      `signal/*.ndjson` and `raw/emit/*.txt` from R2.
- [ ] Update `export_sqlite_to_d1.ts` to include `race_signal_chunks` and
      `race_events`; sync `race_signal_chunks` to D1 on `nt r2 seed --remote`;
      switch `nt prune --remote` D1 writes to `--file`.
- [ ] Pass `reverse: true` to `listRaces` so races >100 aren't silently dropped.

## Frontend Polish, Compat & Cleanup (Batch 4)

- [ ] Fix IOC → ISO2 country code mapping in `app/helpers/country.ts` (`GER`,
      `AUT`, `NED`, etc.).
- [ ] Replace ES2023 `.toSorted()` / `.findLast()` for older browser
      compatibility.
- [ ] Guard post-`await` disconnect in `t0-race.ts` with `AbortController`; fix
      `<h1>` inside `<button>` a11y issue.
- [ ] Port orphaned Deno test files (`challenger_regression_test.ts`,
      `ingest_live_test.ts`) to `node:test`.
- [ ] Remove ~30 MB of dead legacy files (`app/_qui/`, `app/_slop/`, unused Deno
      lockfiles/components).

## Binary Timing Signal Encoding

- [ ] **Compact binary signal codec** (`server/timing/signal_event.ts` v0
      `TimeSignalEvent` ↔ binary):
  - **Chunked columnar TypedArray frame (`NT0` SoA — preferred direction):**
    pack aligned TypedArray columns inside **one atomic frame per chunk/burst**
    (avoiding 2-stream index-sync issues during live bursts while allowing
    zero-copy `BigInt64Array` / `Uint32Array` / `Uint8Array` views directly on
    the fetched `ArrayBuffer`):
    - Header: magic `"NT0\0"`, version, flags, `count N`, `baseNs (i64)`,
      device string table, column offsets.
    - Hot columns (naturally aligned): `ns` (`BigInt64Array(N)` or delta
      `Int64`/`Uint32`), `subject` (`Uint32Array(N)` — chip/tag #, bib, or `0`
      for gate/photocell), `device` (`Uint8Array(N)`), `opSrc` (`Uint8Array(N)`
      — 4-bit op + 4-bit src + subject-kind flags).
    - Optional sparse tail for rare/audit fields (`op: "tag" | "flag" | "void" |
      "raw"`, `id`, `at` delta, `by`, `note`, non-numeric tags).
    - Optional ultra-lean derived spectator stream (`BigInt64Array` `ns` +
      `Uint16Array` `bib` + `Uint8Array` `station` + `Uint8Array` `kind`).
  - Compare against row-oriented formats (Avro / CBOR / MessagePack / Protobuf)
    and standardized columnar **Apache Arrow IPC** (if DuckDB/Python interop is
    desired). Note: Avro is row-oriented zigzag varint (no zero-copy
    TypedArray views, heavier JS runtime).
  - Target smaller wire size and faster browser/Worker decode vs NDJSON
    (Flyktningerennet 4,671-signal baseline: `1,225 KB` raw / `120 KB` br with
    inline `raw`; `716 KB` raw / `48 KB` br without inline `raw`).
- [ ] **Chunk & wire integration** (`server/storage/signal_chunks.ts`, R2,
      client):
  - Publish binary signal chunks (`signal/*.bin` / `.ntb`) with automatic
    backwards-compatible fallback to existing `.ndjson` chunks.
  - Decide inline `raw` policy (omit `raw` on binary hot path for parsed
    signals while keeping `op: "raw"` and cold `raw/emit/*.txt`, or
    flag-controlled optional `raw`).
  - Add roundtrip + fuzz tests and decode/size benchmark against
    Flyktningerennet (`79520`).

## Hardware & Training Timing Ideas

- [ ] Web PWA tap-to-time + iPhone camera finish mode (zero extra hardware,
      ~10–100 ms).
- [ ] DIY autonomous split station: ESP32-S3 + directional 2.4 GHz patch antenna
      (BLE tags / HR straps) + optional IR break-beam (< 1 ms) + LoRa/LTE
      backhaul.
- [ ] NFC tap for operator bib↔chip check-in and self-timed training loops.
- [ ] UWB (DW3000 / ESP32-UWB) ranging prototype (~10 cm / ~30 ms hands-free
      crossing).

```
```
