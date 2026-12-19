/** Elite's day-prefixed runtimes encode non-finish states, not elapsed times. */
export const parseEliteRuntimeNs = (entry: { RealRuntime?: string; RunTime?: string; RunTimeMS?: number }): bigint | null => {
  if (/^\d+\./.test(entry.RunTime?.trim() ?? "")) return null;
  for (const raw of [entry.RealRuntime, entry.RunTime]) {
    const m = raw?.trim().match(/^(\d+):(\d{2}):(\d{2})(?:\.(\d+))?$/);
    if (!m || Number(m[2]) > 59 || Number(m[3]) > 59) continue;
    const value = (BigInt(m[1]) * 3600n + BigInt(m[2]) * 60n + BigInt(m[3])) * 1_000_000_000n
      + BigInt((m[4] ?? "").slice(0, 9).padEnd(9, "0"));
    if (value > 0n) return value;
  }
  return typeof entry.RunTimeMS === "number" && Number.isFinite(entry.RunTimeMS) && entry.RunTimeMS > 0
    ? BigInt(Math.round(entry.RunTimeMS * 1_000_000)) : null;
};

export function eliteStatus(entry: { Status?: number; RaceStatus?: string | null }): string | null {
  const text = entry.RaceStatus?.trim().toUpperCase();
  if (text === "COM") return "FIN";
  if (text === "LAP") return "LPD";
  if (text && ["DNS", "DNF", "DSQ", "LPD", "FIN"].includes(text)) return text;
  return ({ 51: "LPD", 101: "DNF", 102: "DNS", 103: "DSQ" } as Record<number, string>)[entry.Status ?? 0] ?? null;
}

export function eliteClockNs(value: string | null | undefined, zone: string): bigint | null {
  if (!value || value.startsWith("0001-")) return null;
  try { return Temporal.Instant.from(value).epochNanoseconds; } catch {
    try { return Temporal.PlainDateTime.from(value).toZonedDateTime(zone).epochNanoseconds; } catch { return null; }
  }
}

export interface EliteSnapshot {
  eliteRaceId: number;
  fetchedAt: string;
  data: Record<string, any>;
}
export interface EliteCheckpoint {
  id: string;
  order: number;
  clockNs: string;
  runtimeNs: string;
  resolutionNs: string;
}
export interface EliteProfile {
  athleteId: string;
  bib: number | null;
  status: string | null;
  ambiguous: boolean;
  elapsedNs: string | null;
  checkpoints: EliteCheckpoint[];
}

export async function fetchEliteSnapshot(eliteRaceId: number, apiKey: string, fetchFn: typeof fetch = fetch): Promise<EliteSnapshot> {
  if (!Number.isSafeInteger(eliteRaceId) || eliteRaceId <= 0) throw Error("Invalid Elite race ID");
  if (!apiKey.trim()) throw Error("Missing NSFTIMING_API_KEY");
  const names = ["GetRace", "GetAthletes", "GetTimes", "GetAthleteLevels"];
  const values = await Promise.all(names.map(async name => {
    const response = await fetchFn(`https://live.api.nsftiming.no/api/livePG/${name}/${eliteRaceId}`, {
      headers: { "X-Api-Key": apiKey.trim() }, signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw Error(`ET ${name}: HTTP ${response.status}`);
    return response.json();
  }));
  return { eliteRaceId, fetchedAt: new Date().toISOString(), data: Object.fromEntries(names.map((name, i) => [name, values[i]])) };
}

const values = (v: any): any[] => Array.isArray(v) ? v : Object.values(v ?? {});

export function eliteProfiles(snapshot: EliteSnapshot, zone: string): EliteProfile[] {
  const { data } = snapshot;
  if (!data.GetRace || !data.GetAthletes || !data.GetTimes || !data.GetAthleteLevels) throw Error("Incomplete Elite snapshot");
  const sourceId = data.GetRace.Id ?? data.GetRace.ID;
  if (sourceId !== undefined && String(sourceId) !== String(snapshot.eliteRaceId)) throw Error("Elite race ID differs from snapshot metadata");
  const athletes = new Map(values(data.GetAthletes).map(a => [a.ID, a]));
  const courses = new Map(values(data.GetRace.Courses).map(c => [c.ID, c]));
  const classes = new Map(values(data.GetRace.Class).map(c => [c.ID, c]));
  const entries = values(data.GetTimes).flatMap(level => values(level).flatMap(list => values(list)));
  const profiles: EliteProfile[] = [];
  for (const level of values(data.GetAthleteLevels)) {
    const athlete = athletes.get(level.AthleteID);
    if (!athlete) continue;
    const cls = classes.get(level.ClassID);
    const raceLevel = values(cls?.Level).find(l => String(l.ID) === String(level.LevelID)) ?? values(cls?.Level)[0];
    const course = courses.get(raceLevel?.CourseID);
    const intermediates = values(course?.Intermediates);
    const finish = intermediates.find(i => i.IsFinnish);
    const own = entries.filter(e => e.AthleteID === level.AthleteID
      && (e.AthleteLevelID ? e.AthleteLevelID === level.ID : !e.Level || e.Level === level.LevelID));
    const status = eliteStatus(level);
    const nonFinish = status !== null && status !== "FIN";
    const end = own.find(e => e.IntermediateID === finish?.ID || (finish && e.Ipos === finish.Ipos));
    const elapsed = !nonFinish && end ? parseEliteRuntimeNs(end) : null;
    const checkpoints: EliteCheckpoint[] = [];
    if (!nonFinish) for (const e of own) {
      const intermediate = intermediates.find(i => i.ID === e.IntermediateID);
      if (!intermediate || intermediate.IsStart || intermediate.IsFinnish || intermediate.IsVisible === false) continue;
      const clock = eliteClockNs(e.PassTime, zone), runtime = parseEliteRuntimeNs(e);
      if (clock === null || runtime === null) continue;
      const digits = e.PassTime?.match(/\d+:\d{2}:\d{2}(?:\.(\d+))?/)?.[1]?.length ?? 0;
      checkpoints.push({ id: e.IntermediateID, order: e.Ipos, clockNs: clock.toString(), runtimeNs: runtime.toString(), resolutionNs: (10n ** BigInt(9 - Math.min(digits, 9))).toString() });
    }
    checkpoints.sort((a, b) => a.order - b.order);
    profiles.push({ athleteId: String(athlete.TaId || athlete.ID), bib: level.Startno ?? null, status: status ?? (elapsed !== null ? "FIN" : null),
      ambiguous: new Set(checkpoints.map(c => c.id)).size !== checkpoints.length,
      elapsedNs: elapsed?.toString() ?? null, checkpoints });
  }
  const seen = new Set<string>();
  for (const profile of profiles) {
    if (seen.has(profile.athleteId)) for (const p of profiles) if (p.athleteId === profile.athleteId) p.ambiguous = true;
    seen.add(profile.athleteId);
  }
  return profiles.sort((a, b) => a.athleteId.localeCompare(b.athleteId));
}
