// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- this standalone entry owns the Unix listener and lease.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import {
  PiDurableAuthenticate,
  PiDurableHello,
  PiDurableHostRecord,
  PiDurableModelCatalog,
  PiDurableModelConfig,
  PiDurableProtocolErrorCode,
  PiDurableRequest,
  PiDurableRuntime,
  type PiDurableAgreement,
  type PiDurableHostStatus,
  type PiDurableReply,
  type PiDurableStatusFrame,
  type PiDurableStorageLibraryVersions,
  type PiDurableVersionOffer,
  type PiDurableWorkCounts,
} from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";

import { writePrivateFile } from "../paths.ts";
import {
  authenticateProof,
  HostError,
  isHostError,
  makeProof,
  negotiateVersions,
  sameRuntimePin,
  V1_OFFER,
} from "../protocol/management.ts";
import {
  decodeFrame,
  makeJsonlPeer,
  MANAGEMENT_TIMEOUT_MS,
  type JsonlPeer,
} from "../protocol/peer.ts";
import {
  BOUND_STOP_ACK_FEATURE,
  CURRENT_RUN_ONLY_FEATURE,
  INSTANCE_MODELS_FEATURE,
  NATIVE_SESSIONS_FEATURE,
  NATIVE_SESSION_OFFER,
  PI_DURABLE_CODING_OFFER,
} from "../protocol/session.ts";
import { MAX_FRAME_BYTES } from "../protocol/jsonl.ts";
import type { HostLaunchInput } from "../server/hostSupervisor.ts";
import { hasWork, makeIdleExit } from "./idle.ts";
import { acquireHostOwnership, HOST_BUSY_EXIT } from "./ownership.ts";
import type { SessionProtocol } from "./sessionProtocol.ts";
import type { NativeRuntime } from "./sessions.ts";

const MAX_PEERS = 16;
const STOP_DRAIN_MS = 5_000;

export interface HostWork {
  readonly counts: () => PiDurableWorkCounts;
  readonly subscribe: (change: () => void) => () => void;
  readonly interruptAndClose: () => Promise<void>;
}

const idleWork: HostWork = {
  counts: () => ({ active: 0, background: 0, parked: 0 }),
  subscribe: () => () => undefined,
  interruptAndClose: () => Promise.resolve(),
};

interface Controller {
  readonly peer: JsonlPeer;
  readonly generation: number;
  readonly admission: "open" | "existing-work-only";
  readonly data: ReturnType<SessionProtocol["controller"]> | undefined;
}

const codingOffer: PiDurableVersionOffer = { management: [1], data: PI_DURABLE_CODING_OFFER.data };
const isProtocolError = Schema.is(PiDurableProtocolErrorCode);

