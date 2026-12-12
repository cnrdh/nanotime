import { describe, it } from "node:test";
import assert from "node:assert/strict";
import "../helpers/temporal_polyfill.ts";
import { Hono } from "hono";
import { InMemoryStorage } from "./memory.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  type R2HttpMetadata,
  raceSnapshotKey,
  serveR2Snapshot,
} from "./r2_snapshots.ts";
import type { Race, Starter } from "../types.ts";

class MockR2Bucket implements R2BucketLike {
  store = new Map<
    string,
    { body: string; httpMetadata?: R2HttpMetadata; etag: string }
  >();
  #seq = 0;

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: { httpMetadata?: R2HttpMetadata },
  ) {
    const body = typeof value === "string" ? value : String(value);
    const etag = `"v${++this.#seq}"`;
    this.store.set(key, { body, httpMetadata: options?.httpMetadata, etag });
  }

  async get(key: string) {
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      body: null,
      httpEtag: entry.etag,
      httpMetadata: entry.httpMetadata,
      async text() {
        return entry.body;
      },
    };
  }
}

const sampleRace: Race = {
  id: "01testrace0000000000000000",
  name: "Test Race 2026",
  active: {
    from: "2026-12-12T10:00:00+01:00[Europe/Oslo]",
    until: "2026-12-12T15:00:00+01:00[Europe/Oslo]",
    timeZone: "Europe/Oslo",
  },
  timers: [
    {
      id: "1001",
      type: "emit",
      name: "Mål",
      role: "finish",
      via: "https://api.emit.se/v1",
      serial: 1001,
      code: 248,
    },
  ],
};

const sampleStarter: Starter = {
  id: "ath-1",
  bib: 10,
  gn: "Kari",
  fn: "Nordmann",
  gender: "f",
  cat: "K Senior",
  group: "5 km",
  club: "Kvaløysletta Skilag",
  tags: ["555111"],
  startplanned: "10:00:00",
};

describe("R2 per-race snapshots", () => {
  it("publishes per-race v0/race/{id} objects and serves with ETag/304", async () => {
    const storage = new InMemoryStorage();
    const bucket = new MockR2Bucket();
    const startNs = Temporal.ZonedDateTime.from(
      "2026-12-12T10:00:00+01:00[Europe/Oslo]",
    ).epochNanoseconds;
    await storage.saveRace(sampleRace);
    await storage.saveRaceAthlete(sampleRace.id, {
      ...sampleStarter,
      start: startNs,
    });
    const finNs = startNs + 15n * 60n * 1_000_000_000n;
    await storage.saveRaceTagSignal({
      raceId: sampleRace.id,
      timer: "1001",
      tag: "555111",
      seq: 1n,
      ns: finNs,
      code: 248,
    });

    const res = await publishRaceSnapshots(sampleRace, storage, bucket);
    assert.deepEqual(res.written.sort(), [
      raceSnapshotKey(sampleRace.id, "live"),
      raceSnapshotKey(sampleRace.id, "meta"),
      raceSnapshotKey(sampleRace.id, "startlist"),
      raceSnapshotKey(sampleRace.id, "times"),
    ]);

    const app = new Hono();
    app.get("/times/:id", async (c) => {
      const hit = await serveR2Snapshot(c, bucket, c.req.param("id"), "times");
      return hit ?? c.text("miss", 404);
    });

    const r1 = await app.request(`/times/${sampleRace.id}`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-nanotime-source"), "r2");
    assert.match(r1.headers.get("cache-control") ?? "", /max-age=1/);
    const etag = r1.headers.get("etag")!;
    assert.ok(etag);
    const body = await r1.text();
    const parsed = JSON.parse(body.trim());
    assert.equal(parsed.id, "ath-1");
    assert.equal(parsed.used, "PT15M");

    // Conditional 304
    const r2 = await app.request(`/times/${sampleRace.id}`, {
      headers: { "if-none-match": etag },
    });
    assert.equal(r2.status, 304);

    // Miss falls through
    const r3 = await app.request("/times/nonexistent");
    assert.equal(r3.status, 404);
  });

  it("supports hot-only publish (times + live) without touching meta/startlist", async () => {
    const storage = new InMemoryStorage();
    const bucket = new MockR2Bucket();
    await storage.saveRace(sampleRace);
    await storage.saveRaceAthlete(sampleRace.id, sampleStarter);

    const res = await publishRaceSnapshots(sampleRace, storage, bucket, {
      only: ["times", "live"],
    });
    assert.deepEqual(res.written.sort(), [
      `v0/race/${sampleRace.id}/live.ndjson`,
      `v0/race/${sampleRace.id}/times.ndjson`,
    ]);
    assert.equal(bucket.store.size, 2);
  });
});
