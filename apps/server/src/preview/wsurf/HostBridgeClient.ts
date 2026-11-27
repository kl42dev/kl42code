// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - socket callbacks run outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

/** Wire protocol v1 of WSurf's `host-bridge.sock`: newline-delimited JSON over a Unix socket. */
const HOST_BRIDGE_PROTOCOL = "wsurf-host-bridge";
const HOST_BRIDGE_VERSION = 1;
const HOST_BRIDGE_SOCKET_ENV = "WSURF_HOST_BRIDGE_SOCKET";
const HANDSHAKE_TIMEOUT_MS = 2_000;
const MAX_LINE_BYTES = 32 * 1024 * 1024;

const HOST_BRIDGE_ERROR_CODES = [
  "unauthorized",
  "invalidRequest",
  "invalidParams",
  "unknownOperation",
  "notFound",
  "denied",
  "forbidden",
  "unsupported",
  "agentMismatch",
  "humanControl",
  "staleGeneration",
  "actionFailed",
  "scriptError",
  "timedOut",
  "cancelled",
  "internalError",
] as const;
export type HostBridgeWireErrorCode = (typeof HOST_BRIDGE_ERROR_CODES)[number];
/** Wire codes plus the client-side failures that never reached WSurf. */
export type HostBridgeErrorCode = HostBridgeWireErrorCode | "unavailable" | "protocol" | "closed";

export class HostBridgeError extends Schema.TaggedError<HostBridgeError>()("HostBridgeError", {
  code: Schema.Literals([...HOST_BRIDGE_ERROR_CODES, "unavailable", "protocol", "closed"]),
  message: Schema.String,
}) {}

export const isHostBridgeError = Schema.is(HostBridgeError);

export const bridgeError = (code: HostBridgeErrorCode, message: string) =>
  new HostBridgeError({ code, message });

export type HostBridgeOwner = "agent" | "human" | "unclaimed";

export interface HostBridgeCapabilities {
  readonly agentMicroWindow: boolean;
  readonly backgroundPointer: boolean;
  readonly vaultLoginPrompt: boolean;
  readonly engines: ReadonlyArray<string>;
}

export interface HostBridgeTab {
  readonly tabId: string;
  readonly windowId?: string;
  readonly threadId?: string;
  readonly url?: string;
  readonly title?: string;
  readonly owner?: HostBridgeOwner;
  readonly generation?: number;
  readonly engine?: string;
  readonly loading?: boolean;
  readonly active?: boolean;
}

export type HostBridgeEvent =
  | {
      readonly event: "ownerChanged";
      readonly payload: {
        readonly windowId: string;
        readonly tabId: string;
        readonly threadId: string;
        readonly owner: HostBridgeOwner;
        readonly generation: number;
      };
    }
  | {
      readonly event: "tabsChanged";
      readonly payload: {
        readonly windowId: string;
        readonly threadId: string;
        readonly tabs: ReadonlyArray<HostBridgeTab>;
      };
    }
  | {
      readonly event: "windowClosed";
      readonly payload: { readonly windowId: string; readonly threadId: string };
    };

export type HostBridgeOperation =
  | "openAgentWindow"
  | "closeAgentWindow"
  | "setOwner"
  | "listTabs"
  | "invokePreview";

export type HostBridgeResult = Readonly<Record<string, unknown>>;

export interface HostBridgeConnectOptions {
  readonly socketPath: string;
  /** The paired client token. It is written to the socket and nowhere else. */
  readonly token: string;
  readonly host?: string;
  readonly handshakeTimeoutMs?: number;
  readonly onEvent?: (event: HostBridgeEvent) => void;
  readonly onClose?: (error: HostBridgeError) => void;
  /** Aborting before the hello is written means the token is never sent. */
  readonly signal?: AbortSignal;
}

