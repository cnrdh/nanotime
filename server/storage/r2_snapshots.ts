import type { Context } from "hono";
import { formatZdtIsoNs } from "../helpers/fast_time.ts";
import { stringify } from "../helpers/json.ts";
import type { TimeSignal } from "../kv/time_signal.ts";
import {
  listLivePassEventsFromStorage,
} from "../timing/engine.ts";
import {
  getPairedIdealAthleteIds,
  redactResultForPublicIdeal,
} from "../timing/ideal.ts";
import {
  type ReducedRaceState,
  reduceRaceStateFromStorage,
} from "../timing/reduce_race.ts";
import {
  type Race,
  type SignalChunk,
  withNormalizedRaceClassification,
} from "../types.ts";
import {
  publishRaceSignalChunks,
  rawEmitChunkKey,
  signalChunkKey,
} from "./signal_chunks.ts";
import type {
  RacePassRecord,
  RaceResultRecord,
  StorageBackend,
} from "./types.ts";

export interface R2HttpMetadata {
  contentType?: string;
  cacheControl?: string;
}

export interface R2PutOptions {
  httpMetadata?: R2HttpMetadata;
}

export interface R2ObjectBodyLike {
  body: ReadableStream | null;
  httpEtag?: string;
  etag?: string;
  httpMetadata?: R2HttpMetadata;
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export interface R2BucketLike {
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: R2PutOptions,
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head?(key: string): Promise<unknown | null>;
  delete?(keys: string | string[]): Promise<unknown>;
  list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: Array<{ key: string }>;
    truncated?: boolean;
    cursor?: string;
  }>;
}

export type RaceSnapshotKind =
  | "meta"
  | "startlist"
  | "times"
  | "live"
  | "signal";

type SingleFileSnapshotKind = Exclude<RaceSnapshotKind, "signal">;

const SNAPSHOT_META: Record<
  SingleFileSnapshotKind,
  { file: string; contentType: string; cacheControl: string }
> = {
  meta: {
    file: "meta.json",
    contentType: "application/json; charset=utf-8",
    cacheControl: "public, max-age=60, stale-while-revalidate=300",
  },
  startlist: {
    file: "startlist.ndjson",
    // text/plain triggers automatic Cloudflare edge Brotli compression (application/x-ndjson does not)
    contentType: "text/plain; charset=utf-8",
    cacheControl: "public, max-age=5, stale-while-revalidate=30",
  },
  times: {
    file: "times.ndjson",
    contentType: "text/plain; charset=utf-8",
    cacheControl: "public, max-age=1, stale-while-revalidate=5",
  },
  live: {
    file: "live.ndjson",
    contentType: "text/plain; charset=utf-8",
    cacheControl: "public, max-age=1, stale-while-revalidate=5",
  },
};

export const raceSnapshotKey = (
  raceId: string,
  kind: SingleFileSnapshotKind,
): string => `v0/race/${raceId}/${SNAPSHOT_META[kind].file}`;

export const buildRaceTimesNdjson = async (
  race: Race,
  storage: StorageBackend,
  precomputedReduced?: ReducedRaceState | null,
  opts: { visibility?: "public" | "operator" } = {},
): Promise<string> => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const athletes = precomputedReduced
    ? precomputedReduced.athletes
    : await storage.listRaceAthletes(race.id);
  if (athletes.length === 0) return "";

  const [reduced, storedResults] = precomputedReduced
    ? [precomputedReduced, await storage.listRaceResults(race.id)]
    : await Promise.all([
      reduceRaceStateFromStorage(race, storage, {
        athletes,
        includeGates: true,
        includeLiveEvents: false,
      }),
      storage.listRaceResults(race.id),
    ]);

  const storedResultsByAthlete = new Map<string, RaceResultRecord>(
    storedResults.map((r) => [r.athleteId, r]),
  );
  const visibility = opts.visibility ?? "public";
  const shouldRedactIdeal = visibility === "public" &&
    race.competition === "ideal";
  const pairedIds = shouldRedactIdeal
    ? getPairedIdealAthleteIds(race, reduced)
    : new Set<string>();

  const mapPass = (p: RacePassRecord) => ({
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
  });

  const lines: string[] = [];
  for (const athlete of athletes) {
    const activeCount = reduced.activeSignalCountByAthleteId.get(athlete.id) ?? 0;
    const touched = reduced.touchedAthleteIds.has(athlete.id);
    const stored = storedResultsByAthlete.get(athlete.id);
    const rawResult = activeCount > 0 || touched || !stored
      ? reduced.resultsByAthleteId.get(athlete.id)!
      : stored;
    const result = shouldRedactIdeal
      ? redactResultForPublicIdeal(rawResult, pairedIds)
      : rawResult;

    const start = result.startNs !== null
      ? formatZdtIsoNs(result.startNs, timeZone)
      : null;
    const finish = result.finishNs !== null
      ? formatZdtIsoNs(result.finishNs, timeZone)
      : null;

    const passes = result.passes.map(mapPass);
    const runs = result.runs
      ? result.runs.map((r) => ({
        run: r.run,
        ...(r.label !== undefined ? { label: r.label } : {}),
        start: formatZdtIsoNs(r.startNs, timeZone),
        finish: r.finishNs !== null ? formatZdtIsoNs(r.finishNs, timeZone) : null,
        used: r.usedDurationIso,
        ...(r.timer !== undefined ? { timer: r.timer } : {}),
        ...(r.tag !== undefined ? { tag: r.tag } : {}),
        passes: r.passes.map(mapPass),
      }))
      : undefined;

    lines.push(
      stringify({
        id: athlete.id,
        athlete: athlete.id,
        status: result.status,
        start,
        finish,
        used: result.usedDurationIso,
        passes,
        ...(runs !== undefined ? { runs } : {}),
        ...(result.ideal !== undefined ? { ideal: result.ideal } : {}),
      }),
    );
  }

  return lines.join("\n") + "\n";
};

