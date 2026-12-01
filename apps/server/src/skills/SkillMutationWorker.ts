// @effect-diagnostics-next-line nodeBuiltinImport:off -- Manage one scoped native worker child over private IPC.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type { SkillMutationTree } from "./SkillMutationTree.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import { SkillTreeNativeError } from "./skillTreeNative.ts";
import { SkillTreeObservationError, type SkillTreeImage } from "./skillTreeObservation.ts";

type TreeSvc = SkillMutationTree["Service"];
type WorkerOp<A> = Effect.Effect<A, SkillMutationWorkerError>;

/** @public Consumed by S2-C when the operation handlers land. */
export class SkillMutationWorkerError extends Schema.TaggedError<
  SkillMutationWorkerError,
  { readonly brand: unique symbol }
>()("SkillMutationWorkerError", {
  reason: Schema.Literals([...WorkerMain.WORKER_CHILD_ERROR_REASONS, "worker-lost"]),
  cause: Schema.optional(Schema.Union([SkillTreeNativeError, SkillTreeObservationError])),
}) {
  override get message() {
    return `The skill mutation worker step failed (${this.reason}).`;
  }
}

export type SkillMutationWorkerLaunchSpec = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
};
export type SkillMutationWorkerEvent = {
  readonly type: "spawn" | "dispatched" | "started" | "settled" | "exit";
  readonly pid: number;
  readonly id?: number;
  readonly copyMaskProbes?: number;
  readonly launch?: SkillMutationWorkerLaunchSpec;
  readonly code?: number | null;
  readonly signal?: NodeJS.Signals | null;
};
export const SkillMutationWorkerConfig = Context.Reference<{
  readonly launch?: () => SkillMutationWorkerLaunchSpec;
  readonly stopGraceMs?: number;
  readonly jobTimeoutMs?: number;
  readonly onEvent?: (event: SkillMutationWorkerEvent) => void;
}>("t3/skills/SkillMutationWorkerConfig", { defaultValue: () => ({}) });

