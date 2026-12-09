// @effect-diagnostics-next-line nodeBuiltinImport:off -- Manage one scoped native worker child over private IPC.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type { ParkParentImage, SkillMutationTree, TreePreimage } from "./SkillMutationTree.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import { SkillTreeNativeError } from "./skillTreeNative.ts";
import {
  SkillTreeObservationError,
  type LinkObservation,
  type SkillTreeImage,
  type SkillTreeSummary,
} from "./skillTreeObservation.ts";

type TreeSvc = SkillMutationTree["Service"];
type SetupImageResult = Effect.Success<ReturnType<TreeSvc["createSetupParent"]>>;
type SetupIdentityResult = Effect.Success<ReturnType<TreeSvc["createSetupClaudeParent"]>>;
type SetupAliasResult = Effect.Success<ReturnType<TreeSvc["createSetupClaudeAlias"]>>;
type LinkResult = Effect.Success<ReturnType<TreeSvc["placeLink"]>>;
type SetupAbsentResult = Effect.Success<ReturnType<TreeSvc["removeSetupDirectory"]>>;
type AbsentResult = Effect.Success<ReturnType<TreeSvc["removeLink"]>>;
type SetupObservationResult = Effect.Success<ReturnType<TreeSvc["observeSetup"]>>;
type Job = WorkerMain.SkillMutationWorkerJob;
type Res = WorkerMain.SkillMutationWorkerResult;
type Err = SkillMutationWorkerError;
type WorkerOp<A> = Effect.Effect<A, Err>;

/** @public Consumed by S2-C when the operation handlers land. */
export class SkillMutationWorkerError extends Schema.TaggedError<
  SkillMutationWorkerError,
  { readonly brand: unique symbol }
