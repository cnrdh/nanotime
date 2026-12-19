import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parseRaceDeleteArgs, RACE_TABLES, runRaceDelete } from "./race_delete.ts";
import { cloudflareApi, createRaceDeleteRemote } from "./race_delete_remote.ts";

const prefix = "v0/race/r1/";
const otherKey = "v0/race/r10/meta.json";
const makeDb = (path = ":memory:") => {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE races (id TEXT PRIMARY KEY, data TEXT)");
  for (const table of RACE_TABLES) db.exec(`CREATE TABLE ${table} (race_id TEXT, data TEXT)`);
  return db;
};
const seed = (db: DatabaseSync, id: string) => {
  db.prepare("INSERT INTO races VALUES (?, ?)").run(id, JSON.stringify({ name: `Race ${id}` }));
  for (const table of RACE_TABLES) db.prepare(`INSERT INTO ${table} VALUES (?, 'row')`).run(id);
};
const json = (result: unknown, info?: unknown) => Response.json({ success: true, result, result_info: info });

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "nt-delete-test-"));
  const db = makeDb();
  const objects = new Set<string>();
  const calls: { method: string; path: string; body: unknown }[] = [];
  const logs: string[] = [];
  let confirmations = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    assert.equal(url.origin, "https://api.cloudflare.com");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-secret");
    assert.equal(init?.redirect, "error");
    calls.push({ method, path: url.pathname + url.search, body });
    if (url.pathname.endsWith("/query")) {
      if (body.sql.startsWith("SELECT")) {
        // Observed on production D1: the old eight-way UNION inventory fails.
        if ((body.sql.match(/\bUNION ALL\b/g) ?? []).length >= 7) {
          return Response.json({ success: false, errors: [{ code: 7500, message: "too many terms in compound SELECT" }] }, { status: 400 });
        }
        return json([{ success: true, results: db.prepare(body.sql).all() }]);
      }
      const results = [];
      db.exec("BEGIN");
      try {
        for (const sql of body.sql.split(";").filter((s: string) => s.trim())) {
          results.push({ success: true, results: [], meta: { changes: Number(db.prepare(sql).run().changes) } });
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return json(results);
    }
    assert.equal(new Headers(init?.headers).get("cf-r2-jurisdiction"), "eu");
    if (method === "GET") {
      assert.equal(url.searchParams.get("prefix"), prefix);
      assert.equal(url.searchParams.get("per_page"), "1000");
      const all = [...objects].filter((k) => k.startsWith(prefix)).sort();
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      const keys = all.slice(offset, offset + 1000);
      const more = offset + keys.length < all.length;
      return json(keys.map((key) => ({ key })), { is_truncated: more, ...(more ? { cursor: String(offset + keys.length) } : {}) });
    }
    assert.equal(method, "DELETE");
    assert.equal(url.search, ""); // Never use the dangerous prefix-delete endpoint.
    assert.equal(new Headers(init?.headers).get("cf-r2-data-catalog-check"), "true");
    for (const key of body) {
      assert.ok(key.startsWith(prefix));
      assert.ok(objects.delete(key));
    }
    return json(body.map((key: string) => ({ key })));
  };
  const remote = (fetcher = fetchImpl) => createRaceDeleteRemote({
    api: cloudflareApi({ type: "oauth", token: "test-secret" }, fetcher),
    accountId: "account", databaseId: "database", bucket: "nanotime", jurisdiction: "eu",
  });
  const opts = parseRaceDeleteArgs(["r1", "--env=production", "--sqlite", join(dir, "absent.db")]);
  const deps = {
    connectRemote: async () => remote(),
    confirm: async () => { confirmations++; return true; },
    log: (line: string) => logs.push(line),
  };
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, objects, calls, logs, opts, deps, remote, fetchImpl, confirmations: () => confirmations };
}

test("missing race checks D1 and R2 once, with no prompt, delete or misleading success", async (t) => {
  const f = fixture(t);
  f.objects.add(otherKey);
  seed(f.db, "r10");
  await runRaceDelete(f.opts, f.deps);
  assert.equal(f.calls.length, 2);
  assert.equal(f.confirmations(), 0);
  assert.match(f.logs.join("\n"), /Nothing to delete/);
  assert.doesNotMatch(f.logs.join("\n"), /Deleted|DANGER/);
  assert.ok(f.objects.has(otherKey));
});

