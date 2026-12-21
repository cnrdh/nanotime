import type { Starter } from "../../server/types.ts";
import {
  type ParsedDeviceLog,
  type RacePassInput,
  type RaceTimesInput,
  type WatchRaceAlignment,
} from "./device_log.ts";

export type SegmentTerrainKind = "climb" | "descent" | "rolling";

export interface WatchComparisonCandidate {
  id: string;
  bib: number | null;
  name: string;
  club: string;
  cat: string;
  group: string;
  isSameClass: boolean;
  classRank: number | null;
  courseRank: number | null;
  usedSec: number | null;
  totalDeltaSec: number | null;
  isClassWinner: boolean;
}

export interface WatchComparisonCandidateSet {
  targetClassRank: number | null;
  classTotal: number;
  defaultRivalId: string | null;
  classWinner: WatchComparisonCandidate | null;
  justAhead: WatchComparisonCandidate | null;
  justBehind: WatchComparisonCandidate | null;
  candidates: WatchComparisonCandidate[];
}

export interface RivalSplitCheckpoint {
  label: string;
  km: number | null;
  watchSec: number;
  targetElapsedSec: number;
  rivalElapsedSec: number;
  cumDeltaSec: number;
}

export interface RivalSegmentDelta {
  index: number;
  fromLabel: string;
  toLabel: string;
  fromKm: number | null;
  toKm: number | null;
  legKm: number | null;
  startWatchSec: number;
  endWatchSec: number;
  targetElapsedSec: number;
  rivalElapsedSec: number;
  targetLegSec: number;
  rivalLegSec: number;
  /** targetLegSec - rivalLegSec: negative = target gained time, positive = target lost time */
  deltaSec: number;
  deltaSecPerKm: number | null;
  deltaPct: number | null;
  cumDeltaSec: number;
  legRank: number | null;
  legTotal: number;
  ascentM: number;
  descentM: number;
  netElevM: number | null;
  avgGradePct: number | null;
  terrain: SegmentTerrainKind;
  avgSpeedKmh: number | null;
  avgCadenceSpm: number | null;
  avgHrBpm: number | null;
}

export interface TerrainDeltaBucket {
  deltaSec: number;
  legKm: number;
  count: number;
}

export interface WatchRivalComparison {
  rival: WatchComparisonCandidate;
  startWatchSec: number;
  checkpoints: RivalSplitCheckpoint[];
  segments: RivalSegmentDelta[];
  totalDeltaSec: number | null;
  gainedSec: number;
  lostSec: number;
  bestSegment: RivalSegmentDelta | null;
  worstSegment: RivalSegmentDelta | null;
  terrainSummary: Record<SegmentTerrainKind, TerrainDeltaBucket>;
}

export interface SampledRivalState {
  cumDeltaSec: number | null;
  activeSegment: RivalSegmentDelta | null;
  ghostWatchSec: number | null;
  ghostStatus: "before-start" | "racing" | "finished" | "unavailable";
}

const EXCLUDED_STATUSES = new Set(["DNS", "DNF", "DSQ", "LPD"]);

export const parseIsoDurationSec = (
  iso: string | null | undefined,
): number | null => {
  if (!iso || typeof iso !== "string") return null;
  const trimmed = iso.trim();
  const m = trimmed.match(
    /^(-)?PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/,
  );
  if (!m) return null;
  const hours = m[2] ? Number(m[2]) : 0;
  const mins = m[3] ? Number(m[3]) : 0;
  const secs = m[4] ? Number(m[4]) : 0;
  if (!Number.isFinite(hours) || !Number.isFinite(mins) || !Number.isFinite(secs)) {
    return null;
  }
  const total = hours * 3600 + mins * 60 + secs;
  return m[1] ? -total : total;
};

export const formatSignedDeltaSec = (
  sec: number | null | undefined,
  decimals = 1,
): string => {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "—";
  const rounded = Number(sec.toFixed(decimals));
  const abs = Math.abs(rounded);
  const sign = rounded < 0 ? "-" : "+";
  if (abs >= 60) {
    const mins = Math.floor(abs / 60);
    const rem = abs - mins * 60;
    const whole = Math.floor(rem);
    const frac = decimals > 0 ? rem.toFixed(decimals).slice(String(whole).length) : "";
    return `${sign}${mins}:${String(whole).padStart(2, "0")}${frac}`;
  }
  return `${sign}${abs.toFixed(decimals)} s`;
};

