import { InMemoryStorage } from "./memory.ts";
import { SqliteStorage, type SqliteStorageOptions } from "./sqlite.ts";
import type { StorageBackend } from "./types.ts";

export type StorageKind = "sqlite" | "memory";

export interface CreateStorageOptions {
  kind: StorageKind;
  sqlitePath?: string;
  sqliteOptions?: SqliteStorageOptions;
}

export const defaultStorageKind = (): StorageKind => "sqlite";

export async function createStorage(
  options: CreateStorageOptions,
): Promise<StorageBackend> {
  switch (options.kind) {
    case "memory":
      return new InMemoryStorage();
    case "sqlite":
      return new SqliteStorage(
        options.sqlitePath ?? "./t0.db",
        options.sqliteOptions,
      );
  }
}
