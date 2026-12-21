import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  isChunkLoadError,
  recoverFromStaleChunk,
} from "./stale_chunk.ts";

describe("stale_chunk recovery", () => {
  it("recognizes browser dynamic-import and Vite preload errors", () => {
    assert.equal(
      isChunkLoadError(
        new TypeError(
          "Failed to fetch dynamically imported module: https://nanotime.app/assets/t0-race-abc.js",
        ),
      ),
      true,
    );
    assert.equal(
      isChunkLoadError(new TypeError("Importing a module script failed.")),
      true,
    );
    assert.equal(
      isChunkLoadError(
        new TypeError(
          "error loading dynamically imported module: https://nanotime.app/assets/t0-race-abc.js",
        ),
      ),
      true,
    );
    assert.equal(
      isChunkLoadError(new Error("Unable to preload CSS for /assets/x.css")),
      true,
    );
    assert.equal(isChunkLoadError(new Error("Network timeout")), false);
    assert.equal(isChunkLoadError(null), false);
  });

  it("reloads once per target URL and throttles within cooldown to prevent offline reload loops", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const navigated: string[] = [];
    const navigate = (href: string) => navigated.push(href);

    const url = "https://nanotime.app/race/01m9zqa0b2t4059d5ynjw670w1";

    // First stale-chunk hit reloads immediately
    assert.equal(
      recoverFromStaleChunk(url, { nowMs: 1_000, storage, navigate }),
      true,
    );
    assert.deepEqual(navigated, [url]);

    // Second hit inside cooldown is suppressed (avoids infinite reload loop when offline)
    assert.equal(
      recoverFromStaleChunk(url, { nowMs: 5_000, storage, navigate }),
      false,
    );
    assert.equal(navigated.length, 1);

    // Hit after cooldown expires is allowed again
    assert.equal(
      recoverFromStaleChunk(url, {
        nowMs: 1_000 + CHUNK_RELOAD_COOLDOWN_MS + 1,
        storage,
        navigate,
      }),
      true,
    );
    assert.equal(navigated.length, 2);
  });

  it("does not loop when sessionStorage throws", () => {
    const brokenStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
    };
    let called = false;
    assert.equal(
      recoverFromStaleChunk("https://nanotime.app/race/abc", {
        storage: brokenStorage,
        navigate: () => {
          called = true;
        },
      }),
      false,
    );
    assert.equal(called, false);
  });
});