const isExcludedAthlete = (
  athlete: Starter,
  times: RaceTimesInput | undefined,
): boolean => {
  if (athlete.status && EXCLUDED_STATUSES.has(athlete.status)) return true;
  if (times?.status && EXCLUDED_STATUSES.has(times.status)) return true;
  return false;
};

const countValidPasses = (times: RaceTimesInput | undefined): number => {
  if (!times?.passes?.length) return 0;
  let count = 0;
  for (const p of times.passes) {
    if (parseIsoDurationSec(p.elapsed) !== null) count++;
  }
  return count;
};

const compareRankedEntries = (
  a: { usedSec: number | null; passCount: number; bib: number | null; id: string },
  b: { usedSec: number | null; passCount: number; bib: number | null; id: string },
): number => {
  if (a.usedSec !== null && b.usedSec !== null) {
    if (a.usedSec !== b.usedSec) return a.usedSec - b.usedSec;
  } else if (a.usedSec !== null) {
    return -1;
  } else if (b.usedSec !== null) {
    return 1;
  }
  if (a.passCount !== b.passCount) return b.passCount - a.passCount;
  const ba = a.bib ?? 999_999;
  const bb = b.bib ?? 999_999;
  if (ba !== bb) return ba - bb;
  return a.id.localeCompare(b.id);
};

export const buildWatchComparisonCandidates = (
  athletes: readonly Starter[],
  resultsById: ReadonlyMap<string, RaceTimesInput>,
  targetAthlete: Starter,
  opts?: { hideUnpairedIdeal?: boolean },
): WatchComparisonCandidateSet => {
  if (opts?.hideUnpairedIdeal) {
    return {
      targetClassRank: null,
      classTotal: 0,
      defaultRivalId: null,
      classWinner: null,
      justAhead: null,
      justBehind: null,
      candidates: [],
    };
  }

  const targetGroup = (targetAthlete.group ?? "").trim();
  const targetCat = (targetAthlete.cat ?? "").trim();
  const targetTimes = resultsById.get(targetAthlete.id);
  const targetUsedSec = parseIsoDurationSec(targetTimes?.used);

  interface Entry {
    athlete: Starter;
    usedSec: number | null;
    passCount: number;
    isSameClass: boolean;
    bib: number | null;
    id: string;
  }

  const sameCourse: Entry[] = [];
  for (const ath of athletes) {
    if (targetGroup && (ath.group ?? "").trim() !== targetGroup) continue;
    const times = resultsById.get(ath.id);
    if (isExcludedAthlete(ath, times)) continue;
    const usedSec = parseIsoDurationSec(times?.used);
    const passCount = countValidPasses(times);
    if (usedSec === null && passCount === 0 && ath.id !== targetAthlete.id) {
      continue;
    }
    sameCourse.push({
      athlete: ath,
      usedSec,
      passCount,
      isSameClass: Boolean(targetCat) && (ath.cat ?? "").trim() === targetCat,
      bib: typeof ath.bib === "number" ? ath.bib : null,
      id: ath.id,
    });
  }

  const courseSorted = [...sameCourse].sort(compareRankedEntries);
  const courseRankById = new Map<string, number>();
  courseSorted.forEach((entry, idx) => {
    if (entry.usedSec !== null) courseRankById.set(entry.id, idx + 1);
  });

  const classEntries = sameCourse
    .filter((e) => e.isSameClass)
    .sort(compareRankedEntries);
  const classRankById = new Map<string, number>();
  let classFinisherCount = 0;
  for (const entry of classEntries) {
    if (entry.usedSec !== null) {
      classFinisherCount++;
      classRankById.set(entry.id, classFinisherCount);
    }
  }

  const targetClassRank = classRankById.get(targetAthlete.id) ?? null;

  const toCandidate = (entry: Entry): WatchComparisonCandidate => {
    const classRank = classRankById.get(entry.id) ?? null;
    const courseRank = courseRankById.get(entry.id) ?? null;
    const fullName = `${entry.athlete.gn ?? ""} ${entry.athlete.fn ?? ""}`.trim();
    const totalDeltaSec =
      targetUsedSec !== null && entry.usedSec !== null
        ? targetUsedSec - entry.usedSec
        : null;
    return {
      id: entry.id,
      bib: entry.bib,
      name: fullName || entry.id,
      club: (entry.athlete.club ?? "").trim(),
      cat: (entry.athlete.cat ?? "").trim(),
      group: (entry.athlete.group ?? "").trim(),
      isSameClass: entry.isSameClass,
      classRank,
      courseRank,
      usedSec: entry.usedSec,
      totalDeltaSec,
      isClassWinner: entry.isSameClass && classRank === 1,
    };
  };

  const candidates = sameCourse
    .filter((e) => e.id !== targetAthlete.id)
    .sort((a, b) => {
      if (a.isSameClass !== b.isSameClass) return a.isSameClass ? -1 : 1;
      return compareRankedEntries(a, b);
    })
    .map(toCandidate);

  const classWinner =
    candidates.find((c) => c.isClassWinner) ??
    candidates.find((c) => c.isSameClass && c.classRank === 2) ??
    candidates[0] ??
    null;

  const justAhead =
    targetClassRank !== null && targetClassRank > 1
      ? candidates.find(
          (c) => c.isSameClass && c.classRank === targetClassRank - 1,
        ) ?? null
      : null;

  const justBehind =
    targetClassRank !== null
      ? candidates.find(
          (c) => c.isSameClass && c.classRank === targetClassRank + 1,
        ) ?? null
      : null;

  return {
    targetClassRank,
    classTotal: classFinisherCount,
    defaultRivalId: classWinner?.id ?? null,
    classWinner,
    justAhead,
    justBehind,
    candidates,
  };
};

