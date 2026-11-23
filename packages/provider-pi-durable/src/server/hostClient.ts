// @effect-diagnostics nodeBuiltinImport:off -- the server authenticates to a private Unix socket.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import {
  PiDurableChallenge,
  PiDurableFeedFrame,
  PiDurableReady,
  PiDurableReply,
  PiDurableStatusFrame,
  type PiDurableHello,
  type PiDurableHostStatus,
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
import { NATIVE_SESSIONS_FEATURE } from "../protocol/session.ts";

export async function connectHost(
  paths: HostPaths,
  record: PiDurableHostRecord,
  offer: PiDurableVersionOffer,
  signal = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS),
) {
  if (!checkSocket(paths.socket)) throw new HostError({ code: "unreachable" });
  const key = readPrivateFile(paths.key, 32);
  if (key === undefined || key.length !== 32) throw new HostError({ code: "auth-failed" });

  const listeners = new Set<(frame: PiDurableFeedFrame) => void>();
  let publishStatus: ((status: PiDurableHostStatus | undefined) => void) | undefined;
  const verifyStatus = (status: PiDurableHostStatus) => {
    if (
      status.instanceId !== record.instanceId ||
      status.epoch !== record.epoch ||
      !sameRuntimePin(status.runtime.pin, record.runtime.pin)
    ) {
      throw new HostError({ code: "identity-mismatch" });
    }
    return status;
  };
  let feedAllowed = false;
  const peer = makeJsonlPeer(NodeNet.createConnection(paths.socket), (value) => {
    if (
      publishStatus !== undefined &&
      typeof value === "object" &&
      value !== null &&
      "kind" in value &&
      (value.kind === "status-changed" || value.kind === "status-ended")
    ) {
      const frame = decodeFrame(PiDurableStatusFrame, value);
      if (frame.kind === "status-changed") publishStatus(verifyStatus(frame.status));
      else {
        if (frame.epoch !== record.epoch) throw new HostError({ code: "stale-epoch" });
        publishStatus(undefined);
      }
      return true;
    }
    if (
      !feedAllowed ||
      typeof value !== "object" ||
      value === null ||
      !("kind" in value) ||
      (value.kind !== "feed" && value.kind !== "resync-required")
    )
      return false;
    const frame = decodeFrame(PiDurableFeedFrame, value);
    if (frame.kind === "feed" && frame.cursor.epoch !== record.epoch) {
      throw new HostError({ code: "stale-epoch" });
    }
    for (const listener of listeners) listener(frame);
    return true;
  });
  void peer.closed.then(() => listeners.clear());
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
    feedAllowed =
      agreement.data.state === "compatible" &&
      agreement.data.version.features.includes(NATIVE_SESSIONS_FEATURE);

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
          if (
            reply.kind !== "error" &&
            (reply.kind !== `${message.kind}-reply` ||
              (message.kind === "session" &&
                reply.kind === "session-reply" &&
                reply.result.method !== message.method))
          ) {
            throw new HostError({ code: "invalid-frame" });
          }
        } catch (cause) {
          peer.close();
          throw cause;
        }
        if (reply.kind === "error") {
          const { code, libraryVersions } = reply;
          throw new HostError({
            code,
            ...(libraryVersions === undefined ? {} : { libraryVersions }),
          });
        }
        return reply;
      } finally {
        inFlight = false;
      }
    }

    async function status(
      deadline?: AbortSignal,
      listener?: (status: PiDurableHostStatus | undefined) => void,
    ) {
      const subsequent: Array<PiDurableHostStatus | undefined> = [];
      if (listener !== undefined)
        publishStatus = (next) => {
          subsequent.push(next);
        };
      const reply = await request(
        {
          kind: "status",
          id: NodeCrypto.randomUUID(),
          ...(listener === undefined ? {} : { subscribe: true }),
        },
        deadline,
      );
      if (reply.kind !== "status-reply") throw new HostError({ code: "invalid-frame" });
      const initial = verifyStatus(reply.status);
      if (listener !== undefined) {
        listener(initial);
        for (const next of subsequent) listener(next);
        publishStatus = listener;
      }
      return initial;
    }

    return {
      agreement,
      status,
      request,
      onFeed(listener: (frame: PiDurableFeedFrame) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      close: peer.close,
      closed: peer.closed,
    };
  } catch (cause) {
    peer.close();
    throw cause;
  }
}

export type HostClient = Awaited<ReturnType<typeof connectHost>>;