>()("SkillMutationWorkerError", {
  reason: Schema.Literals([...WorkerMain.WORKER_CHILD_ERROR_REASONS, "worker-lost"]),
  cause: Schema.optional(Schema.Union([SkillTreeNativeError, SkillTreeObservationError])),
  /** True only when the parent refused before sending the job to the child. */
  unsent: Schema.optional(Schema.Literal(true)),
  /** True when capture created the named handoff file and could not prove its removal on failure (R-82). */
  fileMayRemain: Schema.optional(Schema.Literal(true)),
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
  readonly killChild?: (child: NodeChildProcess.ChildProcess) => void;
  readonly stopGraceMs?: number;
  readonly idleTimeoutMs?: number;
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
    readonly prepareCopy: (
      input: WorkerMain.CopyLibrarySource,
    ) => WorkerOp<WorkerMain.PrepareCopyWorkerResult>;
    readonly publishCopy: (
      proof: Parameters<TreeSvc["publishCopy"]>[0],
      expected: Parameters<TreeSvc["publishCopy"]>[1],
      operationId: Parameters<TreeSvc["publishCopy"]>[2],
      plan: WorkerMain.WorkerPublishCopyPlan,
    ) => WorkerOp<SkillTreeImage>;
    readonly captureTree: (
      proof: Parameters<TreeSvc["captureTree"]>[0],
      destination: WorkerMain.ArchiveFileDestination,
      options?: {
        readonly expected?: TreePreimage;
        readonly maxArchiveBytes?: number;
      },
    ) => WorkerOp<WorkerMain.CaptureTreeWorkerResult>;
    readonly publishArchive: (
      proof: Parameters<TreeSvc["publishArchive"]>[0],
      expected: Parameters<TreeSvc["publishArchive"]>[1],
      operationId: Parameters<TreeSvc["publishArchive"]>[2],
      archive: WorkerMain.ArchiveFileSource,
    ) => WorkerOp<WorkerMain.PublishArchiveWorkerResult>;
    readonly verifyArchive: (
      archive: WorkerMain.ArchiveFileSource,
    ) => WorkerOp<WorkerMain.VerifyArchiveWorkerResult>;
    readonly placeLink: (...args: Parameters<TreeSvc["placeLink"]>) => WorkerOp<LinkResult>;
    readonly replaceLink: (...args: Parameters<TreeSvc["replaceLink"]>) => WorkerOp<LinkResult>;
    readonly removeLink: (...args: Parameters<TreeSvc["removeLink"]>) => WorkerOp<AbsentResult>;
    readonly observeLink: (
      ...args: Parameters<TreeSvc["observeLink"]>
    ) => WorkerOp<LinkObservation>;
    readonly observe: (
      ...args: Parameters<TreeSvc["observe"]>
    ) => WorkerOp<WorkerMain.ObserveSummaryWorkerResult>;
    readonly observeEntries: (
      ...args: Parameters<TreeSvc["observe"]>
    ) => WorkerOp<WorkerMain.ObserveEntriesWorkerResult>;
    readonly quarantine: (...args: Parameters<TreeSvc["quarantine"]>) => WorkerOp<SkillTreeSummary>;
    readonly restore: (...args: Parameters<TreeSvc["restore"]>) => WorkerOp<SkillTreeSummary>;
    readonly createParkParent: (
      ...args: Parameters<TreeSvc["createParkParent"]>
    ) => WorkerOp<ParkParentImage>;
    readonly moveParkTree: (
      ...args: Parameters<TreeSvc["moveParkTree"]>
    ) => WorkerOp<SkillTreeSummary>;
    readonly observeParkParent: (
      ...args: Parameters<TreeSvc["observeParkParent"]>
    ) => WorkerOp<ParkParentImage>;
    readonly observeParkEndpoints: (
      ...args: Parameters<TreeSvc["observeParkEndpoints"]>
    ) => WorkerOp<WorkerMain.ParkEndpointsWorkerResult>;
    readonly createSetupParent: (
      ...args: Parameters<TreeSvc["createSetupParent"]>
    ) => WorkerOp<SetupImageResult>;
    readonly createSetupClaudeParent: (
      ...args: Parameters<TreeSvc["createSetupClaudeParent"]>
    ) => WorkerOp<SetupIdentityResult>;
    readonly createSetupClaudeAlias: (
      ...args: Parameters<TreeSvc["createSetupClaudeAlias"]>
    ) => WorkerOp<SetupAliasResult>;
    readonly removeSetupClaudeAlias: (
      ...args: Parameters<TreeSvc["removeSetupClaudeAlias"]>
    ) => WorkerOp<SetupAbsentResult>;
    readonly removeSetupDirectory: (
      ...args: Parameters<TreeSvc["removeSetupDirectory"]>
    ) => WorkerOp<SetupAbsentResult>;
    readonly observeSetup: (
      ...args: Parameters<TreeSvc["observeSetup"]>
    ) => WorkerOp<SetupObservationResult>;
    readonly dispatch: (job: Job) => WorkerOp<Res>;
  }
>()("t3/skills/SkillMutationWorker") {}

type Pending = {
  readonly id: number;
  readonly op: Job["op"];
  readonly done: Deferred.Deferred<Res, Err>;
};
type ChildState = {
  readonly child: NodeChildProcess.ChildProcess;
  readonly pid: number;
  readonly ready: Deferred.Deferred<number, Err>;
  readonly exited: Deferred.Deferred<void>;
  didExit: boolean;
  pending: Pending | null;
};

const fail = (reason: Err["reason"]) => new SkillMutationWorkerError({ reason });
const done = Deferred.doneUnsafe;
const waitTimed = <A, E>(e: Effect.Effect<A, E>, ms: number) =>
  e.pipe(Effect.timeoutOption(Duration.millis(ms)));
const tryRun = (fn: () => void, onErr?: () => void) => {
  try {
    fn();
  } catch {
    onErr?.();
  }
};
const toError = (e: WorkerMain.SkillMutationWorkerSerializedError) =>
  new SkillMutationWorkerError({
    ...(e.native
      ? { reason: e.reason, cause: new SkillTreeNativeError(e.native) }
      : e.observation
        ? { reason: e.reason, cause: new SkillTreeObservationError(e.observation) }
        : { reason: e.reason }),
    ...(e.fileMayRemain ? { fileMayRemain: true as const } : {}),
  });

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const config = yield* SkillMutationWorkerConfig;
  const serviceScope = yield* Effect.scope;
  const { stopGraceMs = 5_000, jobTimeoutMs = 30_000, onEvent: emit } = config;
  const idleTimeoutMs = config.idleTimeoutMs ?? 5 * 60_000;
  const killChild = config.killChild ?? ((c) => c.kill("SIGKILL"));
  const lock = Semaphore.makeUnsafe(1);
  let activeChild: ChildState | null = null;
  let retiringChild: ChildState | null = null;
  let closed = false;
  let nextId = 0;
  let idleGeneration = 0;
  let idleFiber: Fiber.Fiber<void, never> | null = null;

  const killIfAlive = (s: ChildState) => {
    if (!s.didExit && s.child.exitCode === null && s.child.signalCode === null)
      tryRun(() => killChild(s.child));
  };
  const settle = (s: ChildState, p: Pending, out: Exit.Exit<Res, Err>, copyMaskProbes?: number) => {
    if (s.pending !== p) return;
    s.pending = null;
    const ev = { type: "settled", id: p.id, pid: s.pid } as const;
    emit?.(copyMaskProbes === undefined ? ev : { ...ev, copyMaskProbes });
    done(p.done, out);
  };
  const loseChild = (s: ChildState) => {
    if (activeChild === s) activeChild = null;
    if (!s.didExit) retiringChild = s;
    const lost = fail("worker-lost");
    done(s.ready, Exit.fail(lost));
    if (s.pending) settle(s, s.pending, Exit.fail(lost));
    killIfAlive(s);
  };
  const onExit = (s: ChildState, emitExit?: () => void) => {
    s.didExit = true;
    if (retiringChild === s) retiringChild = null;
    loseChild(s);
    emitExit?.();
    done(s.exited, Exit.void);
  };
  const awaitRetirement = Effect.fnUntraced(function* (s: ChildState, ms: number) {
    if (s.didExit) return true;
    killIfAlive(s);
    return Option.isSome(yield* waitTimed(Deferred.await(s.exited), ms)) && s.didExit;
  });
  const awaitOrLose = Effect.fnUntraced(function* <A>(s: ChildState, d: Deferred.Deferred<A, Err>) {
    const res = yield* waitTimed(Deferred.await(d), jobTimeoutMs);
    if (Option.isSome(res)) return res.value;
    loseChild(s);
    return yield* fail("worker-lost");
  });
  const onMessage = (s: ChildState, raw: unknown) => {
    try {
      const decoded = WorkerMain.decodeWorkerMessage(raw);
      if (Option.isNone(decoded)) return loseChild(s);
      const msg = decoded.value;
      if (msg.type === "ready")
        return void (done(s.ready, Exit.succeed(msg.copyMaskProbes)) || loseChild(s));
      const p = s.pending;
      if (msg.type === "started")
        return p?.id === msg.id ? emit?.({ type: "started", id: p.id, pid: s.pid }) : loseChild(s);
      if (p?.id !== msg.id) return loseChild(s);
      if (!msg.ok)
        return msg.error.reason === "message-too-large"
          ? loseChild(s)
          : settle(s, p, Exit.fail(toError(msg.error)), msg.copyMaskProbes);
      const val = WorkerMain.decodeWorkerResult(p.op, msg.value);
      return Option.isSome(val)
        ? settle(s, p, Exit.succeed(val.value), msg.copyMaskProbes)
        : loseChild(s);
    } catch {
      loseChild(s);
    }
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
    const s: ChildState = {
      child,
      pid: child.pid ?? -1,
      ready: Deferred.makeUnsafe(),
      exited: Deferred.makeUnsafe(),
      didExit: false,
      pending: null,
    };
    activeChild = s;
    child
      .on("message", (raw) => onMessage(s, raw))
      .on("error", () => (child.pid === undefined ? onExit(s) : loseChild(s)))
      .once("disconnect", () => (s.pending || (!closed && activeChild === s)) && loseChild(s))
      .once("exit", (code, signal) =>
        onExit(s, () => emit?.({ type: "exit", pid: s.pid, code, signal })),
      );
    const copyMaskProbes = yield* awaitOrLose(s, s.ready);
    emit?.({ type: "spawn", pid: s.pid, copyMaskProbes, launch });
    return s;
  });
  yield* Scope.addFinalizer(
    serviceScope,
    Effect.gen(function* () {
      closed = true;
      if (idleFiber) yield* Fiber.interrupt(idleFiber);
      const s = activeChild;
      if (s) {
        if (s.pending) yield* waitTimed(Effect.exit(Deferred.await(s.pending.done)), stopGraceMs);
        if (s.pending) loseChild(s);
        else if (activeChild === s) {
          if (s.child.connected) tryRun(() => s.child.disconnect());
          if (Option.isNone(yield* waitTimed(Deferred.await(s.exited), 500))) loseChild(s);
        }
      }
      const target = retiringChild ?? s;
      if (target) yield* awaitRetirement(target, stopGraceMs);
    }),
  );
  const runJob = <A extends Res>(job: Job): WorkerOp<A> => {
    if (!WorkerMain.isSupportedWorkerHost(platform, architecture))
      return Effect.fail(new SkillMutationWorkerError({ reason: "unsupported", unsent: true }));
    const decoded = WorkerMain.decodeWorkerJob(job);
    if (!decoded.ok)
      return Effect.fail(new SkillMutationWorkerError({ reason: decoded.reason, unsent: true }));
    return lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (closed) return yield* fail("worker-lost");
          idleGeneration++;
          if (idleFiber) yield* Fiber.interrupt(idleFiber);
          if (activeChild && !activeChild.child.connected) loseChild(activeChild);
          if (retiringChild && !(yield* awaitRetirement(retiringChild, jobTimeoutMs)))
            return yield* fail("worker-lost");
          const s = closed ? null : (activeChild ?? (yield* spawnChild()));
          if (!s || closed) return yield* fail("worker-lost");
          const p: Pending = { id: ++nextId, op: decoded.job.op, done: Deferred.makeUnsafe() };
          s.pending = p;
          emit?.({ type: "dispatched", id: p.id, pid: s.pid });
          const msg = { type: "job", id: p.id, job: decoded.job } as NodeChildProcess.Serializable;
          tryRun(
            () => s.child.send(msg, (e) => e !== null && loseChild(s)),
            () => loseChild(s),
          );
          const result = yield* Effect.exit(awaitOrLose(s, p.done));
          if (!closed && activeChild && activeChild.pending === null && idleTimeoutMs > 0) {
            const target = activeChild;
            const generation = ++idleGeneration;
            // A job holding the permit must be able to cancel a timer waiting for it.
            const retire = Effect.gen(function* () {
              if (closed || activeChild !== target || idleGeneration !== generation) return;
              if (target.pending !== null) return;
              activeChild = null;
              if (target.child.connected) tryRun(() => target.child.disconnect());
              if (Option.isNone(yield* waitTimed(Deferred.await(target.exited), 500)))
                loseChild(target);
              yield* awaitRetirement(target, stopGraceMs);
            }).pipe(Effect.uninterruptible, lock.withPermits(1));
            const idle = Effect.andThen(Effect.sleep(Duration.millis(idleTimeoutMs)), retire);
            idleFiber = yield* Effect.forkIn(Effect.interruptible(idle), serviceScope);
          }
          return (yield* result) as A;
        }),
      ),
    );
  };

  const observeJob = (
    op: "observe" | "observeEntries",
    ...[proof, slot]: Parameters<TreeSvc["observe"]>
  ): Job => {
    if ("rootKind" in proof) {
      if (op === "observe") {
        return slot ? { op: "observe", proof, slot } : { op: "observe", proof };
      }
      return slot ? { op: "observeEntries", proof, slot } : { op: "observeEntries", proof };
    }
    const rootSlot = slot as WorkerMain.WorkerRootSlot;
    return op === "observe"
      ? { op: "observe", proof, slot: rootSlot }
      : { op: "observeEntries", proof, slot: rootSlot };
  };

  return SkillMutationWorker.of({
    prepareCopy: Effect.fn("SkillMutationWorker.prepareCopy")((input) =>
      runJob<WorkerMain.PrepareCopyWorkerResult>({ op: "prepareCopy", input }),
    ),
    publishCopy: Effect.fn("SkillMutationWorker.publishCopy")(
      (proof, expected, operationId, plan) =>
        runJob<SkillTreeImage>({ op: "publishCopy", proof, expected, operationId, plan }),
    ),
    captureTree: Effect.fn("SkillMutationWorker.captureTree")((proof, destination, options) =>
      runJob<WorkerMain.CaptureTreeWorkerResult>({
        op: "captureTree",
        proof,
        destination,
        ...(options?.expected === undefined ? {} : { expected: options.expected }),
        ...(options?.maxArchiveBytes === undefined
          ? {}
          : { maxArchiveBytes: options.maxArchiveBytes }),
      }),
    ),
    publishArchive: Effect.fn("SkillMutationWorker.publishArchive")(
      (proof, expected, operationId, archive) =>
        runJob<WorkerMain.PublishArchiveWorkerResult>({
          op: "publishArchive",
          proof,
          expected,
          operationId,
          archive,
        }),
    ),
    verifyArchive: Effect.fn("SkillMutationWorker.verifyArchive")((archive) =>
      runJob<WorkerMain.VerifyArchiveWorkerResult>({
        op: "verifyArchive",
        archive,
      }),
    ),
    placeLink: Effect.fn("SkillMutationWorker.placeLink")((proof, expected, materialized) =>
      runJob<LinkResult>({ op: "placeLink", proof, expected, materialized }),
    ),
    replaceLink: Effect.fn("SkillMutationWorker.replaceLink")(
      (proof, expected, materialized, operationId) =>
        runJob<LinkResult>({ op: "replaceLink", proof, expected, materialized, operationId }),
    ),
    removeLink: Effect.fn("SkillMutationWorker.removeLink")((proof, expected) =>
      runJob<AbsentResult>({ op: "removeLink", proof, expected }),
    ),
    observeLink: Effect.fn("SkillMutationWorker.observeLink")((proof, slot) =>
      runJob<LinkObservation>(
        slot ? { op: "observeLink", proof, slot } : { op: "observeLink", proof },
      ),
    ),
    observe: Effect.fn("SkillMutationWorker.observe")((...args: Parameters<TreeSvc["observe"]>) =>
      runJob<WorkerMain.ObserveSummaryWorkerResult>(observeJob("observe", ...args)),
    ),
    observeEntries: Effect.fn("SkillMutationWorker.observeEntries")(
      (...args: Parameters<TreeSvc["observe"]>) =>
        runJob<WorkerMain.ObserveEntriesWorkerResult>(observeJob("observeEntries", ...args)),
    ),
    quarantine: Effect.fn("SkillMutationWorker.quarantine")((proof, expected, operationId) =>
      runJob<SkillTreeSummary>({ op: "quarantine", proof, expected, operationId }),
    ),
    restore: Effect.fn("SkillMutationWorker.restore")((proof, expected, operationId, quarantined) =>
      runJob<SkillTreeSummary>({ op: "restore", proof, expected, operationId, quarantined }),
    ),
    createParkParent: Effect.fn("SkillMutationWorker.createParkParent")((proof, expected) =>
      runJob<ParkParentImage>({ op: "createParkParent", proof, expected }),
    ),
    moveParkTree: Effect.fn("SkillMutationWorker.moveParkTree")((proof, { identity, digest }) =>
      runJob<SkillTreeSummary>({ op: "moveParkTree", proof, expected: { identity, digest } }),
    ),
    observeParkParent: Effect.fn("SkillMutationWorker.observeParkParent")((proof) =>
      runJob<ParkParentImage>({ op: "observeParkParent", proof }),
    ),
    observeParkEndpoints: Effect.fn("SkillMutationWorker.observeParkEndpoints")((proof) =>
      runJob<WorkerMain.ParkEndpointsWorkerResult>({ op: "observeParkEndpoints", proof }),
    ),
    createSetupParent: Effect.fn("SkillMutationWorker.createSetupParent")((proof, expected) =>
      runJob<SetupImageResult>({ op: "createSetupParent", proof, expected }),
    ),
    createSetupClaudeParent: Effect.fn("SkillMutationWorker.createSetupClaudeParent")(
      (proof, expected) =>
        runJob<SetupIdentityResult>({ op: "createSetupClaudeParent", proof, expected }),
    ),
    createSetupClaudeAlias: Effect.fn("SkillMutationWorker.createSetupClaudeAlias")(
      (proof, expected, claudeParent) =>
        runJob<SetupAliasResult>({ op: "createSetupClaudeAlias", proof, expected, claudeParent }),
    ),
    removeSetupClaudeAlias: Effect.fn("SkillMutationWorker.removeSetupClaudeAlias")(
      (proof, claudeParent, expected) =>
        runJob<SetupAbsentResult>({ op: "removeSetupClaudeAlias", proof, claudeParent, expected }),
    ),
    removeSetupDirectory: Effect.fn("SkillMutationWorker.removeSetupDirectory")(
      (proof, target, expected) =>
        runJob<SetupAbsentResult>({ op: "removeSetupDirectory", proof, target, expected }),
    ),
    observeSetup: Effect.fn("SkillMutationWorker.observeSetup")((proof, options) =>
      runJob<SetupObservationResult>(
        options?.includeClaude === undefined
          ? { op: "observeSetup", proof }
          : { op: "observeSetup", proof, includeClaude: options.includeClaude },
      ),
    ),
    dispatch: Effect.fn("SkillMutationWorker.dispatch")(runJob),
  });
});
/** @public Consumed by S2-C when the operation handlers land. */
export const layer = Layer.effect(SkillMutationWorker, make);