export async function serveHost(
  input: HostLaunchInput,
  {
    native,
    offer: requestedOffer = native === undefined
      ? V1_OFFER
      : native.configuration === undefined
        ? NATIVE_SESSION_OFFER
        : codingOffer,
    work: suppliedWork,
  }: { offer?: PiDurableVersionOffer; work?: HostWork; native?: NativeRuntime } = {},
) {
  const nativeModule = native === undefined ? undefined : await import("./sessionProtocol.ts");
  const verifiedWriter = nativeModule?.verifiesCurrentRunOnlyWriter(input.runtime) === true;
  const offer = verifiedWriter
    ? requestedOffer
    : {
        ...requestedOffer,
        data: requestedOffer.data.map((version) => ({
          ...version,
          features: version.features.filter((feature) => feature !== CURRENT_RUN_ONLY_FEATURE),
        })),
      };
  const ownership = acquireHostOwnership(input, offer);
  const { paths, record, key } = ownership;
  const nativeProtocol =
    native === undefined ? undefined : nativeModule?.makeSessionProtocol(ownership, native);
  const work = nativeProtocol?.work ?? suppliedWork ?? idleWork;
  const peers = new Set<JsonlPeer>();
  let controller: Controller | undefined;
  let generation = 0;
  let stopPhase: "stopping" | "stop-stalled" | undefined;
  let drainStarted = false;
  const statusPeers = new Set<JsonlPeer>();
  let previousStatus: PiDurableHostStatus | undefined;
  const finished = Promise.withResolvers<void>();

  function log(event: "ready" | "stopping" | "stop-stalled" | "stopped") {
    try {
      writePrivateFile(paths.log, `${event}\n`);
    } catch {
      // A diagnostic write cannot block release of the ownership lease.
    }
  }

  const status = (): PiDurableHostStatus => {
    const counts = work.counts();
    return {
      instanceId: record.instanceId,
      epoch: record.epoch,
      runtime: record.runtime,
      offer,
      phase: stopPhase ?? (hasWork(counts) ? "running" : "idle"),
      work: counts,
      controllerAttached: controller !== undefined,
    };
  };

  function sendStatusFrame(frame: PiDurableStatusFrame) {
    for (const peer of statusPeers) {
      try {
        peer.send(frame);
      } catch {
        peer.close();
      }
    }
  }

  function publishStatus() {
    if (statusPeers.size === 0) {
      previousStatus = undefined;
      return;
    }
    const next = status();
    const previous = previousStatus;
    if (
      previous?.phase === next.phase &&
      previous.work.active === next.work.active &&
      previous.work.background === next.work.background &&
      previous.work.parked === next.work.parked
    )
      return;
    previousStatus = next;
    sendStatusFrame({ kind: "status-changed", status: next });
  }

  const refreshIdle = () => {
    publishStatus();
    if (stopPhase !== undefined) return;
    const counts = work.counts();
    idle.update(controller !== undefined, counts);
    if (!hasWork(counts)) nativeProtocol?.onIdle();
  };

  function detach() {
    const current = controller;
    controller = undefined;
    current?.data?.close();
    if (current !== undefined) {
      void nativeProtocol?.clearConfiguration().catch(() => {});
      void nativeProtocol?.work.detach().catch(() => {});
    }
    refreshIdle();
  }

  function fence() {
    if (stopPhase !== undefined) return;
    stopPhase = "stopping";
    controller?.data?.revokeAuthority();
    controller = undefined;
    idle.cancel();
    publishStatus();
  }

  const server = NodeNet.createServer();
  const closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  let unsubscribe = () => {};

  function drain() {
    if (drainStarted) return;
    drainStarted = true;
    log("stopping");
    const stalled = () => {
      stopPhase = "stop-stalled";
      publishStatus();
      log("stop-stalled");
    };
    const deadline = setTimeout(stalled, STOP_DRAIN_MS).unref();
    void Promise.resolve()
      .then(work.interruptAndClose)
      .then(() => nativeProtocol?.clearConfiguration())
      .then(
        async () => {
          clearTimeout(deadline);
          unsubscribe();
          const closing = closeServer();
          sendStatusFrame({ kind: "status-ended", epoch: record.epoch });
          for (const peer of peers) peer.flushAndClose();
          await closing;
          log("stopped");
          ownership.release();
          finished.resolve();
        },
        () => {
          clearTimeout(deadline);
          drainStarted = false;
          stalled();
        },
      )
      .catch(finished.reject);
  }

  const stop = () => {
    fence();
    drain();
  };
  const idle = makeIdleExit(stop);

  async function handle(peer: JsonlPeer, agreement: PiDurableAgreement, request: PiDurableRequest) {
    const error = (
      code: PiDurableProtocolErrorCode,
      libraryVersions?: PiDurableStorageLibraryVersions,
    ) =>
      peer.send({
        kind: "error",
        id: request.id,
        code,
        ...(libraryVersions === undefined ? {} : { libraryVersions }),
      } satisfies PiDurableReply);
    switch (request.kind) {
      case "status":
        if (request.subscribe === true) {
          if (statusPeers.size === 0) previousStatus = status();
          statusPeers.add(peer);
        }
        return peer.send({
          kind: "status-reply",
          id: request.id,
          status: status(),
        } satisfies PiDurableReply);
      case "stop":
        if (request.epoch !== record.epoch) return error("stale-epoch");
        if (
          stopPhase === undefined &&
          request.mode === "idle-replacement" &&
          (controller !== undefined || hasWork(work.counts()))
        ) {
          return error("replacement-blocked");
        }
        fence();
        if (stopPhase === "stop-stalled" && !drainStarted) {
          stopPhase = "stopping";
          publishStatus();
        }
        try {
          return peer.send(
            {
              kind: "stop-reply",
              id: request.id,
              status: status(),
              holdQueue: request.mode === "interrupt",
            } satisfies PiDurableReply,
            drain,
          );
        } catch (cause) {
          drain();
          throw cause;
        }
      case "attach": {
        if (stopPhase !== undefined) return error("stopping");
        if (agreement.data.state !== "compatible") return error("incompatible-data");
        if (!sameRuntimePin(request.pin, record.runtime.pin)) return error("replacement-blocked");
        if (controller !== undefined) return error("controller-busy");
        if (request.mode === "existing-work" && !hasWork(work.counts()))
          return error("replacement-blocked");
        const admission = request.mode === "current" ? "open" : "existing-work-only";
        const { features } = agreement.data.version;
        if (
          native?.configuration !== undefined &&
          features.includes(NATIVE_SESSIONS_FEATURE) &&
          PI_DURABLE_CODING_OFFER.requiredFeatures?.some((feature) => !features.includes(feature))
        ) {
          return error("incompatible-data");
        }
        controller = {
          peer,
          generation: ++generation,
          admission,
          data: features.includes(NATIVE_SESSIONS_FEATURE)
            ? nativeProtocol?.controller(peer, {
                instanceModels: features.includes(INSTANCE_MODELS_FEATURE),
                acknowledgeBoundStop: features.includes(BOUND_STOP_ACK_FEATURE),
                currentRunOnly: features.includes(CURRENT_RUN_ONLY_FEATURE),
              })
            : undefined,
        };
        refreshIdle();
        return peer.send({
          kind: "attach-reply",
          id: request.id,
          generation,
          admission,
        } satisfies PiDurableReply);
      }
      case "detach":
      case "session":
        if (stopPhase !== undefined) return error("stopping");
        if (controller?.peer !== peer || controller.generation !== request.generation) {
          return error("stale-controller");
        }
        if (request.kind === "session") {
          const attached = controller;
          if (attached.data === undefined) return error("unsupported-operation");
          try {
            await attached.data.dispatch(
              request,
              () => {
                if (stopPhase !== undefined) throw new HostError({ code: "stopping" });
                if (controller !== attached) throw new HostError({ code: "stale-controller" });
              },
              attached.admission,
            );
          } catch (cause) {
            if (isHostError(cause) && isProtocolError(cause.code)) {
              return error(cause.code, cause.libraryVersions);
            }
            return error("session-failed");
          }
          return;
        }
        detach();
        return peer.send({ kind: "detach-reply", id: request.id } satisfies PiDurableReply);
    }
  }

  async function servePeer(peer: JsonlPeer) {
    const signal = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS);
    const hello = decodeFrame(PiDurableHello, await peer.read(signal));
    if (hello.instanceId !== record.instanceId || hello.epoch !== record.epoch) {
      throw new HostError({ code: "identity-mismatch" });
    }
    const nonce = NodeCrypto.randomBytes(32).toString("hex");
    const transcript = {
      instanceId: record.instanceId,
      epoch: record.epoch,
      clientNonce: hello.nonce,
      hostNonce: nonce,
      clientOffer: hello.offer,
      hostOffer: offer,
    };
    peer.send({ kind: "challenge", nonce, offer, proof: makeProof(key, "host", transcript) });
    const auth = decodeFrame(PiDurableAuthenticate, await peer.read(signal));
    if (!authenticateProof(key, "client", transcript, auth.proof)) {
      throw new HostError({ code: "auth-failed" });
    }
    const agreement = negotiateVersions(hello.offer, offer);
    peer.send({ kind: "ready", agreement });
    if (agreement.management === null) {
      peer.flushAndClose();
      return;
    }
    for (;;) {
      const request = decodeFrame(PiDurableRequest, await peer.read());
      await handle(peer, agreement, request);
    }
  }

  server.on("connection", (socket) => {
    if (peers.size >= MAX_PEERS) {
      socket.destroy();
      return;
    }
    const peer = makeJsonlPeer(socket);
    peers.add(peer);
    void peer.closed.then(() => {
      peers.delete(peer);
      statusPeers.delete(peer);
      if (controller?.peer === peer) detach();
    });
    void servePeer(peer).catch(() => peer.close());
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(paths.socket, () => {
        server.off("error", reject);
        resolve();
      });
    });
    NodeFS.chmodSync(paths.socket, 0o600);
    unsubscribe = work.subscribe(refreshIdle);
    refreshIdle();
    log("ready");
    ownership.publish();
    return { record, finished: finished.promise, stop };
  } catch (cause) {
    idle.cancel();
    unsubscribe();
    for (const peer of peers) peer.close();
    await closeServer();
    ownership.release();
    throw cause;
  }
}

