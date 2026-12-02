// @effect-diagnostics-next-line nodeBuiltinImport:off -- Domain-separated SHA-256 digest of review identifiers.
import * as NodeCrypto from "node:crypto";

import { AuthFilesystemWriteScope, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Reviews from "./SkillOperationReviews.ts";

/** @public Consumed by S2-C action planners (Setup, Copies, Links) and routes. */
export class SkillOperationExecutorError extends Schema.TaggedError<
  SkillOperationExecutorError,
  { readonly brand: unique symbol }
>()("SkillOperationExecutorError", {
  reason: Schema.Literals([
    ...SkillOps.SkillOperationRefusalReason.literals,
    "team-host",
    "route-forbidden",
    "scope-required",
    "busy",
    "placement-unavailable",
    "review-invalid",
    "review-expired",
    "review-used",
    "generation-ended",
    "stale-grant",
    "changed",
    "storage-error",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return `Skill operation executor refused: ${this.reason}.`;
  }
}

export type SkillOperationDirection = "forward" | "undo" | "repair";
export type SkillOperationReadinessState = "pending" | "ready" | "unavailable";
export type SkillOperationWorkerProof = Target.ProvedTarget | Target.ProvedSetupParents;
type JReserve = Journal.SkillOperationJournal["Service"]["reserve"];
type JErr = Effect.Error<ReturnType<JReserve>>;
type Err = SkillOperationExecutorError;
type Ready = "ready" | "unavailable";
type Op = Effect.Success<ReturnType<JReserve>>["operation"];
type OpId = SkillOps.SkillOperationId;
type Status = SkillOps.SkillOperationFinishedStatus;
type Proof = SkillOperationWorkerProof;
type Json = Schema.Json;
type Details = Journal.SkillFinishDetails;
type WkErr = Worker.SkillMutationWorkerError;
type Eff<A, E = Err> = Effect.Effect<A, E>;
type Obs<A> = Eff<A | null, Target.SkillMutationTargetError | WkErr | Err>;
export type SkillJournalOperation = Op;

export type SkillOperationObserver = {
  readonly proveTargets: (op: Op, plan: Json) => Obs<readonly Proof[]>;
  readonly observeSteps: (op: Op, t: readonly Proof[], p: Json) => Obs<readonly (string | null)[]>;
  readonly isSafePartialPrefix?: (op: Op, done: number, plan: Json) => boolean;
  readonly buildFinishDetails?: (op: Op, s: Status, n: number, r?: string) => Details | undefined;
};
export type SkillOperationStepResult =
  | { readonly kind: "done"; readonly receipt?: Journal.SkillStepReceipt }
  | { readonly kind: "conflict" | "repair-required"; readonly reason?: string };
export type SkillOperationStep = {
  readonly preimage: string;
  readonly postimage: string;
  readonly undo: Uint8Array | null;
  readonly run: (opId: OpId, ord: number) => Eff<SkillOperationStepResult, WkErr | Err>;
};
export type SkillOperationSealedPlan = {
  readonly kind: SkillOps.SkillOperationKind;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly preconditionDigest: string;
  readonly operationClasses: readonly SkillOps.SkillOperationClass[];
  readonly projectId: ProjectId | null;
  readonly claims: readonly Journal.SkillOperationClaim[];
  readonly related?: NonNullable<Parameters<JReserve>[1]>["related"];
  readonly plan: Json;
  readonly steps: readonly SkillOperationStep[];
  readonly checkLive?: Eff<boolean, SqlError.SqlError>;
  readonly observer?: SkillOperationObserver;
};
export type SkillOperationExecuteRequest = {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly reviewId: SkillOps.SkillOperationReviewId;
  readonly requestId: SkillOps.SkillOperationRequestId;
  readonly operationClass: SkillOps.SkillOperationClass;
  readonly direction: SkillOperationDirection;
  readonly prepare?: (review: Reviews.SkillOperationReview) => Eff<void>;
  readonly seal: (r: Reviews.ClaimedSkillOperationReview) => Eff<Plan>;
};
export type SkillOperationExecuteResult = {
  readonly receipt: "reserved" | "existing";
  readonly operation: Op;
};
export type SkillOperationStartReport = {
  readonly readiness: Ready;
  readonly outcomes: ReadonlyArray<{ readonly opId: OpId; readonly status: Status }>;
};

/** @public Consumed by S2-C action slices and tests to register startup inspectors. */
export const SkillOperationExecutorConfig = Context.Reference<{
  readonly startupInspectors?: Partial<Record<SkillOps.SkillOperationKind, SkillOperationObserver>>;
}>("t3/skills/SkillOperationExecutorConfig", { defaultValue: () => ({}) });

/** @public Readiness latch exposed to lower-layer consumers (worktree hook, WS config). */
export class SkillOperationReadiness extends Context.Service<
  SkillOperationReadiness,
  {
    readonly current: Eff<SkillOperationReadinessState, never>;
    readonly awaitReady: Eff<Ready, never>;
  }
>()("t3/skills/SkillOperationExecutor/SkillOperationReadiness") {}

type Plan = SkillOperationSealedPlan;
type Observer = SkillOperationObserver;
type ExecReq = SkillOperationExecuteRequest;
type ExecRes = SkillOperationExecuteResult;
type Outcome = { readonly opId: OpId; readonly status: Status };
type ReplayId = {
  readonly reviewIdDigest: string;
  readonly direction: SkillOperationDirection;
  readonly operationClass: SkillOps.SkillOperationClass;
};
type Owner = {
  readonly key: string;
  readonly id: ReplayId;
  phase: "admitting" | "preparing" | "reserving" | "executing" | "settling" | "done";
  waiters: number;
  aborted: boolean;
  cutSettled?: Op | undefined;
  fiber: Fiber.Fiber<ExecRes, Err> | null;
  readonly settled: Deferred.Deferred<ExecRes, Err>;
};
type Restore = <A, E, R>(eff: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
type CallCtx = ReturnType<typeof makeCtx>;

const decodeEnv = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      executorVersion: Schema.Literal(1),
      reviewIdDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u)),
      direction: Schema.Literals(["forward", "undo", "repair"]),
      operationClass: SkillOps.SkillOperationClass,
      action: Schema.String,
      plan: Schema.Json,
    }),
  ),
);
const UNAVAILABLE: SkillOperationStartReport = { readiness: "unavailable", outcomes: [] };
const PRE_DISPATCH = new Set(["message-too-large", "invalid-job", "unsupported", "conflict"]);
const REVIEW_ERR: Record<Reviews.SkillOperationReviewError["reason"], Err["reason"]> = {
  expired: "review-expired",
  consumed: "review-used",
  "generation-ended": "generation-ended",
  unknown: "review-invalid",
  mismatch: "review-invalid",
};

