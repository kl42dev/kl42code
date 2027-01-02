// @effect-diagnostics nodeBuiltinImport:off -- the Factory daemon listens on a private Node Unix socket.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import {
  FactoryAuthenticate,
  FactoryHello,
  FactoryRequest,
  type FactoryAgreement,
  type FactoryOffer,
  type FactoryReply,
  type FactoryResult,
} from "@t3tools/contracts/factoryProtocol";

import { statPath } from "./paths.ts";
import {
  authenticateProof,
  HostError,
  makeProof,
  negotiateVersions,
  sameRuntimePin,
} from "./protocol/management.ts";
import {
  decodeFrame,
  makeJsonlPeer,
  MANAGEMENT_TIMEOUT_MS,
  type JsonlPeer,
} from "./protocol/peer.ts";

export { checkSocket } from "./paths.ts";
export { MAX_FRAME_BYTES } from "./protocol/jsonl.ts";
export { authenticateProof, HostError, makeProof } from "./protocol/management.ts";
export { decodeFrame, makeJsonlPeer, MANAGEMENT_TIMEOUT_MS } from "./protocol/peer.ts";

const MAX_PEERS = 16;

const readsCatalog = (reader: FactoryOffer, writer: FactoryOffer) =>
  writer.catalog.write === undefined || reader.catalog.read.includes(writer.catalog.write);

export function negotiateFactory(client: FactoryOffer, host: FactoryOffer): FactoryAgreement {
  const incompatible = (reason: Extract<FactoryAgreement, { state: "incompatible" }>["reason"]) =>
    ({ state: "incompatible", reason }) as const;
  const { management, data } = negotiateVersions(client.protocol, host.protocol);
  if (management === null) return incompatible("no-common-management");
  if (data.state === "incompatible") return incompatible(data.reason);
  if (!sameRuntimePin(client.pin, host.pin)) return incompatible("pin-mismatch");
  if (client.nativeSchema !== host.nativeSchema) return incompatible("native-schema-mismatch");
  if (
    !readsCatalog(client, host) ||
    !readsCatalog(host, client) ||
    (client.catalog.write === undefined &&
      host.catalog.write === undefined &&
      !client.catalog.read.some((version) => host.catalog.read.includes(version)))
  ) {
    return incompatible("catalog-mismatch");
  }
  return { state: "compatible", version: data.version };
}

const offerContext = ({ pin, nativeSchema, catalog }: FactoryOffer) => [
  pin.id,
  pin.digest,
  nativeSchema,
  catalog.read,
  catalog.write ?? null,
];

/** The Pi host transcript, separated by its context and extended with the Factory offer facts. */
export function factoryTranscript(
  instanceId: string,
  epoch: string,
  clientNonce: string,
  hostNonce: string,
  clientOffer: FactoryOffer,
  hostOffer: FactoryOffer,
) {
  return {
    instanceId,
    epoch,
    clientNonce,
    hostNonce,
    clientOffer: clientOffer.protocol,
    hostOffer: hostOffer.protocol,
    context: ["t3-factory-transport-1", offerContext(clientOffer), offerContext(hostOffer)],
  };
}

export interface FactorySession {
  readonly instanceId: string;
  readonly epoch: string;
  readonly version: Extract<FactoryAgreement, { state: "compatible" }>["version"];
}

export interface FactoryTransportInput {
  readonly socketPath: string;
  readonly key: Uint8Array;
  readonly identity: { readonly instanceId: string; readonly epoch: string };
  readonly offer: FactoryOffer;
  readonly handle: (request: FactoryRequest, session: FactorySession) => Promise<FactoryResult>;
}

function checkPrivateDirectory(path: string) {
  const stat = statPath(path);
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new HostError({ code: "unsafe-path" });
  }
}

/** Serve one Factory instance's authenticated transport; the caller owns the lease and handlers. */
export async function serveFactoryTransport(input: FactoryTransportInput) {
  const { socketPath, key, identity, offer, handle } = input;
  if (key.length !== 32) throw new HostError({ code: "auth-failed" });
  checkPrivateDirectory(NodePath.dirname(socketPath));
  const peers = new Set<JsonlPeer>();

  async function servePeer(peer: JsonlPeer) {
    const signal = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS);
    const hello = decodeFrame(FactoryHello, await peer.read(signal));
    if (hello.instanceId !== identity.instanceId || hello.epoch !== identity.epoch) {
      throw new HostError({ code: "identity-mismatch" });
    }
    const nonce = NodeCrypto.randomBytes(32).toString("hex");
    const transcript = factoryTranscript(
      identity.instanceId,
      identity.epoch,
      hello.nonce,
      nonce,
      hello.offer,
      offer,
    );
    peer.send({ kind: "challenge", nonce, offer, proof: makeProof(key, "host", transcript) });
    const auth = decodeFrame(FactoryAuthenticate, await peer.read(signal));
    if (!authenticateProof(key, "client", transcript, auth.proof)) {
      throw new HostError({ code: "auth-failed" });
    }
    const agreement = negotiateFactory(hello.offer, offer);
    peer.send({ kind: "ready", agreement });
    if (agreement.state !== "compatible") {
      peer.flushAndClose();
      return;
    }
    const session: FactorySession = { ...identity, version: agreement.version };
    for (;;) {
      const request = decodeFrame(FactoryRequest, await peer.read());
      let reply: FactoryReply;
      try {
        reply = { kind: "reply", id: request.id, result: await handle(request, session) };
      } catch {
        reply = { kind: "error", id: request.id, code: "session-failed" };
      }
      peer.send(reply);
    }
  }

  const server = NodeNet.createServer((socket) => {
    if (peers.size >= MAX_PEERS) {
      socket.destroy();
      return;
    }
    const peer = makeJsonlPeer(socket);
    peers.add(peer);
    void peer.closed.then(() => peers.delete(peer));
    void servePeer(peer).catch(() => peer.close());
  });
  const closed = new Promise<void>((resolve) => server.once("close", resolve));
  function close() {
    for (const peer of peers) peer.close();
    if (server.listening) server.close();
    return closed;
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      server.on("error", () => void close());
      resolve();
    });
  });
  try {
    NodeFS.chmodSync(socketPath, 0o600);
  } catch (cause) {
    await close();
    throw cause;
  }
  return { close, closed };
}
