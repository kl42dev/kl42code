// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- discovery waits on an owner-published local file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import type { ProviderInstanceId } from "@t3tools/contracts";
import type {
  PiDurableHostRecord,
  PiDurableHostStatus,
  PiDurableRuntime,
  PiDurableRuntimePin,
  PiDurableVersionOffer,
} from "@t3tools/contracts/piDurableHost";

import {
  checkControlPaths,
  isCorruptHostRecord,
  readHostRecord,
  resolveHostPaths,
  type HostPaths,
  type HostRootPaths,
} from "../paths.ts";
import { HostError, isHostError, sameRuntimePin, V1_OFFER } from "../protocol/management.ts";
import { MANAGEMENT_TIMEOUT_MS } from "../protocol/peer.ts";
import { connectHost, type HostClient } from "./hostClient.ts";

const HOST_BUSY_EXIT = 75;
const START_TIMEOUT_MS = 8000;

export interface HostLaunchInput {
  readonly paths: HostRootPaths;
  readonly instanceId: ProviderInstanceId;
  readonly runtime: PiDurableRuntime;
}

export interface HostLaunchHandle {
  readonly pid: number;
  readonly exit: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}

export type LaunchHost = (input: HostLaunchInput) => Promise<HostLaunchHandle>;
type VerifyRetainedRuntime = (runtime: PiDurableRuntime) => Promise<void>;

function discoverHost(paths: HostPaths) {
  try {
    return { record: readHostRecord(paths), corrupt: false };
  } catch (cause) {
    if (!isCorruptHostRecord(cause)) throw cause;
    return { record: undefined, corrupt: true };
  }
}

function watchHostRecord<A>(
  paths: HostPaths,
  match: (record: PiDurableHostRecord | undefined) => A | undefined,
) {
  const ready = Promise.withResolvers<A>();
  const check = () => {
    try {
      const value = match(discoverHost(paths).record);
      if (value !== undefined) ready.resolve(value);
      return value;
    } catch (cause) {
      ready.reject(cause);
    }
  };
  const watcher = NodeFS.watch(paths.controlDir, check);
  watcher.on("error", ready.reject);
  const deadline = setTimeout(
    () => ready.reject(new HostError({ code: "timeout" })),
    START_TIMEOUT_MS,
  ).unref();
  return {
    initial: check(),
    promise: ready.promise,
    close: () => {
      watcher.close();
      clearTimeout(deadline);
    },
  };
}

async function attach(
  client: HostClient,
  record: PiDurableHostRecord,
  pin: PiDurableRuntimePin,
  mode: "current" | "existing-work",
) {
  try {
    const reply = await client.request({ kind: "attach", id: NodeCrypto.randomUUID(), pin, mode });
    if (reply.kind !== "attach-reply") throw new HostError({ code: "invalid-frame" });
    const { generation, admission } = reply;
    return {
      instanceId: record.instanceId,
      epoch: record.epoch,
      generation,
      admission,
      agreement: client.agreement,
      request: client.request,
      onFeed: client.onFeed,
      close: client.close,
      closed: client.closed,
      async detach() {
        try {
          const reply = await client.request({
            kind: "detach",
            id: NodeCrypto.randomUUID(),
            generation,
          });
          if (reply.kind !== "detach-reply") throw new HostError({ code: "invalid-frame" });
        } finally {
          client.close();
        }
      },
    };
  } catch (cause) {
    client.close();
    throw cause;
  }
}

export type HostController = Awaited<ReturnType<typeof attach>>;

async function sendStop(
  client: HostClient,
  epoch: string,
  mode: "interrupt" | "idle-replacement",
  signal?: AbortSignal,
) {
  const reply = await client.request(
    { kind: "stop", id: NodeCrypto.randomUUID(), epoch, mode },
    signal,
  );
  if (reply.kind !== "stop-reply") throw new HostError({ code: "invalid-frame" });
  return { state: "accepted" as const, holdQueue: reply.holdQueue, status: reply.status };
}

