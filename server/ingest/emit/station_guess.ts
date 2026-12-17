import { emitBaseV1 } from "./incidents_api.ts";
import { extractNsFromEmit } from "./to_time_signal.ts";
import type {
  EmitStation,
  Group,
  GroupTimerSpec,
  Race,
  Timer,
} from "../../types.ts";

export interface StationObservation {
  serial: number;
  code: number | null;
  role?: "start" | "pass" | "finish";
  /** 0-based lap index for multi-lap courses where the same station is passed multiple times. */
  lap?: number;
  medianElapsedSec: number | null;
  hits: number;
  uniqueAthletes: number;
}

export interface StationSplitMapping {
  serial: number;
  code: number;
  role: "start" | "pass" | "finish";
  name: string;
  km?: number;
  medianElapsedSec: number | null;
  estimatedKm: number | null;
  via: string;
}

export interface ApplyStationsResult {
  race: Race;
  changed: boolean;
  attachedSerials: number[];
  mappings: StationSplitMapping[];
}

export const inferStationRole = (
  code: number | null,
  medianElapsedSec?: number | null,
): "start" | "pass" | "finish" => {
  switch (code) {
    case 248:
    case 249:
    case 250:
      return "finish";
    case 0:
      return "start";
    default:
      if (
        code === null &&
        medianElapsedSec !== null &&
        medianElapsedSec !== undefined &&
        medianElapsedSec >= -15 &&
        medianElapsedSec <= 20
      ) {
        return "start";
      }
      return "pass";
  }
};

export const medianNumber = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
};

const plainTimeRe = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

/**
 * Computes elapsed seconds from an athlete's planned start (`HH:MM:SS`)
 * to an Emit pass timestamp (`passTime` + `serverTime` date) in `timeZone`.
 * Returns `null` if unparseable or outside a plausible [-15s, +6h] race window.
 */
export const computePassElapsedSec = (
  passTime: string,
  serverTime: string,
  startplanned: string | undefined,
  timeZone = "Europe/Oslo",
): number | null => {
  const sp = startplanned?.trim();
  if (!sp || !passTime?.trim() || !serverTime?.trim()) return null;

  const passNs = extractNsFromEmit(passTime, serverTime, timeZone);
  if (passNs === null) return null;

  const dayMatch = /^(\d{4}-\d{2}-\d{2})/.exec(serverTime.trim());
  if (!dayMatch) return null;

  const spTime = plainTimeRe.exec(sp)
    ? sp
    : sp.includes("T")
    ? sp.slice(sp.indexOf("T") + 1, sp.indexOf("T") + 9)
    : "";
  if (!spTime) return null;

  const startNs = extractNsFromEmit(spTime, dayMatch[1], timeZone);
  if (startNs === null) return null;

  const sec = Number(passNs - startNs) / 1e9;
  if (!Number.isFinite(sec) || sec < -15 || sec > 6 * 3600) {
    return null;
  }
  return sec;
};

const parseKmFromText = (raw?: string): number | null => {
  if (!raw) return null;
  const m = raw.match(/(\d+(?:[.,]\d+)?)\s*km\b/i);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
};

const inferGroupTotalKm = (group: Group): number | null => {
  const timers = group.timers ?? [];
  const finishSpec = timers.find((t) => t.role === "finish");
  const finishKm = typeof finishSpec?.km === "number" && finishSpec.km > 0
    ? finishSpec.km
    : 0;

  let maxKm = finishKm;
  for (const spec of timers) {
    const k = typeof spec.km === "number" && spec.km > 0
      ? spec.km
      : (parseKmFromText(spec.name) ?? 0);
    if (k > maxKm) maxKm = k;
  }
  if (maxKm > 0) return maxKm;

  return parseKmFromText(group.name);
};

const specKm = (spec: GroupTimerSpec): number | null => {
  if (typeof spec.km === "number" && spec.km > 0) return spec.km;
  return parseKmFromText(spec.name);
};

interface PassCluster {
  stations: StationObservation[];
  medianElapsedSec: number | null;
}

/**
 * Groups pass stations whose median elapsed times are within `clusterWindowSec`
 * (e.g. primary + backup Emit loops placed at the same physical split point).
 */
const clusterPassStations = (
  passStations: readonly StationObservation[],
  clusterWindowSec = 8,
): PassCluster[] => {
  const sorted = [...passStations].sort((a, b) => {
    const ae = a.medianElapsedSec ?? Number.POSITIVE_INFINITY;
    const be = b.medianElapsedSec ?? Number.POSITIVE_INFINITY;
    return ae - be || a.serial - b.serial;
  });

  const clusters: PassCluster[] = [];
  for (const st of sorted) {
    const last = clusters.at(-1);
    if (
      last &&
      last.medianElapsedSec !== null &&
      st.medianElapsedSec !== null &&
      Math.abs(st.medianElapsedSec - last.medianElapsedSec) <= clusterWindowSec
    ) {
      last.stations.push(st);
      const allMed = last.stations
        .map((x) => x.medianElapsedSec)
        .filter((x): x is number => x !== null);
      last.medianElapsedSec = medianNumber(allMed);
    } else {
      clusters.push({
        stations: [st],
        medianElapsedSec: st.medianElapsedSec,
      });
    }
  }
  return clusters;
};

