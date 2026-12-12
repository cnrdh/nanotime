import { InMemoryStorage } from "./memory.ts";
import { SqliteStorage, type SqliteStorageOptions } from "./sqlite.ts";
import type { StorageBackend } from "./types.ts";

export type StorageKind = "deno-kv" | "sqlite" | "both" | "memory";

export interface CreateStorageOptions {
  kind: StorageKind;
  kvPath?: string;
  sqlitePath?: string;
  sqliteOptions?: SqliteStorageOptions;
}

export const defaultStorageKind = (): StorageKind =>
  typeof (globalThis as { Deno?: unknown }).Deno === "undefined"
    ? "sqlite"
    : "deno-kv";

export async function createStorage(
  options: CreateStorageOptions,
): Promise<StorageBackend> {
  switch (options.kind) {
    case "memory":
      return new InMemoryStorage();
    case "deno-kv": {
      const { DenoKvStorage } = await import("./deno_kv.ts");
      return await DenoKvStorage.open(options.kvPath);
    }
    case "sqlite":
      return new SqliteStorage(
        options.sqlitePath ?? "./t0.db",
        options.sqliteOptions,
      );
    case "both": {
      const [{ DenoKvStorage }, { DualStorage }] = await Promise.all([
        import("./deno_kv.ts"),
        import("./dual.ts"),
      ]);
      const kv = await DenoKvStorage.open(options.kvPath);
      const sqlite = new SqliteStorage(
        options.sqlitePath ?? "./t0.db",
        options.sqliteOptions,
      );
      return new DualStorage(kv, sqlite);
    }
  }
}
