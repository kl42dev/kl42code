// @effect-diagnostics nodeBuiltinImport:off -- the fixture uses a private Unix socket in a disposable home.
import * as NodeFS from "node:fs";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { serveHost } from "../host/main.ts";
import { hostSupported, resolveHostPaths } from "../paths.ts";
import { V1_OFFER } from "../protocol/management.ts";
import * as PeerProtocol from "../protocol/peer.ts";
import { connectHost } from "./hostClient.ts";

for (const variant of [
  "malformed",
  "wrong ID",
  "wrong management kind",
  "wrong session method",
] as const) {
  it.live.skipIf(!hostSupported)(`closes the client socket after a ${variant} reply`, () =>
    Effect.promise(async () => {
      using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeFS.realpathSync("/tmp"), "pd-"));
      const stateDir = NodePath.join(temp.path, "userdata");
      NodeFS.mkdirSync(stateDir, { mode: 0o700 });
      const roots = { baseDir: temp.path, stateDir };
      const instanceId = ProviderInstanceId.make("pi-client-test");
      const paths = resolveHostPaths(roots, instanceId);
      const host = await serveHost({
        paths: roots,
        instanceId,
        runtime: {
          pin: { id: "fixture", digest: "a".repeat(64) },
          piDurableVersion: "1.6.0",
          storage: { format: 2, writer: "1.6.0" },
        },
      });

      const makePeer = PeerProtocol.makeJsonlPeer;
      let caller: NodeNet.Socket | undefined;
      using _reply = vi.spyOn(PeerProtocol, "makeJsonlPeer").mockImplementation((socket) => {
        const peer = makePeer(socket);
        return {
          ...peer,
          send(value, flushed) {
            if (typeof value === "object" && value !== null && "kind" in value) {
              if (value.kind === "status" || value.kind === "session") caller = socket;
              if (variant === "wrong session method" && value.kind === "error" && "id" in value) {
                value = { kind: "session-reply", id: value.id, result: { method: "release" } };
              } else if (value.kind === "status-reply" && "id" in value) {
                value =
                  variant === "wrong ID"
                    ? { ...value, id: "wrong-request" }
                    : variant === "wrong management kind"
                      ? { kind: "detach-reply", id: value.id }
                      : { kind: "status-reply", id: "request" };
              }
            }
            peer.send(value, flushed);
          },
        };
      });

      try {
        const client = await connectHost(paths, host.record, V1_OFFER);
        try {
          const reply =
            variant === "wrong session method"
              ? client.request({
                  kind: "session",
                  id: "request",
                  generation: 1,
                  method: "inspect",
                  body: {
                    binding: {
                      storageId: "36dd99e0-2048-4cc7-92f9-5d6ae8fb7cdb",
                      conversationId: 1,
                    },
                  },
                })
              : client.request({ kind: "status", id: "request" });
          await expect(reply).rejects.toMatchObject({ code: "invalid-frame" });
          expect(caller?.destroyed).toBe(true);
        } finally {
          client.close();
          await client.closed;
        }
      } finally {
        host.stop();
        await host.finished;
      }
    }),
  );
}

it.live.skipIf(!hostSupported)("keeps the client open after a correlated host error", () =>
  Effect.promise(async () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeFS.realpathSync("/tmp"), "pd-"));
    const stateDir = NodePath.join(temp.path, "userdata");
    NodeFS.mkdirSync(stateDir, { mode: 0o700 });
    const roots = { baseDir: temp.path, stateDir };
    const instanceId = ProviderInstanceId.make("pi-client-test");
    const paths = resolveHostPaths(roots, instanceId);
    const host = await serveHost({
      paths: roots,
      instanceId,
      runtime: {
        pin: { id: "fixture", digest: "a".repeat(64) },
        piDurableVersion: "1.6.0",
        storage: { format: 2, writer: "1.6.0" },
      },
    });
    try {
      const client = await connectHost(paths, host.record, V1_OFFER);
      try {
        await expect(
          client.request({ kind: "detach", id: "request", generation: 1 }),
        ).rejects.toMatchObject({ code: "stale-controller" });
        await expect(client.status()).resolves.toMatchObject({
          instanceId,
          epoch: host.record.epoch,
        });
      } finally {
        client.close();
        await client.closed;
      }
    } finally {
      host.stop();
      await host.finished;
    }
  }),
);
