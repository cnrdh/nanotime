import type { SignalChunk } from "../types.ts";

export type RacePhase = "upcoming" | "live" | "completed";
export type RaceWsAudience = "public" | "operator";
export type RaceWsRole = "public" | "athlete" | "operator";
export type RaceMetaReason =
  | "setup"
  | "startlist"
  | "sync"
  | "signal"
  | "lifecycle";

export type RaceWsServerEvent =
  | {
    type: "hello";
    raceId: string;
    status: RacePhase;
    public: boolean;
    latestSeq: number;
  }
  | {
    type: "chunks";
    raceId: string;
    audience: RaceWsAudience;
    chunks: SignalChunk[];
    latestSeq: number;
    status?: RacePhase;
  }
  | {
    type: "meta";
    raceId: string;
    audience: RaceWsAudience;
    status: RacePhase;
    public: boolean;
    reason: RaceMetaReason;
  };

export type RaceDoNotification =
  | {
    type: "chunks";
    raceId: string;
    audience: RaceWsAudience;
    chunks: SignalChunk[];
    latestSeq?: number;
    status?: RacePhase;
    public?: boolean;
  }
  | {
    type: "meta";
    raceId: string;
    audience: RaceWsAudience;
    status: RacePhase;
    public: boolean;
    reason: RaceMetaReason;
  };

export interface RaceLiveNotifier {
  notify(event: RaceDoNotification): Promise<void>;
}

export interface PersistedRaceDoState {
  raceId: string;
  status: RacePhase;
  public: boolean;
  publicLatestSeq: number;
  operatorLatestSeq: number;
}

export const RACE_DO_STATE_KEY = "raceState";
export const RACE_WS_PRIVATE_CLOSE_CODE = 4003;

export const NANOTIME_HEADER_PREFIX = "x-nanotime-";
export const HEADER_RACE_ID = "x-nanotime-race-id";
export const HEADER_ROLE = "x-nanotime-role";
export const HEADER_RACE_STATUS = "x-nanotime-race-status";
export const HEADER_RACE_PUBLIC = "x-nanotime-race-public";
export const HEADER_PUBLIC_LATEST_SEQ = "x-nanotime-public-latest-seq";
export const HEADER_OPERATOR_LATEST_SEQ = "x-nanotime-operator-latest-seq";

export const safeNotify = async (
  notifier: RaceLiveNotifier | undefined,
  event: RaceDoNotification,
): Promise<void> => {
  if (!notifier) return;
  try {
    await notifier.notify(event);
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "race_do_notify_failed",
        raceId: event.raceId,
        type: event.type,
        error: String(err),
      }),
    );
  }
};

export interface RaceDoStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}

export interface RaceWebSocketLike {
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  serializeAttachment?(attachment: unknown): void;
  deserializeAttachment?(): unknown;
}

export interface RaceDoContextLike<
  WS extends RaceWebSocketLike = RaceWebSocketLike,
> {
  storage: RaceDoStorageLike;
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
  acceptWebSocket(ws: WS, tags?: string[]): void;
  getWebSockets(tag?: string): WS[];
  setWebSocketAutoResponse?(pair: unknown): void;
}

export interface NanotimeRaceControllerOptions<
  WS extends RaceWebSocketLike = RaceWebSocketLike,
> {
  createWebSocketPair?: () => { client: WS; server: WS };
  createUpgradeResponse?: (client: WS) => Response;
  autoResponsePair?: unknown;
  skipAutoResponse?: boolean;
}

const parseRacePhaseHeader = (raw: string | null): RacePhase | null => {
  if (!raw) return null;
  switch (raw.trim()) {
    case "upcoming":
      return "upcoming";
    case "live":
      return "live";
    case "completed":
      return "completed";
    default:
      return null;
  }
};

const parseBooleanHeader = (raw: string | null): boolean | null => {
  if (!raw) return null;
  switch (raw.trim().toLowerCase()) {
    case "true":
      return true;
    case "false":
      return false;
    default:
      return null;
  }
};

const parseSeqHeader = (raw: string | null): number => {
  if (!raw) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
};

export class NanotimeRaceController<
  WS extends RaceWebSocketLike = WebSocket,
