import "../../server/helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearBrowserEmitFetchCache,
  fetchRaceTimingInBrowser,
} from "./emit_browser_fetch.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "../../server/ingest/emit/types.ts";

const serial = 876200541;
const raceId = "browser-fetch-race";
const initialUrl = `https://api.emit.se/v1/incidents/${serial}?MinDate=20261220000000`;
const nextF = btoa("idMmin=10&idPmin=0&idRmin=0");
const nextUrl = `${initialUrl}&f=${nextF}`;

const makeRow = (id: number): EmitIncident => ({
  Id: id,
  UnitId: serial,
  IncidentNumber: id,
  PostCode: 248,
  MessageType: "TagPassMessage",
  ServerTimeStamp: "2026-12-20T12:00:00",
  OriginalMessage: `!${id}\tY${serial}\tBM\tE12:00:00.123\tN42\tC248\tM${id}\tz2026-12-20 12:00:00\t`,
});

describe("browser-direct Emit timing fetch", () => {
  it("fetches Emit directly, sends 1 verbatim NDTXT text/plain POST when new data arrives, and 0 POSTs when idle", async () => {
    clearBrowserEmitFetchCache();
    let getPlanCalls = 0;
    const postedBatches: Array<{ contentType: string; lines: string[]; checkpoints?: Array<{ serial: number; nextRequest: string }> }> = [];
    const emitUrls: string[] = [];

    const apiFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/api/race/${raceId}/emit-checkpoints`)) {
        getPlanCalls++;
        return Response.json({
          ok: true,
          raceId,
          from: "2026-12-20",
          until: "2026-12-20",
          serials: [serial],
          checkpoints: [],
        });
      }
      if (url.endsWith(`/api/race/${raceId}/emit-batches`) && init?.method === "POST") {
        const headers = new Headers(init.headers);
        const contentType = headers.get("content-type") ?? "";
        const text = String(init.body ?? "");
        const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
        const rawCp = headers.get("x-emit-checkpoints");
        const checkpoints = rawCp ? JSON.parse(rawCp) : undefined;
        postedBatches.push({ contentType, lines, checkpoints });
        return Response.json({
          ok: true,
          raceId,
          received: lines.length,
          inserted: lines.length,
          signalsInserted: lines.length,
        });
      }
      throw new Error(`Unexpected API call: ${init?.method ?? "GET"} ${url}`);
    };

    let pageData: EmitIncident[] = [makeRow(1), makeRow(2)];
    const emitTransport = {
      async fetchPage(url: string): Promise<EmitIncidentApiV1> {
        emitUrls.push(url);
        if (url === initialUrl) {
          return { Incidents: pageData, NextRequest: nextUrl, NextSet: nextF } as EmitIncidentApiV1;
        }
        return { Incidents: [], NextRequest: nextUrl, NextSet: nextF } as EmitIncidentApiV1;
      },
    };

    const first = await fetchRaceTimingInBrowser({
      raceId,
      apiFetch,
      emitTransport,
      now: () => 1_000_000,
    });
    assert.equal(getPlanCalls, 1);
    assert.equal(first.uploadedBatches, 1);
    assert.equal(first.inserted, 2);
    assert.equal(postedBatches.length, 1);
    assert.match(postedBatches[0].contentType, /^text\/plain/i);
    assert.equal(postedBatches[0].lines.length, 2);
    assert.equal(postedBatches[0].checkpoints?.[0]?.nextRequest, nextUrl);

    // Second tick (idle): 0 POSTs to Nanotime, 0 extra plan GETs, resumes directly from nextUrl!
    pageData = [];
    const idle = await fetchRaceTimingInBrowser({
      raceId,
      apiFetch,
      emitTransport,
      now: () => 1_010_000,
    });
    assert.equal(getPlanCalls, 1, "reuses cached checkpoint plan within TTL");
    assert.equal(postedBatches.length, 1, "must send ZERO POSTs to Nanotime when idle");
    assert.equal(idle.uploadedBatches, 0);
    assert.equal(idle.inserted, 0);
    assert.equal(emitUrls.at(-1), nextUrl);
  });

  it("retains lines and does not advance cached cursor when server returns 409 busy", async () => {
    clearBrowserEmitFetchCache();
    let postAttempt = 0;
    const emitUrls: string[] = [];

    const apiFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/api/race/${raceId}/emit-checkpoints`)) {
        return Response.json({
          ok: true,
          raceId,
          from: "2026-12-20",
          until: "2026-12-20",
          serials: [serial],
          checkpoints: [],
        });
      }
      postAttempt++;
      if (postAttempt === 1) {
        return Response.json({ ok: false, error: "Timing for this race is still processing" }, { status: 409 });
      }
      const lines = String(init?.body ?? "").split(/\r?\n/).filter((l) => l.trim().length > 0);
      return Response.json({
        ok: true,
        raceId,
        received: lines.length,
        inserted: lines.length,
        signalsInserted: lines.length,
      });
    };

    const emitTransport = {
      async fetchPage(url: string): Promise<EmitIncidentApiV1> {
        emitUrls.push(url);
        return {
          Incidents: url === initialUrl ? [makeRow(5)] : [],
          NextRequest: nextUrl,
          NextSet: nextF,
        } as EmitIncidentApiV1;
      },
    };

    const busy = await fetchRaceTimingInBrowser({ raceId, apiFetch, emitTransport, now: () => 2_000_000 });
    assert.equal(busy.uploadedBatches, 0);
    assert.equal(busy.errors.length, 1);

    // Retry must still start from initialUrl (not nextUrl) and upload the line cleanly.
    const retry = await fetchRaceTimingInBrowser({ raceId, apiFetch, emitTransport, now: () => 2_005_000 });
    assert.equal(retry.uploadedBatches, 1);
    assert.equal(retry.inserted, 1);
    assert.equal(retry.errors.length, 0);
    assert.ok(emitUrls.filter((u) => u === initialUrl).length >= 2);
  });

  it("skips re-uploading knownEventIds and sends 1 checkpoint-only POST when cursors advance, then 0 POSTs on idle", async () => {
    clearBrowserEmitFetchCache();
    const posts: Array<{ body: string; checkpoints?: Array<{ serial: number; nextRequest: string }> }> = [];

    const apiFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/api/race/${raceId}/emit-checkpoints`)) {
        return Response.json({
          ok: true,
          raceId,
          from: "2026-12-20",
          until: "2026-12-20",
          serials: [serial],
          checkpoints: [],
        });
      }
      const headers = new Headers(init?.headers);
      const rawCp = headers.get("x-emit-checkpoints");
      posts.push({
        body: String(init?.body ?? ""),
        checkpoints: rawCp ? JSON.parse(rawCp) : undefined,
      });
      return Response.json({ ok: true, raceId, received: 0, inserted: 0, signalsInserted: 0 });
    };

    const emitTransport = {
      async fetchPage(url: string): Promise<EmitIncidentApiV1> {
        return {
          Incidents: url === initialUrl ? [makeRow(1), makeRow(2)] : [],
          NextRequest: nextUrl,
          NextSet: nextF,
        } as EmitIncidentApiV1;
      },
    };

    const knownEventIds = new Set([`emit:${serial}:1`, `emit:${serial}:2`]);
    const first = await fetchRaceTimingInBrowser({
      raceId,
      knownEventIds,
      apiFetch,
      emitTransport,
      now: () => 3_000_000,
    });
    assert.equal(first.uploadedBatches, 1);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body, "");
    assert.equal(posts[0].checkpoints?.[0]?.nextRequest, nextUrl);

    // Subsequent idle tick sends 0 POSTs
    const idle = await fetchRaceTimingInBrowser({
      raceId,
      knownEventIds,
      apiFetch,
      emitTransport,
      now: () => 3_010_000,
    });
    assert.equal(idle.uploadedBatches, 0);
    assert.equal(posts.length, 1);
  });

  it("resumes time-advanced same-day checkpoints directly and skips canonical PortMessage IDs + non-timing status messages", async () => {
    clearBrowserEmitFetchCache();
    const advancedUrl =
      `https://api.emit.se/v1/incidents/${serial}?MinDate=20261220133651&f=aWRNbWluPTAmaWRQbWluPTY5ODEzNDkmaWRSbWluPTA%3D`;
    const emitUrls: string[] = [];
    const posts: Array<{ body: string }> = [];

    const apiFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/api/race/${raceId}/emit-checkpoints`)) {
        return Response.json({
          ok: true,
          raceId,
          from: "2026-12-20",
          until: "2026-12-20",
          serials: [serial],
          checkpoints: [
            {
              serial,
              nextRequest: advancedUrl,
              updatedAt: "2026-12-20T14:30:03Z",
            },
          ],
        });
      }
      posts.push({ body: String(init?.body ?? "") });
      return Response.json({ ok: true, raceId, received: 0, inserted: 0, signalsInserted: 0 });
    };

    const emitTransport = {
      async fetchPage(url: string): Promise<EmitIncidentApiV1> {
        emitUrls.push(url);
        return {
          Incidents: [
            {
              Id: 6981349,
              UnitId: serial,
              IncidentNumber: 1601,
              PostCode: 248,
              MessageType: "PortMessage",
              ServerTimeStamp: "2026-12-20T13:38:51",
              OriginalMessage: `!6981349\tY${serial}\tBP\tF1-1 13:38:51.000\tC248\tM1601\tz2026-12-20 13:38:51\t`,
            },
            {
              Id: 999001,
              UnitId: serial,
              IncidentNumber: 1602,
              PostCode: 248,
              MessageType: "StatusMessage",
              ServerTimeStamp: "2026-12-20T13:39:00",
              OriginalMessage: `!999001\tY${serial}\tBS\tM1602\tz2026-12-20 13:39:00\t`,
            },
          ],
          NextRequest: advancedUrl,
          NextSet: "aWRNbWluPTAmaWRQbWluPTY5ODEzNDkmaWRSbWluPTA=",
        } as EmitIncidentApiV1;
      },
    };

    // Canonical gate ID in RaceStateMachine is `emit:<serial>:<id>` (no `:gate:`)
    const knownEventIds = new Set([`emit:${serial}:6981349`]);
    const summary = await fetchRaceTimingInBrowser({
      raceId,
      knownEventIds,
      apiFetch,
      emitTransport,
      now: () => 4_000_000,
    });

    assert.deepEqual(emitUrls, [advancedUrl]);
    assert.equal(summary.errors.length, 0);
    assert.equal(summary.uploadedBatches, 0);
    assert.equal(posts.length, 0);
  });
});