/**
 * Monotonically assigns ordered pass clusters to candidate pass specs.
 * Uses estimated km (scaled from finish elapsed time or fallback 20 km/h) when
 * specs carry distances, and preserves strict course order.
 */
const assignClustersToPassSpecs = (
  clusters: readonly PassCluster[],
  passSpecs: readonly GroupTimerSpec[],
  finishMedianSec: number | null,
  totalKm: number | null,
): Map<number, { cluster: PassCluster; estimatedKm: number | null }> => {
  const result = new Map<
    number,
    { cluster: PassCluster; estimatedKm: number | null }
  >();
  if (clusters.length === 0 || passSpecs.length === 0) return result;

  const specKms = passSpecs.map(specKm);
  const allHaveKm = specKms.every((k) => k !== null);
  const estKms = clusters.map((c): number | null => {
    if (c.medianElapsedSec === null || c.medianElapsedSec <= 0) return null;
    if (finishMedianSec !== null && finishMedianSec > 0 && totalKm !== null) {
      return Number(((c.medianElapsedSec / finishMedianSec) * totalKm).toFixed(2));
    }
    // Cross-country ski fallback ~20 km/h (180 s/km) before first finisher arrives
    return Number((c.medianElapsedSec / 180).toFixed(2));
  });

  // Fast path: exact count match or no km metadata -> monotonic 1:1
  if (!allHaveKm || clusters.length >= passSpecs.length) {
    const count = Math.min(clusters.length, passSpecs.length);
    for (let i = 0; i < count; i++) {
      result.set(i, { cluster: clusters[i], estimatedKm: estKms[i] });
    }
    return result;
  }

  // Dynamic programming for minimum total |estKm - specKm| with strict monotonic ordering
  // (k clusters mapped onto m >= k specs)
  const k = clusters.length;
  const m = passSpecs.length;
  const INF = 1e12;
  const dp: number[][] = Array.from({ length: k + 1 }, () =>
    Array(m + 1).fill(INF)
  );
  const choice: number[][] = Array.from({ length: k + 1 }, () =>
    Array(m + 1).fill(-1)
  );
  for (let j = 0; j <= m; j++) dp[0][j] = 0;

  for (let i = 1; i <= k; i++) {
    const est = estKms[i - 1];
    for (let j = i; j <= m - (k - i); j++) {
      const sk = specKms[j - 1]!;
      const cost = est !== null ? Math.abs(est - sk) : 0;
      let bestPrev = INF;
      let bestPrevJ = -1;
      for (let pj = i - 1; pj < j; pj++) {
        if (dp[i - 1][pj] < bestPrev) {
          bestPrev = dp[i - 1][pj];
          bestPrevJ = pj;
        }
      }
      if (bestPrev + cost < dp[i][j]) {
        dp[i][j] = bestPrev + cost;
        choice[i][j] = bestPrevJ;
      }
    }
  }

  let bestEndJ = k;
  for (let j = k; j <= m; j++) {
    if (dp[k][j] < dp[k][bestEndJ]) bestEndJ = j;
  }

  const assignedSpecIndices = new Array<number>(k);
  let curJ = bestEndJ;
  for (let i = k; i >= 1; i--) {
    assignedSpecIndices[i - 1] = curJ - 1;
    curJ = choice[i][curJ];
  }

  for (let i = 0; i < k; i++) {
    const specIdx = assignedSpecIndices[i];
    if (specIdx >= 0 && specIdx < m) {
      result.set(specIdx, { cluster: clusters[i], estimatedKm: estKms[i] });
    }
  }
  return result;
};

const isNsfTimer = (t: Timer): boolean =>
  t.type === "nsftiming" || (t.via ?? "").includes("nsftiming");

/**
 * Purely maps discovered Emit stations into `race.timers` (always setting
 * `type: "emit"` and `via: emitBaseV1`) and guesses/updates `race.groups` split
 * mappings using post codes and median elapsed times from `startplanned`.
 */
