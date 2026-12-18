# Nanotime

The fastest sports timer on the planet

## Nano signals

Immutable time signals

With Nanotime, every time signal is stored and never changed. Every change by
human operators are stored in audit logs, providing full traceability of timing.

Live cross-country ski timing and results built on Emit timing hardware, SQLite,
Cloudflare Workers/R2, and Lit.

## Nano seconds

extreme precision and performance

Nanotime sends time signals a dedicated binary encoding of nanoseconds.

## Timing

### Rounding & Precision (FIS ICR 317.1)

- Raw Emit timestamps (start gate `BP` and transponder `BM` passes, reported to
  **millisecond** resolution) are stored internally as `BigInt` epoch
  nanoseconds (`Temporal.Instant.epochNanoseconds`) and subtracted without
  intermediate rounding (`finishNs - startNs`).
- Official displayed and ranked elapsed times are **truncated (rounded down,
  `Math.floor`) to 1/10th of a second** per
  **[FIS ICR Book II – Cross-Country, Art. 317.1](https://www.fis-ski.com/en/inside-fis/document-library/cross-country-documents)**
  (_"Times are recorded to at least 1/100th of a second; all times are truncated
  to 1/10th of a second for official results"_ — e.g. `17:19.215` → `17:19.2`,
  `09:07.969` → `09:07.9`). See also the
  [FIS Timing Booklet (2026 PDF)](https://assets.fis-ski.com/f/252177/x/e7608e08fc/timing-booklet_cc_nc_para-cc_2026.pdf).
- Athletes with identical truncated 1/10th-second times share the same rank
  (e.g. two tied for 1st, next is 3rd).

### Start Times

- When a start gate (`BP`) signal matches an athlete within the configured
  deviation window, the actual gate timestamp (`athlete.start`) overrides
  `startplanned` (`startSource: "gate"`).
- Re-syncing startlists preserves matched gate start times, manually linked
  extra transponders, and manual status flags (`DNS`, `DNF`, `DSQ`, `LPD`,
  `COM`).
