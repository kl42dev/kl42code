// @effect-diagnostics nodeBuiltinImport:off - the fixture's socket folder permissions.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import {
  HostBridgeConnection,
  type HostBridgeError,
  type HostBridgeEvent,
  resolveHostBridgeSocketPath,
} from "./HostBridgeClient.ts";
import { MOCK_TOKEN, startMockHostBridge } from "./HostBridgeClient.testkit.ts";

const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: HostBridgeError) => error,
  );

describe("HostBridgeConnection", () => {
  it("authenticates with host-hello and reads WSurf's capabilities", async () => {
    const bridge = await startMockHostBridge();
    try {
      const connection = await HostBridgeConnection.connect({
        socketPath: bridge.socketPath,
        token: MOCK_TOKEN,
      });
      expect(bridge.hellos).toEqual([
        { wsurf: "host-hello", v: 1, token: MOCK_TOKEN, host: "t3-code" },
      ]);
      expect(connection.capabilities).toEqual({
        agentMicroWindow: true,
        backgroundPointer: true,
        vaultLoginPrompt: true,
        engines: ["chromium", "webkit"],
      });
      connection.close();
    } finally {
      await bridge.close();
    }
  });

  it.each([
    [
      "a rejected token",
      "wrong-token-0123456789",
      "unauthorized",
      "WSurf rejected the pairing token.",
    ],
    [
      "a missing socket",
      null,
      "unavailable",
      "WSurf is not running, or its host bridge is not listening.",
    ],
  ] as const)(
    "fails clearly on %s without echoing the token",
    async (_name, token, code, message) => {
      const bridge = await startMockHostBridge();
      try {
        const error = await rejection(
          HostBridgeConnection.connect({
            socketPath: token === null ? `${bridge.socketPath}.missing` : bridge.socketPath,
            token: token ?? MOCK_TOKEN,
          }),
        );
        expect({ code: error.code, message: error.message }).toEqual({ code, message });
        expect(JSON.stringify(error)).not.toContain(token ?? MOCK_TOKEN);
      } finally {
        await bridge.close();
      }
    },
  );

  it("does not send the token to a socket in a folder others can write to", async () => {
    const bridge = await startMockHostBridge();
    try {
      NodeFS.chmodSync(NodePath.dirname(bridge.socketPath), 0o777);
      const error = await rejection(
        HostBridgeConnection.connect({ socketPath: bridge.socketPath, token: MOCK_TOKEN }),
      );
      expect(error.message).toContain("did not send the pairing token");
      expect(bridge.hellos).toEqual([]);
    } finally {
      await bridge.close();
    }
  });

  it("correlates replies by id, cancels one request, and delivers events in order", async () => {
    const bridge = await startMockHostBridge();
    const events: HostBridgeEvent[] = [];
    try {
      const connection = await HostBridgeConnection.connect({
        socketPath: bridge.socketPath,
        token: MOCK_TOKEN,
        onEvent: (event) => events.push(event),
      });
      bridge.reply({ hang: true }, { result: { tabs: [] } });
      const abort = new AbortController();
      const hanging = connection.request(
        "invokePreview",
        { threadId: "thread-1", operation: "wait_for" },
        { timeoutMs: 60_000, signal: abort.signal },
      );
      bridge.push("ownerChanged", {
        windowId: "w1",
        tabId: "t1",
        threadId: "thread-1",
        owner: "human",
        generation: 2,
      });
      await expect(
        connection.request("listTabs", { threadId: "thread-1" }, { timeoutMs: 60_000 }),
      ).resolves.toEqual({ tabs: [] });
      expect(events).toEqual([
        {
          event: "ownerChanged",
          payload: {
            windowId: "w1",
            tabId: "t1",
            threadId: "thread-1",
            owner: "human",
            generation: 2,
          },
        },
      ]);
      abort.abort();
      expect((await rejection(hanging)).code).toBe("cancelled");
      expect(bridge.requests.map(({ id, op }) => ({ id, op }))).toEqual([
        { id: "t3-1", op: "invokePreview" },
        { id: "t3-2", op: "listTabs" },
      ]);
      connection.close();
    } finally {
      await bridge.close();
    }
  });

  it("maps WSurf error replies and fails pending requests when WSurf goes away", async () => {
    const bridge = await startMockHostBridge();
    const closed: HostBridgeError[] = [];
    try {
      const connection = await HostBridgeConnection.connect({
        socketPath: bridge.socketPath,
        token: MOCK_TOKEN,
        onClose: (error) => closed.push(error),
      });
      bridge.reply(
        {
          error: {
            code: "staleGeneration",
            message: "Tab generation 3 does not match expected 1.",
          },
        },
        { hang: true },
      );
      const stale = await rejection(connection.request("invokePreview", {}, { timeoutMs: 60_000 }));
      expect({ code: stale.code, message: stale.message }).toEqual({
        code: "staleGeneration",
        message: "Tab generation 3 does not match expected 1.",
      });
      const pending = connection.request("invokePreview", {}, { timeoutMs: 60_000 });
      bridge.dropConnections();
      expect((await rejection(pending)).code).toBe("closed");
      expect(connection.closed).toBe(true);
      expect(closed.map((error) => error.code)).toEqual(["closed"]);
      expect((await rejection(connection.request("listTabs", {}, { timeoutMs: 1 }))).code).toBe(
        "closed",
      );
    } finally {
      await bridge.close();
    }
  });
});

describe("resolveHostBridgeSocketPath", () => {
  it("prefers the setting, then WSURF_HOST_BRIDGE_SOCKET, then WSurf's per-user default", () => {
    expect(
      resolveHostBridgeSocketPath(" /stage/host.sock ", { WSURF_HOST_BRIDGE_SOCKET: "/env" }),
    ).toBe("/stage/host.sock");
    expect(resolveHostBridgeSocketPath("", { WSURF_HOST_BRIDGE_SOCKET: "/env/host.sock" })).toBe(
      "/env/host.sock",
    );
    expect(resolveHostBridgeSocketPath("", {})).toMatch(
      /^\/tmp\/wsurf-mcp-\d+\/host-bridge\.sock$/,
    );
  });
});