const isSqlErr = (e: unknown): e is SqlError.SqlError =>
  typeof e === "object" && e !== null && "_tag" in e && e._tag === "SqlError";
const fail = (reason: Err["reason"], cause?: unknown) =>
  new SkillOperationExecutorError(cause === undefined ? { reason } : { reason, cause });
const mapJErr = (e: JErr, live?: Err | null): Err =>
  isSqlErr(e)
    ? fail("storage-error", e)
    : e.reason === "invalid-transition" && live
      ? live
      : fail(e.reason, e);
const mapRErr = (e: Reviews.SkillOperationReviewError) => fail(REVIEW_ERR[e.reason], e);
const sameId = (a: ReplayId, b: ReplayId) =>
  a.reviewIdDigest === b.reviewIdDigest &&
  a.direction === b.direction &&
  a.operationClass === b.operationClass;
const matchesReplay = (op: Op, id: ReplayId) => {
  const e = decodeEnv(op.planJson);
  return (
    Option.isSome(e) &&
    sameId(e.value, id) &&
    SkillOps.skillOperationClass(op.kind) === id.operationClass
  );
};
const asExisting = (operation: Op): ExecRes => ({ receipt: "existing", operation });
const toReplay = (op: Op, id: ReplayId): Eff<ExecRes> =>
  matchesReplay(op, id) ? Effect.succeed(asExisting(op)) : Effect.fail(fail("request-conflict"));
