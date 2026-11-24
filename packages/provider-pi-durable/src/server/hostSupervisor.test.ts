// @effect-diagnostics nodeBuiltinImport:off -- these fixtures use real Unix sockets and child processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { PiDurableChallenge, PiDurableReady } from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { makeIdleExit, IDLE_EXIT_MS } from "../host/idle.ts";
import { serveHost } from "../host/main.ts";
import * as HostPaths from "../paths.ts";
import { hostSupported, readHostRecord, readPrivateFile, resolveHostPaths } from "../paths.ts";
import { makeProof, V1_OFFER } from "../protocol/management.ts";
import { decodeFrame, makeJsonlPeer } from "../protocol/peer.ts";
import * as HostClient from "./hostClient.ts";
import {
  makeHostSupervisor,
  type HostLaunchHandle,
  type HostLaunchInput,
} from "./hostSupervisor.ts";

const instanceId = ProviderInstanceId.make("pi-durable-test");
const runtime = {
  pin: { id: "fixture-v1", digest: "a".repeat(64) },
  piDurableVersion: "1.6.0",
  storage: { format: 2, writer: "1.6.0" },
};
const nextRuntime = { ...runtime, pin: { id: "fixture-v2", digest: "b".repeat(64) } };

function fixture() {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync("/tmp"), "pd-"));
  const stateDir = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(stateDir, { mode: 0o700 });
  const paths = { baseDir, stateDir };
  const handles: Array<
    HostLaunchHandle & {
      child: NodeChildProcess.ChildProcess;
      kill: (signal: NodeJS.Signals) => boolean;
    }
  > = [];

  function spawn(
    args: ReadonlyArray<string>,
    captureOutput = false,
    entryPath = "./hostSupervisor.fixture.ts",
  ) {
    const entry = NodeURL.fileURLToPath(new URL(entryPath, import.meta.url));
    const child = NodeChildProcess.spawn(process.execPath, [entry, ...args], {
      detached: true,
      cwd: baseDir,
      env: {},
      stdio: ["ignore", captureOutput ? "pipe" : "ignore", "ignore"],
    });
    const pid = child.pid;
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("error", () => resolve({ code: null, signal: null }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    if (pid === undefined) throw new Error("Fixture failed to spawn");
    const handle = {
      pid,
      child,
      exit,
      kill: (signal: NodeJS.Signals) =>
        child.exitCode === null && child.signalCode === null && child.kill(signal),
    };
    handles.push(handle);
    return handle;
  }

  function launch(config: HostLaunchInput, variant = "normal") {
    const input = JSON.stringify(config);
    return Promise.resolve(
      variant === "normal"
        ? spawn([input], false, "../host/main.ts")
        : spawn(["host", input, variant]),
    );
  }

  return {
    paths,
    handles,
    spawn,
    launch,
    supervisor: makeHostSupervisor(paths, instanceId),
    [Symbol.asyncDispose]: async () => {
      for (const handle of handles) handle.kill("SIGKILL");
      await Promise.all(handles.map(({ exit }) => exit));
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

const start = { enabled: true, runtime, offer: V1_OFFER };
const live = it.live.skipIf(!hostSupported);

live("does not create files or invoke launch for a disabled or status-only instance", () =>
  Effect.promise(async () => {
    await using test = fixture();
    expect(await test.supervisor.status(V1_OFFER)).toBeUndefined();
    expect(
      await test.supervisor.startOrAttach({ ...start, enabled: false }, test.launch),
    ).toBeUndefined();
    expect(test.handles).toHaveLength(0);
    expect(NodeFS.readdirSync(test.paths.stateDir)).toEqual([]);
  }),
);

live("gives two simultaneous launches one SQLite owner and one controller", () =>
  Effect.promise(async () => {
    await using test = fixture();
    const other = makeHostSupervisor(test.paths, instanceId);
    const results = await Promise.allSettled([
      test.supervisor.startOrAttach(start, test.launch),
      other.startOrAttach(start, test.launch),
    ]);
    expect(test.handles).toHaveLength(2);
    const accepted = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(["controller-busy", "starting-or-busy"]).toContain(rejected[0]?.reason.code);
    const controller = accepted[0]?.value;
    expect(controller?.generation).toBe(1);
    const paths = resolveHostPaths(test.paths, instanceId);
    const record = readHostRecord(paths);
    const winner = test.handles.find(({ pid }) => pid === record?.pid);
    const loser = test.handles.find(({ pid }) => pid !== record?.pid);
    expect(record?.processStart).toBeTruthy();
    expect(await loser?.exit).toMatchObject({ code: 75 });
    for (const file of [paths.socket, paths.key, paths.record, paths.lease]) {
      expect(NodeFS.lstatSync(file).mode & 0o777).toBe(0o600);
    }
    for (const dir of [paths.controlDir, paths.storageRoot]) {
      expect(NodeFS.lstatSync(dir).mode & 0o777).toBe(0o700);
    }
    const stopped = await other.stop(controller!.epoch);
    expect(stopped).toMatchObject({ state: "accepted", holdQueue: true });
    expect(await winner?.exit).toMatchObject({ code: 0 });
    expect(await other.stop(controller!.epoch)).toEqual({ state: "stopped", holdQueue: false });
    expect(NodeFS.lstatSync(paths.lease).isFile()).toBe(true);
    expect(NodeFS.existsSync(paths.record)).toBe(false);
    expect(NodeFS.existsSync(paths.socket)).toBe(false);
  }),
);

live("concurrent stale lease recovery keeps one controller and fences stale Stops", () =>
  Effect.promise(async () => {
    await using test = fixture();
    const first = (await test.supervisor.startOrAttach(start, test.launch))!;
    const paths = resolveHostPaths(test.paths, instanceId);
    const inode = NodeFS.lstatSync(paths.lease).ino;
    const old = test.handles[0]!;
    expect(old.kill("SIGKILL")).toBe(true);
    expect(await old.exit).toMatchObject({ signal: "SIGKILL" });
    expect(NodeFS.existsSync(paths.socket)).toBe(true);
    expect(readHostRecord(paths)?.epoch).toBe(first.epoch);
    const other = makeHostSupervisor(test.paths, instanceId);
    const attempts = await Promise.allSettled([
      test.supervisor.startOrAttach(start, test.launch),
      other.startOrAttach(start, test.launch),
    ]);
    expect(attempts.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
    const controllers = attempts.flatMap((attempt) =>
      attempt.status === "fulfilled" && attempt.value ? [attempt.value] : [],
    );
    expect(controllers).toHaveLength(1);
    const next = controllers[0]!;
    expect(next.epoch).not.toBe(first.epoch);
    expect(NodeFS.lstatSync(paths.lease).ino).toBe(inode);
    const winner = test.handles.find(({ pid }) => pid === readHostRecord(paths)?.pid);
    await expect(test.supervisor.stop(first.epoch)).rejects.toMatchObject({ code: "stale-epoch" });
    expect(await test.supervisor.stop(next.epoch)).toMatchObject({ state: "accepted" });
    expect(await winner?.exit).toMatchObject({ code: 0 });
  }),
);

live("authenticates the new owner when stale discovery races with socket publication", () =>
  Effect.promise(async () => {
    await using test = fixture();
    await test.supervisor.startOrAttach(start, test.launch);
    const old = test.handles[0]!;
    expect(old.kill("SIGKILL")).toBe(true);
    await old.exit;

    const connect = HostClient.connectHost;
    using _racing = vi.spyOn(HostClient, "connectHost").mockImplementationOnce(async (...args) => {
      const winner = await test.supervisor.startOrAttach(start, test.launch);
      expect(winner?.epoch).not.toBe(args[1].epoch);
      return connect(...args);
    });
    const other = makeHostSupervisor(test.paths, instanceId);
    await expect(other.startOrAttach(start, test.launch)).resolves.toBeUndefined();
    expect(test.handles).toHaveLength(2);
    const observed = await other.status();
    expect(observed?.status.controllerAttached).toBe(true);
    await other.stop(observed!.status.epoch);
    expect(await test.handles[1]?.exit).toMatchObject({ code: 0 });
  }),
);

live("recovers an interrupted atomic publication of the storage owner", () =>
  Effect.promise(async () => {
    await using test = fixture();
    const paths = resolveHostPaths(test.paths, instanceId);
    NodeFS.mkdirSync(paths.storageRoot, { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(paths.controlDir, { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(`${paths.storageIdentity}.tmp`, "partial", { mode: 0o600 });
    NodeFS.writeFileSync(paths.record, "{partial", { mode: 0o600 });
    const controller = (await test.supervisor.startOrAttach(start, test.launch))!;
    expect(NodeFS.readFileSync(paths.storageIdentity, "utf8")).toBe(instanceId);
    expect(readHostRecord(paths)?.epoch).toBe(controller.epoch);
    await test.supervisor.stop(controller.epoch);
    expect(await test.handles[0]?.exit).toMatchObject({ code: 0 });
  }),
);

live("refuses a stale record with a different instance even if the schema is unreadable", () =>
  Effect.promise(async () => {
    await using test = fixture();
    const paths = resolveHostPaths(test.paths, instanceId);
    NodeFS.mkdirSync(paths.controlDir, { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(
      paths.record,
      JSON.stringify({ version: 99, instanceId: "another-instance" }),
      { mode: 0o600 },
    );
    await expect(test.supervisor.startOrAttach(start, test.launch)).rejects.toMatchObject({
      code: "identity-mismatch",
    });
    expect(test.handles).toHaveLength(0);
  }),
);

live("retains the spawned PID without reading discovery when a ready host exits", () =>
  Effect.promise(async () => {
    await using test = fixture();
    const reportedExit = Promise.withResolvers<Awaited<HostLaunchHandle["exit"]>>();
    const controller = await test.supervisor.startOrAttach(start, async (input) => {
      const handle = await test.launch(input);
      return { pid: handle.pid, exit: reportedExit.promise };
    });
    expect(controller).toBeDefined();
    const child = test.handles[0]!;
    await test.supervisor.stop(controller!.epoch);
    const result = await child.exit;

    using discovery = vi.spyOn(HostPaths, "readHostRecord");
    reportedExit.resolve(result);
    await reportedExit.promise;
    await Promise.resolve();
    expect({
      spawnedPid: test.supervisor.lastSpawnedPid,
      lateReads: discovery.mock.calls.length,
    }).toEqual({ spawnedPid: child.pid, lateReads: 0 });
  }),
);

live("survives the abrupt loss of its launching server in a separate process group", () =>
  Effect.promise(async () => {
    await using test = fixture();
    const input = { paths: test.paths, instanceId, runtime } satisfies HostLaunchInput;
    const parent = test.spawn(["launcher", JSON.stringify(input)], true);
    const closed = new Promise<void>((resolve) => parent.child.once("close", () => resolve()));
    const lines = NodeReadline.createInterface({ input: parent.child.stdout! });
    const output = lines[Symbol.asyncIterator]();
    const first = await output.next();
    const hostPid = Number(first.value);
    try {
      expect(Number.isSafeInteger(hostPid) && hostPid > 1).toBe(true);
      const ready = await output.next();
      const epoch = ready.value;
      expect(typeof epoch).toBe("string");
      const group = (pid: number) =>
        NodeChildProcess.execFileSync("/bin/ps", ["-p", String(pid), "-o", "pgid="], {
          encoding: "utf8",
          env: {},
        }).trim();
      expect(group(hostPid)).not.toBe(group(parent.pid));
      expect(parent.kill("SIGKILL")).toBe(true);
      expect(await parent.exit).toMatchObject({ signal: "SIGKILL" });
      expect(await test.supervisor.status()).toMatchObject({ status: { epoch } });
      expect(await test.supervisor.stop(epoch!)).toMatchObject({ state: "accepted" });
      // The fixture's inherited stdout stays open until the detached process exits.
      await closed;
    } finally {
      parent.kill("SIGKILL");
      const paths = resolveHostPaths(test.paths, instanceId);
      if (hostPid > 1 && readHostRecord(paths)?.pid === hostPid) process.kill(hostPid, "SIGKILL");
      lines.close();
      await closed;
    }
  }),
);

live("refuses a symlink escape or overlong socket before spawning", () =>
  Effect.promise(async () => {
    await using test = fixture();
    NodeFS.symlinkSync(test.paths.baseDir, NodePath.join(test.paths.stateDir, "pd"));
    await expect(test.supervisor.startOrAttach(start, test.launch)).rejects.toMatchObject({
      code: "unsafe-path",
    });
    const longState = NodePath.join(test.paths.baseDir, "x".repeat(100));
    NodeFS.mkdirSync(longState, { mode: 0o700 });
    const other = makeHostSupervisor({ ...test.paths, stateDir: longState }, instanceId);
    await expect(other.startOrAttach(start, test.launch)).rejects.toMatchObject({
      code: "socket-path-too-long",
    });
    expect(test.handles).toHaveLength(0);
  }),
);

live("keeps management usable for newer and older data peers and refuses a bad proof", () =>
  Effect.promise(async () => {
    await using test = fixture();
    const initial = (await test.supervisor.startOrAttach(start, test.launch))!;
    initial.close();
    const paths = resolveHostPaths(test.paths, instanceId);
    const peer = makeJsonlPeer(NodeNet.createConnection(paths.socket));
    try {
      peer.send({
        kind: "hello",
        instanceId,
        epoch: initial.epoch,
        nonce: "a".repeat(64),
        offer: V1_OFFER,
      });
      expect(await peer.read()).toMatchObject({ kind: "challenge" });
      peer.send({ kind: "authenticate", proof: "0".repeat(64) });
      await expect(peer.read()).rejects.toMatchObject({ code: "closed" });
    } finally {
      peer.close();
    }
    const newOffer = { ...V1_OFFER, data: [{ major: 2, minor: 0, features: [] }] };
    expect(await test.supervisor.status(newOffer)).toMatchObject({
      agreement: { management: 1, data: { state: "incompatible", reason: "no-common-major" } },
    });
    await expect(
      test.supervisor.startOrAttach({ ...start, offer: newOffer }, test.launch),
    ).rejects.toMatchObject({ code: "incompatible-data" });
    await test.supervisor.stop(initial.epoch, newOffer);
    expect(await test.handles[0]?.exit).toMatchObject({ code: 0 });

    await expect(
      test.supervisor.startOrAttach(start, (input) => test.launch(input, "data-2")),
    ).rejects.toMatchObject({ code: "incompatible-data" });
    const found = await test.supervisor.status(V1_OFFER);
    expect(found?.agreement.data.state).toBe("incompatible");
    await test.supervisor.stop(found!.status.epoch);
    expect(await test.handles[1]?.exit).toMatchObject({ code: 0 });
  }),
);

live("refuses a replayed handshake and a reflected challenge on its private socket", () =>
  Effect.promise(async () => {
    await using test = fixture();
    const host = await serveHost({ paths: test.paths, instanceId, runtime });
    try {
      const paths = resolveHostPaths(test.paths, instanceId);
      const key = readPrivateFile(paths.key, 32);
      if (key === undefined) throw new Error("Fixture key is missing");
      const openPeer = () => makeJsonlPeer(NodeNet.createConnection(paths.socket));
      const hello = {
        kind: "hello",
        instanceId,
        epoch: host.record.epoch,
        nonce: "a".repeat(64),
        offer: V1_OFFER,
      };

      const original = openPeer();
      original.send(hello);
      const challenge = decodeFrame(PiDurableChallenge, await original.read());
      const authenticate = {
        kind: "authenticate",
        proof: makeProof(key, "client", {
          instanceId,
          epoch: hello.epoch,
          clientNonce: hello.nonce,
          hostNonce: challenge.nonce,
          clientOffer: hello.offer,
          hostOffer: challenge.offer,
        }),
      };
      original.send(authenticate);
      expect(decodeFrame(PiDurableReady, await original.read()).agreement.management).toBe(1);
      original.close();
      await original.closed;

      for (const useReplay of [true, false]) {
        const peer = openPeer();
        peer.send(hello);
        const fresh = decodeFrame(PiDurableChallenge, await peer.read());
        expect(fresh.nonce === challenge.nonce).toBe(false);
        peer.send(useReplay ? authenticate : { kind: "authenticate", proof: fresh.proof });
        await expect(peer.read()).rejects.toMatchObject({ code: "closed" });
      }
    } finally {
      host.stop();
      await host.finished;
    }
  }),
);

live("closes malformed and silent unauthenticated peers", () =>
  Effect.promise(async () => {
    await using test = fixture();
    const host = await serveHost({ paths: test.paths, instanceId, runtime });
    try {
      const { socket: address } = resolveHostPaths(test.paths, instanceId);
      const socket = NodeNet.createConnection(address);
      const malformed = makeJsonlPeer(socket);
      socket.write("{malformed\n");
      await expect(malformed.read()).rejects.toMatchObject({ code: "closed" });

      const deadline = new AbortController();
      const listening = Promise.withResolvers<void>();
      using _timeout = vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => {
        listening.resolve();
        return deadline.signal;
      });
      const silent = makeJsonlPeer(NodeNet.createConnection(address));
      await listening.promise;
      deadline.abort();
      await expect(silent.read()).rejects.toMatchObject({ code: "closed" });
    } finally {
      host.stop();
      await host.finished;
    }
  }),
);

live(
  "revokes the controller, interrupts admitted work and keeps the queue held when Stop is accepted",
  () =>
    Effect.promise(async () => {
      await using test = fixture();
      const controller = (await test.supervisor.startOrAttach(start, (input) =>
        test.launch(input, "busy"),
      ))!;
      const other = makeHostSupervisor(test.paths, instanceId);
      await controller.detach();
      await expect(
        other.startOrAttach(
          {
            ...start,
            requireIdle: true,
          },
          test.launch,
        ),
      ).rejects.toMatchObject({ code: "resume-required" });
      expect((await other.status())?.status.controllerAttached).toBe(false);
      const existing = (await other.attachExisting(runtime.pin))!;
      expect(existing.admission).toBe("existing-work-only");
      const waiting = await other.status(V1_OFFER);
      expect(waiting?.status).toMatchObject({
        phase: "running",
        work: { active: 1, background: 1, parked: 1 },
      });
      const running = Promise.withResolvers<void>();
      const stopping = Promise.withResolvers<void>();
      const frames: Array<string> = [];
      const watchSignal = new AbortController();
      const watching = other.watchStatus((status) => {
        frames.push(status?.phase ?? "stopped");
        if (status?.phase === "running") running.resolve();
        if (status?.phase === "stopping") stopping.resolve();
      }, watchSignal.signal);
      await running.promise;
      await expect(
        other.startOrAttach({ ...start, runtime: nextRuntime }, test.launch),
      ).rejects.toMatchObject({ code: "replacement-blocked" });
      const result = await other.stop(existing.epoch);
      await stopping.promise;
      expect(result).toMatchObject({
        state: "accepted",
        status: { phase: "stopping", controllerAttached: false },
        holdQueue: true,
      });
      await expect(
        existing.request({
          kind: "session",
          id: "fenced",
          generation: existing.generation,
          method: "inspect",
        }),
      ).rejects.toMatchObject({ code: "stopping" });
      await expect(other.startOrAttach(start, test.launch)).rejects.toMatchObject({
        code: "stopping",
      });
      NodeFS.writeFileSync(NodePath.join(test.paths.baseDir, "finish-drain"), "", { mode: 0o600 });
      expect(await test.handles[0]?.exit).toMatchObject({ code: 0 });
      await watching;
      expect(frames).toEqual(["running", "stopping", "stopped"]);
      expect(NodeFS.existsSync(NodePath.join(test.paths.baseDir, "interrupted"))).toBe(true);
    }),
);

live(
  "replaces a quiescent old pin and keeps the transport generation separate from the epoch",
  () =>
    Effect.promise(async () => {
      await using test = fixture();
      const first = (await test.supervisor.startOrAttach(start, test.launch))!;
      const next = await first.request({ kind: "status", id: "first-status" });
      expect(next).toMatchObject({ status: { controllerAttached: true } });
      await first.detach();
      const reattached = (await test.supervisor.startOrAttach(start, test.launch))!;
      expect(reattached.epoch).toBe(first.epoch);
      expect(reattached.generation).toBeGreaterThan(first.generation);
      await expect(
        reattached.request({
          kind: "session",
          id: "old-generation",
          generation: first.generation,
          method: "inspect",
        }),
      ).rejects.toMatchObject({ code: "stale-controller" });
      await reattached.detach();
      const replacement = (await test.supervisor.startOrAttach(
        { ...start, runtime: nextRuntime },
        test.launch,
      ))!;
      expect(replacement.epoch).not.toBe(first.epoch);
      expect(await test.handles[0]?.exit).toMatchObject({ code: 0 });
      expect((await test.supervisor.status(V1_OFFER))?.status.runtime.pin).toEqual(nextRuntime.pin);
      await test.supervisor.stop(replacement.epoch);
      expect(await test.handles[1]?.exit).toMatchObject({ code: 0 });
    }),
);

it("exits on 30 continuous minutes without a controller or any native work", () => {
  vi.useFakeTimers();
  try {
    const exit = vi.fn();
    const idle = makeIdleExit(exit);
    idle.update(true, { active: 0, background: 0, parked: 0 });
    vi.advanceTimersByTime(IDLE_EXIT_MS);
    expect(exit).not.toHaveBeenCalled();

    idle.update(false, { active: 0, background: 0, parked: 0 });
    vi.advanceTimersByTime(IDLE_EXIT_MS - 1);
    for (const key of ["active", "background", "parked"]) {
      idle.update(false, { active: 0, background: 0, parked: 0, [key]: 1 });
      vi.advanceTimersByTime(IDLE_EXIT_MS);
      expect(exit).not.toHaveBeenCalled();
    }
    idle.update(false, { active: 0, background: 0, parked: 0 });
    vi.advanceTimersByTime(IDLE_EXIT_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