test("existing race uses one D1 delete batch and one R2 batch; repeated delete is a no-op", async (t) => {
  const f = fixture(t);
  seed(f.db, "r1"); seed(f.db, "r10");
  for (const file of ["meta.json", "startlist.ndjson", "times.ndjson", "live.ndjson", "signal/chunk.nte0", "raw/emit/chunk.txt"]) f.objects.add(prefix + file);
  f.objects.add(otherKey);
  await runRaceDelete(f.opts, f.deps);
  assert.equal(f.calls.length, 4);
  assert.equal(f.confirmations(), 1);
  assert.deepEqual([...f.objects], [otherKey]);
  assert.match(f.logs.join("\n"), /Deleted 8 row/);
  assert.match(f.logs.join("\n"), /Deleted 6 object/);
  assert.equal(f.db.prepare("SELECT count(*) n FROM races WHERE id='r10'").get()!.n, 1);
  for (const table of RACE_TABLES) assert.equal(f.db.prepare(`SELECT count(*) n FROM ${table} WHERE race_id='r10'`).get()!.n, 1);
  f.calls.length = 0; f.logs.length = 0;
  await runRaceDelete(f.opts, f.deps);
  assert.equal(f.calls.length, 2);
  assert.equal(f.confirmations(), 1);
  assert.match(f.logs.join("\n"), /Nothing to delete/);
});

test("orphaned R2 objects are found without a race row or chunk index", async (t) => {
  const f = fixture(t);
  f.objects.add(prefix + "signal/unindexed.nte0");
  await runRaceDelete(f.opts, f.deps);
  assert.equal(f.objects.size, 0);
  assert.equal(f.calls.filter((c) => c.path.endsWith("/query")).length, 1);
  assert.equal(f.confirmations(), 1);
});

test("orphaned child rows are deleted even without a parent race", async (t) => {
  const f = fixture(t);
  f.db.exec("INSERT INTO race_results VALUES ('r1', 'orphan')");
  await runRaceDelete(f.opts, f.deps);
  assert.match(f.logs.join("\n"), /Deleted 1 row/);
  assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 0);
});

for (const mode of ["dry-run", "cancel"] as const) {
  test(`${mode} inventories without deleting`, async (t) => {
    const f = fixture(t);
    seed(f.db, "r1"); f.objects.add(prefix + "meta.json");
    if (mode === "dry-run") {
      await runRaceDelete({ ...f.opts, dryRun: true }, f.deps);
      assert.equal(f.confirmations(), 0);
    } else await assert.rejects(runRaceDelete(f.opts, { ...f.deps, confirm: async () => false }), /Aborted/);
    assert.equal(f.calls.length, 2);
    assert.equal(f.objects.size, 1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM races").get()!.n, 1);
  });
}

test("all pages are listed before mutation; more than 1000 keys use bounded batches", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 1001; i++) f.objects.add(prefix + `signal/${i}.nte0`);
  f.objects.add(prefix + "raw/emit/a % ø.txt");
  await runRaceDelete(f.opts, f.deps);
  const operations = f.calls.filter((c) => !c.path.endsWith("/query"));
  assert.deepEqual(operations.map((c) => c.method), ["GET", "GET", "DELETE", "DELETE"]);
  assert.deepEqual(operations.filter((c) => c.method === "DELETE").map((c) => (c.body as string[]).length), [1000, 2]);
  assert.equal(f.objects.size, 0);
});

for (const bad of ["auth", "partial", "cursor", "outside", "malformed"] as const) {
  test(`failed ${bad} inventory never prompts or deletes`, async (t) => {
    const f = fixture(t);
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes("/objects")) {
        if (bad === "auth") return Response.json({ success: false }, { status: 403 });
        if (bad === "partial") return Response.json({ success: false, result: [] });
        if (bad === "cursor") return json([], { is_truncated: true, cursor: "repeated" });
        if (bad === "outside") return json([{ key: otherKey }], { is_truncated: false });
        return json({ unexpected: [] });
      }
      return f.fetchImpl(input, init);
    };
    await assert.rejects(runRaceDelete(f.opts, { ...f.deps, connectRemote: async () => f.remote(fetcher) }));
    assert.equal(f.confirmations(), 0);
    assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 0);
  });
}

test("HTTP 200 with partial R2 deletion failure is an error, not a success message", async (t) => {
  const f = fixture(t);
  f.objects.add(prefix + "meta.json");
  const fetcher: typeof fetch = async (input, init) => init?.method === "DELETE"
    ? Response.json({ success: false, result: null, errors: [{ message: "locked" }] })
    : f.fetchImpl(input, init);
  await assert.rejects(runRaceDelete(f.opts, { ...f.deps, connectRemote: async () => f.remote(fetcher) }), /No complete success/);
  assert.doesNotMatch(f.logs.join("\n"), /Deleted/);
});

