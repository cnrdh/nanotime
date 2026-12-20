import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CODE_TO_OP,
  CODE_TO_SRC,
  decodeSignalFrame,
  encodeSignalFrame,
  encodeSpectatorFrame,
  viewSignalFrame,
  viewSpectatorFrame,
} from "./signal_binary.ts";
import { parseTimeSignal, type TimeSignalEvent } from "./signal_event.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../storage/sqlite.ts";

const makeFixtureEvents = (): TimeSignalEvent[] => {
  const baseNs = 1_797_068_090_898_000_000n;
  return [
    {
      v: 0,
      op: "pass",
      id: "emit:876200569:29534791",
      ns: baseNs,
      src: "emit",
      timer: "876200569",
      tag: "4348504",
      raw: "!29534791\tY876200569\tBM\tE12:34:50.898\tN4348504\tC248\tM12",
    },
    {
      v: 0,
      op: "start",
      id: "emit:876200569:6933476",
      ns: baseNs + 1_500_000_000n,
      src: "gate",
      timer: "876200569",
    },
    {
      v: 0,
      op: "pass",
      id: "emit:876200569:6933999",
      ns: baseNs + 2_123_456_789n, // sub-ms ns precision!
      src: "photocell",
      timer: "876200569",
      station: "finish",
    },
    {
      v: 0,
      op: "pass",
      id: "op:cam:01test",
      ns: baseNs + 2_500_000_000n,
      src: "camera",
      timer: "cam-1",
      bib: 42,
      athleteId: "8466964",
      by: "operator:che@example.com",
      note: "photo finish",
    },
    {
      v: 0,
      op: "gate",
      id: "emit:876200569:6933477",
      ns: baseNs + 3_000_000_000n,
      src: "gate",
      timer: "876200569",
      gate: "start",
      state: "release",
    },
    {
      v: 0,
      op: "tag",
      id: "op:tag:01test",
      ns: baseNs + 4_000_000_000n,
      src: "operator",
      by: "operator:che@example.com",
      athleteId: "8466964",
      add: ["4348504"],
      remove: ["9999999"],
    },
    {
      v: 0,
      op: "flag",
      id: "op:flag:01test",
      ns: baseNs + 5_000_000_000n,
      src: "operator",
      by: "operator:che@example.com",
      athleteId: "8466964",
      status: "DNS",
    },
    {
      v: 0,
      op: "void",
      id: "op:void:01test",
      ns: baseNs + 6_000_000_000n,
      src: "operator",
      by: "operator:che@example.com",
      target: "emit:876200569:29534791",
      note: "false read",
    },
    {
      v: 0,
      op: "raw",
      id: "emit:876200569:raw:1",
      ns: baseNs + 7_000_000_000n,
      src: "emit",
      timer: "876200569",
      tag: "BLE-AA:BB:CC",
      reason: "missing-timestamp",
      raw: "!1\tY876200569\tBM\tN0",
    },
  ];
};

test("NT0 encodeSignalFrame / decodeSignalFrame roundtrips all 7 TimeSignalEvent ops losslessly", () => {
  const input = makeFixtureEvents();
  const encoded = encodeSignalFrame(input, { includeRaw: false });
  const decoded = decodeSignalFrame(encoded);

  assert.strictEqual(decoded.length, input.length);
  for (let i = 0; i < input.length; i++) {
    const exp = { ...input[i] };
    // Non-op:raw inline raw is omitted by default
    if (exp.op !== "raw") delete exp.raw;
    const got = decoded[i];
    assert.strictEqual(got.ns, exp.ns, `ns mismatch at ${i}`);
    assert.deepStrictEqual(got, exp, `event mismatch at ${i}`);
  }
});

test("NT0 viewSignalFrame exposes zero-copy BigInt64Array/Uint32Array columns and handles unaligned slices", () => {
  const input = makeFixtureEvents();
  const encoded = encodeSignalFrame(input);
  const view = viewSignalFrame(encoded);

  assert.strictEqual(view.count, input.length);
  assert.strictEqual(view.ns.buffer, encoded.buffer); // true zero-copy!
  assert.strictEqual(view.subject.buffer, encoded.buffer);
  assert.strictEqual(view.ns[0], input[0].ns);
  assert.strictEqual(view.subject[0], 4348504);
  assert.strictEqual(view.timers[view.timerIdx[0]], "876200569");
  assert.strictEqual(CODE_TO_OP[view.opSrc[0] & 0x07], "pass");
  assert.strictEqual(CODE_TO_SRC[(view.opSrc[0] >>> 4) & 0x0f], "emit");
  assert.strictEqual(view.idMode, "seq");
  assert.strictEqual(view.seq?.[0], 29534791);

  // Camera pass encoded bib=42 with subjectIsBib flag
  assert.strictEqual(view.subject[3], 42);
  assert.strictEqual((view.opSrc[3] & 0x08) !== 0, true);

  // Unaligned slice (byteOffset = 3) still decodes cleanly
  const padded = new Uint8Array(encoded.byteLength + 3);
  padded.set(encoded, 3);
  const unalignedView = viewSignalFrame(padded.subarray(3));
  assert.strictEqual(unalignedView.ns[2], input[2].ns);
});