const makeCtx = (req: ExecReq) => {
  const { sessionId, authority, scopes } = req.session;
  const { environmentId, operationClass, direction, requestId, reviewId } = req;
  const h = NodeCrypto.createHash("sha256")
    .update(`t3-skill-review-id:v1\0${reviewId}`)
    .digest("hex");
  const id: ReplayId = { reviewIdDigest: `sha256:${h}`, direction, operationClass };
  const rCtx = { environmentId, sessionId, authority, scopes, operationClass };
  return { req, key: `${sessionId}\0${requestId}`, id, rCtx };
};
const matchesReserved = (op: Op, { req, id }: CallCtx, s: Plan) =>
  op.status === "pending" &&
  op.issuerSessionId === req.session.sessionId &&
  op.requestId === req.requestId &&
  op.kind === s.kind &&
  op.targetIdentity === s.targetIdentity &&
  op.projectId === s.projectId &&
  op.preconditionDigest === s.preconditionDigest &&
  op.undoOfOpId === (s.related?.purpose === "undo" ? s.related.opId : null) &&
  matchesReplay(op, id);
const mapAuthErr = (e: Target.SkillMutationTargetError) =>
  fail(e.reason === "team-host" || e.reason === "route-forbidden" ? e.reason : "scope-required", e);
const requireAuth = (s: Target.SkillMutationSession): Eff<void> =>
  (Target.requireSkillMutationAuthority(s) as Eff<void, Target.SkillMutationTargetError>).pipe(
    Effect.mapError(mapAuthErr),
    Effect.andThen(
      s.scopes.includes(AuthFilesystemWriteScope) ? Effect.void : fail("scope-required"),
    ),
  );
const isPre = (o: Owner) =>
  o.phase === "admitting" || o.phase === "preparing" || o.phase === "reserving";
