import type { Context } from "hono";
import { streamText } from "hono/streaming";
import { stringify } from "../helpers/json.ts";
import type { StorageBackend } from "../storage/types.ts";
import { computePlannedStartNs } from "../timing/engine.ts";
import { isTerminalNonFinishStatus } from "../timing/ideal.ts";
import {
  type Race,
  withNormalizedRaceClassification,
} from "../types.ts";
import {
  type AuthConfig,
  canOperateRace,
  canViewRace,
  isRacePublic,
  readSessionUser,
} from "./auth.ts";

const TERMINAL_FLAGS = new Set(["DNS", "DNF", "DSQ", "LPD", "FIN", "COM"]);

const isTodayRace = (race: Race): boolean => {
  try {
    const tz = race.active?.timeZone || "Europe/Oslo";
    const today = Temporal.Now.plainDateISO(tz);
    const fromDate = Temporal.ZonedDateTime.from(String(race.active.from))
      .withTimeZone(tz)
      .toPlainDate();
    const untilDate = race.active.until
      ? Temporal.ZonedDateTime.from(String(race.active.until))
        .withTimeZone(tz)
        .toPlainDate()
      : fromDate;
    return Temporal.PlainDate.compare(today, fromDate) >= 0 &&
      Temporal.PlainDate.compare(today, untilDate) <= 0;
  } catch {
    return false;
  }
};

const summarizeRaceForList = (race: Race): Record<string, unknown> => {
  const normalized = withNormalizedRaceClassification(race);
  const summary: Record<string, unknown> = {
    id: normalized.id,
    name: normalized.name,
    active: normalized.active,
  };
  if (normalized.public !== undefined) summary.public = normalized.public;
  if (normalized.where?.venue?.name) {
    summary.where = { venue: { name: normalized.where.venue.name } };
  }
  if (normalized.orgs?.length) {
    summary.orgs = normalized.orgs.map((o) => ({
      ...(o.id ? { id: o.id } : {}),
      name: o.name,
      ...(o.country ? { country: o.country } : {}),
      ...(o.adm1 ? { adm1: o.adm1 } : {}),
      ...(o.adm2 ? { adm2: o.adm2 } : {}),
    }));
  }
  if (normalized.groups?.length) {
    summary.groups = normalized.groups.map((g) => ({ name: g.name }));
  }
  if (normalized.competition !== undefined) {
    summary.competition = normalized.competition;
  }
  if (normalized.sport !== undefined) summary.sport = normalized.sport;
  if (normalized.discipline !== undefined) {
    summary.discipline = normalized.discipline;
  }
  return summary;
};

export const createRacelistHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const viewer = await readSessionUser(c, authConfig, storage);
    c.header("Vary", "Cookie");
    c.header(
      "Cache-Control",
      viewer
        ? "private, no-store"
        : "public, max-age=30, stale-while-revalidate=300",
    );
    const races = await storage.listRaces({ limit: 100, reverse: true });
    const visibleRaces: Race[] = [];
    for (const race of races) {
      if (isRacePublic(race)) {
        visibleRaces.push(race);
      } else if (viewer && (await canViewRace(viewer, race, storage))) {
        visibleRaces.push(race);
      }
    }

    return streamText(c, async (stream) => {
      for (const race of visibleRaces) {
        const raceSummary = summarizeRaceForList(race);
        if (!isTodayRace(race)) {
          await stream.writeln(stringify(raceSummary));
          continue;
        }

        const isOperator = viewer
          ? await canOperateRace(viewer, race, storage)
          : false;
        const redactIdeal = race.competition === "ideal" && !isOperator;

        const [athletes, results] = await Promise.all([
          storage.listRaceAthletes(race.id),
          storage.listRaceResults(race.id),
        ]);
        const resultById = new Map(results.map((r) => [r.athleteId, r]));

        let activeStarters = 0;
        let finishedStarters = 0;
        let lastEventNs: bigint | null = null;
        let lastPlannedStartNs: bigint | null = null;

        for (const a of athletes) {
          const res = resultById.get(a.id);
          if (redactIdeal) {
            const isPairedIdealFinisher = Boolean(res?.ideal) &&
              res?.status === "FIN";
            const explicitOrNonFinish = a.status ??
              (isTerminalNonFinishStatus(res?.status) ? res?.status : "");
            if (!TERMINAL_FLAGS.has(explicitOrNonFinish)) {
              activeStarters++;
              if (isPairedIdealFinisher) finishedStarters++;
              const pNs = computePlannedStartNs(race, a);
              if (
                pNs !== null &&
                (lastPlannedStartNs === null || pNs > lastPlannedStartNs)
              ) {
                lastPlannedStartNs = pNs;
              }
            }
            if (isPairedIdealFinisher) {
              if (res?.finishNs !== null && res?.finishNs !== undefined) {
                if (lastEventNs === null || res.finishNs > lastEventNs) {
                  lastEventNs = res.finishNs;
                }
              }
              for (const p of res?.passes ?? []) {
                if (
                  p.ns !== undefined &&
                  (lastEventNs === null || p.ns > lastEventNs)
                ) {
                  lastEventNs = p.ns;
                }
              }
            }
            continue;
          }

          const flag = a.status ?? res?.status ?? "";
          if (!TERMINAL_FLAGS.has(flag)) {
            activeStarters++;
            if (res?.status === "FIN") finishedStarters++;
            const pNs = computePlannedStartNs(race, a);
            if (pNs !== null && (lastPlannedStartNs === null || pNs > lastPlannedStartNs)) {
              lastPlannedStartNs = pNs;
            }
          }
          if (res?.finishNs !== null && res?.finishNs !== undefined) {
            if (lastEventNs === null || res.finishNs > lastEventNs) {
              lastEventNs = res.finishNs;
            }
          }
          for (const p of res?.passes ?? []) {
            if (p.ns !== undefined && (lastEventNs === null || p.ns > lastEventNs)) {
              lastEventNs = p.ns;
            }
          }
        }

        const liveMeta = {
          activeStarters,
          finishedStarters,
          lastEventAt: lastEventNs !== null
            ? Temporal.Instant.fromEpochNanoseconds(lastEventNs).toString()
            : null,
          lastPlannedStartAt: lastPlannedStartNs !== null
            ? Temporal.Instant.fromEpochNanoseconds(lastPlannedStartNs).toString()
            : null,
        };

        await stream.writeln(stringify({ ...raceSummary, liveMeta }));
      }
    });
  };
};
