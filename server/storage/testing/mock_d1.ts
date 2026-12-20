import { DatabaseSync } from "node:sqlite";
import type {D1DatabaseLike,D1PreparedStatementLike,D1Result} from "../d1.ts";
export function createMockD1Database(schemaSql: string): {
  db: D1DatabaseLike;
  close: () => void;
  metrics: { calls: number; resultWrites: number; checkpointWrites: number; limit: number; failOnTagBatch: boolean };
} {
  const sqlite = new DatabaseSync(
    ":memory:",
    { readBigInts: true } as unknown as ConstructorParameters<
      typeof DatabaseSync
    >[1],
  );
  sqlite.exec(schemaSql);
  const metrics = { calls: 0, resultWrites: 0, checkpointWrites: 0, limit: Infinity, failOnTagBatch: false };
  const request = () => { if (++metrics.calls > metrics.limit) throw Error("Too many API requests by single Worker invocation"); };


  const coerceRow = <T>(row: Record<string, unknown>): T => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = typeof v === "bigint" ? Number(v) : v;
    }
    return out as T;
  };

  const makeStmt = (
    sql: string,
    bound: unknown[] = [],
  ): D1PreparedStatementLike & { _runSync: () => D1Result<unknown>; _sql: string } => ({
    _sql: sql,
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    first<T = Record<string, unknown>>(): Promise<T | null> {
      request();
      const row = sqlite.prepare(sql).get(...(bound as never[])) as
        | Record<string, unknown>
        | undefined;
      return Promise.resolve(row ? coerceRow<T>(row) : null);
    },
    _runSync(): D1Result<unknown> {
      const res = sqlite.prepare(sql).run(...(bound as never[]));
      if (sql.includes("INSERT INTO race_results")) metrics.resultWrites += Number(res.changes);
      if (sql.includes("INSERT INTO scoped_poll_checkpoints")) metrics.checkpointWrites += Number(res.changes);
      return {
        results: [],
        success: true,
        meta: { changes: Number(res.changes) },
      };
    },
    run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      request();
      const res = sqlite.prepare(sql).run(...(bound as never[]));
      if (sql.includes("INSERT INTO race_results")) metrics.resultWrites += Number(res.changes);
      if (sql.includes("INSERT INTO scoped_poll_checkpoints")) metrics.checkpointWrites += Number(res.changes);
      return Promise.resolve({
        results: [],
        success: true,
        meta: { changes: Number(res.changes) },
      });
    },
    all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      request();
      const rows = sqlite.prepare(sql).all(...(bound as never[])) as Array<
        Record<string, unknown>
      >;
      return Promise.resolve({
        results: rows.map((r) => coerceRow<T>(r)),
        success: true,
        meta: {},
      });
    },
  });

  const db: D1DatabaseLike = {
    prepare(query: string) {
      return makeStmt(query);
    },
    batch<T = unknown>(
      statements: D1PreparedStatementLike[],
    ): Promise<D1Result<T>[]> {
      request();
      if (metrics.failOnTagBatch && statements.some(s => (s as unknown as { _sql: string })._sql.includes("INSERT OR IGNORE INTO race_tag_signals"))) {
        metrics.failOnTagBatch = false;
        throw Error("Simulated interrupted signal batch");
      }
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements) {
          const s = stmt as D1PreparedStatementLike & {
            _runSync: () => D1Result<T>;
          };
          results.push(s._runSync());
        }
        sqlite.exec("COMMIT");
        return Promise.resolve(results);
      } catch (err) {
        try {
          sqlite.exec("ROLLBACK");
        } catch {
          // ignore
        }
        return Promise.reject(err);
      }
    },
  };

  return { db, metrics, close: () => sqlite.close() };
}