export interface HostBridgeRequestOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/** The default WSurf path, `/tmp/wsurf-mcp-<uid>/host-bridge.sock`, unless configured or overridden. */
export const resolveHostBridgeSocketPath = (
  configured: string,
  env: NodeJS.ProcessEnv = process.env,
): string => {
  if (configured.trim() !== "") return configured.trim();
  const override = env[HOST_BRIDGE_SOCKET_ENV]?.trim();
  if (override) return override;
  const uid = NodeOS.userInfo().uid;
  return NodePath.join("/tmp", `wsurf-mcp-${uid}`, "host-bridge.sock");
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const isWireErrorCode = (value: unknown): value is HostBridgeWireErrorCode =>
  typeof value === "string" && (HOST_BRIDGE_ERROR_CODES as ReadonlyArray<string>).includes(value);

const readError = (value: unknown): HostBridgeError => {
  const error = asRecord(value);
  const code = isWireErrorCode(error?.code) ? error.code : "internalError";
  const message =
    typeof error?.message === "string" && error.message !== ""
      ? error.message
      : "WSurf reported an error.";
  return bridgeError(code, message);
};

const readCapabilities = (value: unknown): HostBridgeCapabilities => {
  const capabilities = asRecord(value) ?? {};
  return {
    agentMicroWindow: capabilities.agentMicroWindow === true,
    backgroundPointer: capabilities.backgroundPointer === true,
    vaultLoginPrompt: capabilities.vaultLoginPrompt === true,
    engines: Array.isArray(capabilities.engines)
      ? capabilities.engines.filter((engine): engine is string => typeof engine === "string")
      : [],
  };
};

const readEvent = (message: Record<string, unknown>): HostBridgeEvent | undefined => {
  const payload = asRecord(message.payload);
  if (!payload || typeof payload.threadId !== "string") return undefined;
  switch (message.event) {
    case "ownerChanged":
      return payload.owner === "agent" || payload.owner === "human" || payload.owner === "unclaimed"
        ? {
            event: "ownerChanged",
            payload: {
              windowId: String(payload.windowId ?? ""),
              tabId: String(payload.tabId ?? ""),
              threadId: payload.threadId,
              owner: payload.owner,
              generation: typeof payload.generation === "number" ? payload.generation : 0,
            },
          }
        : undefined;
    case "tabsChanged":
      return {
        event: "tabsChanged",
        payload: {
          windowId: String(payload.windowId ?? ""),
          threadId: payload.threadId,
          tabs: readTabs(payload.tabs),
        },
      };
    case "windowClosed":
      return {
        event: "windowClosed",
        payload: { windowId: String(payload.windowId ?? ""), threadId: payload.threadId },
      };
    default:
      return undefined;
  }
};

export const readTabs = (value: unknown): ReadonlyArray<HostBridgeTab> =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        const tab = asRecord(entry);
        return tab && typeof tab.tabId === "string" ? [tab as unknown as HostBridgeTab] : [];
      })
    : [];

/**
 * The token goes only to a socket this user owns, in a folder others cannot write to, so a
 * listener another user planted at the predictable /tmp path never receives it.
 */
const assertTrustedSocket = async (socketPath: string) => {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const missing = () =>
    bridgeError("unavailable", "WSurf is not running, or its host bridge is not listening.");
  const untrusted = () =>
    bridgeError(
      "unavailable",
      "The host bridge socket is not owned by this user, or its folder is writable by others, so T3 did not send the pairing token.",
    );
  const socket = await NodeFS.promises.lstat(socketPath).catch(() => null);
  if (socket === null) throw missing();
  if (!socket.isSocket() || socket.uid !== uid) throw untrusted();
  const folder = await NodeFS.promises.lstat(NodePath.dirname(socketPath)).catch(() => null);
  if (
    folder === null ||
    !folder.isDirectory() ||
    folder.uid !== uid ||
    (folder.mode & 0o022) !== 0
  ) {
    throw untrusted();
  }
};

interface Pending {
  readonly resolve: (result: HostBridgeResult) => void;
  readonly reject: (error: HostBridgeError) => void;
  readonly cleanup: () => void;
}

/** One authenticated connection. Close it, or let WSurf close it; it does not reconnect itself. */
export class HostBridgeConnection {
  readonly capabilities: HostBridgeCapabilities;
  private readonly socket: NodeNet.Socket;
  private readonly pending = new Map<string, Pending>();
  private readonly onEvent: ((event: HostBridgeEvent) => void) | undefined;
  private readonly onClose: ((error: HostBridgeError) => void) | undefined;
  private sequence = 0;
  private closedWith: HostBridgeError | null = null;

  private constructor(
    socket: NodeNet.Socket,
    capabilities: HostBridgeCapabilities,
    options: HostBridgeConnectOptions,
  ) {
    this.socket = socket;
    this.capabilities = capabilities;
    this.onEvent = options.onEvent;
    this.onClose = options.onClose;
  }

  get closed(): boolean {
    return this.closedWith !== null;
  }

