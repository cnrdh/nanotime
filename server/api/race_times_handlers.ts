import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamText } from "hono/streaming";
import { stringify } from "../helpers/json.ts";
import type { TimeSignal } from "../kv/time_signal.ts";
import type { RaceResultRecord, StorageBackend } from "../storage/types.ts";
import { computeAthleteResult } from "../timing/engine.ts";

export const createTimesHandler = (storage: StorageBackend) => {
  return async (c: Context) => {
    const raceid = c.req.param("raceid");
    const athleteid = c.req.param("athleteid") ?? c.req.query("athlete");
    const race = await storage.getRace(raceid);
    if (!race) {
      throw new HTTPException(404, { message: "Race not found" });
    }

    const timeZone = race.active.timeZone || "Europe/Oslo";
    const athletes = await storage.listRaceAthletes(raceid, athleteid);

    const signalsByTag = new Map<string, TimeSignal[]>();
    const storedResultsByAthlete = new Map<string, RaceResultRecord>();

    if (athletes.length > 0) {
      const [allSignals, storedResults] = await Promise.all([
        athleteid === undefined
          ? storage.listRaceTagSignals(raceid)
          : Promise.resolve<TimeSignal[] | null>(null),
        storage.listRaceResults(raceid),
      ]);

      if (allSignals) {
        for (const sig of allSignals) {
          const list = signalsByTag.get(sig.tag) ?? [];
          list.push(sig);
          signalsByTag.set(sig.tag, list);
        }
      }
      for (const res of storedResults) {
        storedResultsByAthlete.set(res.athleteId, res);
      }
    }

    return streamText(c, async (stream) => {
      const isSingle = athleteid !== undefined;
      const lines: string[] = [];

      for (const athlete of athletes) {
        const athleteSignals: TimeSignal[] = [];
        for (const tag of new Set(athlete.tags ?? [])) {
          const tagKey = String(tag);
          if (!isSingle) {
            athleteSignals.push(...(signalsByTag.get(tagKey) ?? []));
          } else {
            athleteSignals.push(
              ...(await storage.listRaceTagSignals(raceid, tagKey)),
            );
          }
        }

        const stored = storedResultsByAthlete.get(athlete.id);
        const result = athleteSignals.length > 0 || !stored
          ? computeAthleteResult({ race, athlete, signals: athleteSignals })
          : stored;

        const start = isSingle && result.startNs !== null
          ? new Temporal.ZonedDateTime(result.startNs, timeZone).toString()
          : null;
        const finish = result.finishNs !== null
          ? new Temporal.ZonedDateTime(result.finishNs, timeZone).toString()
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
                z: new Temporal.ZonedDateTime(p.ns, timeZone),
              },
            }
            : {}),
          elapsed: p.elapsedIso,
        }));

        let times: unknown[] | undefined;
        let allSignals: unknown[] | undefined;

        if (isSingle) {
          const sortedAllSignals = [...athleteSignals]
            .sort((a, b) =>
              a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0
            );

          times = sortedAllSignals
            .filter((s) => result.startNs === null || s.ns > result.startNs)
            .map((s) => ({
              timer: s.timer,
              tag: s.tag,
              ns: s.ns,
              z: new Temporal.ZonedDateTime(s.ns, timeZone),
            }));

          allSignals = sortedAllSignals.map((s) => ({
            timer: s.timer,
            tag: s.tag,
            seq: s.seq,
            ns: s.ns,
            time: new Temporal.ZonedDateTime(s.ns, timeZone).toString(),
            preStart: result.startNs !== null && s.ns <= result.startNs,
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