interface IndexedPass {
  key: string;
  name: string;
  km: number | null;
  elapsedSec: number;
  passIndex: number;
}

const indexPasses = (passes: readonly RacePassInput[] | undefined): IndexedPass[] => {
  if (!passes?.length) return [];
  const nameCounts = new Map<string, number>();
  const out: IndexedPass[] = [];
  for (let i = 0; i < passes.length; i++) {
    const p = passes[i];
    const normName = (p.name ?? "").trim();
    const occ = (nameCounts.get(normName) ?? 0) + 1;
    nameCounts.set(normName, occ);
    const elapsedSec = parseIsoDurationSec(p.elapsed);
    if (elapsedSec === null || elapsedSec <= 0) continue;
    out.push({
      key: `${normName}#${occ}`,
      name: normName || `#${i + 1}`,
      km: typeof p.km === "number" && Number.isFinite(p.km) ? p.km : null,
      elapsedSec,
      passIndex: i,
    });
  }
  return out;
};

const summarizeSegmentTelemetry = (
  parsed: ParsedDeviceLog,
  startWatchSec: number,
  endWatchSec: number,
  fallbackKm: number | null,
): {
  ascentM: number;
  descentM: number;
  netElevM: number | null;
  avgGradePct: number | null;
  terrain: SegmentTerrainKind;
  avgSpeedKmh: number | null;
  avgCadenceSpm: number | null;
  avgHrBpm: number | null;
  watchDistKm: number | null;
} => {
  const motion = parsed.samples.motion;
  let ascentM = 0;
  let descentM = 0;
  let firstAlt: number | null = null;
  let lastAlt: number | null = null;
  let prevAlt: number | null = null;
  let firstDistKm: number | null = null;
  let lastDistKm: number | null = null;
  let speedSum = 0;
  let speedN = 0;
  let cadSum = 0;
  let cadN = 0;
  let hrSum = 0;
  let hrN = 0;

  for (const s of motion) {
    if (s.tSec < startWatchSec) continue;
    if (s.tSec > endWatchSec) break;
    if (s.altitudeM !== null && Number.isFinite(s.altitudeM)) {
      if (firstAlt === null) firstAlt = s.altitudeM;
      lastAlt = s.altitudeM;
      if (prevAlt !== null) {
        const diff = s.altitudeM - prevAlt;
        // Filter tiny 0.25m barometric noise so climb/descent totals stay clean
        if (Math.abs(diff) >= 0.25) {
          if (diff > 0) ascentM += diff;
          else descentM += -diff;
          prevAlt = s.altitudeM;
        }
      } else {
        prevAlt = s.altitudeM;
      }
    }
    if (s.distanceKm !== null && Number.isFinite(s.distanceKm)) {
      if (firstDistKm === null) firstDistKm = s.distanceKm;
      lastDistKm = s.distanceKm;
    }
    if (s.speedKmh !== null && Number.isFinite(s.speedKmh)) {
      speedSum += s.speedKmh;
      speedN++;
    }
    if (s.cadenceSpm !== null && Number.isFinite(s.cadenceSpm) && s.cadenceSpm > 0) {
      cadSum += s.cadenceSpm;
      cadN++;
    }
    if (s.hrBpm !== null && Number.isFinite(s.hrBpm) && s.hrBpm > 0) {
      hrSum += s.hrBpm;
      hrN++;
    }
  }

  const netElevM =
    firstAlt !== null && lastAlt !== null ? lastAlt - firstAlt : null;
  const watchDistKm =
    firstDistKm !== null && lastDistKm !== null && lastDistKm > firstDistKm
      ? lastDistKm - firstDistKm
      : null;
  const distM = (fallbackKm ?? watchDistKm ?? 0) * 1000;
  const avgGradePct =
    netElevM !== null && distM >= 50 ? (netElevM / distM) * 100 : null;

  let terrain: SegmentTerrainKind = "rolling";
  if (
    (avgGradePct !== null && avgGradePct >= 1.8) ||
    (ascentM >= 12 && ascentM > descentM * 1.45)
  ) {
    terrain = "climb";
  } else if (
    (avgGradePct !== null && avgGradePct <= -1.8) ||
    (descentM >= 12 && descentM > ascentM * 1.45)
  ) {
    terrain = "descent";
  }

  return {
    ascentM,
    descentM,
    netElevM,
    avgGradePct,
    terrain,
    avgSpeedKmh: speedN > 0 ? speedSum / speedN : null,
    avgCadenceSpm: cadN > 0 ? cadSum / cadN : null,
    avgHrBpm: hrN > 0 ? hrSum / hrN : null,
    watchDistKm,
  };
};

