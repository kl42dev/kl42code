// @effect-diagnostics nodeBuiltinImport:off -- the server authenticates to a private Unix socket.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import {
  PiDurableChallenge,
  PiDurableReady,
  PiDurableReply,
  type PiDurableHello,
  type PiDurableHostRecord,
  type PiDurableRequest,
  type PiDurableVersionOffer,
} from "@t3tools/contracts/piDurableHost";

import { checkSocket, readPrivateFile, type HostPaths } from "../paths.ts";
import {
  authenticateProof,
  HostError,
  makeProof,
  negotiateVersions,
  sameRuntimePin,
} from "../protocol/management.ts";
import { decodeFrame, makeJsonlPeer, MANAGEMENT_TIMEOUT_MS } from "../protocol/peer.ts";

export async function connectHost(
  paths: HostPaths,
  record: PiDurableHostRecord,
  offer: PiDurableVersionOffer,
  signal = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS),
) {
  if (!checkSocket(paths.socket)) throw new HostError({ code: "unreachable" });
  const key = readPrivateFile(paths.key, 32);
  if (key === undefined || key.length !== 32) throw new HostError({ code: "auth-failed" });

  const peer = makeJsonlPeer(NodeNet.createConnection(paths.socket));
  try {
    const hello = {
      kind: "hello",
      instanceId: paths.instanceId,
      epoch: record.epoch,
      nonce: NodeCrypto.randomBytes(32).toString("hex"),
      offer,
    } satisfies typeof PiDurableHello.Type;
    peer.send(hello);
    const challenge = decodeFrame(PiDurableChallenge, await peer.read(signal));
    const transcript = {
      instanceId: hello.instanceId,
      epoch: hello.epoch,
      clientNonce: hello.nonce,
      hostNonce: challenge.nonce,
      clientOffer: offer,
      hostOffer: challenge.offer,
    };
    if (!authenticateProof(key, "host", transcript, challenge.proof)) {
      throw new HostError({ code: "auth-failed" });
    }
    peer.send({ kind: "authenticate", proof: makeProof(key, "client", transcript) });
    const ready = decodeFrame(PiDurableReady, await peer.read(signal));
    const agreement = negotiateVersions(offer, challenge.offer);
    if (JSON.stringify(ready.agreement) !== JSON.stringify(agreement)) {
      throw new HostError({ code: "auth-failed" });
    }
    if (agreement.management === null) throw new HostError({ code: "incompatible-management" });

    let inFlight = false;
    async function request(
      message: PiDurableRequest,
      deadline = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS),
    ) {
      if (inFlight) throw new HostError({ code: "starting-or-busy" });
      if (deadline.aborted) throw new HostError({ code: "timeout" });
      inFlight = true;
      try {
        peer.send(message);
        const frame = await peer.read(deadline);
        let reply;
        try {
          reply = decodeFrame(PiDurableReply, frame);
          if (reply.id !== message.id) throw new HostError({ code: "invalid-frame" });
        } catch (cause) {
          peer.close();
          throw cause;
        }
        if (reply.kind === "error") throw new HostError({ code: reply.code });
        return reply;
      } finally {
        inFlight = false;
      }
    }

    async function status(deadline?: AbortSignal) {
      const reply = await request({ kind: "status", id: NodeCrypto.randomUUID() }, deadline);
      if (reply.kind !== "status-reply") throw new HostError({ code: "invalid-frame" });
      if (
        reply.status.instanceId !== record.instanceId ||
        reply.status.epoch !== record.epoch ||
        !sameRuntimePin(reply.status.runtime.pin, record.runtime.pin)
      ) {
        throw new HostError({ code: "identity-mismatch" });
      }
      return reply.status;
    }

    return { agreement, status, request, close: peer.close, closed: peer.closed };
  } catch (cause) {
    peer.close();
    throw cause;
  }
}

export type HostClient = Awaited<ReturnType<typeof connectHost>>;