test("NT0 empty frame and hot-only mode roundtrip cleanly", () => {
  const empty = encodeSignalFrame([]);
  const emptyView = viewSignalFrame(empty);
  assert.strictEqual(emptyView.count, 0);
  assert.deepStrictEqual(decodeSignalFrame(empty), []);

  const passes: TimeSignalEvent[] = [
    {
      v: 0,
      op: "pass",
      id: "emit:876200569:1",
      ns: 1_797_068_090_898_000_000n,
      src: "emit",
      timer: "876200569",
      tag: "4348504",
    },
  ];
  const hot = encodeSignalFrame(passes, { includeIds: false });
  const v = viewSignalFrame(hot);
  assert.strictEqual(v.idMode, "none");
  assert.strictEqual(v.seq, null);
  assert.strictEqual(v.id128, null);
  assert.strictEqual(v.tailBytes, null);
  assert.strictEqual(v.ns[0], passes[0].ns);
  assert.strictEqual(v.subject[0], 4348504);
});

test("NT0 supports native 16-byte binary ULID and UUIDv7 ID columns losslessly", () => {
  const baseNs = 1_797_068_090_898_000_000n;
  const ulidEvents: TimeSignalEvent[] = [
    {
      v: 0,
      op: "pass",
      id: "01m9vcnt552sxg1jm4hz6r5hbp",
      ns: baseNs,
      src: "ble",
      timer: "esp32-1",
      tag: "4348504",
    },
    {
      v: 0,
      op: "pass",
      id: "01m9zqa0b2t4059d5ynjw670w1",
      ns: baseNs + 500_000_000n,
      src: "ble",
      timer: "esp32-1",
      tag: "4493458",
    },
    // Mixed custom ID in the same chunk gracefully falls back to sparse tail
    {
      v: 0,
      op: "void",
      id: "custom-op-id-1",
      ns: baseNs + 900_000_000n,
      src: "operator",
      target: "01m9vcnt552sxg1jm4hz6r5hbp",
    },
  ];
  const ulidBuf = encodeSignalFrame(ulidEvents);
  const ulidView = viewSignalFrame(ulidBuf);
  assert.strictEqual(ulidView.idMode, "ulid");
  assert.strictEqual(ulidView.id128?.byteLength, ulidEvents.length * 16);
  assert.deepStrictEqual(decodeSignalFrame(ulidBuf), ulidEvents);

  const uuidEvents: TimeSignalEvent[] = [
    {
      v: 0,
      op: "pass",
      id: "01945f2c-8a1b-7c3d-9e4f-123456789abc",
      ns: baseNs,
      src: "rfid",
      timer: "gate-a",
      tag: "1001",
    },
    {
      v: 0,
      op: "pass",
      id: "01945f2c-8a20-7000-8000-fedcba987654",
      ns: baseNs + 250_000_000n,
      src: "rfid",
      timer: "gate-a",
      tag: "1002",
    },
  ];
  const uuidBuf = encodeSignalFrame(uuidEvents);
  const uuidView = viewSignalFrame(uuidBuf);
  assert.strictEqual(uuidView.idMode, "uuid");
  assert.strictEqual(uuidView.tailBytes, null); // zero sparse tail!
  assert.deepStrictEqual(decodeSignalFrame(uuidBuf), uuidEvents);
});

test("NTS0 spectator frame encodes 12 B/pass zero-copy TypedArrays", () => {
  const baseNs = 1_797_068_090_898_000_000n;
  const rows = [
    { ns: baseNs, bib: 1, station: 0, kind: 1 },
    { ns: baseNs + 600_000_000_000n, bib: 1, station: 1, kind: 0 },
    { ns: baseNs + 1_234_567_890_000n, bib: 2133, station: 2, kind: 2 },
  ];
  const bytes = encodeSpectatorFrame(rows);
  assert.strictEqual(bytes.byteLength, 8 + rows.length * 12);
  const view = viewSpectatorFrame(bytes);
  assert.strictEqual(view.ns.buffer, bytes.buffer);
  assert.strictEqual(view.count, 3);
  assert.strictEqual(view.bib[2], 2133);
  assert.strictEqual(view.ns[2], rows[2].ns);
  assert.strictEqual(view.station[2], 2);
  assert.strictEqual(view.kind[2], 2);
});

test("parseTimeSignal upgrades legacy device field to timer and strips device", () => {
  const parsed = parseTimeSignal({
    v: 0,
    op: "pass",
    id: "emit:876300011:29530153",
    ns: "1797076043997000000",
    src: "emit",
    device: "876300011",
    tag: "4417978",
  });
  assert.strictEqual(parsed.timer, "876300011");
  assert.strictEqual("device" in parsed, false);
});

test("SqliteStorage startup migration rewrites legacy race_events device JSON key to timer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nt-timer-mig-"));
  const dbPath = join(dir, "test.db");
  try {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE race_events (
        race_id TEXT NOT NULL,
        id TEXT NOT NULL,
        ns TEXT NOT NULL,
        at TEXT NOT NULL,
        op TEXT NOT NULL,
        by TEXT NOT NULL,
        src TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (race_id, id)
      );
    `);
    rawDb.prepare(
      `INSERT INTO race_events (race_id, id, ns, at, op, by, src, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "01testrace0000000000000000",
      "gate-match:876200564:1",
      "1797076043997000000",
      "2026-12-20T10:00:00Z",
      "start",
      "gate:876200564",
      "gate",
      JSON.stringify({
        v: 0,
        op: "start",
        id: "gate-match:876200564:1",
        ns: "1797076043997000000",
        src: "gate",
        device: "876200564",
        athleteId: "a1",
      }),
    );
    rawDb.close();

    const storage = new SqliteStorage(dbPath);
    const events = await storage.listRaceEvents("01testrace0000000000000000");
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].timer, "876200564");
    assert.strictEqual("device" in events[0], false);
    storage.close();

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const row = verifyDb.prepare("SELECT data FROM race_events").get() as { data: string };
    const stored = JSON.parse(row.data) as Record<string, unknown>;
    assert.strictEqual(stored.timer, "876200564");
    assert.strictEqual("device" in stored, false);
    verifyDb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
