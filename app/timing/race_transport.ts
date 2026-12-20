import type { SignalChunk } from "../../server/types.ts";
import { wsApiUrl } from "../helpers/t0api.ts";
import type {
  RaceMachineFetchers,
  RacePhase,
  RaceWsServerEvent,
} from "./race_machine.ts";

const RACE_WS_PRIVATE_CLOSE_CODE = 4003;
const WS_PING_INTERVAL_MS = 30_000;
const WS_MAX_UNOPENED_FAILURES = 3;

export interface RaceTransportHost {
  getRaceId(): string;
  getPhase(): RacePhase;
  setPhase(phase: RacePhase): void;
  inferPhase(): RacePhase;
  getLastChunkSeq(): number;
  hasSeenChunks(): boolean;
  isHydrated(): boolean;
  setConnected(connected: boolean): void;
  notify(): void;
  runSyncOnce(
    fetchers: RaceMachineFetchers,
    signal: AbortSignal,
  ): Promise<number>;
  runRefreshFromServer(
    fetchers: RaceMachineFetchers,
    reset: boolean,
    signal: AbortSignal,
  ): Promise<{ added: number; hadActivity: boolean }>;
  applyWsChunks(
    chunks: SignalChunk[],
    fetchers: RaceMachineFetchers,
    ensureCatchUp: () => Promise<boolean>,
    isStale: () => boolean,
  ): Promise<boolean>;
  applyWsMeta(
    event: Extract<RaceWsServerEvent, { type: "meta" }>,
    fetchers: RaceMachineFetchers,
    isStale: () => boolean,
  ): Promise<{
    isCompleted: boolean;
    needsRefresh: boolean;
    metaAlreadyFetched: boolean;
  } | null>;
  finalizeCompletedMetaAndChunks(
    fetchers: RaceMachineFetchers,
    opts: { metaAlreadyFetched?: boolean },
    isStale: () => boolean,
  ): Promise<boolean>;
}

/**
 * Owns live race network synchronization: WebSocket lifecycle, edge "ping"/"pong"
 * keepalive, jittered exponential reconnect backoff, `visibilitychange` suspend/resume,
 * polling fallback timers, and concurrent refresh/abort coordination.
 */
export class RaceTransport {
  readonly #host: RaceTransportHost;

  #timer: ReturnType<typeof setTimeout> | null = null;
  #ws: WebSocket | null = null;
  #wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #wsPingTimer: ReturnType<typeof setInterval> | null = null;
  #wsFailures = 0;
  #wsUnopenedFailures = 0;
  #wsFallback = false;
  #wsOpened = false;
  #wsHadDataSinceTick = false;
  #wsGeneration = 0;
  #runGen = 0;
  #visibilityGen = 0;
  #started = false;
  #pendingRefreshCount = 0;
  #pendingWsReconnect = false;
  #abort: AbortController | null = null;
  #inFlight = false;
  #inFlightPromise: Promise<number> | null = null;
  #stopped = false;
  #quietTicks = 0;
  #fetchers: RaceMachineFetchers | null = null;
  #onVisibilityChange: (() => void) | null = null;

  constructor(host: RaceTransportHost) {
    this.#host = host;
  }

  get transportMode(): "ws" | "polling" {
    return this.#wsFallback ? "polling" : "ws";
  }