export function resolveSkillMutationWorkerLaunch(input: {
  readonly executable: string;
  readonly isExecutable: boolean;
  readonly moduleUrl?: string;
}): SkillMutationWorkerLaunchSpec {
  const url = input.moduleUrl ?? import.meta.url;
  const entry = input.isExecutable
    ? []
    : [NodeURL.fileURLToPath(new URL(url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", url))];
  return {
    command: input.executable,
    args: [...entry, WorkerMain.SKILL_WORKER_COMMAND],
    cwd: "/",
    env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
  };
}

/** @public Consumed by S2-C when the operation handlers land. */
export class SkillMutationWorker extends Context.Service<
  SkillMutationWorker,
  {
    readonly publishCopy: (...args: Parameters<TreeSvc["publishCopy"]>) => WorkerOp<SkillTreeImage>;
    readonly observe: (
      ...args: Parameters<TreeSvc["observe"]>
    ) => WorkerOp<Effect.Success<ReturnType<TreeSvc["observe"]>>>;
    readonly dispatch: (
      job: WorkerMain.SkillMutationWorkerJob,
    ) => WorkerOp<WorkerMain.SkillMutationWorkerResult>;
  }
>()("t3/skills/SkillMutationWorker") {}

type Pending = {
  readonly id: number;
  readonly op: WorkerMain.SkillMutationWorkerJob["op"];
  readonly done: Deferred.Deferred<WorkerMain.SkillMutationWorkerResult, SkillMutationWorkerError>;
};
type ChildState = {
  readonly child: NodeChildProcess.ChildProcess;
  readonly pid: number;
  readonly ready: Deferred.Deferred<number, SkillMutationWorkerError>;
  readonly exited: Deferred.Deferred<void>;
  readyReceived: boolean;
  pending: Pending | null;
};

const REASONS = new Set<string>(WorkerMain.WORKER_CHILD_ERROR_REASONS);
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const fail = (reason: SkillMutationWorkerError["reason"]) =>
  new SkillMutationWorkerError({ reason });
const waitTimed = <A, E>(e: Effect.Effect<A, E>, ms: number) =>
  e.pipe(Effect.timeoutOption(Duration.millis(ms)));
const tryRun = (fn: () => void) => {
  try {
    fn();
  } catch {}
};
const trySend = (child: NodeChildProcess.ChildProcess, msg: unknown, onFail: () => void) => {
  try {
    child.send(msg as NodeChildProcess.Serializable, (err) => {
      if (err !== null) onFail();
    });
  } catch {
    onFail();
  }
};
const toError = ({ reason, native, observation }: WorkerMain.SkillMutationWorkerSerializedError) =>
  new SkillMutationWorkerError(
    native
      ? { reason, cause: new SkillTreeNativeError(native) }
      : observation
        ? { reason, cause: new SkillTreeObservationError(observation) }
        : { reason },
  );
const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const config = yield* SkillMutationWorkerConfig;
  const serviceScope = yield* Effect.scope;
  const emit = config.onEvent;
  const stopGraceMs = config.stopGraceMs ?? 5_000;
  const jobTimeoutMs = config.jobTimeoutMs ?? 30_000;
  const lock = Semaphore.makeUnsafe(1);
  let activeChild: ChildState | null = null;
  let closed = false;
  let nextId = 0;

  const settle = (
    state: ChildState,
    pending: Pending,
    outcome: Exit.Exit<WorkerMain.SkillMutationWorkerResult, SkillMutationWorkerError>,
    copyMaskProbes?: number,
  ) => {
    if (state.pending !== pending) return;
    state.pending = null;
    emit?.({
      type: "settled",
      id: pending.id,
      pid: state.pid,
      ...(copyMaskProbes === undefined ? {} : { copyMaskProbes }),
    });
    Deferred.doneUnsafe(pending.done, outcome);
  };

  const loseChild = (state: ChildState) => {
    if (activeChild === state) activeChild = null;
    const lost = fail("worker-lost");
    Deferred.doneUnsafe(state.ready, Exit.fail(lost));
    if (state.pending) settle(state, state.pending, Exit.fail(lost));
    if (state.child.exitCode === null && state.child.signalCode === null)
      tryRun(() => state.child.kill("SIGKILL"));
  };
  const awaitOrLose = Effect.fnUntraced(function* <A>(
    state: ChildState,
    d: Deferred.Deferred<A, SkillMutationWorkerError>,
  ) {
    const res = yield* waitTimed(Deferred.await(d), jobTimeoutMs);
    if (Option.isSome(res)) return res.value;
    loseChild(state);
    return yield* fail("worker-lost");
  });
  const onMessage = (state: ChildState, raw: unknown) => {
    if (!isRec(raw) || typeof raw.type !== "string") return loseChild(state);
    const msg = raw as WorkerMain.SkillMutationWorkerMessage;
    if (msg.type === "ready") {
      if (
        state.readyReceived ||
        typeof msg.pid !== "number" ||
        !Number.isInteger(msg.copyMaskProbes)
      )
        return loseChild(state);
      state.readyReceived = true;
      return Deferred.doneUnsafe(state.ready, Exit.succeed(msg.copyMaskProbes));
    }
    const pending = state.pending;
    if (msg.type === "started")
      return pending?.id === msg.id
        ? emit?.({ type: "started", id: pending.id, pid: state.pid })
        : loseChild(state);
    if (msg.type !== "result" || pending?.id !== msg.id || typeof msg.copyMaskProbes !== "number")
      return loseChild(state);
    if (
      msg.ok === true &&
      msg.value !== undefined &&
      WorkerMain.validateWorkerResult(pending.op, msg.value)
    )
      return settle(state, pending, Exit.succeed(msg.value), msg.copyMaskProbes);
    if (
      msg.ok === false &&
      isRec(msg.error) &&
      typeof msg.error.reason === "string" &&
      REASONS.has(msg.error.reason)
    )
      return settle(state, pending, Exit.fail(toError(msg.error)), msg.copyMaskProbes);
    return loseChild(state);
  };

  const spawnChild = Effect.fnUntraced(function* () {
    const launch =
      config.launch?.() ?? resolveSkillMutationWorkerLaunch({ executable, isExecutable });
    const child = NodeChildProcess.spawn(launch.command, [...launch.args], {
      cwd: launch.cwd,
      env: launch.env,
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const state: ChildState = {
      child,
      pid: child.pid ?? -1,
      ready: Deferred.makeUnsafe(),
      exited: Deferred.makeUnsafe(),
      readyReceived: false,
      pending: null,
    };
    activeChild = state;
    child
      .on("message", (raw) => onMessage(state, raw))
      .on("error", () => {
        loseChild(state);
        if (child.pid === undefined) Deferred.doneUnsafe(state.exited, Exit.void);
      })
      .once("disconnect", () => {
        if (!closed || state.pending !== null) loseChild(state);
      })
      .once("exit", (code, signal) => {
        loseChild(state);
        emit?.({ type: "exit", pid: state.pid, code, signal });
        Deferred.doneUnsafe(state.exited, Exit.void);
      });
    const copyMaskProbes = yield* awaitOrLose(state, state.ready);
    emit?.({ type: "spawn", pid: state.pid, copyMaskProbes, launch });
    return state;
  });
  yield* Scope.addFinalizer(
    serviceScope,
    Effect.gen(function* () {
      closed = true;
      const state = activeChild;
      if (!state) return;
      if (state.pending)
        yield* waitTimed(Effect.exit(Deferred.await(state.pending.done)), stopGraceMs);
      if (state.pending) loseChild(state);
      else if (activeChild === state) {
        if (state.child.connected) tryRun(() => state.child.disconnect());
        if (Option.isNone(yield* waitTimed(Deferred.await(state.exited), 500))) loseChild(state);
      }
      yield* waitTimed(Deferred.await(state.exited), 2_000);
    }),
  );
  const runJob = <A extends WorkerMain.SkillMutationWorkerResult>(
    job: WorkerMain.SkillMutationWorkerJob,
  ): WorkerOp<A> => {
    if (!WorkerMain.isSupportedWorkerHost(platform, architecture))
      return Effect.fail(fail("unsupported"));
    const status = WorkerMain.validateWorkerJob(job);
    if (status !== "ok") return Effect.fail(fail(status));
    const wireJob = WorkerMain.stripWorkerJob(job);
    return lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (closed) return yield* fail("worker-lost");
          const state = activeChild?.child.connected ? activeChild : yield* spawnChild();
          if (closed) return yield* fail("worker-lost");
          const pending: Pending = { id: ++nextId, op: wireJob.op, done: Deferred.makeUnsafe() };
          state.pending = pending;
          emit?.({ type: "dispatched", id: pending.id, pid: state.pid });
          trySend(state.child, { type: "job", id: pending.id, job: wireJob }, () =>
            loseChild(state),
          );
          return (yield* awaitOrLose(state, pending.done)) as A;
        }),
      ),
    );
  };

  return SkillMutationWorker.of({
    publishCopy: Effect.fn("SkillMutationWorker.publishCopy")(
      (proof, expected, operationId, plan) =>
        runJob<SkillTreeImage>({ op: "publishCopy", proof, expected, operationId, plan }),
    ),
    observe: Effect.fn("SkillMutationWorker.observe")((...args: Parameters<TreeSvc["observe"]>) =>
      runJob<Effect.Success<ReturnType<TreeSvc["observe"]>>>({
        op: "observe",
        proof: args[0],
        ...(args[1] ? { slot: args[1] } : {}),
      }),
    ),
    dispatch: Effect.fn("SkillMutationWorker.dispatch")(runJob),
  });
});
/** @public Consumed by S2-C when the operation handlers land. */
export const layer = Layer.effect(SkillMutationWorker, make);
