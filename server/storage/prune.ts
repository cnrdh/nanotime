import type { DatabaseSync } from "node:sqlite";
import { emitTimerSerials, raceCalendarDates } from "../timing/engine.ts";
import type { Race, SignalChunk } from "../types.ts";

export interface RaceDateWindow {
  raceId: string;
  raceName: string;
  timeZone: string;
  fromDate: string; // YYYY-MM-DD (after padDays)
  untilDate: string; // YYYY-MM-DD (after padDays)
  fromNs: bigint;
  untilNs: bigint;
  timerSerials: number[];
  allowedDates: Set<string>;
}

export interface SignalSampleRow {
  table: "race_tag_signals" | "race_gate_signals" | "race_events";
  ns: string;
  iso: string;
  detail: string;
}

export interface SignalDateBucket {
  date: string; // YYYY-MM-DD in race timezone
  tagSignals: number;
  gateSignals: number;
  events: number;
}

export interface RacePruneReport {
  raceId: string;
  raceName: string;
  timeZone: string;
  fromDate: string;
  untilDate: string;
  fromNs: string;
  untilNs: string;
  counts: {
    tagSignals: number;
    gateSignals: number;
    events: number;
  };
  byDate: SignalDateBucket[];
  staleChunks: SignalChunk[];
  samples: SignalSampleRow[];
}

export interface RawIncidentPruneGroup {
  unitId: number;
  year: number;
  month: number;
  day: number;
  date: string; // YYYY-MM-DD
  count: number;
  samples: { id: number; serverTimestamp: string; raw: string }[];
}

export interface PruneScanReport {
  racesScanned: number;
  padDays: number;
  raceReports: RacePruneReport[];
  rawIncidents: RawIncidentPruneGroup[];
  totals: {
    racesAffected: number;
    tagSignals: number;
    gateSignals: number;
    events: number;
    rawIncidents: number;
    staleSignalChunks: number;
    staleRawChunks: number;
  };
}

export interface PruneScanOptions {
  raceId?: string;
  padDays?: number;
  sampleLimit?: number;
}

