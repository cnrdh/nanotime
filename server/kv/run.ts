import { getStart, raceAthleteKvList } from "./athlete.ts";
import { raceTagTimerList } from "./tag.ts";
import type { Race, Starter } from "../types.ts";

export interface AthleteTimes {
  athlete: Starter;
  times: TimerTagNs[];
}

export interface TimerTagNs {
  timer: string;
  tag: string;
  ns: bigint;
  z?: Temporal.ZonedDateTime;
}

// interface Times {
//   start: Temporal.ZonedDateTimeLike;
//   finish: Temporal.ZonedDateTimeLike;
//   used: Temporal.DurationLike;
// }

export async function* sortedTimeSignals(race: Race, athid?: string) {
  for await (
    const entry of raceAthleteKvList(race.id, athid)
  ) {
    const _t = [];
    const athlete = entry.value;

    for (const tag of athlete.tags) {
      for await (const { key, value } of raceTagTimerList(race.id, tag)) {
        const timer = key.at(3)! as string;
        _t.push({ timer, tag, ns: value } as const satisfies TimerTagNs);
      }
    }
    const times = _t.toSorted((a, b) => {
      const t0 = new Temporal.Instant(a.ns);
      const t1 = new Temporal.Instant(b.ns);
      return Temporal.Instant.compare(t0, t1);
    });
    yield { athlete, times } as const as AthleteTimes;
  }
}

const round10s = {
  smallestUnit: ("millisecond" as const),
  roundingIncrement: 100,
  roundingMode: ("floor" as const),
};
const round100s = {
  smallestUnit: ("millisecond" as const),
  roundingIncrement: 10,
  roundingMode: ("floor" as const),
};

const round1000s = {
  smallestUnit: ("millisecond" as const),
};

const addZ = (arr: TimerTagNs[], tz: string) =>
  arr.map(({ timer, tag, ns }) => {
    const z = new Temporal.ZonedDateTime(ns, tz);

    return {
      timer,
      tag,
      ns,
      z,
    } as const satisfies TimerTagNs;
  });

// finally, for each athlete: ingest time signals
// @todo validate number of segements and timing station sequence (allow lt full, but then DNF)

export async function* sortedZSignals(race: Race, athid?: string) {
  const { timeZone } = race.active;
  const finishTimerIds = new Set(
    (race.timers ?? [])
      .filter((t) => t.role === "finish")
      .map((t) => String(t.id)),
  );

  for await (const { athlete, times } of sortedTimeSignals(race, athid)) {
    const startNs = getStart({ race, athlete });
    const startZdt = startNs
      ? new Temporal.ZonedDateTime(startNs, timeZone)
      : undefined;

    const timing = race.groups?.find(({ name }) => name === athlete.group) as
      | {
        name: string;
        timers?: {
          id?: string;
          name: string;
          rule?: string;
          role: string;
          ids: string[];
        }[];
      }
      | undefined;

    const withZ = addZ(times, timeZone);
    // Only consider signals after athlete's start time (if known)
    const afterStart = startNs
      ? withZ.filter(({ ns }) => ns > startNs)
      : withZ;

    // Match signals chronologically against the group's timing station sequence
    const usedIndices = new Set<number>();
    let prevNs = startNs ?? 0n;
    const passes = (timing?.timers ?? []).map((timer) => {
      const stationSerials = new Set(
        (timer.ids ?? []).map((id) => id.split(":")[0]),
      );
      let matchIdx = -1;
      for (let i = 0; i < afterStart.length; i++) {
        if (usedIndices.has(i)) continue;
        const sig = afterStart[i];
        if (stationSerials.has(sig.timer) && sig.ns > prevNs) {
          matchIdx = i;
          break;
        }
      }
      let pass: TimerTagNs | undefined;
      if (matchIdx >= 0) {
        usedIndices.add(matchIdx);
        pass = afterStart[matchIdx];
        prevNs = pass.ns;
      }
      const { id, name, rule, role } = timer;
      const elapsed = startNs && pass
        ? Temporal.Instant.fromEpochNanoseconds(startNs)
          .until(Temporal.Instant.fromEpochNanoseconds(pass.ns), {
            largestUnit: "hours",
          })
          .toString()
        : null;
      return { id, name, role, rule, pass, elapsed };
    });

    const finishPass = passes.findLast((p) => p.role === "finish" && p.pass)
      ?.pass ?? afterStart.find((sig) => finishTimerIds.has(sig.timer));

    const used = startNs && finishPass
      ? Temporal.Instant.fromEpochNanoseconds(startNs)
        .until(Temporal.Instant.fromEpochNanoseconds(finishPass.ns), {
          largestUnit: "hours",
        })
        .toString()
      : null;

    yield {
      id: athlete.id,
      athlete,
      start: startZdt?.toString() ?? null,
      finish: finishPass?.z?.toString() ?? null,
      used,
      passes,
      times: afterStart,
    };
  }
}
