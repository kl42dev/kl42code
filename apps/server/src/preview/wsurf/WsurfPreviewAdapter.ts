import type {
  PreviewAutomationRequest,
  PreviewAutomationResponse,
  WsurfPreviewHostAccess,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  bridgeError,
  HostBridgeConnection,
  type HostBridgeError,
  isHostBridgeError,
  type HostBridgeEvent,
  type HostBridgeOwner,
  type HostBridgeResult,
  readTabs,
} from "./HostBridgeClient.ts";
import {
  emptyStatus,
  isObserving,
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
  readonly access: WsurfPreviewHostAccess;
}

export interface WsurfPreviewAdapterOptions {
  /** Rejects with a HostBridgeError when WSurf is not configured. */
  readonly config: () => Promise<WsurfBridgeConfig>;
  readonly handshakeTimeoutMs?: number;
}

type ResponseError = NonNullable<PreviewAutomationResponse["error"]>;
type Outcome =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: ResponseError };

const CLOSE_TIMEOUT_MS = 5_000;
const LIST_TIMEOUT_MS = 2_000;
const STATUS_SHAPED = new Set(["status", "open", "navigate", "dialog"]);
/** Closing cannot succeed later for these, so retrying cleanup would only repeat them. */
const SETTLED_CLOSE_CODES: ReadonlySet<string> = new Set([
  "notFound",
  "humanControl",
  "unavailable",
  "unauthorized",
]);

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
      return {
        _tag: "PreviewAutomationTimeoutError",
        message: cause.message,
        detail: { reason: cause.message },
      };
    case "forbidden":
      return {
        _tag: "Wsurf.forbidden",
        message: `WSurf: ${cause.message} The site's assistant setting in WSurf, or the WSurf access tier in T3 Settings, does not allow this. A window keeps its tier until it closes.`,
      };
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

const readOwner = (value: unknown): HostBridgeOwner | undefined =>
  value === "agent" || value === "human" || value === "unclaimed" ? value : undefined;

/** Serves T3 preview requests from WSurf Agent Micro Windows over one host bridge connection. */
export class WsurfPreviewAdapter {
  private readonly options: WsurfPreviewAdapterOptions;
  // Kept across reconnects: WSurf keeps the windows, and the agent's last observation still counts.
  private readonly controls = new Map<string, WsurfThreadControl>();
  private connection: HostBridgeConnection | null = null;
  private connecting: Promise<HostBridgeConnection> | null = null;
  private connectAbort: AbortController | null = null;
  /** Windows WSurf reported closed; a reply still in flight for one must not bring it back. */
  private readonly closedWindows = new Set<string>();
  /** Read with the connection; changing it in Settings resets the adapter. */
  private access: WsurfPreviewHostAccess = "control";
  private epoch = 0;

  constructor(options: WsurfPreviewAdapterOptions) {
    this.options = options;
  }

  /** Whether a tab belongs to the thread's window, asking WSurf when T3 has not seen it. */
  async ownsTab(threadId: string, tabId: string): Promise<boolean> {
    const known = (control = this.controls.get(threadId)) =>
      control !== undefined &&
      (control.tabId === tabId || control.tabs.some((tab) => tab.tabId === tabId));
    if (known()) return true;
    try {
      const connection = await this.connect();
      const listed = await connection.request(
        "listTabs",
        { threadId },
        { timeoutMs: LIST_TIMEOUT_MS },
      );
      this.learnTabs(threadId, readTabs(listed.tabs));
    } catch {
      // Unknown, not absent: let the request reach WSurf so its own error is what the agent sees.
      return true;
    }
    return known();
  }