export interface PruneDeleteResult {
  tagSignalsDeleted: number;
  gateSignalsDeleted: number;
  eventsDeleted: number;
  rawIncidentsDeleted: number;
  signalChunksCleared: number;
  affectedRaceIds: string[];
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

const formatDateParts = (y: number, m: number, d: number): string =>
  `${y}-${pad2(m)}-${pad2(d)}`;

const formatNsInTimeZone = (ns: bigint, timeZone: string): {
  date: string;
  iso: string;
} => {
  const zdt = Temporal.Instant.fromEpochNanoseconds(ns).toZonedDateTimeISO(
    timeZone,
  );
  return {
    date: zdt.toPlainDate().toString(),
    iso: zdt.toString({ timeZoneName: "never" }),
  };
};

export const computeRaceDateWindow = (
  race: Race,
  padDays = 0,
): RaceDateWindow => {
  const timeZone = race.active?.timeZone || "Europe/Oslo";
  const dates = raceCalendarDates(race);
  const first = dates[0];
  const last = dates[dates.length - 1] ?? first;

  const pad = Math.max(0, Math.floor(padDays));
  const fromPlain = Temporal.PlainDate.from(first).subtract({ days: pad });
  const untilPlain = Temporal.PlainDate.from(last).add({ days: pad });

  const fromNs = fromPlain
    .toZonedDateTime({ timeZone, plainTime: "00:00:00" })
    .epochNanoseconds;
  const untilNs = untilPlain
    .add({ days: 1 })
    .toZonedDateTime({ timeZone, plainTime: "00:00:00" })
    .epochNanoseconds - 1n;

  const allowedDates = new Set<string>();
  let cursor = fromPlain;
  let guard = 0;
  while (Temporal.PlainDate.compare(cursor, untilPlain) <= 0 && guard < 3650) {
    allowedDates.add(cursor.toString());
    cursor = cursor.add({ days: 1 });
    guard++;
  }

  return {
    raceId: race.id,
    raceName: race.name,
    timeZone,
    fromDate: fromPlain.toString(),
    untilDate: untilPlain.toString(),
    fromNs,
    untilNs,
    timerSerials: emitTimerSerials(race),
    allowedDates,
  };
};

const tableExists = (db: DatabaseSync, name: string): boolean => {
  const row = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(name) as { name?: string } | undefined;
  return Boolean(row?.name);
};

const sqlIntLiteral = (value: bigint): string => {
  const s = value.toString();
  if (!/^-?\d+$/.test(s)) {
    throw new Error(`Invalid integer value: ${s}`);
  }
  return s;
};

const sqlStrLiteral = (value: string): string =>
  `'${value.replace(/'/g, "''")}'`;

/**
 * Scan SQLite for time signals (`race_tag_signals`, `race_gate_signals`, `race_events`)
 * and raw Emit `incidents` outside race calendar date ranges.
 *
 * Read-only — never mutates the database.
 */
export const scanOutOfRange = (
  db: DatabaseSync,
  opts: PruneScanOptions = {},
): PruneScanReport => {
  const padDays = Math.max(0, Math.floor(opts.padDays ?? 0));
  const sampleLimit = Math.max(0, Math.floor(opts.sampleLimit ?? 5));

  const raceRows = db
    .prepare("SELECT id, data FROM races ORDER BY id")
    .all() as { id: string; data: string }[];

  const allRaces: Race[] = raceRows.map((r) => JSON.parse(r.data) as Race);
  const allWindows = allRaces.map((r) => computeRaceDateWindow(r, padDays));

  // Build global set of valid (unit_id, YYYY-MM-DD) pairs across ALL races
  // so pruning a single race never deletes raw incidents belonging to another race.
  const coveredUnitDates = new Set<string>();
  for (const w of allWindows) {
    for (const serial of w.timerSerials) {
      for (const date of w.allowedDates) {
        coveredUnitDates.add(`${serial}\0${date}`);
      }
    }
  }

  const targetWindows = opts.raceId
    ? allWindows.filter((w) => w.raceId === opts.raceId)
    : allWindows;

  if (opts.raceId && targetWindows.length === 0) {
    throw new Error(`Race not found: ${opts.raceId}`);
  }

  const hasEventsTable = tableExists(db, "race_events");
  const hasChunksTable = tableExists(db, "race_signal_chunks");
  const hasIncidentsTable = tableExists(db, "incidents");

  const raceReports: RacePruneReport[] = [];

  for (const w of targetWindows) {
    const byDateMap = new Map<string, SignalDateBucket>();
    const samples: SignalSampleRow[] = [];
    let tagCount = 0;
    let gateCount = 0;
    let eventCount = 0;

    const bucketFor = (date: string): SignalDateBucket => {
      let b = byDateMap.get(date);
      if (!b) {
        b = { date, tagSignals: 0, gateSignals: 0, events: 0 };
        byDateMap.set(date, b);
      }
      return b;
    };

    // 1. race_tag_signals
    const tagRows = db
      .prepare(
        `SELECT tag, timer, CAST(seq AS TEXT) AS seq, CAST(ns AS TEXT) AS ns, code
         FROM race_tag_signals
         WHERE race_id = ?
         ORDER BY CAST(ns AS INTEGER) ASC`,
      )
      .all(w.raceId) as {
        tag: string;
        timer: string;
        seq: string;
        ns: string;
        code: number | null;
      }[];

    for (const row of tagRows) {
      const ns = BigInt(row.ns);
      if (ns >= w.fromNs && ns <= w.untilNs) continue;
      tagCount++;
      const { date, iso } = formatNsInTimeZone(ns, w.timeZone);
      bucketFor(date).tagSignals++;
      if (samples.length < sampleLimit) {
        samples.push({
          table: "race_tag_signals",
          ns: row.ns,
          iso,
          detail: `timer=${row.timer} tag=${row.tag} seq=${row.seq}${
            row.code != null ? ` code=${row.code}` : ""
          }`,
        });
      }
    }

    // 2. race_gate_signals
    const gateRows = db
      .prepare(
        `SELECT timer, id, prefix_0, prefix_1, CAST(ns AS TEXT) AS ns, code, matched_athlete_id
         FROM race_gate_signals
         WHERE race_id = ?
         ORDER BY CAST(ns AS INTEGER) ASC`,
      )
      .all(w.raceId) as {
        timer: string;
        id: string;
        prefix_0: number;
        prefix_1: number;
        ns: string;
        code: number;
        matched_athlete_id: string | null;
      }[];

    for (const row of gateRows) {
      const ns = BigInt(row.ns);
      if (ns >= w.fromNs && ns <= w.untilNs) continue;
      gateCount++;
      const { date, iso } = formatNsInTimeZone(ns, w.timeZone);
      bucketFor(date).gateSignals++;
      if (samples.length < sampleLimit) {
        samples.push({
          table: "race_gate_signals",
          ns: row.ns,
          iso,
          detail:
            `timer=${row.timer} gate=${row.prefix_0}-${row.prefix_1} id=${row.id}${
              row.matched_athlete_id
                ? ` matched=${row.matched_athlete_id}`
                : ""
            }`,
        });
      }
    }

    // 3. race_events
    if (hasEventsTable) {
      const evRows = db
        .prepare(
          `SELECT id, CAST(ns AS TEXT) AS ns, op, by, src
           FROM race_events
           WHERE race_id = ?
           ORDER BY CAST(ns AS INTEGER) ASC`,
        )
        .all(w.raceId) as {
          id: string;
          ns: string;
          op: string;
          by: string;
          src: string;
        }[];

      for (const row of evRows) {
        const ns = BigInt(row.ns);
        if (ns >= w.fromNs && ns <= w.untilNs) continue;
        eventCount++;
        const { date, iso } = formatNsInTimeZone(ns, w.timeZone);
        bucketFor(date).events++;
        if (samples.length < sampleLimit) {
          samples.push({
            table: "race_events",
            ns: row.ns,
            iso,
            detail: `op=${row.op} src=${row.src} by=${row.by} id=${row.id}`,
          });
        }
      }
    }

    if (tagCount > 0 || gateCount > 0 || eventCount > 0) {
      const staleChunks: SignalChunk[] = hasChunksTable
        ? (
          db
            .prepare(
              `SELECT seq, name, line_count, from_ns, until_ns, raw_name, created_at
               FROM race_signal_chunks
               WHERE race_id = ?
               ORDER BY seq ASC`,
            )
            .all(w.raceId) as {
              seq: number;
              name: string;
              line_count: number;
              from_ns: string | null;
              until_ns: string | null;
              raw_name: string | null;
              created_at: string;
            }[]
        ).map((c) => ({
          seq: c.seq,
          name: c.name,
          lines: c.line_count,
          ...(c.from_ns ? { fromNs: c.from_ns } : {}),
          ...(c.until_ns ? { untilNs: c.until_ns } : {}),
          ...(c.raw_name ? { raw: c.raw_name } : {}),
          createdAt: c.created_at,
        }))
        : [];

      raceReports.push({
        raceId: w.raceId,
        raceName: w.raceName,
        timeZone: w.timeZone,
        fromDate: w.fromDate,
        untilDate: w.untilDate,
        fromNs: w.fromNs.toString(),
        untilNs: w.untilNs.toString(),
        counts: {
          tagSignals: tagCount,
          gateSignals: gateCount,
          events: eventCount,
        },
        byDate: [...byDateMap.values()].sort((a, b) =>
          a.date.localeCompare(b.date)
        ),
        staleChunks,
        samples,
      });
    }
  }

  // 4. Raw `incidents` outside ALL races' (unit_id, date) windows
  const rawIncidents: RawIncidentPruneGroup[] = [];
  if (hasIncidentsTable) {
    const targetSerials = opts.raceId
      ? new Set(targetWindows.flatMap((w) => w.timerSerials))
      : null;

    const groups = db
      .prepare(
        `SELECT unit_id, year, month, day, count(*) AS n
         FROM incidents
         GROUP BY unit_id, year, month, day
         ORDER BY year ASC, month ASC, day ASC, unit_id ASC`,
      )
      .all() as {
        unit_id: number;
        year: number;
        month: number;
        day: number;
        n: number;
      }[];

    const sampleStmt = db.prepare(
      `SELECT id, server_timestamp, original_message
       FROM incidents
       WHERE unit_id = ? AND year = ? AND month = ? AND day = ?
       ORDER BY id ASC
       LIMIT ?`,
    );

    for (const g of groups) {
      if (targetSerials && !targetSerials.has(g.unit_id)) continue;
      const date = formatDateParts(g.year, g.month, g.day);
      if (coveredUnitDates.has(`${g.unit_id}\0${date}`)) continue;

      const sampleRows = sampleLimit > 0
        ? (sampleStmt.all(
          g.unit_id,
          g.year,
          g.month,
          g.day,
          sampleLimit,
        ) as {
          id: number;
          server_timestamp: string;
          original_message: string;
        }[])
        : [];

      rawIncidents.push({
        unitId: g.unit_id,
        year: g.year,
        month: g.month,
        day: g.day,
        date,
        count: Number(g.n),
        samples: sampleRows.map((s) => ({
          id: s.id,
          serverTimestamp: s.server_timestamp,
          raw: s.original_message.trim(),
        })),
      });
    }
  }

  let tagSignals = 0;
  let gateSignals = 0;
  let events = 0;
  let staleSignalChunks = 0;
  let staleRawChunks = 0;
  for (const r of raceReports) {
    tagSignals += r.counts.tagSignals;
    gateSignals += r.counts.gateSignals;
    events += r.counts.events;
    staleSignalChunks += r.staleChunks.length;
    staleRawChunks += r.staleChunks.filter((c) => Boolean(c.raw)).length;
  }

  const rawIncidentsTotal = rawIncidents.reduce((sum, g) => sum + g.count, 0);

  return {
    racesScanned: targetWindows.length,
    padDays,
    raceReports,
    rawIncidents,
    totals: {
      racesAffected: raceReports.length,
      tagSignals,
      gateSignals,
      events,
      rawIncidents: rawIncidentsTotal,
      staleSignalChunks,
      staleRawChunks,
    },
  };
};

/**
 * Build deterministic SQL DELETE statements matching `report` (safe for both
 * local SQLite and remote Cloudflare D1).
 */
export const buildPruneSqlStatements = (report: PruneScanReport): string[] => {
  const stmts: string[] = [];

  for (const r of report.raceReports) {
    const rid = sqlStrLiteral(r.raceId);
    const fromNs = sqlIntLiteral(BigInt(r.fromNs));
    const untilNs = sqlIntLiteral(BigInt(r.untilNs));
    const outOfRange =
      `(CAST(ns AS INTEGER) < ${fromNs} OR CAST(ns AS INTEGER) > ${untilNs})`;

    if (r.counts.tagSignals > 0) {
      stmts.push(
        `DELETE FROM race_tag_signals WHERE race_id = ${rid} AND ${outOfRange};`,
      );
    }
    if (r.counts.gateSignals > 0) {
      stmts.push(
        `DELETE FROM race_gate_signals WHERE race_id = ${rid} AND ${outOfRange};`,
      );
    }
    if (r.counts.events > 0) {
      stmts.push(
        `DELETE FROM race_events WHERE race_id = ${rid} AND ${outOfRange};`,
      );
    }
    if (r.staleChunks.length > 0) {
      stmts.push(`DELETE FROM race_signal_chunks WHERE race_id = ${rid};`);
    }
  }

  for (const g of report.rawIncidents) {
    stmts.push(
      `DELETE FROM incidents WHERE unit_id = ${Number(g.unitId)} AND year = ${
        Number(g.year)
      } AND month = ${Number(g.month)} AND day = ${Number(g.day)};`,
    );
  }

  return stmts;
};

/**
 * Delete all out-of-range signals and raw incidents identified in `report` from
 * local SQLite inside a single transaction.
 */
export const applyPruneSqlite = (
  db: DatabaseSync,
  report: PruneScanReport,
): PruneDeleteResult => {
  let tagSignalsDeleted = 0;
  let gateSignalsDeleted = 0;
  let eventsDeleted = 0;
  let rawIncidentsDeleted = 0;
  let signalChunksCleared = 0;
  const affectedRaceIds: string[] = [];

  const hasEventsTable = tableExists(db, "race_events");
  const hasChunksTable = tableExists(db, "race_signal_chunks");
  const hasIncidentsTable = tableExists(db, "incidents");

  db.exec("BEGIN");
  try {
    for (const r of report.raceReports) {
      affectedRaceIds.push(r.raceId);
      const fromNs = sqlIntLiteral(BigInt(r.fromNs));
      const untilNs = sqlIntLiteral(BigInt(r.untilNs));
      const outOfRange =
        `(CAST(ns AS INTEGER) < ${fromNs} OR CAST(ns AS INTEGER) > ${untilNs})`;

      if (r.counts.tagSignals > 0) {
        const res = db
          .prepare(
            `DELETE FROM race_tag_signals WHERE race_id = ? AND ${outOfRange}`,
          )
          .run(r.raceId);
        tagSignalsDeleted += Number(res.changes ?? 0);
      }

      if (r.counts.gateSignals > 0) {
        const res = db
          .prepare(
            `DELETE FROM race_gate_signals WHERE race_id = ? AND ${outOfRange}`,
          )
          .run(r.raceId);
        gateSignalsDeleted += Number(res.changes ?? 0);
      }

      if (hasEventsTable && r.counts.events > 0) {
        const res = db
          .prepare(
            `DELETE FROM race_events WHERE race_id = ? AND ${outOfRange}`,
          )
          .run(r.raceId);
        eventsDeleted += Number(res.changes ?? 0);
      }

      if (hasChunksTable && r.staleChunks.length > 0) {
        const res = db
          .prepare("DELETE FROM race_signal_chunks WHERE race_id = ?")
          .run(r.raceId);
        signalChunksCleared += Number(res.changes ?? 0);
      }
    }

    if (hasIncidentsTable) {
      const delInc = db.prepare(
        "DELETE FROM incidents WHERE unit_id = ? AND year = ? AND month = ? AND day = ?",
      );
      for (const g of report.rawIncidents) {
        const res = delInc.run(g.unitId, g.year, g.month, g.day);
        rawIncidentsDeleted += Number(res.changes ?? 0);
      }
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return {
    tagSignalsDeleted,
    gateSignalsDeleted,
    eventsDeleted,
    rawIncidentsDeleted,
    signalChunksCleared,
    affectedRaceIds,
  };
};