export const computeWatchRivalComparison = (params: {
  parsed: ParsedDeviceLog;
  alignment: WatchRaceAlignment | null;
  targetTimes: RaceTimesInput | null | undefined;
  rival: WatchComparisonCandidate;
  rivalTimes: RaceTimesInput | null | undefined;
  classPeerTimes?: readonly RaceTimesInput[];
}): WatchRivalComparison | null => {
  const { parsed, alignment, targetTimes, rival, rivalTimes, classPeerTimes } =
    params;
  if (!targetTimes || !rivalTimes || alignment?.hidden) return null;

  const targetPasses = indexPasses(targetTimes.passes);
  const rivalPasses = indexPasses(rivalTimes.passes);
  if (targetPasses.length === 0 || rivalPasses.length === 0) return null;

  const rivalByKey = new Map<string, IndexedPass>();
  for (const rp of rivalPasses) {
    rivalByKey.set(rp.key, rp);
  }

  // Resolve official race start on the watch timeline
  const startWatchSec =
    alignment?.startMarker?.tSec ??
    (alignment?.offsetFromOfficialStartSec !== null &&
    alignment?.offsetFromOfficialStartSec !== undefined
      ? Math.max(0, Math.min(parsed.durationSec, -alignment.offsetFromOfficialStartSec))
      : 0);

  // Map aligned pass markers by pass occurrence key for exact watchSec
  const markerWatchSecByKey = new Map<string, number>();
  if (alignment) {
    const markerCounts = new Map<string, number>();
    for (const m of alignment.passMarkers) {
      const norm = m.label.trim();
      const occ = (markerCounts.get(norm) ?? 0) + 1;
      markerCounts.set(norm, occ);
      markerWatchSecByKey.set(`${norm}#${occ}`, m.tSec);
    }
  }

  const matchedCheckpoints: {
    key: string;
    label: string;
    km: number | null;
    watchSec: number;
    targetElapsedSec: number;
    rivalElapsedSec: number;
    cumDeltaSec: number;
  }[] = [
    {
      key: "__start__",
      label: "Start",
      km: 0,
      watchSec: startWatchSec,
      targetElapsedSec: 0,
      rivalElapsedSec: 0,
      cumDeltaSec: 0,
    },
  ];

  for (const tp of targetPasses) {
    const rp = rivalByKey.get(tp.key);
    if (!rp) continue;
    const prev = matchedCheckpoints[matchedCheckpoints.length - 1];
    if (
      tp.elapsedSec <= prev.targetElapsedSec ||
      rp.elapsedSec <= prev.rivalElapsedSec
    ) {
      continue;
    }
    const rawWatchSec =
      markerWatchSecByKey.get(tp.key) ?? startWatchSec + tp.elapsedSec;
    const watchSec = Math.max(
      prev.watchSec,
      Math.min(parsed.durationSec, rawWatchSec),
    );
    matchedCheckpoints.push({
      key: tp.key,
      label: tp.name,
      km: tp.km ?? rp.km,
      watchSec,
      targetElapsedSec: tp.elapsedSec,
      rivalElapsedSec: rp.elapsedSec,
      cumDeltaSec: tp.elapsedSec - rp.elapsedSec,
    });
  }

  if (matchedCheckpoints.length < 2) return null;

  // Pre-index class peers' passes so we can compute exact leg rank per segment
  const peerPassMaps: Map<string, number>[] = [];
  for (const peer of classPeerTimes ?? []) {
    const indexed = indexPasses(peer.passes);
    if (indexed.length === 0) continue;
    const map = new Map<string, number>();
    map.set("__start__", 0);
    for (const p of indexed) {
      map.set(p.key, p.elapsedSec);
    }
    peerPassMaps.push(map);
  }

  const segments: RivalSegmentDelta[] = [];
  const terrainSummary: Record<SegmentTerrainKind, TerrainDeltaBucket> = {
    climb: { deltaSec: 0, legKm: 0, count: 0 },
    rolling: { deltaSec: 0, legKm: 0, count: 0 },
    descent: { deltaSec: 0, legKm: 0, count: 0 },
  };
  let gainedSec = 0;
  let lostSec = 0;

  for (let i = 1; i < matchedCheckpoints.length; i++) {
    const from = matchedCheckpoints[i - 1];
    const to = matchedCheckpoints[i];
    const targetLegSec = to.targetElapsedSec - from.targetElapsedSec;
    const rivalLegSec = to.rivalElapsedSec - from.rivalElapsedSec;
    if (targetLegSec <= 0 || rivalLegSec <= 0) continue;

    const deltaSec = targetLegSec - rivalLegSec;
    const officialLegKm =
      from.km !== null && to.km !== null && to.km > from.km
        ? Number((to.km - from.km).toFixed(3))
        : null;

    const tel = summarizeSegmentTelemetry(
      parsed,
      from.watchSec,
      to.watchSec,
      officialLegKm,
    );
    const legKm = officialLegKm ?? (tel.watchDistKm !== null ? Number(tel.watchDistKm.toFixed(3)) : null);
    const deltaSecPerKm =
      legKm !== null && legKm >= 0.05 ? deltaSec / legKm : null;
    const deltaPct = rivalLegSec > 0 ? (deltaSec / rivalLegSec) * 100 : null;

    // Class leg rank
    let legRank: number | null = null;
    let legTotal = 0;
    if (peerPassMaps.length > 0) {
      let fasterCount = 0;
      for (const pmap of peerPassMaps) {
        const pf = pmap.get(from.key);
        const pt = pmap.get(to.key);
        if (pf === undefined || pt === undefined) continue;
        const peerLeg = pt - pf;
        if (peerLeg <= 0) continue;
        legTotal++;
        if (peerLeg < targetLegSec - 1e-6) fasterCount++;
      }
      if (legTotal > 0) {
        legRank = fasterCount + 1;
      }
    }

    if (deltaSec < 0) gainedSec += -deltaSec;
    else if (deltaSec > 0) lostSec += deltaSec;

    const bucket = terrainSummary[tel.terrain];
    bucket.deltaSec += deltaSec;
    bucket.legKm += legKm ?? 0;
    bucket.count += 1;

    segments.push({
      index: segments.length,
      fromLabel: from.label,
      toLabel: to.label,
      fromKm: from.km,
      toKm: to.km,
      legKm,
      startWatchSec: from.watchSec,
      endWatchSec: to.watchSec,
      targetElapsedSec: to.targetElapsedSec,
      rivalElapsedSec: to.rivalElapsedSec,
      targetLegSec,
      rivalLegSec,
      deltaSec,
      deltaSecPerKm,
      deltaPct,
      cumDeltaSec: to.cumDeltaSec,
      legRank,
      legTotal,
      ascentM: tel.ascentM,
      descentM: tel.descentM,
      netElevM: tel.netElevM,
      avgGradePct: tel.avgGradePct,
      terrain: tel.terrain,
      avgSpeedKmh: tel.avgSpeedKmh,
      avgCadenceSpm: tel.avgCadenceSpm,
      avgHrBpm: tel.avgHrBpm,
    });
  }

  if (segments.length === 0) return null;

  const scoreForBestWorst = (s: RivalSegmentDelta): number =>
    s.deltaSecPerKm ?? s.deltaSec;

  let bestSegment = segments[0];
  let worstSegment = segments[0];
  for (const seg of segments) {
    if (scoreForBestWorst(seg) < scoreForBestWorst(bestSegment)) {
      bestSegment = seg;
    }
    if (scoreForBestWorst(seg) > scoreForBestWorst(worstSegment)) {
      worstSegment = seg;
    }
  }

  const lastCheckpoint = matchedCheckpoints[matchedCheckpoints.length - 1];
  const totalDeltaSec = rival.totalDeltaSec ?? lastCheckpoint.cumDeltaSec;

  return {
    rival,
    startWatchSec,
    checkpoints: matchedCheckpoints.map(({ key: _k, ...cp }) => cp),
    segments,
    totalDeltaSec,
    gainedSec,
    lostSec,
    bestSegment,
    worstSegment,
    terrainSummary,
  };
};

