import "../../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { matchStationsToStarts, parseEmitElapsedNs, StartDiscoveryScanner } from "./discover_starts.ts";
import { runEmitDiscover, parseEmitDiscoverArgs } from "../../cli/emit_discover.ts";
import { InMemoryStorage } from "../../storage/memory.ts";
import type { Race, Starter } from "../../types.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "./types.ts";
import { compactEmitMinDate } from "./time_cursor.ts";

const race = {
  id: "tagless", name: "Tagless race", orgs: [], where: { venue: { name: "Test" } },
  active: { from: "2026-12-19T10:00:00+01:00[Europe/Oslo]", until: "2026-12-19T16:00:00+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" },
  timers: [], categories: [],
} as unknown as Race;
const clock = (ms: number) => {
  const sec = Math.floor(ms / 1000);
  return `${String(Math.floor(sec / 3600)).padStart(2, "0")}:${String(Math.floor(sec / 60) % 60).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
};
const base = 10 * 3600 * 1000;
const athletes: Starter[] = Array.from({ length: 6 }, (_, i) => ({
  id: `a${i}`, bib: i + 1, gn: "Test", fn: String(i), gender: "M", cat: "M", tags: [], startplanned: clock(base + i * 10_000),
}));
let id = 100;
const pass = (serial: number, tag: number, at: number, elapsed: number, code = 0, day = "2026-12-19"): EmitIncident => {
  const n = ++id;
  return { Id: n, UnitId: serial, MessageType: "TagPassMessage", TransponderNumber: tag,
    PostCode: code, IncidentNumber: n, ServerTimeStamp: `${day}T${clock(at)}`,
    OriginalMessage: `!${n}\tY${serial}\tBM\tE${clock(at)}\tT${clock(elapsed)}\tN${tag}\tC${code}\tM${n}\tz${day} ${clock(at)}` };
};
const gate = (serial: number, at: number, f = "0-1", code = 248): EmitIncident => {
  const n = ++id;
  return { Id: n, UnitId: serial, MessageType: "PortMessage", PostCode: code, IncidentNumber: n,
    ServerTimeStamp: `2026-12-19T${clock(at)}`,
    OriginalMessage: `!${n}\tY${serial}\tBP\tF${f} ${clock(at)}\tC${code}\tM${n}\tz2026-12-19 ${clock(at)}` };
};
const startReads = () => athletes.map((_, i) => pass(193, 4000 + i, base + i * 10_000 + 400, 0));
const courseReads = () => athletes.flatMap((_, i) => [
  pass(290, 4000 + i, base + i * 10_000 + 120_400, 120_000, 75),
  pass(541, 4000 + i, base + i * 10_000 + 180_400, 180_000, 248),
  pass(543, 4000 + i, base + i * 10_000 + 180_420, 180_020, 248),
]);
const page = (incidents: EmitIncident[], next = "") => ({ Incidents: incidents, NextRequest: next, NextSet: "" }) as EmitIncidentApiV1;

test("discovery advances numeric MinDate and recovers a late lower-ID read", async () => {
  const rows = [pass(193, 4000, base, 0), pass(193, 4001, base + 3_600_000, 0)];
  const requests: string[] = [];
  const transport = { async fetchPage(raw: string) {
    requests.push(raw);
    const url = new URL(raw);
    const floor = compactEmitMinDate(url.searchParams.get("MinDate")!);
    const cursor = new URLSearchParams(url.searchParams.has("f") ? atob(url.searchParams.get("f")!) : "");
    const low = Number(cursor.get("idMmin") ?? 0);
    const found = rows.filter(r => r.Id >= low && compactEmitMinDate(r.ServerTimeStamp) >= floor);
    const next = btoa(`idMmin=${found.length ? Math.max(...found.map(r => r.Id)) + 1 : low}&idPmin=0&idRmin=0`);
    url.searchParams.set("f", next);
    return { ...page(found, url.href), NextSet: next };
  } };
  const scanner = new StartDiscoveryScanner();
  const opts = { transport, from: "2026-12-19", until: "2026-12-19" };
  assert.deepEqual((await scanner.scan([193], opts)).incomplete, []);
  const late = { ...pass(193, 4002, base + 3_540_000, 0), Id: 1 };
  rows.push(late);
  const firstTail = requests.length;
  const second = await scanner.scan([193], opts);
  assert.equal(second.incidents.length, 3, "late read must not remain hidden behind the ID cursor");
  assert.equal(new URL(requests[firstTail]).searchParams.get("MinDate"), "20261219105800");
  assert.ok(requests.every(url => /^\d{14}$/.test(new URL(url).searchParams.get("MinDate")!)));
  assert.equal((await scanner.scan([193], opts)).incidents.length, 3);
  const nextDay = await scanner.scan([193], { ...opts, from: "2026-12-20", until: "2026-12-20" });
  assert.equal(nextDay.incidents.length, 0, "changing the date must not reuse previous discovery evidence");
});

test("bounded discovery makes progress through gap recovery across scans", async () => {
  const rows = Array.from({ length: 5100 }, (_, i) => ({ ...gate(193, base + i), Id: i + 1 }));
  let requests = 0;
  const transport = { async fetchPage(raw: string) {
    requests++;
    const url = new URL(raw);
    const c = new URLSearchParams(url.searchParams.has("f") ? atob(url.searchParams.get("f")!) : "");
    const low = Number(c.get("idPmin") ?? 0), high = Number(c.get("idPmax") ?? Infinity);
    const found = !url.searchParams.has("f") ? rows.slice(5000)
      : rows.filter(r => r.Id >= low && r.Id <= high).slice(0, 100);
    const f = btoa(`idMmin=0&idPmin=${found.length ? found.at(-1)!.Id + 1 : low}&idRmin=0`);
    url.searchParams.set("f", f);
    return { ...page(found, url.href), NextSet: f };
  } };
  const scanner = new StartDiscoveryScanner();
  const opts = { transport, from: "2026-12-19", until: "2026-12-19" };
  const first = await scanner.scan([193], opts);
  assert.deepEqual(first.incomplete, [193]);
  assert.ok(requests <= 48, "each scan has a bounded network budget");
  const before = requests;
  const second = await scanner.scan([193], opts);
  assert.deepEqual(second.incomplete, [], "must not retry the same capped prefix forever");
  assert.equal(second.incidents.length, 5100);
  assert.ok(requests - before <= 48);
});

test("tagless discovery traces the same chip reset cycle through split and both finishes", () => {
  const r = matchStationsToStarts(race, athletes, [...startReads(), ...courseReads(), ...athletes.map((_, i) => gate(541, base + i * 10_000 + 27))]);
  assert.deepEqual(r.stations.map(s => s.serial), [193, 290, 541, 543]);
  assert.equal(r.cohortTags.length, 6);
  assert.equal(typeof r.cohortTags[0], "string");
  assert.equal(r.stations[0].matches, 6);
  assert.match(r.stations[0].samples[0], /10:00:30.000 -> 10:00:30.400 \(\+0.400s\)/);
  assert.deepEqual(athletes.map(a => a.tags), Array.from({ length: 6 }, () => []));
});

test("partial mass-start lists discover stations from known tags without any start reads", () => {
  const starters = athletes.map((a, i) => ({ ...a, startplanned: "10:00:00", tags: i < 3 ? [String(4000 + i)] : [] }));
  const reads = starters.slice(0, 3).flatMap((_, i) => [
    pass(290, 4000 + i, base + 120_000 + i * 100, 0, 75),
    pass(541, 4000 + i, base + 600_000 + i * 100, 0, 248),
  ]);
  const found = matchStationsToStarts(race, starters, reads);
  assert.equal(found.ambiguousStarts, 6);
  assert.equal(found.knownTags, 3);
  assert.deepEqual(found.stations.map(s => [s.serial, s.role, s.basis, s.matches]), [
    [290, "pass", "known-tags", 3], [541, "finish", "known-tags", 3],
  ]);
  assert.equal(found.stations[0].medianElapsedSec, 120.1);
  assert.deepEqual(found.cohortTags, ["4000", "4001", "4002"]);
});

test("known tag discovery excludes ambiguous ownership, warmups and other race dates", () => {
  const starters = athletes.map((a, i) => ({ ...a, tags: i < 2 ? ["4000"] : i === 2 ? ["4002", "4003"] : [] }));
  const reads = [
    pass(901, 4000, base + 120_000, 0, 75),
    pass(902, 4002, base - 60_000, 0, 75),
    pass(903, 4002, base + 120_000, 0, 75, "2026-12-18"),
    pass(904, 4002, base + 120_000, 0, 75, "2026-12-20"),
    pass(290, 4002, base + 120_000, 0, 75),
    pass(290, 4003, base + 120_010, 0, 75),
  ];
  const found = matchStationsToStarts(race, starters, reads);
  assert.deepEqual(found.stations.map(s => s.serial), [290]);
  assert.equal(found.stations[0].matches, 1, "two chips on the same skier count as one bearer");
  assert.equal(found.knownTags, 2);
});

test("explicit tags work in schedule discovery even with no planned starts", () => {
  const starters = athletes.map(a => ({ ...a, startplanned: "" }));
  const found = matchStationsToStarts(race, starters, [pass(290, 4000, base + 120_000, 0, 75)], ["4000"]);
  assert.equal(found.scheduledStarts, 0);
  assert.equal(found.knownTags, 1);
  assert.deepEqual(found.stations.map(s => [s.serial, s.basis]), [[290, "known-tags"]]);
  assert.equal(found.stations[0].medianElapsedSec, null);
});

test("known split tags do not prevent schedule discovery for untagged athletes", () => {
  const starters = athletes.map((a, i) => ({ ...a, tags: i === 0 ? ["8000"] : [] }));
  const found = matchStationsToStarts(race, starters, [...startReads(), ...courseReads(), pass(902, 8000, base + 90_000, 0, 70)]);
  assert.deepEqual(new Set(found.stations.map(s => s.serial)), new Set([193, 290, 541, 543, 902]));
  assert.equal(found.stations.find(s => s.serial === 193)?.basis, "scheduled-starts");
  assert.equal(found.stations.find(s => s.serial === 902)?.basis, "known-tags");
});

test("CLI uses event-linked chips for a partial mass-start race and live import is idempotent", async () => {
  const storage = new InMemoryStorage();
  await storage.saveRace(race);
  const starters = athletes.map(a => ({ ...a, startplanned: "10:00:00" }));
  for (const a of starters) await storage.saveRaceAthlete(race.id, a);
  for (const [i, a] of starters.slice(0, 3).entries()) await storage.saveRaceEvent(race.id, {
    v: 0, id: `reuse-tag:${i}`, ns: BigInt(i), src: "operator", op: "tag", athleteId: a.id, add: [String(4000 + i)],
  });
  const reads = starters.slice(0, 3).map((_, i) => pass(290, 4000 + i, base + 120_000 + i * 100, 0, 75));
  const html = '<tr><td><div class="Y">290</div></td><td><div class="time">2026-12-19 10:10:00</div></td><td>20</td></tr>';
  const deps = { storage, fetchFn: (async (url) => new Response(String(url).includes("status.php") ? html : "")) as typeof fetch,
    emitTransport: { fetchPage: async (url: string) => page(reads, url) }, log: () => {} };
  const preview = await runEmitDiscover(parseEmitDiscoverArgs([race.id, "--once"]), deps);
  assert.deepEqual(preview.stations.map(s => s.serial), [290]);
  assert.equal(preview.startDiscovery?.knownTags, 3);
  assert.deepEqual((await storage.getRace(race.id))?.timers, []);
  const opts = parseEmitDiscoverArgs([race.id, "--live", "--once"]);
  const first = await runEmitDiscover(opts, deps), repeated = await runEmitDiscover(opts, deps);
  assert.deepEqual(first.attachedSerials, [290]);
  assert.equal(first.apiSignalsInserted, 3);
  assert.equal(repeated.apiSignalsInserted, 0);
  assert.equal(repeated.apiIncidentsInserted, 0);
  assert.deepEqual(repeated.attachedSerials, []);
  assert.deepEqual(await storage.listRaceAthletes(race.id), starters);
  assert.equal((await storage.listRaceEvents(race.id)).length, 3);
});

test("coincidental inferred starts, wrong reset cycles, and post-finish reads cannot discover stations", () => {
  const extras = athletes.flatMap((_, i) => [
    pass(888, 9000 + i, base + i * 10_000 + 120_400, 120_000, 70),
    pass(889, 4000 + i, base + i * 10_000 + 120_400, 80_000, 70),
    pass(890, 4000 + i, base + i * 10_000 + 240_400, 240_000, 70),
  ]);
  const r = matchStationsToStarts(race, athletes, [...startReads(), ...courseReads(), ...extras]);
  assert.deepEqual(r.stations.map(s => s.serial), [193, 290, 541, 543]);
});

test("duplicate reads and one chip cannot manufacture five independent starts", () => {
  const reads = startReads().slice(0, 4);
  assert.equal(matchStationsToStarts(race, athletes, [...reads, ...reads, ...reads]).stations.length, 0);
  const one = athletes.map((_, i) => pass(193, 4000, base + i * 10_000, 0));
  assert.equal(matchStationsToStarts(race, athletes, one).stations.length, 0);
});

test("schedule agreement rejects a mostly unrelated start station", () => {
  const reads = [...startReads(), ...athletes.map((_, i) => pass(193, 5000 + i, base + i * 10_000 + 5000, 0))];
  assert.equal(matchStationsToStarts(race, athletes, reads).stations.length, 0);
});

test("absolute dates, exact 3s boundary, and ambiguous simultaneous starts", () => {
  const boundary = athletes.map((_, i) => pass(193, 4000 + i, base + i * 10_000 + 3000, 0));
  assert.equal(matchStationsToStarts(race, athletes, boundary).stations.length, 1);
  const outside = athletes.map((_, i) => pass(193, 4000 + i, base + i * 10_000 + 3001, 0));
  assert.equal(matchStationsToStarts(race, athletes, outside).stations.length, 0);
  const yesterday = athletes.map((_, i) => pass(193, 4000 + i, base + i * 10_000, 0, 0, "2026-12-18"));
  assert.equal(matchStationsToStarts(race, athletes, yesterday).stations.length, 0);
  const mass = athletes.map(a => ({ ...a, startplanned: "10:00:00" }));
  const result = matchStationsToStarts(race, mass, startReads());
  assert.equal(result.stations.length, 0);
  assert.equal(result.ambiguousStarts, 6);
});

test("gate-only schedule matches stay candidates; F0-0 and F1 are never starts", () => {
  const gates = athletes.flatMap((_, i) => [gate(522, base + i * 10_000 + 27), gate(523, base + i * 10_000, "0-0"), gate(524, base + i * 10_000, "1-1")]);
  const r = matchStationsToStarts(race, athletes, [...startReads(), ...gates]);
  assert.deepEqual(r.stations.map(s => s.serial), [193]);
  assert.ok(r.candidates.some(c => c.serial === 522 && c.matches === 6));
  assert.ok(!r.candidates.some(c => c.serial === 523 || c.serial === 524));
});

test("Emit elapsed parsing stays integer nanoseconds and validates the counter range", () => {
  assert.equal(parseEmitElapsedNs("00:02:30.007"), 150_007_000_000n);
  assert.equal(parseEmitElapsedNs("04:39:37.215"), 16_777_215_000_000n);
  assert.equal(parseEmitElapsedNs("04:39:37.216"), undefined);
  assert.equal(parseEmitElapsedNs("00:99:00.000"), undefined);
});

test("probe pagination uses MinDate and keeps canonical incidents only once across scans", async () => {
  const reads = startReads();
  const urls: string[] = [];
  const transport = { fetchPage: async (url: string) => {
    urls.push(url);
    return url.includes("page=2") ? page(reads.slice(3), url) : page(reads.slice(0, 3), "/v1/incidents/193?MinDate=20261219000000&page=2");
  } };
  const scanner = new StartDiscoveryScanner();
  const opts = { transport, from: "2026-12-19", until: "2026-12-19" };
  assert.equal((await scanner.scan([193], opts)).incidents.length, 6);
  assert.equal((await scanner.scan([193], opts)).incidents.length, 6);
  assert.ok(urls.every(url => /^\d{14}$/.test(new URL(url).searchParams.get("MinDate")!)));
  assert.equal(new URL(urls.at(-1)!).searchParams.get("MinDate"), "20261219095850");
});

test("CLI discovers with just race ID; default is read-only, explicit --live is idempotent", async () => {
  const storage = new InMemoryStorage();
  await storage.saveRace(race);
  for (const a of athletes) await storage.saveRaceAthlete(race.id, a);
  const reads = [...startReads(), ...courseReads()];
  const serials = [193, 290, 541, 543];
  const html = serials.map(s => `<tr><td><div class="Y">${s}</div></td><td><div class="time">2026-12-19 10:10:00</div></td><td>20</td></tr>`).join("");
  let htmlCalls = 0;
  const fetchFn = (async (url) => { htmlCalls++; return new Response(String(url).includes("status.php") ? html : ""); }) as typeof fetch;
  const transport = { fetchPage: async (url: string) => page(reads.filter(r => String(r.UnitId) === new URL(url).pathname.split("/").at(-1)), url) };
  const lines: string[] = [];
  const deps = { storage, fetchFn, emitTransport: transport, log: (s: string) => lines.push(s) };
  const summary = await runEmitDiscover(parseEmitDiscoverArgs([race.id, "--once", "--json"]), deps);
  assert.equal(summary.stations.length, 4);
  assert.equal(summary.startDiscovery?.scannedStations, 4);
  assert.equal(summary.apiIncidentsInserted, 0);
  assert.deepEqual((await storage.getRace(race.id))?.timers, []);
  assert.equal(JSON.parse(lines.at(-1)!).kind, "summary");
  const live = parseEmitDiscoverArgs([race.id, "--once", "--live", "--json"]);
  const first = await runEmitDiscover(live, deps);
  const second = await runEmitDiscover(live, deps);
  assert.equal(first.attachedSerials.length, 4);
  assert.ok(first.apiSignalsInserted > 0);
  assert.equal(second.apiSignalsInserted, 0);
  assert.equal(second.apiIncidentsInserted, 0);
  assert.equal(second.attachedSerials.length, 0);
  assert.deepEqual((await storage.listRaceAthletes(race.id)).map(a => a.tags), athletes.map(a => a.tags));
  const beforeWatch = htmlCalls;
  const waits: number[] = [];
  await runEmitDiscover(parseEmitDiscoverArgs([race.id, "--poll", "--max-polls", "2", "--json"]),
    { ...deps, sleepFn: async ms => { waits.push(ms); } });
  assert.deepEqual(waits, [3000], "live updates retain the normal 3s poll interval");
  assert.equal(htmlCalls - beforeWatch, 2, "advertised station discovery is not repeated every 3s");
});

test("UI tag edits and voids are replayed before selecting the discovery mode", async () => {
  const storage = new InMemoryStorage();
  await storage.saveRace(race);
  await storage.saveRaceAthlete(race.id, athletes[0]);
  const add = { v: 0 as const, id: "add-chip", ns: 1n, src: "operator" as const,
    op: "tag" as const, athleteId: athletes[0].id, add: ["4000"] };
  await storage.saveRaceEvent(race.id, add);
  const html = `<tr><td><div class="Y">193</div></td><td><div class="B">M</div></td><td><div class="E">10:00:00.400</div></td><td><div class="T">00:00:00.000</div></td><td><div class="N">4000</div></td><td><div class="C">0</div></td><td><div class="M">1</div></td><td><div class="time">2026-12-19 10:00:01</div></td></tr>`;
  const deps = { storage, today: "2026-12-19", fetchFn: (async () => new Response(html)) as typeof fetch,
    emitTransport: { fetchPage: async (url: string) => page(startReads(), url) }, log: () => {} };
  const opts = parseEmitDiscoverArgs([race.id, "--once"]);
  const edited = await runEmitDiscover(opts, deps);
  assert.equal(edited.watchedTags, 1);
  assert.deepEqual(edited.stations.map(s => s.serial), [193]);
  assert.equal(edited.startDiscovery, undefined);
  await storage.saveRaceEvent(race.id, { ...add, id: "remove-chip", ns: 2n, add: undefined, remove: ["4000"] });
  assert.ok((await runEmitDiscover(opts, deps)).startDiscovery);
  await storage.saveRaceEvent(race.id, { v: 0, id: "undo-remove", ns: 3n, src: "operator", op: "void", target: "remove-chip" });
  assert.equal((await runEmitDiscover(opts, deps)).watchedTags, 1);
  for (const a of athletes.slice(1)) await storage.saveRaceAthlete(race.id, a);
  const partial = await runEmitDiscover(opts, deps);
  assert.ok(partial.startDiscovery, "one edited tag must not disable schedule matching for a partial startlist");
  assert.equal(partial.stations[0]?.serial, 193);
  assert.deepEqual((await storage.getRaceAthlete(race.id, athletes[0].id))?.tags, []);
});
