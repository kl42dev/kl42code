// @effect-diagnostics nodeBuiltinImport:off -- the fixture drives a private Unix socket in a disposable directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import {
  FactoryChallenge,
  FactoryReady,
  type FactoryOffer,
  type FactoryRequest,
  type FactoryResult,
} from "@t3tools/contracts/factoryProtocol";
import {
  decodeFrame,
  factoryTranscript,
  makeJsonlPeer,
  makeProof,
  MAX_FRAME_BYTES,
  serveFactoryTransport,
  type FactorySession,
} from "@t3tools/provider-pi-durable/factory-transport";
import { expect, it } from "vite-plus/test";

import { connectFactoryDaemon } from "./FactoryDaemonClient.ts";

const key = Buffer.alloc(32, 7);
const identity = { instanceId: "factory-fixture", epoch: "11111111-1111-4111-8111-111111111111" };
const daemonOffer: FactoryOffer = {
  protocol: { management: [1], data: [{ major: 1, minor: 0, features: ["capabilities"] }] },
  pin: { id: "factory-fixture-pin", digest: "a".repeat(64) },
  nativeSchema: 1,
  catalog: { read: [1], write: 1 },
};
const clientOffer: FactoryOffer = { ...daemonOffer, catalog: { read: [1] } };

async function startDaemon(resultOverride?: Partial<FactoryResult>) {
  const temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeFS.realpathSync("/tmp"), "f3-"));
  const socketPath = NodePath.join(temp.path, "f.sock");
  const calls: Array<{ request: FactoryRequest; session: FactorySession }> = [];
  const replies: Array<PromiseWithResolvers<void>> = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  const daemon = await serveFactoryTransport({
    socketPath,
    key,
    identity,
    offer: daemonOffer,
    async handle(request, session): Promise<FactoryResult> {
      calls.push({ request, session });
      const reply = Promise.withResolvers<void>();
      replies.push(reply);
      for (const waiter of waiters) if (waiter.count <= calls.length) waiter.resolve();
      await reply.promise;
      return {
        method: "capabilities",
        epoch: session.epoch,
        version: session.version,
        ...resultOverride,
      };
    },
  });
  const expected = { socketPath, key, ...identity, offer: clientOffer };
  return {
    socketPath,
    expected,
    calls,
    replies,
    called: (count: number) =>
      count <= calls.length
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ count, resolve })),
    daemon,
    async [Symbol.asyncDispose]() {
      await daemon.close();
      temp.remove();
    },
  };
}

async function authenticatedRawPeer(socketPath: string, offer = clientOffer) {
  const socket = NodeNet.createConnection(socketPath);
  const peer = makeJsonlPeer(socket);
  const hello = {
    kind: "hello",
    ...identity,
    nonce: NodeCrypto.randomBytes(32).toString("hex"),
    offer,
  };
  peer.send(hello);
  const challenge = decodeFrame(FactoryChallenge, await peer.read());
  const transcript = factoryTranscript(
    identity.instanceId,
    identity.epoch,
    hello.nonce,
    challenge.nonce,
    offer,
    challenge.offer,
  );
  const authenticate = { kind: "authenticate", proof: makeProof(key, "client", transcript) };
  peer.send(authenticate);
  const ready = decodeFrame(FactoryReady, await peer.read());
  return { socket, peer, hello, challenge, authenticate, ready };
}

it("negotiates the expected instance, epoch, protocol, features, schema and pin", async () => {
  await using fixture = await startDaemon();
  expect(NodeFS.statSync(fixture.socketPath).mode & 0o777).toBe(0o600);
  const client = await connectFactoryDaemon(fixture.expected);
  const version = { major: 1, minor: 0, features: ["capabilities"] };
  expect(client.agreement).toEqual({ state: "compatible", version });

  await expect(
    client.request({ method: "capabilities" }, AbortSignal.abort()),
  ).rejects.toMatchObject({
    code: "timeout",
  });
  const reply = client.request({ method: "capabilities" });
  await fixture.called(1);
  fixture.replies[0]?.resolve();
  expect(await reply).toEqual({ method: "capabilities", epoch: identity.epoch, version });
  expect(fixture.calls).toEqual([
    {
      request: expect.objectContaining({ method: "capabilities" }),
      session: { ...identity, version },
    },
  ]);
  client.close();
});

