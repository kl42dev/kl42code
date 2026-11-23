// @effect-diagnostics nodeBuiltinImport:off -- the test drives Node socket buffer limits.
import * as NodeNet from "node:net";
import { expect, it, vi } from "vite-plus/test";

import { MAX_FRAME_BYTES } from "./jsonl.ts";
import { makeJsonlPeer } from "./peer.ts";

it.each([
  ["frames", "{}\n".repeat(33)],
  ["bytes", `${JSON.stringify("a".repeat(MAX_FRAME_BYTES - 2))}\n`.repeat(3)],
])("closes a peer after too many inbound %s", async (_kind, chunk) => {
  const socket = new NodeNet.Socket();
  const peer = makeJsonlPeer(socket);
  try {
    socket.emit("data", Buffer.from(chunk));
    expect(socket.destroyed).toBe(true);
    expect(() => peer.send({})).toThrow(expect.objectContaining({ code: "frame-limit" }));
  } finally {
    peer.close();
    await peer.closed;
  }
});

it("closes a peer when a pending write would exceed the outbound byte limit", async () => {
  const socket = new NodeNet.Socket();
  const peer = makeJsonlPeer(socket);
  using _buffered = vi
    .spyOn(socket, "writableLength", "get")
    .mockReturnValue(2 * (MAX_FRAME_BYTES + 1));
  try {
    expect(() => peer.send({})).toThrow(expect.objectContaining({ code: "frame-limit" }));
    expect(socket.destroyed).toBe(true);
  } finally {
    peer.close();
    await peer.closed;
  }
});