export function makeHostSupervisor(roots: HostRootPaths, instanceId: ProviderInstanceId) {
  let lastSpawnedPid: number | undefined;

  async function status(offer = V1_OFFER, signal = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS)) {
    const paths = resolveHostPaths(roots, instanceId);
    const record = readHostRecord(paths);
    if (record === undefined) return undefined;
    const client = await connectHost(paths, record, offer, signal);
    try {
      return { status: await client.status(signal), agreement: client.agreement };
    } finally {
      client.close();
    }
  }

  async function watchStatus(
    publish: (status: PiDurableHostStatus | undefined) => void,
    signal: AbortSignal,
  ) {
    const paths = resolveHostPaths(roots, instanceId);
    const record = readHostRecord(paths);
    if (record === undefined) {
      publish(undefined);
      return;
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS)]);
    const client = await connectHost(paths, record, V1_OFFER, deadline);
    const close = () => client.close();
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
    let ended = false;
    try {
      await client.status(deadline, (next) => {
        ended = next === undefined;
        publish(next);
      });
      await client.closed;
      if (!ended && !signal.aborted) {
        if (readHostRecord(paths) !== undefined) throw new HostError({ code: "unreachable" });
        publish(undefined);
      }
    } finally {
      signal.removeEventListener("abort", close);
      client.close();
    }
  }

  async function stop(
    epoch: string,
    offer = V1_OFFER,
    signal = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS),
  ) {
    const paths = resolveHostPaths(roots, instanceId);
    const record = readHostRecord(paths);
    if (record === undefined) return { state: "stopped" as const, holdQueue: false as const };
    const client = await connectHost(paths, record, offer, signal);
    try {
      return await sendStop(client, epoch, "interrupt", signal);
    } finally {
      client.close();
    }
  }

  async function attachExisting(
    pin: PiDurableRuntimePin | VerifyRetainedRuntime,
    offer = V1_OFFER,
    expectedEpoch?: string,
    mode: "current" | "existing-work" = "existing-work",
  ) {
    const paths = resolveHostPaths(roots, instanceId);
    const record = readHostRecord(paths);
    if (record === undefined || (expectedEpoch !== undefined && record.epoch !== expectedEpoch))
      return undefined;
    const client = await connectHost(paths, record, offer);
    if (typeof pin !== "function") return attach(client, record, pin, mode);
    try {
      if (client.agreement.data.state !== "compatible") {
        throw new HostError({ code: "incompatible-data" });
      }
      const status = await client.status();
      await pin(status.runtime);
      return await attach(client, record, status.runtime.pin, mode);
    } catch (cause) {
      client.close();
      throw cause;
    }
  }

  async function startOrAttach(
    input: {
      readonly enabled: boolean;
      readonly runtime: PiDurableRuntime;
      readonly offer?: PiDurableVersionOffer;
      readonly requireIdle?: boolean;
      readonly ownedEpoch?: string;
      readonly verifyRetainedRuntime?: VerifyRetainedRuntime;
    },
    launch: LaunchHost,
  ) {
    if (!input.enabled) return undefined;
    const offer = input.offer ?? V1_OFFER;
    const paths = resolveHostPaths(roots, instanceId);
    const { record: previous, corrupt } = discoverHost(paths);
    let recovering = corrupt;
    async function attachCurrent(client: HostClient, record: PiDurableHostRecord) {
      try {
        if (input.requireIdle && record.epoch !== input.ownedEpoch) {
          const status = await client.status();
          if (status.phase === "running") throw new HostError({ code: "resume-required" });
          if (status.phase !== "idle") throw new HostError({ code: "stopping" });
        }
        return await attach(client, record, input.runtime.pin, "current");
      } catch (cause) {
        client.close();
        throw cause;
      }
    }

    const attachPublished = async (record: PiDurableHostRecord) => {
      const client = await connectHost(paths, record, offer);
      try {
        return await attachCurrent(client, record);
      } catch (cause) {
        // Recovery can discover the winner after another server took its controller.
        if (recovering && isHostError(cause) && cause.code === "controller-busy") return undefined;
        throw cause;
      }
    };
    if (previous !== undefined) {
      let client: HostClient | undefined;
      try {
        client = await connectHost(paths, previous, offer);
      } catch (cause) {
        if (
          !isHostError(cause) ||
          (cause.code !== "unreachable" && cause.code !== "closed" && cause.code !== "auth-failed")
        ) {
          throw cause;
        }
        const current = discoverHost(paths).record;
        recovering = true;
        if (current !== undefined) {
          if (current.epoch !== previous.epoch) return attachPublished(current);
          if (cause.code !== "unreachable") throw cause;
        }
      }
      if (client !== undefined) {
        if (sameRuntimePin(input.runtime.pin, previous.runtime.pin)) {
          return attachCurrent(client, previous);
        }
        try {
          const state = await client.status();
          if (state.phase === "stopping" || state.phase === "stop-stalled") {
            throw new HostError({ code: "stopping" });
          }
          await input.verifyRetainedRuntime?.(state.runtime);
          await sendStop(client, previous.epoch, "idle-replacement");
        } finally {
          client.close();
        }
        const retired = watchHostRecord(
          paths,
          (record) => record?.epoch !== previous.epoch || undefined,
        );
        try {
          await retired.promise;
        } finally {
          retired.close();
        }
      }
    }

    checkControlPaths(paths, true);
    const published = (record: PiDurableHostRecord | undefined) =>
      record?.epoch !== previous?.epoch ? record : undefined;
    const watcher = watchHostRecord(paths, published);
    let record = watcher.initial;
    try {
      if (record === undefined) {
        const earlyExit = launch({ paths: paths.roots, instanceId, runtime: input.runtime }).then(
          (handle) => {
            lastSpawnedPid = handle.pid;
            return handle.exit;
          },
        );
        const first = await Promise.race([watcher.promise, earlyExit]);
        if ("epoch" in first) {
          record = first;
        } else {
          record = published(discoverHost(paths).record);
          if (record === undefined) {
            if (!recovering || first.code !== HOST_BUSY_EXIT) {
              throw new HostError({
                code: first.code === HOST_BUSY_EXIT ? "starting-or-busy" : "launch-failed",
              });
            }
            record = await watcher.promise;
          }
        }
      }
    } finally {
      watcher.close();
    }
    return attachPublished(record);
  }

  return {
    status,
    stop,
    watchStatus,
    startOrAttach,
    attachExisting,
    get lastSpawnedPid() {
      return lastSpawnedPid;
    },
  };
}