> {
  readonly #ctx: RaceDoContextLike<WS>;
  readonly #createWebSocketPair: () => { client: WS; server: WS };
  readonly #createUpgradeResponse: (client: WS) => Response;
  #state: PersistedRaceDoState | null = null;
  #loadPromise: Promise<PersistedRaceDoState | null> | null = null;

  constructor(
    ctx: RaceDoContextLike<WS>,
    opts: NanotimeRaceControllerOptions<WS> = {},
  ) {
    this.#ctx = ctx;
    this.#createWebSocketPair = opts.createWebSocketPair ?? (() => {
      const pair = new WebSocketPair();
      return {
        client: pair[0] as unknown as WS,
        server: pair[1] as unknown as WS,
      };
    });
    this.#createUpgradeResponse = opts.createUpgradeResponse ?? ((client) =>
      new Response(null, {
        status: 101,
        webSocket: client as unknown as WebSocket,
      } as ResponseInit));

    if (!opts.skipAutoResponse && this.#ctx.setWebSocketAutoResponse) {
      if (opts.autoResponsePair !== undefined) {
        this.#ctx.setWebSocketAutoResponse(opts.autoResponsePair);
      } else if (typeof WebSocketRequestResponsePair === "function") {
        this.#ctx.setWebSocketAutoResponse(
          new WebSocketRequestResponsePair("ping", "pong"),
        );
      }
    }

    if (this.#ctx.blockConcurrencyWhile) {
      this.#loadPromise = this.#ctx.blockConcurrencyWhile(() =>
        this.#loadFromStorage()
      );
    }
  }

  async #loadFromStorage(): Promise<PersistedRaceDoState | null> {
    const stored = await this.#ctx.storage.get<PersistedRaceDoState>(
      RACE_DO_STATE_KEY,
    );
    this.#state = stored ?? null;
    return this.#state;
  }

  async #ensureState(): Promise<PersistedRaceDoState | null> {
    if (this.#state !== null) return this.#state;
    if (!this.#loadPromise) {
      this.#loadPromise = this.#loadFromStorage();
    }
    return await this.#loadPromise;
  }

  async getState(): Promise<PersistedRaceDoState | null> {
    const state = await this.#ensureState();
    return state ? { ...state } : null;
  }

  #safeSend(ws: WS, payload: string): void {
    try {
      ws.send(payload);
    } catch {
      try {
        ws.close(1011, "Send failed");
      } catch {
        // Ignore already-closed sockets
      }
    }
  }

  #broadcast(
    audience: RaceWsAudience,
    payload: string,
    includeAthletes = false,
  ): void {
    const targets = new Set<WS>(this.#ctx.getWebSockets("operator"));
    if (audience === "public") {
      for (const ws of this.#ctx.getWebSockets("public")) {
        targets.add(ws);
      }
      for (const ws of this.#ctx.getWebSockets("athlete")) {
        targets.add(ws);
      }
    } else if (includeAthletes) {
      for (const ws of this.#ctx.getWebSockets("athlete")) {
        targets.add(ws);
      }
    }
    for (const ws of targets) {
      this.#safeSend(ws, payload);
    }
  }

  #closePublicSockets(): void {
    for (const ws of this.#ctx.getWebSockets("public")) {
      try {
        ws.close(RACE_WS_PRIVATE_CLOSE_CODE, "Race is private");
      } catch {
        // Ignore already-closed sockets
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: "Expected WebSocket upgrade" },
        { status: 426 },
      );
    }

    const stored = await this.#ensureState();
    const raceId = request.headers.get(HEADER_RACE_ID)?.trim() ||
      stored?.raceId ||
      "";
    const rawRole = request.headers.get(HEADER_ROLE)?.trim();
    let role: RaceWsRole;
    switch (rawRole) {
      case "operator":
        role = "operator";
        break;
      case "athlete":
        role = "athlete";
        break;
      default:
        role = "public";
        break;
    }
    const headerStatus = parseRacePhaseHeader(
      request.headers.get(HEADER_RACE_STATUS),
    );
    const headerPublic = parseBooleanHeader(
      request.headers.get(HEADER_RACE_PUBLIC),
    );
    const headerPubSeq = parseSeqHeader(
      request.headers.get(HEADER_PUBLIC_LATEST_SEQ),
    );
    const headerOpSeq = parseSeqHeader(
      request.headers.get(HEADER_OPERATOR_LATEST_SEQ),
    );

    const nextState: PersistedRaceDoState = {
      raceId,
      status: headerStatus ?? stored?.status ?? "live",
      public: headerPublic ?? stored?.public ?? true,
      publicLatestSeq: Math.max(stored?.publicLatestSeq ?? 0, headerPubSeq),
      operatorLatestSeq: Math.max(
        stored?.operatorLatestSeq ?? 0,
        headerOpSeq,
        headerPubSeq,
      ),
    };

    if (!nextState.public && role === "public") {
      return Response.json({ error: "Race not found" }, { status: 404 });
    }

    const changed = !stored ||
      stored.raceId !== nextState.raceId ||
      stored.status !== nextState.status ||
      stored.public !== nextState.public ||
      stored.publicLatestSeq !== nextState.publicLatestSeq ||
      stored.operatorLatestSeq !== nextState.operatorLatestSeq;

    if (changed) {
      await this.#ctx.storage.put(RACE_DO_STATE_KEY, nextState);
      this.#state = nextState;
      this.#loadPromise = Promise.resolve(nextState);
    }

    const { client, server } = this.#createWebSocketPair();
    server.serializeAttachment?.({ role, raceId: nextState.raceId });
    this.#ctx.acceptWebSocket(server, [role]);

    const hello: RaceWsServerEvent = {
      type: "hello",
      raceId: nextState.raceId,
      status: nextState.status,
      public: nextState.public,
      latestSeq: role === "operator"
        ? nextState.operatorLatestSeq
        : nextState.publicLatestSeq,
    };
    this.#safeSend(server, JSON.stringify(hello));

    return this.#createUpgradeResponse(client);
  }

  async notify(event: RaceDoNotification): Promise<void> {
    const stored = await this.#ensureState();
    const state: PersistedRaceDoState = stored
      ? { ...stored }
      : {
        raceId: event.raceId,
        status: event.type === "meta"
          ? event.status
          : (event.status ?? "live"),
        public: event.public !== undefined
          ? event.public
          : (event.type === "meta" ? event.public : true),
        publicLatestSeq: 0,
        operatorLatestSeq: 0,
      };

    if (!state.raceId) {
      state.raceId = event.raceId;
    }

    switch (event.type) {
      case "chunks": {
        const maxChunkSeq = event.chunks.reduce(
          (max, c) => (c.seq > max ? c.seq : max),
          0,
        );
        const incomingSeq = Math.max(event.latestSeq ?? 0, maxChunkSeq);
        if (event.status) {
          state.status = event.status;
        }
        if (event.public !== undefined && state.public !== false) {
          state.public = event.public;
        }
        const targetAudience: RaceWsAudience = event.audience;

        if (targetAudience === "public") {
          state.publicLatestSeq = Math.max(state.publicLatestSeq, incomingSeq);
        }
        state.operatorLatestSeq = Math.max(
          state.operatorLatestSeq,
          incomingSeq,
        );

        await this.#ctx.storage.put(RACE_DO_STATE_KEY, state);
        this.#state = state;
        this.#loadPromise = Promise.resolve(state);

        if (!state.public) {
          this.#closePublicSockets();
        }

        if (event.chunks.length > 0) {
          const frame: RaceWsServerEvent = {
            type: "chunks",
            raceId: event.raceId,
            audience: targetAudience,
            chunks: event.chunks,
            latestSeq: targetAudience === "public"
              ? state.publicLatestSeq
              : state.operatorLatestSeq,
            ...(event.status ? { status: event.status } : {}),
          };
          this.#broadcast(targetAudience, JSON.stringify(frame));
        }
        break;
      }
      case "meta": {
        state.status = event.status;
        state.public = event.public;
        await this.#ctx.storage.put(RACE_DO_STATE_KEY, state);
        this.#state = state;
        this.#loadPromise = Promise.resolve(state);

        if (!event.public) {
          this.#closePublicSockets();
        }

        const targetAudience: RaceWsAudience = event.public
          ? event.audience
          : "operator";
        const frame: RaceWsServerEvent = {
          type: "meta",
          raceId: event.raceId,
          audience: targetAudience,
          status: state.status,
          public: state.public,
          reason: event.reason,
        };
        this.#broadcast(targetAudience, JSON.stringify(frame), !state.public);
        break;
      }
    }
  }

  async webSocketMessage(
    ws: WS,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (message === "ping") {
      this.#safeSend(ws, "pong");
    }
  }

  async webSocketClose(
    ws: WS,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed sockets
    }
  }

  async webSocketError(ws: WS, _error: unknown): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Ignore already-closed sockets
    }
  }
}