const LaunchInput = Schema.Struct({
  paths: Schema.Struct({ baseDir: Schema.String, stateDir: Schema.String }),
  instanceId: PiDurableHostRecord.fields.instanceId,
  runtime: PiDurableRuntime,
});

async function runEntry() {
  const { describeModels, makeManagedRuntime } = await import("./models.ts");
  if (process.argv[2] === "--describe-models") {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) throw new HostError({ code: "frame-limit" });
      chunks.push(chunk);
    }
    const config = decodeFrame(
      PiDurableModelConfig,
      JSON.parse(Buffer.concat(chunks).toString("utf8")),
    );
    const models = decodeFrame(PiDurableModelCatalog, await describeModels(config));
    process.stdout.write(`${JSON.stringify(models)}\n`);
  } else {
    const input = decodeFrame(LaunchInput, JSON.parse(process.argv[2] ?? ""));
    const host = await serveHost(input, {
      native: await makeManagedRuntime({ stateDir: input.paths.stateDir }),
    });
    process.once("SIGTERM", host.stop);
    process.once("SIGINT", host.stop);
    await host.finished;
  }
}

export async function runHostEntry() {
  try {
    await runEntry();
  } catch (cause) {
    process.exitCode = isHostError(cause) && cause.code === "starting-or-busy" ? HOST_BUSY_EXIT : 1;
  }
}

if (import.meta.main) await runHostEntry();
