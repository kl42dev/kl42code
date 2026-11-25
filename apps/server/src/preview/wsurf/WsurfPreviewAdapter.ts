import type { PreviewAutomationRequest, PreviewAutomationResponse } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  bridgeError,
  HostBridgeConnection,
  isHostBridgeError,
  type HostBridgeEvent,
  type HostBridgeResult,
  readTabs,
} from "./HostBridgeClient.ts";
import {
  emptyStatus,
  OBSERVING_OPERATIONS,
  toHostCapabilities,
  toInvokePreview,
  toStatus,
  toToolResult,
  type WsurfThreadControl,
  WsurfUnsupportedInput,
} from "./WsurfPreviewMapping.ts";

const isUnsupportedInput = Schema.is(WsurfUnsupportedInput);

export interface WsurfBridgeConfig {
  readonly socketPath: string;
  readonly token: string;
}

export interface WsurfPreviewAdapterOptions {
  /** Rejects with a HostBridgeError when WSurf is not configured. */
  readonly config: () => Promise<WsurfBridgeConfig>;
  readonly handshakeTimeoutMs?: number;
  readonly onWarning?: (message: string, cause: unknown) => void;
}

type ResponseError = NonNullable<PreviewAutomationResponse["error"]>;
type Outcome =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: ResponseError };

const CLOSE_TIMEOUT_MS = 5_000;
const STATUS_SHAPED = new Set(["status", "open", "navigate", "dialog"]);

const controlError = (reason: string, message: string): ResponseError => ({
  _tag: "PreviewAutomationControlInterruptedError",
  message,
  detail: reason,
});

/** Broker error tags the server classifies; the rest carry WSurf's reason to the agent. */
const toResponseError = (cause: unknown): ResponseError => {
  if (isUnsupportedInput(cause)) {
    return { _tag: "WsurfUnsupportedInput", message: cause.message };
  }
  if (!isHostBridgeError(cause)) {
    return { _tag: "WsurfInternalError", message: "The WSurf preview host failed." };
  }
  switch (cause.code) {
    case "humanControl":
      return controlError("humanControl", cause.message);
    case "agentMismatch":
      return controlError("agentMismatch", cause.message);
    case "staleGeneration":
      return controlError("interrupted", cause.message);
    case "notFound":
      return { _tag: "PreviewAutomationTabNotFoundError", message: cause.message };
    case "timedOut":
      return { _tag: "PreviewAutomationTimeoutError", message: cause.message };
    case "unavailable":
    case "unauthorized":
    case "closed":
    case "protocol":
      return {
        _tag: "WsurfUnavailable",
        message: `WSurf Micro Window is unavailable: ${cause.message} Start WSurf, check the pairing token in Settings, or turn off the WSurf preview host.`,
      };
    default:
      return { _tag: `Wsurf.${cause.code}`, message: `WSurf: ${cause.message}` };
  }
};

/** Serves T3 preview requests from WSurf Agent Micro Windows over one host bridge connection. */
export class WsurfPreviewAdapter {
  private readonly options: WsurfPreviewAdapterOptions;
  private readonly controls = new Map<string, WsurfThreadControl>();
  private connection: HostBridgeConnection | null = null;
  private connecting: Promise<HostBridgeConnection> | null = null;
  private epoch = 0;

  constructor(options: WsurfPreviewAdapterOptions) {
    this.options = options;
  }

  control(threadId: string): WsurfThreadControl | undefined {
    return this.controls.get(threadId);
  }

  ownsTab(threadId: string, tabId: string): boolean {
    const control = this.controls.get(threadId);
    return (
      control !== undefined &&
      (control.tabId === tabId || control.tabs.some((tab) => tab.tabId === tabId))
    );
  }

  /** Drops the connection and everything learned from it; the next request reconnects. */
  reset(): void {
    this.epoch++;
    this.connecting = null;
    const connection = this.connection;
    this.connection = null;
    this.controls.clear();
    connection?.close();
  }

  async handle(request: PreviewAutomationRequest): Promise<Outcome> {
    try {
      return { ok: true, result: await this.run(request) };
    } catch (cause) {
      return { ok: false, error: toResponseError(cause) };
    }
  }

  /** Closes the thread's window; a missing window or one the user took over stays as it is. */
  async closeThread(threadId: string): Promise<void> {
    try {
      const connection = await this.connect();
      await connection.request("closeAgentWindow", { threadId }, { timeoutMs: CLOSE_TIMEOUT_MS });
      this.controls.delete(threadId);
    } catch (cause) {
      if (isHostBridgeError(cause)) {
        if (cause.code === "notFound") this.controls.delete(threadId);
        if (["notFound", "humanControl", "unavailable", "unauthorized"].includes(cause.code)) {
          return;
        }
      }
      this.options.onWarning?.("could not close the WSurf Agent Micro Window", cause);
    }
  }

