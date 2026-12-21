export const WATCH_LOG_DB_NAME = "nanotime-watch-logs";
export const WATCH_LOG_DB_VERSION = 1;
export const WATCH_LOG_STORE_NAME = "deviceLogs";

export interface WatchLogRecord {
  id: string;
  raceId: string;
  athleteId: string;
  fileName: string;
  byteLength: number;
  uploadedAt: string;
  rawText: string;
}

export interface SaveWatchLogInput {
  raceId: string;
  athleteId: string;
  fileName: string;
  byteLength?: number;
  uploadedAt?: string;
  rawText: string;
}

export const watchLogKey = (raceId: string, athleteId: string): string => {
  if (!raceId || !athleteId) {
    throw new Error("watchLogKey requires non-empty raceId and athleteId");
  }
  return `${raceId}:${athleteId}`;
};

const fallbackStore = new Map<string, WatchLogRecord>();

export const clearFallbackWatchLogs = (): void => {
  fallbackStore.clear();
};

const hasIndexedDb = (): boolean =>
  typeof globalThis.indexedDB !== "undefined" &&
  typeof globalThis.indexedDB.open === "function";

const openWatchLogDb = (): Promise<IDBDatabase | null> => {
  if (!hasIndexedDb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = globalThis.indexedDB.open(
        WATCH_LOG_DB_NAME,
        WATCH_LOG_DB_VERSION,
      );
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(WATCH_LOG_STORE_NAME)) {
          db.createObjectStore(WATCH_LOG_STORE_NAME, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
};

const runIdbTx = <T>(
  mode: IDBTransactionMode,
  op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<{ usedDb: boolean; result?: T }> =>
  openWatchLogDb().then((db) => {
    if (!db) return { usedDb: false };
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(WATCH_LOG_STORE_NAME, mode);
        const store = tx.objectStore(WATCH_LOG_STORE_NAME);
        const req = op(store);
        let value: T | undefined;
        req.onsuccess = () => {
          value = req.result;
        };
        tx.oncomplete = () => {
          db.close();
          resolve({ usedDb: true, result: value });
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error("IndexedDB transaction failed"));
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error("IndexedDB transaction aborted"));
        };
      } catch (err) {
        db.close();
        reject(err);
      }
    });
  });

const isNewerRecord = (
  candidate: WatchLogRecord,
  existing: WatchLogRecord,
): boolean => {
  const candidateMs = Date.parse(candidate.uploadedAt);
  const existingMs = Date.parse(existing.uploadedAt);
  if (Number.isFinite(candidateMs) && Number.isFinite(existingMs)) {
    return candidateMs >= existingMs;
  }
  return candidate.uploadedAt >= existing.uploadedAt;
};

export const saveWatchLog = async (
  input: SaveWatchLogInput,
): Promise<WatchLogRecord> => {
  const id = watchLogKey(input.raceId, input.athleteId);
  const record: WatchLogRecord = {
    id,
    raceId: input.raceId,
    athleteId: input.athleteId,
    fileName: input.fileName,
    byteLength:
      typeof input.byteLength === "number"
        ? input.byteLength
        : new TextEncoder().encode(input.rawText).byteLength,
    uploadedAt: input.uploadedAt ?? new Date().toISOString(),
    rawText: input.rawText,
  };

  try {
    const res = await runIdbTx("readwrite", (store) => store.put(record));
    if (res.usedDb) {
      fallbackStore.delete(id);
      return record;
    }
  } catch {
    // Fall back to in-memory store if IndexedDB write fails.
  }

  fallbackStore.set(id, record);
  return record;
};

export const getWatchLog = async (
  raceId: string,
  athleteId: string,
): Promise<WatchLogRecord | null> => {
  const id = watchLogKey(raceId, athleteId);
  const fallback = fallbackStore.get(id) ?? null;
  try {
    const res = await runIdbTx<WatchLogRecord | undefined>("readonly", (store) =>
      store.get(id),
    );
    if (res.usedDb) {
      const dbRecord = res.result ?? null;
      if (dbRecord && fallback) {
        return isNewerRecord(fallback, dbRecord) ? fallback : dbRecord;
      }
      return dbRecord ?? fallback;
    }
  } catch {
    // Fall back to in-memory store.
  }
  return fallback;
};

export const hasWatchLog = async (
  raceId: string,
  athleteId: string,
): Promise<boolean> => {
  const id = watchLogKey(raceId, athleteId);
  if (fallbackStore.has(id)) return true;
  try {
    const res = await runIdbTx<number>("readonly", (store) => store.count(id));
    if (res.usedDb) {
      return (res.result ?? 0) > 0;
    }
  } catch {
    // Fall back to in-memory store.
  }
  return false;
};

export const deleteWatchLog = async (
  raceId: string,
  athleteId: string,
): Promise<boolean> => {
  const id = watchLogKey(raceId, athleteId);
  let deleted = fallbackStore.delete(id);
  try {
    const res = await runIdbTx("readwrite", (store) => store.delete(id));
    if (res.usedDb) deleted = true;
  } catch {
    // Ignore IDB failure and rely on fallback deletion.
  }
  return deleted;
};