  #canUseWebSocket(fetchers: RaceMachineFetchers): boolean {
    if (typeof fetchers.createWebSocket === "function") return true;
    if (typeof WebSocket !== "function") return false;
    return typeof window !== "undefined" ||
      typeof globalThis.location !== "undefined";
  }

  #stopPollTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #stopWsReconnectTimer(): void {
    if (this.#wsReconnectTimer !== null) {
      clearTimeout(this.#wsReconnectTimer);
      this.#wsReconnectTimer = null;
    }
  }

  #stopWsPingTimer(): void {
    if (this.#wsPingTimer !== null) {
      clearInterval(this.#wsPingTimer);
      this.#wsPingTimer = null;
    }
  }

  #detachWebSocket(): WebSocket | null {
    this.#stopWsPingTimer();
    const ws = this.#ws;
    this.#ws = null;
    this.#wsOpened = false;
    if (!ws) return null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    return ws;
  }

  #closeWebSocket(code = 1000, reason = ""): void {
    const ws = this.#detachWebSocket();
    if (!ws) return;
    try {
      ws.close(code, reason);
    } catch {
      // ignore already-closed sockets
    }
  }

  async syncOnce(fetchers: RaceMachineFetchers): Promise<number> {
    if (this.#inFlight || this.#stopped) return 0;
    if (this.#host.getPhase() === "completed" && this.#host.isHydrated()) {
      return 0;
    }

    this.#inFlight = true;
    const ac = new AbortController();
    this.#abort = ac;

    const run = async (): Promise<number> => {
      try {
        return await this.#host.runSyncOnce(fetchers, ac.signal);
      } finally {
        if (this.#abort === ac) {
          this.#inFlight = false;
          this.#inFlightPromise = null;
          this.#abort = null;
        }
      }
    };

    this.#inFlightPromise = run();
    return this.#inFlightPromise;
  }

  async #runCatchUpSync(): Promise<number> {
    if (this.#stopped || !this.#fetchers) return 0;
    if (this.#inFlight && this.#inFlightPromise) {
      await this.#inFlightPromise.catch(() => 0);
    }
    if (this.#stopped || !this.#fetchers) return 0;
    return await this.syncOnce(this.#fetchers);
  }

  async #finalizeCompletedRace(
    opts: { metaAlreadyFetched?: boolean } = {},
  ): Promise<void> {
    const fetchers = this.#fetchers;
    const runGen = this.#runGen;
    if (this.#stopped || !fetchers) return;

    if (fetchers.preferFreshManifest) {
      await this.refreshFromServer({ reset: false, fetchers });
      return;
    }

    const needsCatchUp = await this.#host.finalizeCompletedMetaAndChunks(
      fetchers,
      opts,
      () => this.#stopped || runGen !== this.#runGen,
    );
    if (this.#stopped || runGen !== this.#runGen) return;

    if (needsCatchUp) {
      await this.#runCatchUpSync();
    }
  }

  #startWsPingTimer(): void {
    this.#stopWsPingTimer();
    this.#wsHadDataSinceTick = false;
    const runGen = this.#runGen;
    this.#wsPingTimer = setInterval(() => {
      if (this.#stopped || !this.#ws || this.#ws.readyState !== 1) return;
      if (typeof document !== "undefined" && document.hidden) return;

      const currentPhase = this.#host.inferPhase();
      if (currentPhase === "completed") {
        this.#host.setPhase("completed");
        this.#stopWsReconnectTimer();
        this.#closeWebSocket(1000, "completed");
        void this.#finalizeCompletedRace().then(() => {
          if (!this.#stopped && runGen === this.#runGen) {
            this.#host.notify();
          }
        });
        return;
      }

      if (this.#wsHadDataSinceTick) {
        this.#wsHadDataSinceTick = false;
        return;
      }

      try {
        this.#ws.send("ping");
      } catch {
        // ignore send errors on closing socket
      }
    }, WS_PING_INTERVAL_MS);
  }

  #enterPollingFallback(): void {
    this.#wsFallback = true;
    this.#stopWsReconnectTimer();
    this.#closeWebSocket(1000, "fallback");
    this.#scheduleNext();
  }

  #scheduleWsReconnect(): void {
    if (
      this.#stopped ||
      !this.#started ||
      this.#host.getPhase() === "completed" ||
      this.#wsFallback ||
      !this.#fetchers
    ) {
      return;
    }
    if (typeof document !== "undefined" && document.hidden) return;
    this.#stopWsReconnectTimer();
    const attempt = Math.max(1, this.#wsFailures);
    const baseDelay = Math.min(30_000, 1_000 * 2 ** (attempt - 1));
    const delayMs = Math.round(baseDelay * (0.75 + 0.5 * Math.random()));
    const runGen = this.#runGen;
    const visGen = this.#visibilityGen;
    this.#wsReconnectTimer = setTimeout(() => {
      this.#wsReconnectTimer = null;
      if (
        this.#stopped ||
        runGen !== this.#runGen ||
        visGen !== this.#visibilityGen
      ) {
        return;
      }
      this.#connectWebSocket();
    }, delayMs);
  }

  #handleWsDisconnect(ws: WebSocket, code: number, reason: string): void {
    if (this.#stopped || this.#ws !== ws) return;
    const wasOpened = this.#wsOpened;
    this.#detachWebSocket();
    this.#host.setConnected(false);

    if (
      !this.#started ||
      this.#host.getPhase() === "completed" ||
      !this.#fetchers
    ) {
      this.#host.notify();
      return;
    }

    if (code === RACE_WS_PRIVATE_CLOSE_CODE) {
      this.#enterPollingFallback();
      this.#host.notify();
      return;
    }

    if (!wasOpened && reason.includes("501")) {
      this.#enterPollingFallback();
      this.#host.notify();
      return;
    }

    this.#wsFailures += 1;
    if (!wasOpened) {
      this.#wsUnopenedFailures += 1;
      if (this.#wsUnopenedFailures >= WS_MAX_UNOPENED_FAILURES) {
        this.#enterPollingFallback();
        this.#host.notify();
        return;
      }
    } else {
      this.#wsUnopenedFailures = 0;
    }

    this.#host.notify();
    this.#scheduleWsReconnect();
  }

  async #handleWsMessage(
    ws: WebSocket,
    gen: number,
    rawData: unknown,
  ): Promise<void> {
    if (typeof rawData !== "string" || rawData === "pong") return;
    let event: RaceWsServerEvent;
    try {
      event = JSON.parse(rawData) as RaceWsServerEvent;
    } catch {
      return;
    }
    if (!event || typeof event !== "object") return;
    if (this.#stopped || this.#ws !== ws || gen !== this.#wsGeneration) return;

    const runGen = this.#runGen;
    const isStale = () =>
      this.#stopped || gen !== this.#wsGeneration || runGen !== this.#runGen;

    switch (event.type) {
      case "hello": {
        this.#wsOpened = true;
        this.#wsFailures = 0;
        this.#wsUnopenedFailures = 0;
        this.#host.setConnected(true);

        if (event.status === "completed") {
          this.#host.setPhase("completed");
          this.#stopWsReconnectTimer();
          this.#closeWebSocket(1000, "completed");
          await this.#finalizeCompletedRace();
          if (!this.#stopped && runGen === this.#runGen) {
            this.#host.notify();
          }
          return;
        }

        this.#host.setPhase(event.status);
        if (
          event.latestSeq > this.#host.getLastChunkSeq() ||
          (!this.#host.hasSeenChunks() && event.latestSeq > 0)
        ) {
          await this.#runCatchUpSync();
          if (isStale()) return;
        }
        this.#host.notify();
        break;
      }
      case "chunks": {
        this.#wsHadDataSinceTick = true;
        const incoming = Array.isArray(event.chunks) ? event.chunks : [];
        if (this.#fetchers) {
          const ok = await this.#host.applyWsChunks(
            incoming,
            this.#fetchers,
            async () => {
              await this.#runCatchUpSync();
              return !isStale();
            },
            isStale,
          );
          if (!ok || isStale()) return;
        } else {
          this.#host.setConnected(true);
        }

        if (event.status === "completed") {
          this.#host.setPhase("completed");
          this.#stopWsReconnectTimer();
          this.#closeWebSocket(1000, "completed");
          await this.#finalizeCompletedRace();
          if (!this.#stopped && runGen === this.#runGen) {
            this.#host.notify();
          }
          return;
        }
        if (event.status) {
          this.#host.setPhase(event.status);
        }
        this.#host.notify();
        break;
      }
      case "meta": {
        this.#wsHadDataSinceTick = true;
        const fetchers = this.#fetchers;
        if (!fetchers) return;
        const metaResult = await this.#host.applyWsMeta(
          event,
          fetchers,
          isStale,
        );
        if (!metaResult || isStale()) return;

        if (metaResult.isCompleted) {
          this.#host.setPhase("completed");
          this.#stopWsReconnectTimer();
          this.#closeWebSocket(1000, "completed");
          await this.#finalizeCompletedRace({
            metaAlreadyFetched: metaResult.metaAlreadyFetched,
          });
          if (!this.#stopped && runGen === this.#runGen) {
            this.#host.notify();
          }
          return;
        }

        this.#host.setPhase(event.status);
        if (metaResult.needsRefresh) {
          await this.refreshFromServer({ reset: false, fetchers });
          if (isStale()) return;
        }
        this.#host.notify();
        break;
      }
      default:
        break;
    }
  }

  #connectWebSocket(): void {
    if (
      this.#stopped ||
      !this.#started ||
      this.#host.getPhase() === "completed" ||
      !this.#fetchers
    ) {
      return;
    }
    if (this.#wsFallback) {
      this.#scheduleNext();
      return;
    }
    if (typeof document !== "undefined" && document.hidden) {
      return;
    }
    if (!this.#canUseWebSocket(this.#fetchers)) {
      this.#enterPollingFallback();
      return;
    }

    this.#stopWsReconnectTimer();
    this.#closeWebSocket(1000, "reconnect");

    const url = wsApiUrl(`/race/${encodeURIComponent(this.#host.getRaceId())}/ws`);
    let ws: WebSocket;
    try {
      ws = this.#fetchers.createWebSocket
        ? this.#fetchers.createWebSocket(url)
        : new WebSocket(url);
    } catch {
      this.#enterPollingFallback();
      return;
    }

    const gen = ++this.#wsGeneration;
    this.#ws = ws;
    this.#wsOpened = false;

    ws.onopen = () => {
      if (this.#stopped || this.#ws !== ws || gen !== this.#wsGeneration) {
        return;
      }
      this.#wsOpened = true;
      this.#wsUnopenedFailures = 0;
      this.#host.setConnected(true);
      this.#startWsPingTimer();
      this.#host.notify();
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (this.#stopped || this.#ws !== ws || gen !== this.#wsGeneration) {
        return;
      }
      void this.#handleWsMessage(ws, gen, ev.data);
    };

    ws.onerror = () => {
      if (this.#stopped || this.#ws !== ws || gen !== this.#wsGeneration) {
        return;
      }
      this.#host.setConnected(false);
      queueMicrotask(() => {
        if (!this.#stopped && this.#ws === ws && gen === this.#wsGeneration) {
          this.#handleWsDisconnect(ws, 1006, "error");
        }
      });
    };

    ws.onclose = (ev: CloseEvent) => {
      if (this.#stopped || this.#ws !== ws || gen !== this.#wsGeneration) {
        return;
      }
      this.#handleWsDisconnect(ws, ev?.code ?? 1006, ev?.reason ?? "");
    };
  }

  async refreshFromServer(
    opts: { reset?: boolean; fetchers?: RaceMachineFetchers } = {},
  ): Promise<number> {
    const prevFetchers = this.#fetchers;
    if (opts.fetchers) {
      this.#fetchers = opts.fetchers;
    }
    if (this.#stopped || !this.#fetchers) return 0;

    const fetchersChanged = Boolean(
      opts.fetchers && opts.fetchers !== prevFetchers,
    );
    const shouldReconnectWs = Boolean(
      opts.reset || fetchersChanged || (opts.fetchers && !this.#ws),
    );
    this.#pendingWsReconnect = this.#pendingWsReconnect || shouldReconnectWs;
    if (opts.reset) {
      this.#runGen++;
    }
    if (opts.reset || opts.fetchers) {
      this.#wsFailures = 0;
      this.#wsUnopenedFailures = 0;
      this.#wsFallback = !this.#canUseWebSocket(this.#fetchers);
    }
    if (this.#started && shouldReconnectWs) {
      this.#wsGeneration++;
      this.#stopPollTimer();
      this.#stopWsReconnectTimer();
      this.#closeWebSocket(1000, "auth-upgrade");
    }

    this.#pendingRefreshCount++;
    try {
      while (this.#inFlight && this.#inFlightPromise) {
        await this.#inFlightPromise.catch(() => 0);
        if (this.#stopped || !this.#fetchers) return 0;
      }

      const fetchers = this.#fetchers;
      this.#inFlight = true;
      const ac = new AbortController();
      this.#abort = ac;

      const run = async (): Promise<number> => {
        try {
          const { added, hadActivity } = await this.#host.runRefreshFromServer(
            fetchers,
            Boolean(opts.reset),
            ac.signal,
          );
          if (hadActivity && !ac.signal.aborted) {
            this.#quietTicks = 0;
          }
          return added;
        } finally {
          if (this.#abort === ac) {
            this.#inFlight = false;
            this.#inFlightPromise = null;
            this.#abort = null;
          }
        }
      };

      this.#inFlightPromise = run();
      return await this.#inFlightPromise;
    } finally {
      this.#pendingRefreshCount--;
      if (this.#pendingRefreshCount === 0) {
        const reconnect = this.#pendingWsReconnect;
        this.#pendingWsReconnect = false;
        if (this.#started && !this.#stopped) {
          if (this.#host.getPhase() === "completed") {
            this.#stopPollTimer();
            this.#stopWsReconnectTimer();
            this.#closeWebSocket(1000, "completed");
          } else if (reconnect) {
            if (this.#wsFallback) {
              this.#scheduleNext();
            } else if (typeof document === "undefined" || !document.hidden) {
              this.#connectWebSocket();
            }
          }
        }
      }
    }
  }

  async resetAndRefresh(fetchers?: RaceMachineFetchers): Promise<number> {
    return this.refreshFromServer({ reset: true, fetchers });
  }

  handlePhaseTransition(
    nextPhase: RacePhase,
    resetHydrated: () => void,
  ): void {
    if (!this.#fetchers || this.#inFlight) return;
    if (nextPhase === "completed") {
      this.#stopPollTimer();
      this.#stopWsReconnectTimer();
      this.#closeWebSocket(1000, "completed");
      if (!this.#host.isHydrated()) {
        void this.syncOnce(this.#fetchers);
      }
    } else if (
      this.#started &&
      this.#ws &&
      this.#ws.readyState === 1 &&
      !this.#wsFallback
    ) {
      resetHydrated();
      this.#quietTicks = 0;
      void this.syncOnce(this.#fetchers);
    } else {
      resetHydrated();
      this.start(this.#fetchers);
    }
  }

  #nextPollDelayMs(): number {
    if (this.#host.getPhase() === "upcoming") return 30_000;
    switch (true) {
      case this.#quietTicks <= 2:
        return 3_000;
      case this.#quietTicks <= 5:
        return 5_000;
      case this.#quietTicks <= 10:
        return 8_000;
      default:
        return 12_000;
    }
  }

  #scheduleNext(): void {
    if (
      this.#stopped ||
      this.#host.getPhase() === "completed" ||
      !this.#fetchers
    ) {
      return;
    }
    if (typeof document !== "undefined" && document.hidden) return;
    this.#stopPollTimer();
    const runGen = this.#runGen;
    const visGen = this.#visibilityGen;
    this.#timer = setTimeout(async () => {
      this.#timer = null;
      if (
        this.#stopped ||
        runGen !== this.#runGen ||
        visGen !== this.#visibilityGen ||
        this.#host.getPhase() === "completed" ||
        !this.#fetchers
      ) {
        return;
      }
      const added = await this.syncOnce(this.#fetchers);
      if (
        this.#stopped ||
        runGen !== this.#runGen ||
        visGen !== this.#visibilityGen
      ) {
        return;
      }
      this.#quietTicks = added > 0 || this.#host.getPhase() === "upcoming"
        ? 0
        : this.#quietTicks + 1;
      this.#scheduleNext();
    }, this.#nextPollDelayMs());
  }

  start(fetchers: RaceMachineFetchers): void {
    this.stop();
    this.#stopped = false;
    this.#started = true;
    this.#fetchers = fetchers;
    const runGen = ++this.#runGen;
    const visGen = ++this.#visibilityGen;
    this.#quietTicks = 0;
    this.#wsFailures = 0;
    this.#wsUnopenedFailures = 0;
    this.#wsFallback = !this.#canUseWebSocket(fetchers);

    if (typeof document !== "undefined") {
      this.#onVisibilityChange = () => {
        if (
          this.#stopped ||
          this.#host.getPhase() === "completed" ||
          !this.#fetchers
        ) {
          return;
        }
        if (document.hidden) {
          this.#visibilityGen++;
          this.#stopPollTimer();
          this.#stopWsReconnectTimer();
          this.#closeWebSocket(1000, "hidden");
        } else {
          const rGen = this.#runGen;
          const vGen = ++this.#visibilityGen;
          if (this.#host.inferPhase() === "completed") {
            this.#host.setPhase("completed");
            this.#stopPollTimer();
            this.#stopWsReconnectTimer();
            this.#closeWebSocket(1000, "completed");
            void this.#finalizeCompletedRace().then(() => {
              if (
                !this.#stopped &&
                rGen === this.#runGen &&
                vGen === this.#visibilityGen
              ) {
                this.#host.notify();
              }
            });
            return;
          }
          this.#quietTicks = 0;
          const activeFetchers = this.#fetchers;
          void this.syncOnce(activeFetchers).then(() => {
            if (
              this.#stopped ||
              rGen !== this.#runGen ||
              vGen !== this.#visibilityGen ||
              this.#host.getPhase() === "completed" ||
              this.#pendingRefreshCount > 0 ||
              (typeof document !== "undefined" && document.hidden)
            ) {
              return;
            }
            if (this.#wsFallback) {
              this.#scheduleNext();
            } else {
              this.#connectWebSocket();
            }
          });
        }
      };
      document.addEventListener("visibilitychange", this.#onVisibilityChange);
    }

    void this.syncOnce(fetchers).then((added) => {
      if (
        this.#stopped ||
        runGen !== this.#runGen ||
        visGen !== this.#visibilityGen ||
        this.#inFlight ||
        this.#pendingRefreshCount > 0
      ) {
        return;
      }
      if (added > 0) this.#quietTicks = 0;
      if (this.#host.getPhase() === "completed") {
        this.#closeWebSocket(1000, "completed");
        return;
      }
      if (this.#wsFallback) {
        this.#scheduleNext();
      } else if (typeof document === "undefined" || !document.hidden) {
        this.#connectWebSocket();
      }
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#started = false;
    this.#runGen++;
    this.#visibilityGen++;
    this.#wsGeneration++;
    this.#pendingWsReconnect = false;
    this.#stopPollTimer();
    this.#stopWsReconnectTimer();
    this.#closeWebSocket(1000, "stopped");
    this.#abort?.abort();
    this.#abort = null;
    this.#inFlight = false;
    this.#inFlightPromise = null;
    if (this.#onVisibilityChange && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.#onVisibilityChange);
      this.#onVisibilityChange = null;
    }
  }
}