  private async run(request: PreviewAutomationRequest): Promise<unknown> {
    const { operation } = request;
    const connection = await this.connect();
    const capabilities = toHostCapabilities(connection.capabilities, undefined);
    const invoke = toInvokePreview(operation, request.input);
    const observing = OBSERVING_OPERATIONS.has(operation);
    const control = this.controls.get(request.threadId);
    if (!observing && control?.owner === "human") {
      throw bridgeError("humanControl", "Window is under human control.");
    }
    if (!observing && control?.owner === "unclaimed") {
      throw bridgeError(
        "denied",
        "This WSurf window has no agent owner. Ask the user to hand it back in WSurf.",
      );
    }
    const call = (tabId: string | undefined) =>
      connection.request(
        "invokePreview",
        {
          threadId: request.threadId,
          ...(tabId === undefined ? {} : { tabId }),
          // Reads re-sync the agent; actions fail once after any Take Over or Hand Back.
          ...(!observing && control ? { expectedGeneration: control.observedGeneration } : {}),
          operation: invoke.operation,
          params: invoke.params,
        },
        { timeoutMs: request.timeoutMs },
      );
    const isNotFound = (cause: unknown) => isHostBridgeError(cause) && cause.code === "notFound";
    // A tab the agent did not name may have closed; WSurf then uses the window's active tab.
    const retryUntargeted = request.tabId !== undefined && request.tabIdExplicit !== true;
    const result: HostBridgeResult | null = await call(request.tabId)
      .catch((cause: unknown) => {
        if (isNotFound(cause) && retryUntargeted) return call(undefined);
        throw cause;
      })
      .catch((cause: unknown) => {
        if (isNotFound(cause) && operation === "status") return null;
        throw cause;
      });
    if (result === null) {
      this.controls.delete(request.threadId);
      return emptyStatus(capabilities);
    }
    this.learn(request.threadId, result, observing);
    if (operation === "close") {
      if (result.windowClosed === true) this.controls.delete(request.threadId);
      return toToolResult(operation, result, request.input);
    }
    if (!STATUS_SHAPED.has(operation)) return toToolResult(operation, result, request.input);
    // Navigate and dialog replies are partial; a status read completes them.
    const status =
      operation === "navigate" || operation === "dialog"
        ? await connection
            .request(
              "invokePreview",
              {
                threadId: request.threadId,
                ...(typeof result.tabId === "string" ? { tabId: result.tabId } : {}),
                operation: "status",
              },
              { timeoutMs: request.timeoutMs },
            )
            .catch(() => result)
        : result;
    return toStatus(
      status,
      this.controls.get(request.threadId),
      toHostCapabilities(connection.capabilities, status.capabilities ?? result.capabilities),
    );
  }

  private learn(threadId: string, result: HostBridgeResult, observing: boolean) {
    const previous = this.controls.get(threadId);
    const generation =
      typeof result.generation === "number" ? result.generation : previous?.generation;
    const windowId = typeof result.windowId === "string" ? result.windowId : previous?.windowId;
    if (generation === undefined || windowId === undefined) return;
    const owner =
      result.owner === "agent" || result.owner === "human" || result.owner === "unclaimed"
        ? result.owner
        : (previous?.owner ?? "agent");
    const next: WsurfThreadControl = {
      windowId,
      tabId: typeof result.tabId === "string" ? result.tabId : (previous?.tabId ?? null),
      owner,
      generation,
      observedGeneration: observing || !previous ? generation : previous.observedGeneration,
      tabs: previous?.tabs ?? [],
    };
    this.controls.set(threadId, next);
  }

  private onEvent(epoch: number, event: HostBridgeEvent) {
    if (epoch !== this.epoch) return;
    const previous = this.controls.get(event.payload.threadId);
    switch (event.event) {
      case "ownerChanged":
        this.controls.set(event.payload.threadId, {
          windowId: event.payload.windowId,
          tabId: event.payload.tabId || previous?.tabId || null,
          owner: event.payload.owner,
          generation: event.payload.generation,
          observedGeneration: previous?.observedGeneration ?? event.payload.generation,
          tabs: previous?.tabs ?? [],
        });
        return;
      case "tabsChanged":
        if (!previous) return;
        this.controls.set(event.payload.threadId, {
          ...previous,
          tabs: readTabs(event.payload.tabs),
        });
        return;
      case "windowClosed":
        if (previous?.windowId === event.payload.windowId) {
          this.controls.delete(event.payload.threadId);
        }
        return;
    }
  }

  private connect(): Promise<HostBridgeConnection> {
    if (this.connection && !this.connection.closed) return Promise.resolve(this.connection);
    if (this.connecting) return this.connecting;
    const epoch = this.epoch;
    const connecting = this.options.config().then((config) =>
      HostBridgeConnection.connect({
        socketPath: config.socketPath,
        token: config.token,
        host: "t3-code",
        ...(this.options.handshakeTimeoutMs === undefined
          ? {}
          : { handshakeTimeoutMs: this.options.handshakeTimeoutMs }),
        onEvent: (event) => this.onEvent(epoch, event),
        onClose: () => {
          if (epoch !== this.epoch) return;
          // Ownership may change while disconnected; relearn it from WSurf.
          this.connection = null;
          this.controls.clear();
        },
      }),
    );
    this.connecting = connecting;
    return connecting.then(
      (connection) => {
        if (this.connecting === connecting) this.connecting = null;
        if (epoch !== this.epoch) {
          connection.close();
          throw bridgeError("closed", "The WSurf preview host was reconfigured.");
        }
        this.connection = connection;
        return connection;
      },
      (cause: unknown) => {
        if (this.connecting === connecting) this.connecting = null;
        throw cause;
      },
    );
  }
}
