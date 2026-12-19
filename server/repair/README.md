# Reviewed local timing repairs

Run from the repository root with Node 26. `nt race repair --help` lists options.
These commands operate on local SQLite. They do not deploy or update remote D1.

## Receiver policy

Emit `F0-1` is a start input trigger, regardless of whether its receiver is
configured as a start, pass, or finish station. A start gate may be wired to a
receiver at the finish. Three receivers reporting the pulse do not establish
three physical gates. `F1-1` is the finish input trigger.

The opt-in `race.timing.startGate.receiverPriority` is an **ordered, exclusive
allowlist** of receivers. The reducer tries the primary before the backups,
using the existing ±5 second planned-start window and rejecting tied athletes.
Only raw start triggers qualify. Receiver role does not affect eligibility.
Order of arrival and duplicate replay do not affect the eventual result.

The policy rederives cached starts only when an exact legacy `gate-match:` event
proves their automatic origin. Explicit operator starts take precedence. Other
cached starts remain unchanged. Legacy events and cached starter records stay
in storage, allowing rollback. Future ingestion reads the current race policy
and stops writing the old first-arrival automatic start assignments.

Finish pairing defaults to the earliest eligible pulse in the existing window
(200 ms before through 2 seconds after the chip read). It no longer skips an
accepted early pulse merely because it precedes the chip by more than 50 ms.
That old preference could consume the next athlete's finish and shift later
assignments. Claimed-pulse uniqueness, debounce, course constraints, and manual
finish overrides remain enforced. When no finish pulse can be assigned, chip
fallback prefers the receiver that supplied the selected start, if it has a chip
read for that same crossing. This also applies when photocell pairing is disabled
or there are no photocells. A valid paired backup photocell still outranks a raw
primary chip read. With no matching receiver, the existing finish fallback stays.
The selected finish remains identified as a chip read in the audit; no photocell
is fabricated or reused. Missing or ambiguous pulses still need review.

This does not subtract an assumed clock offset or infer a hardware fault. Raw
signals remain unchanged. Multiple pulses from the same receiver still use the
existing earliest eligible pulse rule; ambiguous physical pulses require review.

## Plan and simulate

For the December 18 race, the proposed primary/backup is 541/543. This is an
explicit choice for review, not a hardcoded default for every race:

```sh
nt race repair plan --race-id 01m9zqa0b2t4059d5ynjw670w1 --id 3016 \
  --start-receivers 876200541,876200543 --all-supported --out plan.ndjson
nt race repair simulate --plan plan.ndjson --out report.ndjson
```

`NSFTIMING_API_KEY` supplies the ET key. Offline tests/review can supply
`--elite-snapshot source.json`, an envelope with `eliteRaceId`, `fetchedAt`, and
`data` containing `GetRace`, `GetAthletes`, `GetTimes`, `GetAthleteLevels`.
All commands accept `--sqlite PATH`; the default is `server/t0.db`.

Plan/simulate use read-only SQLite snapshots. Plans select **no links** unless
`--all-supported` or `--tags 3286,3285` is explicit. To review only the receiver
policy, omit both selection flags. To change a selection, generate another plan;
do not edit the fingerprinted NDJSON. Output files must not already exist.

Every supported unowned tag must match all available official intermediate
checkpoints (at least six). Reads must match the configured course receiver,
occur in checkpoint order, and imply a consistent start within 5 ms of a common
center. ET clock precision is retained separately, often one second. All athletes
compete, including those who already have reads; a near-complete rival prevents
selection. Non-finish statuses and ambiguous official identities are excluded.
This is corroborating split evidence, not proof of chip identity by itself.

Simulation checks every athlete, including effects on athletes without a new
link. It reports changed raw nanoseconds, selected start signal/receiver, finish
source, official raw elapsed differences, and 100 ms comparison counts.
Each before/after view includes `elapsed` and `eliteElapsed` as `hh:mm:ss.nnn`,
`differenceFromElite` with a sign (Nanotime minus ET), and local `startClock` and
`finishClock` in the race timezone. `elapsedChange` shows after minus before.
These display values truncate to milliseconds; raw nanoseconds and comparisons
retain full precision. Missing times stay null, and elapsed hours do not wrap
at midnight. Review
regressions and remaining discrepancies even if the overall count improves.
`--bib 1,532` filters displayed changes only; validation and the report ID still
cover the whole race. It is better to review the complete report before applying.

## Atomic apply and rollback

After reviewing the report, copy `reportId` from its first NDJSON row:

```sh
nt race repair apply --plan plan.ndjson --accept-report REPORT_ID --receipt applied.json
nt race repair rollback --batch PLAN_ID --receipt rolled-back.json
```

Apply acquires a SQLite write lock, verifies the exact race inputs and processing
code, reproduces the report, and checks chip ownership. It then saves the policy,
appends stable chip-link events, recomputes all results, and saves a receipt in
one transaction. A failure rolls back the entire batch. A receipt event advances
live cursors even for policy-only changes. Repeating apply with the same plan and
report is a no-op, including event counts and cursors. Receipts remain in
`race_repair_batches` if writing the optional receipt file fails.

Any new signal, athlete edit, event, or race setting makes an unapplied plan
stale. Regenerate and review on a stable input snapshot; do not bypass the guard.
The ET evidence is pinned to the plan, so refresh it when official data changes.
Full replay on each incident favors correctness for policy-enabled races; the
v2 poller batches recomputation once per sweep. Restart running CLI/server
processes to load the new code before applying a policy to their database.
Reload an already-open race page after changing the policy so its local reducer
receives the updated race configuration; this first rollout adds no UI controls.

Rollback voids only that batch's link events and restores its previous receiver
policy. It recomputes from current raw signals and preserves later operator
events and unrelated race edits. It refuses to overwrite a subsequently edited
receiver policy; later repair batches must be rolled back first. Repeated
rollback is a no-op. A rolled-back plan cannot be reapplied: create a new plan.
