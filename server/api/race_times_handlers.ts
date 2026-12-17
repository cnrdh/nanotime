import type { Context } from "hono";
import { streamText } from "hono/streaming";
import { formatZdtIsoNs } from "../helpers/fast_time.ts";
import { stringify } from "../helpers/json.ts";
import type { RaceResultRecord, StorageBackend } from "../storage/types.ts";
import { reduceRaceStateFromStorage } from "../timing/reduce_race.ts";
import { assertCanViewRace, type AuthConfig } from "./auth.ts";

export const createTimesHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const raceid = c.req.param("raceid");
    const athleteid = c.req.param("athleteid") ?? c.req.query("athlete");
    const race = await assertCanViewRace(
      c,
      await storage.getRace(raceid),
      authConfig,
      storage,
    );

    const timeZone = race.active.timeZone || "Europe/Oslo";
    const allAthletes = await storage.listRaceAthletes(raceid);
    const targetAthletes = athleteid !== undefined
      ? allAthletes.filter((a) => a.id === athleteid)
      : allAthletes;

    const [reduced, storedResults] = targetAthletes.length > 0
      ? await Promise.all([
        reduceRaceStateFromStorage(race, storage, {
          athletes: allAthletes,
          includeGates: false,
          includeLiveEvents: false,
        }),
        storage.listRaceResults(raceid),
      ])
      : [null, [] as RaceResultRecord[]];

    const storedResultsByAthlete = new Map<string, RaceResultRecord>(
      storedResults.map((r) => [r.athleteId, r]),
    );

    return streamText(c, async (stream) => {
      const isSingle = athleteid !== undefined;
      const lines: string[] = [];

      for (const athlete of targetAthletes) {
        if (!reduced) continue;
        const activeCount = reduced.activeSignalCountByAthleteId.get(athlete.id) ?? 0;
        const touched = reduced.touchedAthleteIds.has(athlete.id);
        const stored = storedResultsByAthlete.get(athlete.id);
        const result = activeCount > 0 || touched || !stored
          ? reduced.resultsByAthleteId.get(athlete.id)!
          : stored;

        const start = isSingle && result.startNs !== null
          ? formatZdtIsoNs(result.startNs, timeZone)
          : null;
        const finish = result.finishNs !== null
          ? formatZdtIsoNs(result.finishNs, timeZone)
          : null;

        const passes = result.passes.map((p) => ({
          ...(p.id !== undefined ? { id: p.id } : {}),
          name: p.name,
          role: p.role,
          ...(p.rule !== undefined ? { rule: p.rule } : {}),
          ...(p.km !== undefined ? { km: p.km } : {}),
          ...(p.ns !== undefined
            ? {
              pass: {
                timer: p.timer ?? "",
                tag: p.tag ?? "",
                ns: p.ns,
                z: formatZdtIsoNs(p.ns, timeZone),
              },
            }
            : {}),
          elapsed: p.elapsedIso,
        }));

        let times: unknown[] | undefined;
        let allSignals: unknown[] | undefined;

        if (isSingle) {
          const auditSignals = reduced.auditSignalsByAthleteId.get(athlete.id) ?? [];

          times = auditSignals
            .filter((s) =>
              !s.voided &&
              (result.startNs === null || BigInt(s.ns) > result.startNs)
            )
            .map((s) => ({
              timer: s.timer,
              tag: s.tag ?? "",
              ns: BigInt(s.ns),
              z: new Temporal.ZonedDateTime(BigInt(s.ns), timeZone),
            }));

          allSignals = auditSignals.map((s) => ({
            eventId: s.eventId,
            timer: s.timer,
            ...(s.tag ? { tag: s.tag } : {}),
            ...(s.seq !== undefined ? { seq: s.seq } : {}),
            ns: s.ns,
            z: s.z,
            time: s.z,
            src: s.src,
            by: s.by,
            ...(s.note ? { note: s.note } : {}),
            ...(s.raw ? { raw: s.raw } : {}),
            ...(s.voided ? { voided: true } : {}),
            preStart: result.startNs !== null && BigInt(s.ns) <= result.startNs,
          }));
        }

        lines.push(
          stringify({
            id: athlete.id,
            athlete: athlete.id,
            status: result.status,
            start,
            finish,
            used: result.usedDurationIso,
            passes,
            ...(times !== undefined ? { times } : {}),
            ...(allSignals !== undefined ? { allSignals } : {}),
          }),
        );
      }

      if (lines.length > 0) {
        await stream.write(lines.join("\n") + "\n");
      }
    });
  };
};