test("unconfirmed deleted keys and out-of-race deletion requests are rejected", async (t) => {
  const f = fixture(t);
  const remote = f.remote(async () => json([]));
  await assert.rejects(remote.deleteKeys(prefix, [prefix + "meta.json"]), /confirm every deletion/);
  await assert.rejects(remote.deleteKeys(prefix, [otherKey]), /outside/);
  await assert.rejects(remote.deleteKeys("", []), /Invalid race object prefix/);
});

test("D1 statement failure stops before R2 deletion", async (t) => {
  const f = fixture(t);
  seed(f.db, "r1"); f.objects.add(prefix + "meta.json");
  const fetcher: typeof fetch = async (input, init) => {
    const body = init?.body && JSON.parse(String(init.body));
    if (body?.sql?.startsWith("DELETE")) return json([{ success: false, results: [] }]);
    return f.fetchImpl(input, init);
  };
  await assert.rejects(runRaceDelete(f.opts, { ...f.deps, connectRemote: async () => f.remote(fetcher) }), /D1 query/);
  assert.equal(f.objects.size, 1);
  assert.doesNotMatch(f.logs.join("\n"), /Deleted/);
});

test("local deletion is transactional, preserves other races, and repeats without prompting", async (t) => {
  const f = fixture(t);
  const path = join(f.dir, "local.db");
  const db = makeDb(path);
  seed(db, "r1"); seed(db, "r10");
  db.close();
  const opts = { ...f.opts, remote: false, env: "local" as const, sqlite: path };
  const deps = { ...f.deps, connectRemote: async () => { throw new Error("Must stay local"); } };
  await runRaceDelete(opts, deps);
  const check = new DatabaseSync(path);
  assert.equal(check.prepare("SELECT count(*) n FROM races").get()!.n, 1);
  assert.equal(check.prepare("SELECT id FROM races").get()!.id, "r10");
  check.close();
  await runRaceDelete(opts, deps);
  assert.equal(f.confirmations(), 1);
});

test("failed local deletion rolls back all tables", async (t) => {
  const f = fixture(t);
  const path = join(f.dir, "local.db");
  const db = makeDb(path);
  seed(db, "r1");
  db.exec("CREATE TRIGGER block_delete BEFORE DELETE ON races BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  db.close();
  await assert.rejects(runRaceDelete({ ...f.opts, remote: false, env: "local", sqlite: path }, f.deps), /blocked/);
  const check = new DatabaseSync(path);
  for (const table of ["races", ...RACE_TABLES]) assert.equal(check.prepare(`SELECT count(*) n FROM ${table}`).get()!.n, 1);
  check.close();
});

test("API errors never echo a credential in the response body", async () => {
  const api = cloudflareApi({ type: "api_token", token: "test-secret" }, async () =>
    Response.json({ success: false, result: null, errors: [{ message: "test-secret" }] }, { status: 403 }));
  await assert.rejects(api("/accounts"), (err: Error) => !err.message.includes("test-secret"));
});


test("production R2 empty listing without pagination metadata is a verified no-op", async (t) => {
  const f = fixture(t);
  const fetcher: typeof fetch = async (input, init) => String(input).includes("/objects")
    ? Response.json({ success: true, errors: [], messages: [], result: [] })
    : f.fetchImpl(input, init);
  await runRaceDelete(f.opts, { ...f.deps, connectRemote: async () => f.remote(fetcher) });
  assert.equal(f.confirmations(), 0);
  assert.match(f.logs.join("\n"), /Nothing to delete/);
});

test("legacy R2 pages use start_after until empty, even for short pages", async (t) => {
  const f = fixture(t);
  const requested: (string | null)[] = [];
  const fetcher: typeof fetch = async (input) => {
    const after = new URL(String(input)).searchParams.get("start_after");
    requested.push(after);
    return json(after === null ? [{ key: prefix + "a" }] : after === prefix + "a" ? [{ key: prefix + "b" }] : []);
  };
  assert.deepEqual(await f.remote(fetcher).listKeys(prefix), [prefix + "a", prefix + "b"]);
  assert.deepEqual(requested, [null, prefix + "a", prefix + "b"]);
  await assert.rejects(f.remote(async () => json([{ key: prefix + "a" }])).listKeys(prefix), /did not advance/);
});
