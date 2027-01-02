// @effect-diagnostics nodeBuiltinImport:off -- the server authenticates to a private Unix socket.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeUtil from "node:util";

import {
  FactoryChallenge,
  FactoryReady,
  FactoryReply,
  type FactoryOffer,
  type FactoryRequest,
} from "@t3tools/contracts/factoryProtocol";
import {
  authenticateProof,
  checkSocket,
  decodeFrame,
  factoryTranscript,
  HostError,
  makeJsonlPeer,
  makeProof,
  MANAGEMENT_TIMEOUT_MS,
  negotiateFactory,
} from "@t3tools/provider-pi-durable/factory-transport";

export interface FactoryDaemonExpectation {
  readonly socketPath: string;
  readonly key: Uint8Array;
  readonly instanceId: string;
  readonly epoch: string;
  readonly offer: FactoryOffer;
}

/** Connect to one Factory daemon epoch. A closed connection is final: nothing writes in its place. */
export async function connectFactoryDaemon(
  expected: FactoryDaemonExpectation,
  signal = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS),
) {
  const { socketPath, key, instanceId, epoch, offer } = expected;
  if (signal.aborted) throw new HostError({ code: "timeout" });
  if (key.length !== 32) throw new HostError({ code: "auth-failed" });
  if (!checkSocket(socketPath)) throw new HostError({ code: "unreachable" });
  const peer = makeJsonlPeer(NodeNet.createConnection(socketPath));
  try {
    const nonce = NodeCrypto.randomBytes(32).toString("hex");
    peer.send({ kind: "hello", instanceId, epoch, nonce, offer });
    const challenge = decodeFrame(FactoryChallenge, await peer.read(signal));
    const transcript = factoryTranscript(
      instanceId,
      epoch,
      nonce,
      challenge.nonce,
      offer,
      challenge.offer,
    );
    if (!authenticateProof(key, "host", transcript, challenge.proof)) {
      throw new HostError({ code: "auth-failed" });
    }
    peer.send({ kind: "authenticate", proof: makeProof(key, "client", transcript) });
    const ready = decodeFrame(FactoryReady, await peer.read(signal));
    const agreement = negotiateFactory(offer, challenge.offer);
    if (!NodeUtil.isDeepStrictEqual(ready.agreement, agreement)) {
      throw new HostError({ code: "auth-failed" });
    }
    if (agreement.state !== "compatible") {
      const { reason } = agreement;
      const code =
        reason === "no-common-management" ? "incompatible-management" : "incompatible-data";
      throw Object.assign(new HostError({ code }), { reason });
    }
    const { version } = agreement;

    let inFlight = false;
    async function request(
      call: Omit<FactoryRequest, "kind" | "id">,
      deadline = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS),
    ) {
      if (deadline.aborted) throw new HostError({ code: "timeout" });
      if (inFlight) throw new HostError({ code: "starting-or-busy" });
      inFlight = true;
      try {
        const id = NodeCrypto.randomUUID();
        peer.send({ kind: "request", id, ...call } satisfies FactoryRequest);
        const frame = await peer.read(deadline);
        let reply;
        try {
          reply = decodeFrame(FactoryReply, frame);
          if (
            reply.id !== id ||
            (reply.kind === "reply" &&
              (reply.result.method !== call.method ||
                reply.result.epoch !== epoch ||
                !NodeUtil.isDeepStrictEqual(reply.result.version, version)))
          ) {
            throw new HostError({ code: "invalid-frame" });
          }
        } catch (cause) {
          peer.close();
          throw cause;
        }
        if (reply.kind === "error") throw new HostError({ code: reply.code });
        return reply.result;
      } finally {
        inFlight = false;
      }
    }

    return { agreement, request, close: peer.close, closed: peer.closed };
  } catch (cause) {
    peer.close();
    throw cause;
  }
}