export const sampleRivalAtTime = (
  comparison: WatchRivalComparison | null,
  tSec: number,
): SampledRivalState => {
  if (!comparison || comparison.checkpoints.length < 2) {
    return {
      cumDeltaSec: null,
      activeSegment: null,
      ghostWatchSec: null,
      ghostStatus: "unavailable",
    };
  }

  const cps = comparison.checkpoints;
  const first = cps[0];
  const last = cps[cps.length - 1];

  // 1. Active segment & interpolated cumulative delta at target's watch time `tSec`
  let activeSegment: RivalSegmentDelta | null = null;
  let cumDeltaSec: number | null = null;

  if (tSec <= first.watchSec) {
    cumDeltaSec = 0;
  } else if (tSec >= last.watchSec) {
    cumDeltaSec = last.cumDeltaSec;
    activeSegment = comparison.segments[comparison.segments.length - 1] ?? null;
  } else {
    for (let i = 0; i < comparison.segments.length; i++) {
      const seg = comparison.segments[i];
      if (tSec >= seg.startWatchSec && tSec <= seg.endWatchSec) {
        activeSegment = seg;
        const prevCum = cps[i].cumDeltaSec;
        const span = Math.max(1e-6, seg.endWatchSec - seg.startWatchSec);
        const frac = Math.max(0, Math.min(1, (tSec - seg.startWatchSec) / span));
        cumDeltaSec = prevCum + frac * (seg.cumDeltaSec - prevCum);
        break;
      }
    }
  }

  // 2. Rival virtual ghost position along the target's GPS track at the same race elapsed time
  const raceElapsedSec = tSec - comparison.startWatchSec;
  let ghostWatchSec: number | null = null;
  let ghostStatus: SampledRivalState["ghostStatus"] = "unavailable";

  if (raceElapsedSec < 0) {
    ghostWatchSec = first.watchSec;
    ghostStatus = "before-start";
  } else if (raceElapsedSec >= last.rivalElapsedSec) {
    ghostWatchSec = last.watchSec;
    ghostStatus = "finished";
  } else {
    for (let i = 1; i < cps.length; i++) {
      const prev = cps[i - 1];
      const curr = cps[i];
      if (
        raceElapsedSec >= prev.rivalElapsedSec &&
        raceElapsedSec <= curr.rivalElapsedSec
      ) {
        const span = Math.max(1e-6, curr.rivalElapsedSec - prev.rivalElapsedSec);
        const frac = Math.max(
          0,
          Math.min(1, (raceElapsedSec - prev.rivalElapsedSec) / span),
        );
        ghostWatchSec = prev.watchSec + frac * (curr.watchSec - prev.watchSec);
        ghostStatus = "racing";
        break;
      }
    }
  }

  return {
    cumDeltaSec,
    activeSegment,
    ghostWatchSec,
    ghostStatus,
  };
};