  /** A new pairing or socket is another WSurf client: forget everything learned from the old one. */
  reset(): void {
    this.epoch++;
    this.connecting = null;
    this.connectAbort?.abort();
    this.connectAbort = null;
    this.closedWindows.clear();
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

  /**
   * Closes the thread's window. A missing window, one the user took over, or WSurf being
   * unavailable is final; other failures reject so thread cleanup can retry.
   */
  async closeThread(threadId: string): Promise<void> {
    try {
      const connection = await this.connect();
      await connection.request("closeAgentWindow", { threadId }, { timeoutMs: CLOSE_TIMEOUT_MS });
      this.controls.delete(threadId);
    } catch (cause) {
      if (isHostBridgeError(cause) && SETTLED_CLOSE_CODES.has(cause.code)) {
        if (cause.code === "notFound") this.controls.delete(threadId);
        return;
      }
      throw cause;
    }
  }

  private async run(request: PreviewAutomationRequest): Promise<unknown> {
    const { operation, threadId } = request;
    const connection = await this.connect();
    const capabilities = toHostCapabilities(connection.capabilities, undefined);
    const explicitTabId = request.tabIdExplicit === true ? request.tabId : undefined;
    const input = (request.input ?? {}) as Record<string, unknown>;
    const invoke = toInvokePreview(operation, input, this.access);
    // WSurf's open always reuses the window's active tab, so a named tab is loaded and read directly.
    if (operation === "open" && explicitTabId !== undefined) {
      if (input.open === true || input.show === true) {
        throw new WsurfUnsupportedInput({
          message:
            "WSurf Micro Window shows its window only when opening without a tabId. Omit tabId to show it, or omit open.",
        });
      }
      const navigated =
        input.url === undefined
          ? null
          : await this.invoke(connection, request, "navigate", { url: input.url }, explicitTabId);
      // An internal read: the agent has not looked at the page yet.
      return this.status(
        connection,
        { ...request, background: true },
        explicitTabId,
        capabilities,
        navigated,
      );
    }
    const result = await this.invoke(connection, request, invoke.operation, invoke.params);
    if (result === null) return emptyStatus(capabilities);
    if (operation === "close") {
      if (result.windowClosed === true) this.forgetWindow(threadId);
      return toToolResult(operation, result, input);
    }
    if (!STATUS_SHAPED.has(operation)) return toToolResult(operation, result, input);
    if (operation === "navigate" || operation === "dialog") {
      // These replies are partial; a status read completes them without re-syncing the agent.
      const tabId = typeof result.tabId === "string" ? result.tabId : undefined;
      return this.status(connection, { ...request, background: true }, tabId, capabilities, result);
    }
    return toStatus(
      result,
      this.controls.get(threadId),
      toHostCapabilities(connection.capabilities, result.capabilities),
    );
  }

  /** `applied` is an action that already ran; a failed read then reports it instead of failing. */
  private async status(
    connection: HostBridgeConnection,
    request: PreviewAutomationRequest,
    tabId: string | undefined,
    capabilities: ReturnType<typeof toHostCapabilities>,
    applied: HostBridgeResult | null = null,
  ) {
    const result = await this.invoke(connection, request, "status", {}, tabId, "status").catch(
      (cause: unknown) => {
        if (applied === null) throw cause;
        return applied;
      },
    );
    if (result === null) return emptyStatus(capabilities);
    return toStatus(
      result,
      this.controls.get(request.threadId),
      toHostCapabilities(connection.capabilities, result.capabilities),
    );
  }

  /** One `invokePreview`, with T3's ownership guard; `null` when an untargeted status finds no window. */
  private async invoke(
    connection: HostBridgeConnection,
    request: PreviewAutomationRequest,
    operation: string,
    params: Record<string, unknown>,
    tabId: string | undefined = request.tabId,
    t3Operation: PreviewAutomationRequest["operation"] = request.operation,
  ): Promise<HostBridgeResult | null> {
    const { threadId } = request;
    const observing = isObserving(t3Operation, operation === "status" ? {} : request.input);
    const control = this.controls.get(threadId);
    if (!observing && control?.owner === "human") {
      throw bridgeError("humanControl", "Window is under human control.");
    }
    // Opening creates or reuses the window itself, and closing uses no page refs.
    const usesRefs = !observing && t3Operation !== "close" && t3Operation !== "open";
    if (usesRefs && control === undefined) {
      // After a restart or reconnect to a new pairing T3 has no generation to guard refs with.
      throw bridgeError(
        "staleGeneration",
        "T3 has not seen this WSurf window yet. Take a preview_snapshot before acting.",
      );
    }
    if (!observing && control?.owner === "unclaimed") {
      throw bridgeError(
        "denied",
        "This WSurf window has no agent owner. Ask the user to hand it back in WSurf.",
      );
    }
    const call = (target: string | undefined) =>
      connection.request(
        "invokePreview",
        {
          threadId,
          ...(target === undefined ? {} : { tabId: target }),
          // Reads re-sync the agent; actions fail once after any Take Over or Hand Back.
          // Closing uses no page refs, so it needs no fresh look first.
          ...(!observing && t3Operation !== "close" && control
            ? { expectedGeneration: control.observedGeneration }
            : {}),
          operation,
          params,
        },
        { timeoutMs: request.timeoutMs },
      );
    const isNotFound = (cause: unknown): cause is HostBridgeError =>
      isHostBridgeError(cause) && cause.code === "notFound";
    const explicit = request.tabIdExplicit === true && tabId === request.tabId;
    let result: HostBridgeResult;
    try {
      result = await call(tabId);
    } catch (cause) {
      if (!isNotFound(cause)) throw cause;
      // A remembered tab may have closed; WSurf then uses the window's active tab.
      if (tabId !== undefined && !explicit) {
        try {
          result = await call(undefined);
        } catch (retryCause) {
          if (!isNotFound(retryCause) || operation !== "status") throw retryCause;
          this.forgetWindow(threadId);
          return null;
        }
      } else if (tabId === undefined && operation === "status") {
        this.forgetWindow(threadId);
        return null;
      } else {
        throw cause;
      }
    }
    // The agent sees an open's reply as its status, so it counts as a look.
    this.learn(
      threadId,
      result,
      (observing || t3Operation === "open") && request.background !== true,
    );
    return result;
  }

  private forgetWindow(threadId: string) {
    const windowId = this.controls.get(threadId)?.windowId;
    if (windowId) this.closedWindows.add(windowId);
    this.controls.delete(threadId);
  }

  private learn(threadId: string, result: HostBridgeResult, observed: boolean) {
    const previous = this.controls.get(threadId);
    const reported = typeof result.generation === "number" ? result.generation : undefined;
    const replyWindow = typeof result.windowId === "string" ? result.windowId : undefined;
    if (replyWindow !== undefined && this.closedWindows.has(replyWindow)) return;
    if (reported === undefined && previous === undefined) return;
    // Snapshot and action replies name no window; they come from the thread's current one.
    const sameWindow =
      previous !== undefined &&
      (replyWindow === undefined ||
        previous.windowId === null ||
        previous.windowId === replyWindow);
    // A reply sent before a newer ownerChanged must not roll the owner back.
    const newer = reported !== undefined && (!sameWindow || reported >= previous.generation);
    const generation = newer ? reported : previous!.generation;
    this.controls.set(threadId, {
      windowId: replyWindow ?? previous?.windowId ?? null,
      tabId: typeof result.tabId === "string" ? result.tabId : (previous?.tabId ?? null),
      owner:
        (newer ? readOwner(result.owner) : undefined) ?? (sameWindow ? previous.owner : "agent"),
      generation,
      // Only what the agent was shown counts: an older reply leaves it behind, so it re-reads.
      observedGeneration:
        observed && reported !== undefined
          ? reported
          : sameWindow
            ? previous.observedGeneration
            : generation - 1,
      tabs: sameWindow ? previous.tabs : [],
    });
  }

  private learnTabs(threadId: string, tabs: ReturnType<typeof readTabs>) {
    const previous = this.controls.get(threadId);
    const first = tabs[0];
    if (previous) {
      this.controls.set(threadId, { ...previous, tabs });
      return;
    }
    if (!first?.windowId || typeof first.generation !== "number") return;
    if (this.closedWindows.has(first.windowId)) return;
    // Learned without the agent looking, so its first action re-reads before acting.
    this.controls.set(threadId, {
      windowId: first.windowId,
      tabId: tabs.find((tab) => tab.active)?.tabId ?? first.tabId,
      owner: first.owner ?? "agent",
      generation: first.generation,
      observedGeneration: first.generation - 1,
      tabs,
    });
  }

  private onEvent(epoch: number, event: HostBridgeEvent) {
    if (epoch !== this.epoch) return;
    const { threadId } = event.payload;
    const previous = this.controls.get(threadId);
    switch (event.event) {
      case "ownerChanged": {
        if (this.closedWindows.has(event.payload.windowId)) return;
        const sameWindow =
          previous !== undefined &&
          (previous.windowId === null || previous.windowId === event.payload.windowId);
        if (sameWindow && event.payload.generation < previous.generation) return;
        this.controls.set(threadId, {
          windowId: event.payload.windowId,
          tabId: event.payload.tabId || (sameWindow ? previous.tabId : null),
          owner: event.payload.owner,
          generation: event.payload.generation,
          observedGeneration: sameWindow
            ? previous.observedGeneration
            : event.payload.generation - 1,
          tabs: sameWindow ? previous.tabs : [],
        });
        return;
      }
      case "tabsChanged":
        this.learnTabs(threadId, event.payload.tabs);
        return;
      case "windowClosed":
        this.closedWindows.add(event.payload.windowId);
        if (previous?.windowId === event.payload.windowId) this.controls.delete(threadId);
        return;
    }
  }

  private connect(): Promise<HostBridgeConnection> {
    if (this.connection && !this.connection.closed) return Promise.resolve(this.connection);
    if (this.connecting) return this.connecting;
    const epoch = this.epoch;
    const abort = new AbortController();
    this.connectAbort = abort;
    const stale = () => bridgeError("closed", "The WSurf preview host was reconfigured.");
    const connecting = this.options.config().then((config) => {
      // A settings change while the token was read must not open the old socket.
      if (epoch !== this.epoch) throw stale();
      this.access = config.access;
      return HostBridgeConnection.connect({
        socketPath: config.socketPath,
        token: config.token,
        host: "t3-code",
        signal: abort.signal,
        ...(this.options.handshakeTimeoutMs === undefined
          ? {}
          : { handshakeTimeoutMs: this.options.handshakeTimeoutMs }),
        onEvent: (event) => this.onEvent(epoch, event),
        onClose: () => {
          if (epoch === this.epoch) this.connection = null;
        },
      });
    });
    this.connecting = connecting;
    return connecting.then(
      (connection) => {
        if (this.connecting === connecting) this.connecting = null;
        if (epoch !== this.epoch) {
          connection.close();
          throw stale();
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
