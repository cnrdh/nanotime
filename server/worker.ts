import { DurableObject } from "cloudflare:workers";
import {
  NanotimeRaceController,
  type RaceDoNotification,
} from "./durable_objects/nanotime_race.ts";
import workerApp, { type WorkerEnv } from "./worker_app.ts";

export class NanotimeRace extends DurableObject<WorkerEnv> {
  readonly #controller: NanotimeRaceController<WebSocket>;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
    this.#controller = new NanotimeRaceController(this.ctx, {
      skipAutoResponse: true,
    });
  }

  override fetch(request: Request): Promise<Response> {
    return this.#controller.fetch(request);
  }

  async notify(event: RaceDoNotification): Promise<void> {
    await this.#controller.notify(event);
  }

  override webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    return this.#controller.webSocketMessage(ws, message);
  }

  override webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void> {
    return this.#controller.webSocketClose(ws, code, reason, wasClean);
  }

  override webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    return this.#controller.webSocketError(ws, error);
  }
}

export type { WorkerEnv };
export default workerApp;