  static async connect(options: HostBridgeConnectOptions): Promise<HostBridgeConnection> {
    await assertTrustedSocket(options.socketPath);
    const aborted = () => bridgeError("closed", "The host bridge connection was cancelled.");
    if (options.signal?.aborted) throw aborted();
    return new Promise((resolve, reject) => {
      const socket = NodeNet.createConnection({ path: options.socketPath });
      let buffer = "";
      let connection: HostBridgeConnection | null = null;
      let settled = false;
      const fail = (error: HostBridgeError) => {
        if (connection) return connection.shutdown(error);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      const timer = setTimeout(
        () => fail(bridgeError("timedOut", "WSurf did not answer the host bridge handshake.")),
        options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
      );
      const onAbort = () => fail(aborted());
      options.signal?.addEventListener("abort", onAbort, { once: true });
      socket.setEncoding("utf8");
      socket.once("connect", () => {
        if (options.signal?.aborted) return fail(aborted());
        socket.write(
          `${JSON.stringify({
            wsurf: "host-hello",
            v: HOST_BRIDGE_VERSION,
            token: options.token,
            host: options.host ?? "t3-code",
          })}\n`,
        );
      });
      socket.on("error", (cause: NodeJS.ErrnoException) => {
        const missing = cause.code === "ENOENT" || cause.code === "ECONNREFUSED";
        fail(
          bridgeError(
            missing ? "unavailable" : "closed",
            missing
              ? "WSurf is not running, or its host bridge is not listening."
              : "The WSurf host bridge connection failed.",
          ),
        );
      });
      socket.on("close", () =>
        fail(bridgeError("closed", "WSurf closed the host bridge connection.")),
      );
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.length > MAX_LINE_BYTES) {
          return fail(bridgeError("protocol", "WSurf sent an oversized message."));
        }
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (line === "") continue;
          let message: Record<string, unknown> | undefined;
          try {
            message = asRecord(JSON.parse(line));
          } catch {
            message = undefined;
          }
          if (!message) return fail(bridgeError("protocol", "WSurf sent malformed JSON."));
          if (connection) {
            connection.receive(message);
            continue;
          }
          if (message.ok !== true) {
            const error = readError(message.error);
            return fail(
              error.code === "unauthorized"
                ? bridgeError("unauthorized", "WSurf rejected the pairing token.")
                : error,
            );
          }
          if (message.protocol !== HOST_BRIDGE_PROTOCOL || message.v !== HOST_BRIDGE_VERSION) {
            return fail(
              bridgeError("protocol", "WSurf speaks an unsupported host bridge version."),
            );
          }
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          connection = new HostBridgeConnection(
            socket,
            readCapabilities(message.capabilities),
            options,
          );
          resolve(connection);
        }
      });
    });
  }

  request(
    op: HostBridgeOperation,
    params: Readonly<Record<string, unknown>>,
    options: HostBridgeRequestOptions,
  ): Promise<HostBridgeResult> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    if (options.signal?.aborted) {
      return Promise.reject(bridgeError("cancelled", "The request was cancelled."));
    }
    const id = `t3-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        // The protocol has no cancel; a late reply for this id is dropped.
        this.settle(id)?.reject(bridgeError("cancelled", "The request was cancelled."));
      };
      const timer = setTimeout(() => {
        this.settle(id)?.reject(
          bridgeError("timedOut", `WSurf did not answer ${op} in ${options.timeoutMs} ms.`),
        );
      }, options.timeoutMs);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
        },
      });
      this.socket.write(`${JSON.stringify({ id, op, params })}\n`);
    });
  }

  close(): void {
    this.shutdown(bridgeError("closed", "The host bridge connection was closed."));
  }

  private settle(id: string): Pending | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    entry.cleanup();
    return entry;
  }

  private receive(message: Record<string, unknown>) {
    if (typeof message.event === "string") {
      const event = readEvent(message);
      if (event) this.onEvent?.(event);
      return;
    }
    if (typeof message.id !== "string") return;
    const entry = this.settle(message.id);
    if (!entry) return;
    if (message.ok === true) entry.resolve(asRecord(message.result) ?? {});
    else entry.reject(readError(message.error));
  }

  private shutdown(error: HostBridgeError) {
    if (this.closedWith) return;
    this.closedWith = error;
    this.socket.destroy();
    for (const id of this.pending.keys()) this.settle(id)?.reject(error);
    this.onClose?.(error);
  }
}