function verifyObserved(op: Op, obs: readonly (string | null)[] | null) {
  if (!obs || obs.length !== op.steps.length) return null;
  let donePrefix = true;
  for (const s of op.steps) {
    const img = obs[s.ordinal];
    if (s.state === "done" && (!donePrefix || img !== s.postimage)) return null;
    // Pending ordinals must strictly match their own preimage, never an unmarked postimage.
    if (s.state !== "done" && ((donePrefix = false), img !== s.preimage)) return null;
  }
  return obs;
}
const planOk = (d: SkillOperationDirection, c: Reviews.ClaimedSkillOperationReview, s: Plan) =>
  s.operationClasses.includes("filesystem") &&
  SkillOps.skillOperationClass(s.kind) === "filesystem" &&
  s.targetIdentity === c.evidence.targetIdentity &&
  s.steps.length > 0 &&
  (d === "forward" ? s.related === undefined : s.related?.purpose === d);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const journal = yield* Journal.SkillOperationJournal;
  const reviews = yield* Reviews.SkillOperationReviews;
  const worker = yield* Worker.SkillMutationWorker;
  const config = yield* SkillOperationExecutorConfig;
  const serviceScope = yield* Effect.scope;
  const drainScope = yield* Scope.make();
  const durable = NodeSqlite.withDurableTransaction(sql);

  let stopping = false;
  let readinessState: SkillOperationReadinessState = "pending";
  const readyDeferred = Deferred.makeUnsafe<Ready>();
  let startupDeferred: Deferred.Deferred<SkillOperationStartReport> | null = null;
  let startupFiber: Fiber.Fiber<SkillOperationStartReport, never> | null = null;
  let activeOwner: Owner | null = null;

  const ensureOpen = () =>
    stopping || readinessState !== "ready" ? fail("placement-unavailable") : Effect.void;
  const stopOr = <A>(eff: Eff<A>) =>
    Effect.catchCause(eff, (c) => (stopping ? fail("placement-unavailable") : Effect.failCause(c)));
  const liveGuard = (o: Owner) =>
    stopping
      ? fail("placement-unavailable")
      : o.aborted || o.waiters === 0
        ? Effect.interrupt
        : Effect.void;
  const settleReady = (state: Ready) => {
    if (readinessState === "pending") readinessState = state;
    const settled: Ready = readinessState === "ready" ? "ready" : "unavailable";
    Deferred.doneUnsafe(readyDeferred, Exit.succeed(settled));
  };
  const readReq = (req: ExecReq) =>
    Effect.mapError(journal.findByRequest(req.session.sessionId, req.requestId), (e) => mapJErr(e));
  const claimRev = (ctx: CallCtx) =>
    Effect.mapError(reviews.claim(ctx.req.reviewId, ctx.req.requestId, ctx.rCtx), mapRErr);
  const obsFor = (s: Plan) => s.observer ?? config.startupInspectors?.[s.kind];
  const prepDetails = (raw?: Details) =>
    raw
      ? Effect.orElseSucceed(journal.prepareFinishDetails(raw), () => undefined)
      : Effect.undefined;
  const warnErr = (msg: string, e: JErr | Err, opId?: OpId) =>
    Effect.logWarning(msg, { opId, reason: isSqlErr(e) ? "storage-error" : e.reason });

  // Untraced helpers below share the enclosing classifyOnStart, execute, or COMMIT-cut span.
  const observeOp = Effect.fnUntraced(function* (op: Op, obs?: Observer, plans?: Map<OpId, Json>) {
    const env = obs ? decodeEnv(op.planJson) : Option.none();
    if (!obs || Option.isNone(env)) return null;
    const inner = env.value.plan;
    plans?.set(op.opId, inner);
    const targets = yield* Effect.orElseSucceed(obs.proveTargets(op, inner), () => null);
    if (targets === null || targets.length === 0) return null;
    for (const proof of targets) {
      const listed = yield* Effect.result(worker.dispatch({ op: "listLeftovers", proof }));
      if (Result.isFailure(listed) || !Array.isArray(listed.success)) return null;
      if (listed.success.some((s) => s.operationId === op.opId)) return null;
    }
    const imgs = yield* Effect.orElseSucceed(obs.observeSteps(op, targets, inner), () => null);
    return verifyObserved(op, imgs);
  });
  const proveUnchanged = (op: Op, obs?: Observer) =>
    Effect.map(observeOp(op, obs), (o) => !!o && op.steps.every((s) => s.state === "pending"));

  const finishStartRow = Effect.fnUntraced(function* (
    op: Op,
    vis: number,
    inner?: Json,
    insp?: Observer,
  ) {
    const safe = inner !== undefined && insp?.isSafePartialPrefix?.(op, vis, inner) === true;
    const status: Status =
      vis === op.steps.length ? "applied" : safe ? "partial" : "repair-required";
    const prep = yield* prepDetails(insp?.buildFinishDetails?.(op, status, vis));
    if (status !== "applied" || op.undoOfOpId === null)
      return yield* Effect.as(journal.finish(op.opId, status, prep), status);
    const tx = Effect.andThen(
      journal.finish(op.opId, "applied", prep),
      journal.recordUndo(op.undoOfOpId, op.opId),
    );
    return yield* durable(tx).pipe(
      Effect.as("applied" as const),
      Effect.catchIf(
        (e) => !isSqlErr(e),
        () => Effect.as(journal.finish(op.opId, "repair-required"), "repair-required" as const),
      ),
    );
  });

  const startTask = Effect.fnUntraced(function* (
    insp: Partial<Record<SkillOps.SkillOperationKind, SkillOperationObserver>>,
  ) {
    const plans = new Map<OpId, Json>();
    const outcomes: Array<Outcome> = [];
    for (const r of yield* journal.classifyOnStart((op) => observeOp(op, insp[op.kind], plans))) {
      const opId = r.kind === "continuable" ? r.operation.opId : r.opId;
      const status: Status =
        r.kind === "continuable"
          ? yield* finishStartRow(
              r.operation,
              r.visibleSteps,
              plans.get(opId),
              insp[r.operation.kind],
            )
          : r.kind === "closed"
            ? "conflict"
            : "repair-required";
      outcomes.push({ opId, status });
    }
    return { readiness: "ready", outcomes } satisfies SkillOperationStartReport;
  });

  const classifyOnStart = Effect.fn("SkillOperationExecutor.classifyOnStart")(() =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (startupDeferred !== null) return yield* restore(Deferred.await(startupDeferred));
        if (stopping) return (settleReady("unavailable"), UNAVAILABLE);
        const done = Deferred.makeUnsafe<SkillOperationStartReport>();
        startupDeferred = done;
        const insp = config.startupInspectors ?? {};
        let startupSettled = false;
        let startupRegistered = false;
        const onStartupExit = (exit: Exit.Exit<SkillOperationStartReport, never>) => {
          if (startupSettled) return;
          startupSettled = true;
          startupFiber = null;
          const report = Exit.isSuccess(exit) ? exit.value : UNAVAILABLE;
          settleReady(report.readiness);
          Deferred.doneUnsafe(done, Exit.succeed(report));
        };
        const registerStartupFiber = (fiber: Fiber.Fiber<SkillOperationStartReport, never>) => {
          if (startupRegistered || startupSettled) return;
          startupRegistered = true;
          startupFiber = fiber;
          fiber.addObserver(onStartupExit);
        };
        const onErr = (c: JErr) => Effect.as(warnErr("Skill startup failed", c), UNAVAILABLE);
        const runStartup = Effect.withFiber((self) => {
          registerStartupFiber(self as Fiber.Fiber<SkillOperationStartReport, never>);
          if (stopping) return Effect.succeed(UNAVAILABLE);
          return Effect.catch(startTask(insp), onErr);
        });
        const fiber = yield* Effect.forkIn(runStartup, drainScope);
        registerStartupFiber(fiber);
        return yield* restore(Deferred.await(done));
      }),
    ),
  );

  const executeSteps = Effect.fnUntraced(function* (op0: Op, s: Plan, owner: Owner, ctx: CallCtx) {
    const { opId } = op0;
    const obs = obsFor(s);
    const safe = obs?.isSafePartialPrefix;
    const build = obs?.buildFinishDetails;
    let done = 0;
    const pre = (n: number): Status =>
      n === 0 ? "conflict" : safe?.(op0, n, s.plan) ? "partial" : "repair-required";
    const txErr = (e: JErr) =>
      Effect.andThen(
        isSqlErr(e) ? warnErr("Settlement SQL failed", e, opId) : Effect.void,
        Effect.fail(mapJErr(e)),
      );
    const doneRes = (op?: Op): ExecRes => ({ receipt: "reserved", operation: op ?? op0 });
    const finishNow = (st: Status, r?: string) =>
      prepDetails(build?.(op0, st, done, r)).pipe(
        Effect.tap(() => Effect.sync(() => (owner.phase = "settling"))),
        Effect.flatMap((p) => Effect.catch(journal.finish(opId, st, p), txErr)),
        Effect.andThen(Effect.map(readReq(ctx.req), doneRes)),
      );

    for (let ord = 0; ord < s.steps.length; ord += 1) {
      if (stopping) return yield* finishNow(pre(done), "stopped");
      const stepRes = yield* Effect.result(s.steps[ord]!.run(opId, ord));
      if (Result.isFailure(stepRes)) {
        const e = stepRes.failure;
        let st: Status = "repair-required";
        if (e._tag === "SkillMutationWorkerError") {
          const lost = e.reason === "worker-lost" || e.reason === "result-undeliverable";
          if (PRE_DISPATCH.has(e.reason)) st = pre(done);
          else if (lost && (yield* proveUnchanged(op0, obs)) && done === 0) st = "conflict";
        }
        return yield* finishNow(st, e.reason);
      }
      const res = stepRes.success;
      if (res.kind !== "done") {
        const st: Status = res.kind === "conflict" ? pre(done) : "repair-required";
        return yield* finishNow(st, res.reason);
      }
      const next = ord + 1;
      const last = ord === s.steps.length - 1;
      const term: Status | null = last ? "applied" : stopping ? pre(next) : null;
      const opt = Effect.option;
      const rcpt = res.receipt ? yield* opt(journal.prepareStepReceipt(res.receipt)) : null;
      const raw = term
        ? build?.(op0, term, next, !last && stopping ? "stopped" : undefined)
        : undefined;
      const det = raw ? yield* opt(journal.prepareFinishDetails(raw)) : null;
      if (rcpt && Option.isNone(rcpt))
        return yield* finishNow("repair-required", "invalid-receipt");
      if (det && Option.isNone(det))
        return yield* finishNow("repair-required", "invalid-finish-details");
      if (term !== null) owner.phase = "settling";

      const tx = Effect.gen(function* () {
        yield* journal.markStepDone(opId, ord, rcpt ? rcpt.value : undefined);
        if (term === null) return;
        yield* journal.finish(opId, term, det ? det.value : undefined);
        if (term === "applied" && s.related?.purpose === "undo")
          yield* journal.recordUndo(s.related.opId, opId);
      });
      yield* Effect.catch(durable(tx), txErr);
      done = next;
      if (term !== null) return doneRes(yield* readReq(ctx.req));
    }
    return yield* finishNow("repair-required");
  });

  const recoverCut = Effect.fnUntraced(function* (ctx: CallCtx, s: Plan) {
    const found = yield* Effect.orElseSucceed(readReq(ctx.req), () => undefined);
    if (!found || !matchesReserved(found, ctx, s)) return undefined;
    const obs = obsFor(s);
    const ok = yield* proveUnchanged(found, obs);
    const status: Status = ok ? "conflict" : "repair-required";
    const tag = ok ? "reserve-cut-unchanged" : "reserve-cut-ambiguous";
    const prep = yield* prepDetails(obs?.buildFinishDetails?.(found, status, 0, tag));
    const settled = yield* journal.finish(found.opId, status, prep).pipe(
      Effect.andThen(readReq(ctx.req)),
      Effect.catch((c) => Effect.as(warnErr("COMMIT-cut settlement failed", c, found.opId), found)),
    );
    return settled ?? found;
  });

  const awaitOwner = (owner: Owner, orig: boolean, restore: Restore): Eff<ExecRes | null> => {
    const wait = restore(Deferred.await(owner.settled)).pipe(
      Effect.map((r): ExecRes => (orig ? r : asExisting(r.operation))),
      Effect.catchCause((c): Eff<ExecRes | null> =>
        !orig && owner.cutSettled
          ? Effect.succeed(asExisting(owner.cutSettled))
          : !orig && owner.aborted && Cause.hasInterruptsOnly(c)
            ? Effect.succeed(null)
            : Effect.failCause(c),
      ),
    );
    if (!orig && owner.aborted) return wait;
    if (!orig) owner.waiters += 1;
    return Effect.onInterrupt(wait, () =>
      Effect.suspend(() => {
        owner.waiters -= 1;
        if (owner.waiters === 0 && isPre(owner)) {
          owner.aborted = true;
          if (owner.fiber)
            return Effect.asVoid(Effect.forkIn(Fiber.interrupt(owner.fiber), drainScope));
        }
        return Effect.void;
      }),
    );
  };

  const matchActive = (ctx: CallCtx, restore: Restore): Eff<ExecRes | null> => {
    const o = activeOwner;
    if (!o || o.key !== ctx.key) return Effect.succeed(null);
    return sameId(o.id, ctx.id)
      ? awaitOwner(o, false, restore)
      : Effect.fail(fail("request-conflict"));
  };
  const resolveExisting = Effect.fnUntraced(function* (ctx: CallCtx) {
    const running = yield* Effect.uninterruptibleMask((restore) => matchActive(ctx, restore));
    if (running !== null) return running;
    const existing = yield* readReq(ctx.req);
    return existing === undefined ? null : yield* toReplay(existing, ctx.id);
  });

  const runOwner = (ctx: CallCtx, owner: Owner): Eff<ExecRes> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const persisted = yield* stopOr(restore(readReq(ctx.req)));
        if (persisted !== undefined) return yield* toReplay(persisted, ctx.id);
        yield* liveGuard(owner);
        yield* Effect.mapError(reviews.peek(ctx.req.reviewId, ctx.rCtx), mapRErr);
        const c = yield* claimRev(ctx);
        owner.phase = "preparing";

        const s = yield* stopOr(restore(ctx.req.seal(c)));
        if (!planOk(ctx.req.direction, c, s)) return yield* fail("invalid-plan");
        yield* liveGuard(owner);
        yield* claimRev(ctx);

        let liveErr: Err | null = null;
        const checkLive = Effect.gen(function* () {
          liveErr = null;
          if (s.checkLive && !(yield* s.checkLive)) return ((liveErr = fail("stale-grant")), false);
          const live = yield* Effect.result(claimRev(ctx));
          if (Result.isFailure(live)) return ((liveErr = live.failure), false);
          return true;
        });
        const { targetIdentity, kind, preconditionDigest, projectId, claims, related, plan } = s;
        const input = {
          issuerSessionId: ctx.req.session.sessionId,
          requestId: ctx.req.requestId,
          targetIdentity,
          kind,
          preconditionDigest,
          plan: { executorVersion: 1, ...ctx.id, action: c.action, plan },
          steps: s.steps.map(({ preimage, postimage, undo }) => ({ preimage, postimage, undo })),
        };
        const adm = { projectId, claims, ...(related ? { related } : {}), checkLive };
        owner.phase = "reserving";
        const resExit = yield* Effect.exit(restore(journal.reserve(input, adm)));
        if (Exit.isFailure(resExit)) {
          owner.cutSettled = yield* recoverCut(ctx, s);
          const err = Cause.findErrorOption(resExit.cause);
          if (Option.isSome(err)) return yield* mapJErr(err.value, liveErr);
          return yield* stopping
            ? fail("placement-unavailable")
            : Effect.failCause(resExit.cause as Cause.Cause<never>);
        }
        // Once journal.reserve commits, execution is server-owned and ignores owner.aborted (R-45).
        const r = resExit.value;
        if (r.kind === "existing") return yield* toReplay(r.operation, ctx.id);
        owner.phase = "executing";
        return yield* executeSteps(r.operation, s, owner, ctx);
      }),
    );

  const admit = (ctx: CallCtx): Eff<ExecRes | null> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* ensureOpen();
        const joined = yield* matchActive(ctx, restore);
        if (joined !== null) return joined;
        yield* ensureOpen();
        if (activeOwner !== null) return null;
        const owner: Owner = {
          key: ctx.key,
          id: ctx.id,
          phase: "admitting",
          waiters: 1,
          aborted: false,
          fiber: null,
          settled: Deferred.makeUnsafe(),
        };
        let ownerSettled = false;
        let ownerRegistered = false;
        const onOwnerExit = (exit: Exit.Exit<ExecRes, Err>) => {
          if (ownerSettled) return;
          ownerSettled = true;
          owner.phase = "done";
          owner.fiber = null;
          if (activeOwner === owner) activeOwner = null;
          Deferred.doneUnsafe(owner.settled, exit);
        };
        const registerOwnerFiber = (fiber: Fiber.Fiber<ExecRes, Err>) => {
          if (ownerRegistered || ownerSettled) return;
          ownerRegistered = true;
          owner.fiber = fiber;
          fiber.addObserver(onOwnerExit);
        };
        activeOwner = owner;
        const runForkedOwner = Effect.withFiber((self) => {
          registerOwnerFiber(self as Fiber.Fiber<ExecRes, Err>);
          if (stopping) return Effect.fail(fail("placement-unavailable"));
          return runOwner(ctx, owner);
        });
        const fiber = yield* Effect.forkIn(runForkedOwner, drainScope);
        registerOwnerFiber(fiber);
        return yield* awaitOwner(owner, true, restore);
      }),
    );

  const execute = Effect.fn("SkillOperationExecutor.execute")(function* (req: ExecReq) {
    yield* requireAuth(req.session);
    yield* ensureOpen();
    const ctx = makeCtx(req);
    const existing = yield* resolveExisting(ctx);
    if (existing !== null) return existing;
    if (req.operationClass !== "filesystem") return yield* fail("review-invalid");
    const peek = yield* Effect.result(
      Effect.mapError(reviews.peek(req.reviewId, ctx.rCtx), mapRErr),
    );
    if (Result.isFailure(peek)) return (yield* resolveExisting(ctx)) ?? (yield* peek.failure);
    if (activeOwner !== null) return (yield* resolveExisting(ctx)) ?? (yield* fail("busy"));
    if (req.prepare) {
      yield* req.prepare(peek.success);
      const after = yield* resolveExisting(ctx);
      if (after !== null) return after;
    }
    return (yield* admit(ctx)) ?? (yield* resolveExisting(ctx)) ?? (yield* fail("busy"));
  });

  const stop = Effect.fn("SkillOperationExecutor.stop")(function* () {
    stopping = true;
    const o = activeOwner;
    if (o?.fiber) yield* isPre(o) ? Fiber.interrupt(o.fiber) : Fiber.await(o.fiber);
    if (startupFiber) yield* Fiber.interrupt(startupFiber);
    settleReady("unavailable");
  });

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.ensuring(stop(), Scope.close(drainScope, Exit.void)),
  );
  return {
    execute,
    classifyOnStart,
    readiness: Effect.sync(() => readinessState),
    awaitReady: Deferred.await(readyDeferred),
    stop,
  };
});

/** @public Server-owned executor for accepted Skills mutations. */
export class SkillOperationExecutor extends Context.Service<SkillOperationExecutor>()(
  "t3/skills/SkillOperationExecutor",
  { make },
) {}
/** @public Provided in `layerLowerSkills`. */
export const layer = Layer.effect(SkillOperationExecutor, SkillOperationExecutor.make);
/** @public Starts once-only startup classification and exposes settled readiness in the lower Skills layer. */
export const layerReadiness = Layer.effect(
  SkillOperationReadiness,
  Effect.flatMap(SkillOperationExecutor, (ex) =>
    Effect.forkScoped(ex.classifyOnStart()).pipe(
      Effect.as(SkillOperationReadiness.of({ current: ex.readiness, awaitReady: ex.awaitReady })),
    ),
  ),
);
