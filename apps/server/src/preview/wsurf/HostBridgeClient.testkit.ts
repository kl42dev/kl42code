// @effect-diagnostics nodeBuiltinImport:off - a real Unix socket speaking host-bridge.sock v1.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const MOCK_TOKEN = "paired-token-0123456789abcdef";

export interface MockRequest {
  readonly id: string;
  readonly op: string;
  readonly params: Record<string, unknown>;
}

export type MockReply =
  | { readonly result: Record<string, unknown> }
  | { readonly error: { readonly code: string; readonly message: string } }
  /** Never answered, so the client's cancel or timeout path runs. */
  | { readonly hang: true }
  /** Ends the connection instead of answering, as WSurf quitting mid-request does. */
  | { readonly drop: true };

export interface MockHostBridge {
  readonly socketPath: string;
  readonly hellos: ReadonlyArray<Record<string, unknown>>;
  readonly requests: ReadonlyArray<MockRequest>;
  /** Queues the replies for the next requests in order; unqueued requests get `{}`. */
  readonly reply: (...replies: ReadonlyArray<MockReply>) => void;
  readonly push: (event: string, payload: Record<string, unknown>) => void;
  /** Ends every open connection, as WSurf quitting does. */
  readonly dropConnections: () => void;
  readonly close: () => Promise<void>;
}

/** Listens on a fresh socket under the OS temp dir; Unix socket paths are limited to ~104 bytes. */
export const startMockHostBridge = async (
  options: { readonly token?: string } = {},
): Promise<MockHostBridge> => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wsurf-"));
  const socketPath = NodePath.join(directory, "host-bridge.sock");
  const hellos: Array<Record<string, unknown>> = [];
  const requests: MockRequest[] = [];
  const replies: MockReply[] = [];
  const sockets = new Set<NodeNet.Socket>();
  const authenticated = new Set<NodeNet.Socket>();
  const write = (socket: NodeNet.Socket, message: unknown) =>
    socket.write(`${JSON.stringify(message)}\n`);

  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      authenticated.delete(socket);
    });
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const message = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!authenticated.has(socket)) {
          hellos.push(message);
          if (
            message.wsurf !== "host-hello" ||
            message.v !== 1 ||
            message.token !== (options.token ?? MOCK_TOKEN)
          ) {
            write(socket, {
              ok: false,
              error: { code: "unauthorized", message: "Invalid or revoked pairing token." },
            });
            socket.end();
            return;
          }
          authenticated.add(socket);
          write(socket, {
            ok: true,
            v: 1,
            protocol: "wsurf-host-bridge",
            capabilities: {
              agentMicroWindow: true,
              backgroundPointer: true,
              vaultLoginPrompt: true,
              engines: ["chromium", "webkit"],
            },
          });
          continue;
        }
        const request = {
          id: String(message.id),
          op: String(message.op),
          params: (message.params ?? {}) as Record<string, unknown>,
        };
        requests.push(request);
        const reply = replies.shift() ?? { result: {} };
        if ("hang" in reply) continue;
        if ("drop" in reply) {
          socket.destroy();
          return;
        }
        write(
          socket,
          "error" in reply
            ? { id: request.id, ok: false, error: reply.error }
            : { id: request.id, ok: true, result: reply.result },
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  return {
    socketPath,
    hellos,
    requests,
    reply: (...next) => {
      replies.push(...next);
    },
    push: (event, payload) => {
      for (const socket of authenticated) write(socket, { event, payload });
    },
    dropConnections: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      NodeFS.rmSync(directory, { recursive: true, force: true });
    },
  };
};