export const guessAndApplyStationsToRace = (
  race: Race,
  observations: readonly StationObservation[],
): ApplyStationsResult => {
  if (observations.length === 0) {
    return { race, changed: false, attachedSerials: [], mappings: [] };
  }

  const normalized: StationObservation[] = observations.map((o) => ({
    ...o,
    role: o.role ?? inferStationRole(o.code, o.medianElapsedSec),
  }));

  const startStations = normalized.filter((s) => s.role === "start");
  const passStations = normalized.filter((s) => s.role === "pass");
  const finishStations = normalized.filter((s) => s.role === "finish");

  const passClusters = clusterPassStations(passStations);
  const finishElapsedVals = finishStations
    .map((s) => s.medianElapsedSec)
    .filter((x): x is number => x !== null && x > 0);
  const finishMedianSec = medianNumber(finishElapsedVals);

  // Track the best human-readable name & km per discovered serial
  const mappingBySerial = new Map<number, StationSplitMapping>();
  const replacedPlaceholderIds = new Set<string>();

  const existingGroups = race.groups ?? [];
  const hasAnyGroupTimers = existingGroups.some(
    (g) => (g.timers?.length ?? 0) > 0,
  );

  let nextGroups: Group[] | undefined = existingGroups.length > 0
    ? existingGroups.map((g) => ({
      ...g,
      timers: g.timers ? g.timers.map((gt) => ({ ...gt, ids: [...gt.ids] })) : undefined,
    }))
    : undefined;

  if (hasAnyGroupTimers && nextGroups) {
    for (const group of nextGroups) {
      const gTimers = group.timers ?? [];
      if (gTimers.length === 0) continue;

      const totalKm = inferGroupTotalKm(group);

      // 1. Wire all finish stations into the group's finish spec(s)
      if (finishStations.length > 0) {
        const finishSpec = gTimers.find((gt) => gt.role === "finish");
        if (finishSpec) {
          for (const prevId of finishSpec.ids) {
            const matchedPrev = (race.timers ?? []).find((t) => t.id === prevId);
            if (matchedPrev && isNsfTimer(matchedPrev)) {
              replacedPlaceholderIds.add(prevId);
            }
          }
          const emitFinishIds = finishStations.map((s) => String(s.serial));
          const preservedNonNsf = finishSpec.ids.filter(
            (id) => !replacedPlaceholderIds.has(id) && !emitFinishIds.includes(id),
          );
          finishSpec.ids = [...new Set([...emitFinishIds, ...preservedNonNsf])];

          for (const st of finishStations) {
            if (!mappingBySerial.has(st.serial)) {
              mappingBySerial.set(st.serial, {
                serial: st.serial,
                code: st.code ?? 248,
                role: "finish",
                name: finishSpec.name || "Mål",
                ...(finishSpec.km !== undefined ? { km: finishSpec.km } : {}),
                medianElapsedSec: st.medianElapsedSec,
                estimatedKm: totalKm,
                via: emitBaseV1,
              });
            }
          }
        }
      }

      // 2. Monotonically assign pass clusters onto pass specs
      const passSpecs = gTimers.filter((gt) => gt.role !== "finish" && gt.role !== "start");
      const assigned = assignClustersToPassSpecs(
        passClusters,
        passSpecs,
        finishMedianSec,
        totalKm,
      );

      for (const [specIdx, { cluster, estimatedKm }] of assigned.entries()) {
        const spec = passSpecs[specIdx];
        for (const prevId of spec.ids) {
          const matchedPrev = (race.timers ?? []).find((t) => t.id === prevId);
          if (matchedPrev && isNsfTimer(matchedPrev)) {
            replacedPlaceholderIds.add(prevId);
          }
        }
        const emitPassIds = cluster.stations.map((s) => String(s.serial));
        const preservedNonNsf = spec.ids.filter(
          (id) => !replacedPlaceholderIds.has(id) && !emitPassIds.includes(id),
        );
        spec.ids = [...new Set([...emitPassIds, ...preservedNonNsf])];

        for (const st of cluster.stations) {
          const prev = mappingBySerial.get(st.serial);
          if (!prev) {
            mappingBySerial.set(st.serial, {
              serial: st.serial,
              code: st.code ?? 0,
              role: "pass",
              name: spec.name,
              ...(spec.km !== undefined ? { km: spec.km } : {}),
              medianElapsedSec: st.medianElapsedSec,
              estimatedKm,
              via: emitBaseV1,
            });
          } else if (
            prev.role === "pass" &&
            !prev.name.split(" / ").includes(spec.name)
          ) {
            prev.name = `${prev.name} / ${spec.name}`;
          }
        }
      }
    }
  } else {
    // No existing group split definitions -> synthesize course splits in elapsed order
    const synthesized: GroupTimerSpec[] = [];
    passClusters.forEach((cluster, idx) => {
      const ids = cluster.stations.map((s) => String(s.serial));
      const label = passClusters.length === 1
        ? `Split 1`
        : `Split ${idx + 1}`;
      synthesized.push({
        id: ids[0],
        name: label,
        role: "pass",
        ids,
      });
      for (const st of cluster.stations) {
        mappingBySerial.set(st.serial, {
          serial: st.serial,
          code: st.code ?? 0,
          role: "pass",
          name: label,
          medianElapsedSec: st.medianElapsedSec,
          estimatedKm: null,
          via: emitBaseV1,
        });
      }
    });

    if (finishStations.length > 0) {
      const ids = finishStations.map((s) => String(s.serial));
      synthesized.push({
        id: ids[0],
        name: "Mål",
        role: "finish",
        ids,
      });
      for (const st of finishStations) {
        mappingBySerial.set(st.serial, {
          serial: st.serial,
          code: st.code ?? 248,
          role: "finish",
          name: "Mål",
          medianElapsedSec: st.medianElapsedSec,
          estimatedKm: null,
          via: emitBaseV1,
        });
      }
    }

    if (synthesized.length > 0 && nextGroups && nextGroups.length > 0) {
      for (const g of nextGroups) {
        if (!g.timers || g.timers.length === 0) {
          g.timers = synthesized.map((s) => ({ ...s, ids: [...s.ids] }));
        }
      }
    }
  }

  // Ensure every discovered station (including start stations & overflow pass stations) has a mapping
  for (const st of startStations) {
    if (!mappingBySerial.has(st.serial)) {
      mappingBySerial.set(st.serial, {
        serial: st.serial,
        code: st.code ?? 0,
        role: "start",
        name: "Start",
        medianElapsedSec: st.medianElapsedSec,
        estimatedKm: 0,
        via: emitBaseV1,
      });
    }
  }
  for (const st of normalized) {
    if (!mappingBySerial.has(st.serial)) {
      const role = st.role ?? "pass";
      const code = st.code ?? 0;
      mappingBySerial.set(st.serial, {
        serial: st.serial,
        code,
        role,
        name: role === "finish" ? "Mål" : role === "start" ? "Start" : `Emit ${st.serial} (C${code})`,
        medianElapsedSec: st.medianElapsedSec,
        estimatedKm: null,
        via: emitBaseV1,
      });
    }
  }

  // Rebuild race.timers:
  // - Drop NSF placeholder timers that were upgraded/replaced by discovered Emit stations
  // - Update existing Emit timers (always ensuring `via: emitBaseV1`)
  // - Append newly discovered Emit stations with `type: "emit"` and `via: emitBaseV1`
  const prevEmitSerials = new Set<number>();
  const nextTimers: Timer[] = [];

  for (const t of race.timers ?? []) {
    if (replacedPlaceholderIds.has(t.id)) {
      continue;
    }
    const existingSerial = "serial" in t && typeof (t as EmitStation).serial === "number"
      ? (t as EmitStation).serial
      : (t.type === "emit" && /^\d+$/.test(t.id) ? Number(t.id) : null);

    if (existingSerial !== null) {
      prevEmitSerials.add(existingSerial);
      const mapped = mappingBySerial.get(existingSerial);
      if (mapped) {
        nextTimers.push({
          ...t,
          id: String(existingSerial),
          type: "emit",
          name: mapped.name,
          serial: existingSerial,
          code: mapped.code || (t as Partial<EmitStation>).code || 0,
          role: mapped.role,
          via: emitBaseV1,
          ...(mapped.role === "finish" ? { required: true } : {}),
        } as EmitStation);
      } else {
        nextTimers.push({
          ...t,
          via: emitBaseV1,
        });
      }
    } else {
      nextTimers.push(t);
    }
  }

  const attachedSerials: number[] = [];
  const seenOutputSerials = new Set<number>();
  for (const st of normalized) {
    if (prevEmitSerials.has(st.serial) || seenOutputSerials.has(st.serial)) {
      continue;
    }
    seenOutputSerials.add(st.serial);
    const mapped = mappingBySerial.get(st.serial)!;
    const timer: EmitStation = {
      id: String(st.serial),
      type: "emit",
      name: mapped.name,
      serial: st.serial,
      code: mapped.code,
      role: mapped.role,
      via: emitBaseV1,
      ...(mapped.role === "finish" ? { required: true } : {}),
    };
    nextTimers.push(timer);
    prevEmitSerials.add(st.serial);
    attachedSerials.push(st.serial);
  }

  const nextRace: Race = {
    ...race,
    timers: nextTimers,
    ...(nextGroups !== undefined ? { groups: nextGroups } : {}),
  };

  const changed =
    JSON.stringify(race.timers ?? []) !== JSON.stringify(nextRace.timers ?? []) ||
    JSON.stringify(race.groups ?? []) !== JSON.stringify(nextRace.groups ?? []);

  const mappings = [...mappingBySerial.values()];

  return {
    race: nextRace,
    changed,
    attachedSerials,
    mappings,
  };
};