it.each([
  ["epoch", { epoch: "22222222-2222-4222-8222-222222222222" }],
  ["version", { version: { major: 1, minor: 2, features: ["capabilities"] } }],
  ["features", { version: { major: 1, minor: 0, features: [] } }],
] as const)("closes the session if the reply changes the negotiated %s", async (_name, change) => {
  await using fixture = await startDaemon(change);
  const client = await connectFactoryDaemon(fixture.expected);
  const reply = client.request({ method: "capabilities" });
  await fixture.called(1);
  fixture.replies[0]?.resolve();
  await expect(reply).rejects.toMatchObject({ code: "invalid-frame" });
  await client.closed;
  expect(fixture.calls).toHaveLength(1);
});

it.each([
  ["a different instance", { instanceId: "factory-other" }, "closed"],
  ["a different epoch", { epoch: "22222222-2222-4222-8222-222222222222" }, "closed"],
  ["a peer without the key", { key: Buffer.alloc(32, 8) }, "auth-failed"],
  [
    "an incompatible protocol",
    {
      offer: {
        ...clientOffer,
        protocol: { management: [1], data: [{ major: 2, minor: 0, features: [] }] },
      },
    },
    "incompatible-data",
  ],
  [
    "a different pin",
    { offer: { ...clientOffer, pin: { ...clientOffer.pin, digest: "b".repeat(64) } } },
    "incompatible-data",
  ],
  [
    "a different native schema",
    { offer: { ...clientOffer, nativeSchema: 2 } },
    "incompatible-data",
  ],
] as const)("refuses %s before any request", async (_name, change, code) => {
  await using fixture = await startDaemon();
  await expect(connectFactoryDaemon({ ...fixture.expected, ...change })).rejects.toMatchObject({
    code,
  });
  expect(fixture.calls).toEqual([]);
  const client = await connectFactoryDaemon(fixture.expected);
  expect(client.agreement.state).toBe("compatible");
  client.close();
});

it("refuses a replayed handshake, a repeated hello and a request after an incompatible ready", async () => {
  await using fixture = await startDaemon();
  const first = await authenticatedRawPeer(fixture.socketPath);
  expect(first.ready.agreement.state).toBe("compatible");

  const replay = makeJsonlPeer(NodeNet.createConnection(fixture.socketPath));
  replay.send(first.hello);
  const challenge = decodeFrame(FactoryChallenge, await replay.read());
  expect(challenge.nonce).not.toBe(first.challenge.nonce);
  replay.send(first.authenticate);
  await expect(replay.read()).rejects.toMatchObject({ code: "closed" });

  first.peer.send(first.hello);
  await expect(first.peer.read()).rejects.toMatchObject({ code: "closed" });

  const incompatible = await authenticatedRawPeer(fixture.socketPath, {
    ...clientOffer,
    nativeSchema: 2,
  });
  expect(incompatible.ready.agreement).toEqual({
    state: "incompatible",
    reason: "native-schema-mismatch",
  });
  incompatible.socket.write(
    `${JSON.stringify({ kind: "request", id: "late", method: "capabilities" })}\n`,
  );
  await expect(incompatible.peer.read()).rejects.toMatchObject({ code: "closed" });
  expect(fixture.calls).toEqual([]);
});

it("closes a peer that sends an oversized frame before or after authentication", async () => {
  await using fixture = await startDaemon();
  const oversized = Buffer.alloc(MAX_FRAME_BYTES + 1, 0x20);
  const anonymous = NodeNet.createConnection(fixture.socketPath);
  const anonymousClosed = new Promise((resolve) => anonymous.once("close", resolve));
  anonymous.write(oversized);
  await anonymousClosed;

  const { socket, peer } = await authenticatedRawPeer(fixture.socketPath);
  socket.write(oversized);
  await peer.closed;
  expect(fixture.calls).toEqual([]);

  const client = await connectFactoryDaemon(fixture.expected);
  expect(client.agreement.state).toBe("compatible");
  client.close();
});

it("keeps an acknowledged reply and fails an unacknowledged one closed when the daemon goes away", async () => {
  await using fixture = await startDaemon();
  const client = await connectFactoryDaemon(fixture.expected);
  const acknowledged = client.request({ method: "capabilities" });
  await fixture.called(1);
  fixture.replies[0]?.resolve();
  const result = await acknowledged;

  const pending = client.request({ method: "capabilities" });
  await fixture.called(2);
  await fixture.daemon.close();
  await expect(pending).rejects.toMatchObject({ code: "closed" });
  await client.closed;
  fixture.replies[1]?.resolve();

  expect(result.epoch).toBe(identity.epoch);
  await expect(client.request({ method: "capabilities" })).rejects.toMatchObject({
    code: "closed",
  });
  await expect(connectFactoryDaemon(fixture.expected)).rejects.toMatchObject({
    code: "unreachable",
  });
  expect(fixture.calls).toHaveLength(2);
});