export interface PublishRaceSnapshotsResult {
  raceId: string;
  written: string[];
  signalChunks?: SignalChunk[];
}

export const publishRaceSnapshots = async (
  race: Race,
  storage: StorageBackend,
  bucket: R2BucketLike,
  opts: {
    only?: RaceSnapshotKind[];
    persistManifest?: boolean;
    reduced?: ReducedRaceState | null;
    private?: boolean;
    visibility?: "public" | "operator";
  } = {},
): Promise<PublishRaceSnapshotsResult> => {
  const kinds: RaceSnapshotKind[] = opts.only ?? [
    "signal",
    "meta",
    "startlist",
    "times",
    "live",
  ];
  const visibility = opts.visibility ?? (opts.private ? "operator" : "public");
  const isPrivate = Boolean(opts.private);
  const written: string[] = [];
  let publishedChunks: SignalChunk[] | undefined;

  // Publish immutable raw/emit/*.txt + signal/*.ndjson chunks BEFORE meta.json
  // so meta.json embeds the exact SHA-256 chunk manifest.
  if (kinds.includes("signal")) {
    const sigRes = await publishRaceSignalChunks(race, storage, bucket, {
      persistManifest: opts.persistManifest,
      visibility,
      private: isPrivate,
    });
    written.push(...sigRes.written);
    publishedChunks = sigRes.chunks;
  }

  const singleKinds = kinds.filter(
    (k): k is SingleFileSnapshotKind => k !== "signal",
  );

  await Promise.all(
    singleKinds.map(async (kind) => {
      const meta = SNAPSHOT_META[kind];
      const key = raceSnapshotKey(race.id, kind);
      let body = "";

      switch (kind) {
        case "meta": {
          const chunks = publishedChunks ??
            (await storage.listRaceSignalChunks(race.id));
          const raceWithChunks: Race = chunks.length > 0
            ? { ...race, signalChunks: chunks }
            : race;
          body = stringify({
            race: withNormalizedRaceClassification(raceWithChunks),
          });
          break;
        }
        case "startlist": {
          const starters = await storage.listRaceAthletes(race.id);
          body = starters.length > 0
            ? starters.map((s) => stringify(s)).join("\n") + "\n"
            : "";
          break;
        }
        case "times":
          body = await buildRaceTimesNdjson(race, storage, opts.reduced, {
            visibility,
          });
          break;
        case "live": {
          const events = await listLivePassEventsFromStorage(race, storage, {
            includeUnpaired: visibility === "operator",
          });
          body = events.length > 0
            ? events.map((ev) =>
              stringify({ ...ev.payload, eventId: ev.eventId })
            ).join("\n") + "\n"
            : "";
          break;
        }
      }

      await bucket.put(key, body, {
        httpMetadata: {
          contentType: meta.contentType,
          cacheControl: isPrivate ? "private, no-store" : meta.cacheControl,
        },
      });
      written.push(key);
    }),
  );

  return {
    raceId: race.id,
    written,
    ...(publishedChunks ? { signalChunks: publishedChunks } : {}),
  };
};

export const deleteRaceSnapshots = async (
  raceId: string,
  bucket: R2BucketLike | undefined,
  storage?: StorageBackend,
): Promise<string[]> => {
  if (!bucket?.delete) return [];
  const keySet = new Set<string>([
    raceSnapshotKey(raceId, "meta"),
    raceSnapshotKey(raceId, "startlist"),
    raceSnapshotKey(raceId, "times"),
    raceSnapshotKey(raceId, "live"),
  ]);
  if (storage) {
    try {
      const chunks = await storage.listRaceSignalChunks(raceId, 0);
      for (const ch of chunks) {
        if (ch.name) keySet.add(signalChunkKey(raceId, ch.name));
        if (ch.raw) keySet.add(rawEmitChunkKey(raceId, ch.raw));
      }
      if (chunks.length > 0) {
        await storage.replaceRaceSignalChunks(raceId, []);
      }
    } catch {
      // Best-effort chunk manifest cleanup
    }
  }
  if (bucket.list) {
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const listed = await bucket.list({ prefix: `v0/race/${raceId}/`, cursor, limit: 500 });
      for (const obj of listed.objects ?? []) keySet.add(obj.key);
      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }
  }
  const keys = [...keySet];
  for (let i = 0; i < keys.length; i += 100) {
    await bucket.delete(keys.slice(i, i + 100));
  }
  return keys;
};

export const serveR2Snapshot = async (
  c: Context,
  bucket: R2BucketLike | undefined,
  raceId: string,
  kind: SingleFileSnapshotKind,
  opts: { private?: boolean } = {},
): Promise<Response | null> => {
  if (!bucket) return null;
  const key = raceSnapshotKey(raceId, kind);
  const obj = await bucket.get(key);
  if (!obj) return null;

  const meta = SNAPSHOT_META[kind];
  const isPrivate = Boolean(opts.private);
  const cacheControl = isPrivate
    ? "private, no-store"
    : (obj.httpMetadata?.cacheControl ?? meta.cacheControl);
  const etag = obj.httpEtag ?? (obj.etag ? `"${obj.etag}"` : undefined);
  const ifNoneMatch = c.req.header("if-none-match");
  if (etag && ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        "cache-control": cacheControl,
        ...(isPrivate ? { vary: "Cookie" } : {}),
        "x-nanotime-source": "r2",
      },
    });
  }

  const text = await obj.text();
  const headers: Record<string, string> = {
    "content-type": obj.httpMetadata?.contentType ?? meta.contentType,
    "cache-control": cacheControl,
    ...(isPrivate ? { vary: "Cookie" } : {}),
    "x-nanotime-source": "r2",
  };
  if (etag) headers.etag = etag;
  return new Response(text, { status: 200, headers });
};

export const serveR2SignalChunk = async (
  bucket: R2BucketLike | undefined,
  raceId: string,
  name: string,
  opts: { private?: boolean } = {},
): Promise<Response | null> => {
  if (!bucket || !/^[\w.-]+$/.test(name)) return null;
  const obj = await bucket.get(signalChunkKey(raceId, name));
  if (!obj) return null;
  const isPrivate = Boolean(opts.private);
  const cacheControl = isPrivate
    ? "private, no-store"
    : "public, max-age=31536000, immutable";
  const varyHeader = isPrivate ? { vary: "Cookie" } : {};
  if (/\.nt[a-z]\d$/.test(name)) {
    const body = obj.arrayBuffer ? await obj.arrayBuffer() : obj.body;
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "cache-control": cacheControl,
        ...varyHeader,
        "x-nanotime-source": "r2",
      },
    });
  }
  const text = await obj.text();
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": cacheControl,
      ...varyHeader,
      "x-nanotime-source": "r2",
    },
  });
};

export const serveR2RawEmitChunk = async (
  bucket: R2BucketLike | undefined,
  raceId: string,
  name: string,
  opts: { private?: boolean } = {},
): Promise<Response | null> => {
  if (!bucket || !/^[\w.-]+$/.test(name)) return null;
  const obj = await bucket.get(rawEmitChunkKey(raceId, name));
  if (!obj) return null;
  const isPrivate = Boolean(opts.private);
  const text = await obj.text();
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": isPrivate
        ? "private, no-store"
        : "public, max-age=31536000, immutable",
      ...(isPrivate ? { vary: "Cookie" } : {}),
      "x-nanotime-source": "r2",
    },
  });
};
