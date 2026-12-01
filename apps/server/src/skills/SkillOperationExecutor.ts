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
type Status = SkillOps.SkillOperationFinishedStatus;
type Eff<A, E = Err> = Effect.Effect<A, E>;
type Obs<A> = Eff<
  A | null,
  Target.SkillMutationTargetError | Worker.SkillMutationWorkerError | Err
>;
export type SkillJournalOperation = Op;

export type SkillOperationObserver = {
  readonly proveTargets: (op: Op, plan: Schema.Json) => Obs<readonly SkillOperationWorkerProof[]>;
  readonly observeSteps: (
    op: Op,
    t: readonly SkillOperationWorkerProof[],
    p: Schema.Json,
  ) => Obs<readonly (string | null)[]>;
  readonly isSafePartialPrefix?: (op: Op, done: number, plan: Schema.Json) => boolean;
  readonly buildFinishDetails?: (
    op: Op,
    s: Status,
    n: number,
    r?: string,
  ) => Journal.SkillFinishDetails | undefined;
};
export type SkillOperationStepResult =
  | {
      readonly kind: "done";
      readonly receipt?: Journal.SkillStepReceipt;
      readonly writeInTransaction?: Eff<void, SqlError.SqlError | Err>;
    }
  | { readonly kind: "conflict" | "repair-required"; readonly reason?: string };
export type SkillOperationStep = {
  readonly preimage: string;
  readonly postimage: string;
  readonly undo: Uint8Array | null;
  readonly run: (
    opId: SkillOps.SkillOperationId,
    ordinal: number,
  ) => Eff<SkillOperationStepResult, Worker.SkillMutationWorkerError | Err>;
};
export type SkillOperationSealedPlan = {
  readonly kind: SkillOps.SkillOperationKind;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly preconditionDigest: string;
  readonly operationClasses: readonly SkillOps.SkillOperationClass[];
  readonly projectId: ProjectId | null;
  readonly claims: readonly Journal.SkillOperationClaim[];
  readonly related?: NonNullable<Parameters<JReserve>[1]>["related"];
  readonly plan: Schema.Json;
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
  readonly outcomes: ReadonlyArray<{
    readonly opId: SkillOps.SkillOperationId;
    readonly status: Status;
  }>;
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
type ReplayId = {
  readonly reviewIdDigest: string;
  readonly direction: SkillOperationDirection;
  readonly operationClass: SkillOps.SkillOperationClass;
};
type Owner = {
  readonly id: ReplayId;
  phase: "preparing" | "reserving" | "executing" | "settling" | "done";
  waiters: number;
  cutSettled: Op | undefined;
  fiber: Fiber.Fiber<Exit.Exit<ExecRes, Err>, never> | null;
  readonly settled: Deferred.Deferred<ExecRes, Err>;
};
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

const makeOwner = (id: ReplayId): Owner => ({
  id,
  phase: "preparing",
  waiters: 1,
  cutSettled: undefined,
  fiber: null,
  settled: Deferred.makeUnsafe(),
});
const finishDef = Deferred.doneUnsafe;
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
const jErr = (e: JErr) => mapJErr(e);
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
const parsePlan = (json: string): Schema.Json | null => {
  const e = decodeEnv(json);
  if (Option.isSome(e)) return e.value.plan;
  try {
    return JSON.parse(json) as Schema.Json;
  } catch {
    return null;
  }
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
const requireAuth = (s: Target.SkillMutationSession): Eff<void> => {
  const r = Target.requireSkillMutationAuthority(s) as Eff<void, Target.SkillMutationTargetError>;
  const map = (e: Target.SkillMutationTargetError) =>
    fail(
      e.reason === "team-host" || e.reason === "route-forbidden" ? e.reason : "scope-required",
      e,
    );
  const w = s.scopes.includes(AuthFilesystemWriteScope) ? Effect.void : fail("scope-required");
  return r.pipe(Effect.mapError(map), Effect.andThen(w));
};
const isPre = (o: Owner) => o.phase === "preparing" || o.phase === "reserving";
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

  let permitHeld = false;
  let stopping = false;
  let readinessState: SkillOperationReadinessState = "pending";
  const readyDeferred = Deferred.makeUnsafe<Ready>();
  let startupDeferred: Deferred.Deferred<SkillOperationStartReport> | null = null;
  let startupFiber: Fiber.Fiber<SkillOperationStartReport, never> | null = null;
  let activeOwner: Owner | null = null;
  const inFlight = new Map<string, Owner>();

  const settleReady = (state: Ready) => {
    if (readinessState === "pending") readinessState = state;
    finishDef(readyDeferred, Exit.succeed(readinessState === "ready" ? "ready" : "unavailable"));
  };
  const readReq = (req: ExecReq) =>
    journal.findByRequest(req.session.sessionId, req.requestId).pipe(Effect.mapError(jErr));
  const claimRev = (ctx: CallCtx) =>
    reviews.claim(ctx.req.reviewId, ctx.req.requestId, ctx.rCtx).pipe(Effect.mapError(mapRErr));
  const obsFor = (s: Plan) => s.observer ?? config.startupInspectors?.[s.kind];
  const prepDetails = (raw?: Journal.SkillFinishDetails) =>
    raw
      ? journal.prepareFinishDetails(raw).pipe(Effect.orElseSucceed(() => undefined))
      : Effect.undefined;
  const warnErr = (msg: string, e: JErr | Err, opId?: SkillOps.SkillOperationId) =>
    Effect.logWarning(msg, { opId, reason: isSqlErr(e) ? "storage-error" : e.reason });

  // Untraced helpers below share the enclosing classifyOnStart, execute, or COMMIT-cut span.
  const observeOp = Effect.fnUntraced(function* (op: Op, obs: Observer | undefined) {
    const inner = obs ? parsePlan(op.planJson) : null;
    if (!obs || inner === null) return null;
    const targets = yield* obs.proveTargets(op, inner).pipe(Effect.orElseSucceed(() => null));
    if (targets === null || targets.length === 0) return null;
    for (const proof of targets) {
      const listed = yield* worker.dispatch({ op: "listLeftovers", proof }).pipe(Effect.result);
      if (Result.isFailure(listed) || !Array.isArray(listed.success)) return null;
      if (listed.success.some((s) => s.operationId === op.opId)) return null;
    }
    const imgs = yield* obs.observeSteps(op, targets, inner).pipe(Effect.orElseSucceed(() => null));
    return verifyObserved(op, imgs);
  });
  const proveUnchanged = (op: Op, obs?: Observer) =>
    observeOp(op, obs).pipe(
      Effect.map((o) => o !== null && op.steps.every((s) => s.state === "pending")),
    );

  const finishStartRow = Effect.fnUntraced(function* (op: Op, vis: number, insp?: Observer) {
    const n = op.steps.filter((s) => s.state === "done").length;
    const inner = parsePlan(op.planJson);
    const safe = inner !== null && insp?.isSafePartialPrefix?.(op, n, inner) === true;
    const status: Status =
      vis !== n || n === 0
        ? "repair-required"
        : n === op.steps.length
          ? "applied"
          : safe
            ? "partial"
            : "repair-required";
    const prep = yield* prepDetails(insp?.buildFinishDetails?.(op, status, n));
    if (status !== "applied" || op.undoOfOpId === null)
      return yield* journal.finish(op.opId, status, prep).pipe(Effect.as(status));
    const tx = journal
      .finish(op.opId, "applied", prep)
      .pipe(Effect.andThen(journal.recordUndo(op.undoOfOpId, op.opId)));
    const res = yield* durable(tx).pipe(Effect.result);
    if (Result.isSuccess(res)) return "applied" as const;
    if (isSqlErr(res.failure)) return yield* res.failure;
    return yield* journal
      .finish(op.opId, "repair-required")
      .pipe(Effect.as("repair-required" as const));
  });

  const classifyOnStart = Effect.fn("SkillOperationExecutor.classifyOnStart")(function* () {
    if (startupDeferred !== null) return yield* Deferred.await(startupDeferred);
    if (stopping) return (settleReady("unavailable"), UNAVAILABLE);
    const done = Deferred.makeUnsafe<SkillOperationStartReport>();
    startupDeferred = done;
    const insp = config.startupInspectors ?? {};
    const task = Effect.gen(function* () {
      const outcomes: Array<{ readonly opId: SkillOps.SkillOperationId; readonly status: Status }> =
        [];
      for (const r of yield* journal.classifyOnStart((op) => observeOp(op, insp[op.kind]))) {
        const opId = r.kind === "continuable" ? r.operation.opId : r.opId;
        const status: Status =
          r.kind === "continuable"
            ? yield* finishStartRow(r.operation, r.visibleSteps, insp[r.operation.kind])
            : r.kind === "closed"
              ? "conflict"
              : "repair-required";
        outcomes.push({ opId, status });
      }
      return { readiness: "ready", outcomes } satisfies SkillOperationStartReport;
    }).pipe(
      Effect.catch((c) =>
        warnErr("Skill startup classification failed", c).pipe(Effect.as(UNAVAILABLE)),
      ),
    );
    startupFiber = yield* Effect.forkIn(task, drainScope);
    startupFiber.addObserver((exit) => {
      startupFiber = null;
      const report = Exit.isSuccess(exit) ? exit.value : UNAVAILABLE;
      settleReady(report.readiness);
      finishDef(done, Exit.succeed(report));
    });
    return yield* Deferred.await(done);
  });

  const executeSteps = Effect.fnUntraced(function* (op0: Op, s: Plan, owner: Owner, ctx: CallCtx) {
    const { opId } = op0;
    const obs = obsFor(s);
    let done = 0;
    const pre = (n: number): Status => {
      if (n === 0) return "conflict";
      return obs?.isSafePartialPrefix?.(op0, n, s.plan) ? "partial" : "repair-required";
    };
    const txErr = (e: JErr | Err) => {
      if (e._tag === "SkillOperationExecutorError") return Effect.fail(e);
      return (
        isSqlErr(e) ? warnErr("Skill settlement SQL failed; preserving row", e, opId) : Effect.void
      ).pipe(Effect.andThen(Effect.fail(mapJErr(e))));
    };
    const resOp = (op: Op | undefined): ExecRes => ({ receipt: "reserved", operation: op ?? op0 });
    const finishNow = (status: Status, reason?: string) =>
      prepDetails(obs?.buildFinishDetails?.(op0, status, done, reason)).pipe(
        Effect.tap(() => Effect.sync(() => (owner.phase = "settling"))),
        Effect.flatMap((prep) => journal.finish(opId, status, prep).pipe(Effect.catch(txErr))),
        Effect.andThen(Effect.map(readReq(ctx.req), resOp)),
      );

    for (let ord = 0; ord < s.steps.length; ord += 1) {
      if (stopping) return yield* finishNow(pre(done), "stopped");
      const stepRes = yield* s.steps[ord]!.run(opId, ord).pipe(Effect.result);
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
      const rcpt = res.receipt
        ? yield* Effect.option(journal.prepareStepReceipt(res.receipt))
        : null;
      if (rcpt && Option.isNone(rcpt))
        return yield* finishNow("repair-required", "invalid-receipt");
      const raw = term
        ? obs?.buildFinishDetails?.(op0, term, next, !last && stopping ? "stopped" : undefined)
        : undefined;
      const det = raw ? yield* Effect.option(journal.prepareFinishDetails(raw)) : null;
      if (det && Option.isNone(det))
        return yield* finishNow("repair-required", "invalid-finish-details");
      if (term !== null) owner.phase = "settling";

      const tx = Effect.gen(function* () {
        yield* journal.markStepDone(opId, ord, rcpt ? rcpt.value : undefined);
        if (res.writeInTransaction) yield* res.writeInTransaction;
        if (term === null) return;
        yield* journal.finish(opId, term, det ? det.value : undefined);
        if (term === "applied" && s.related?.purpose === "undo")
          yield* journal.recordUndo(s.related.opId, opId);
      });
      yield* durable(tx).pipe(Effect.catch(txErr));
      done = next;
      if (term !== null) return resOp(yield* readReq(ctx.req));
    }
    return yield* finishNow("repair-required");
  });

  const recoverCut = Effect.fnUntraced(function* (ctx: CallCtx, s: Plan) {
    const found = yield* readReq(ctx.req).pipe(Effect.orElseSucceed(() => undefined));
    if (!found || !matchesReserved(found, ctx, s)) return undefined;
    const obs = obsFor(s);
    const ok = yield* proveUnchanged(found, obs);
    const status: Status = ok ? "conflict" : "repair-required";
    const tag = ok ? "reserve-cut-unchanged" : "reserve-cut-ambiguous";
    const prep = yield* prepDetails(obs?.buildFinishDetails?.(found, status, 0, tag));
    const settled = yield* journal.finish(found.opId, status, prep).pipe(
      Effect.andThen(readReq(ctx.req)),
      Effect.catch((c) =>
        warnErr("Skill COMMIT-cut settlement failed", c, found.opId).pipe(Effect.as(found)),
      ),
    );
    return settled ?? found;
  });

  const joinOwner = (owner: Owner, orig: boolean) => {
    const onDrop = Effect.suspend(() => {
      owner.waiters -= 1;
      return owner.waiters === 0 && isPre(owner) && owner.fiber
        ? Effect.forkIn(Fiber.interrupt(owner.fiber), drainScope).pipe(Effect.asVoid)
        : Effect.void;
    });
    const cut = (c: Cause.Cause<Err>) =>
      !orig && owner.cutSettled
        ? Effect.succeed(asExisting(owner.cutSettled))
        : Effect.failCause(c);
    return Deferred.await(owner.settled).pipe(
      Effect.map((r): ExecRes => (orig ? r : asExisting(r.operation))),
      Effect.catchCause(cut),
      Effect.onInterrupt(() => onDrop),
    );
  };

  const matchInFlight = (ctx: CallCtx): Eff<Owner | null> => {
    const r = inFlight.get(ctx.key);
    if (!r) return Effect.succeed(null);
    if (!sameId(r.id, ctx.id)) return Effect.fail(fail("request-conflict"));
    r.waiters += 1;
    return Effect.succeed(r);
  };
  const resolveExisting = Effect.fnUntraced(function* (ctx: CallCtx) {
    const running = yield* matchInFlight(ctx);
    if (running !== null) return yield* joinOwner(running, false);
    const existing = yield* readReq(ctx.req);
    return existing === undefined ? null : yield* toReplay(existing, ctx.id);
  });

  const runOwner = (ctx: CallCtx, c: Reviews.ClaimedSkillOperationReview, owner: Owner) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { session, requestId, direction } = ctx.req;
        const s = yield* restore(ctx.req.seal(c));
        if (!planOk(direction, c, s)) return yield* fail("invalid-plan");
        yield* restore(claimRev(ctx));
        if (stopping) return yield* fail("placement-unavailable");

        let liveErr: Err | null = null;
        const checkLive = Effect.gen(function* () {
          liveErr = null;
          const live = yield* claimRev(ctx).pipe(Effect.result);
          if (Result.isFailure(live)) return ((liveErr = live.failure), false);
          if (s.checkLive && !(yield* s.checkLive)) return ((liveErr = fail("stale-grant")), false);
          return true;
        });
        const { targetIdentity, kind, preconditionDigest, projectId, claims, related, plan } = s;
        const input = {
          issuerSessionId: session.sessionId,
          requestId,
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
          return yield* Effect.failCause(resExit.cause as Cause.Cause<never>);
        }
        if (resExit.value.kind === "existing")
          return yield* toReplay(resExit.value.operation, ctx.id);
        owner.phase = "executing";
        return yield* executeSteps(resExit.value.operation, s, owner, ctx);
      }),
    );

  const admit = Effect.fnUntraced(function* (ctx: CallCtx) {
    if (stopping || readinessState !== "ready") return yield* fail("placement-unavailable");
    const raced = yield* matchInFlight(ctx);
    if (raced !== null) return joinOwner(raced, false);
    if (permitHeld) return yield* fail("busy");
    permitHeld = true;
    let handedOff = false;
    const acquire = Effect.gen(function* () {
      const persisted = yield* readReq(ctx.req);
      if (persisted !== undefined) return toReplay(persisted, ctx.id);
      const claimed = yield* claimRev(ctx);
      const owner = makeOwner(ctx.id);
      inFlight.set(ctx.key, owner);
      activeOwner = owner;
      owner.fiber = yield* Effect.forkIn(Effect.exit(runOwner(ctx, claimed, owner)), drainScope);
      handedOff = true;
      owner.fiber.addObserver((outer) => {
        owner.phase = "done";
        if (inFlight.get(ctx.key) === owner) inFlight.delete(ctx.key);
        if (activeOwner === owner) activeOwner = null;
        permitHeld = false;
        finishDef(owner.settled, Exit.isSuccess(outer) ? outer.value : Exit.failCause(outer.cause));
      });
      return joinOwner(owner, true);
    });
    return yield* acquire.pipe(
      Effect.ensuring(Effect.sync(() => (handedOff ? undefined : (permitHeld = false)))),
    );
  });

  const execute = Effect.fn("SkillOperationExecutor.execute")(function* (req: ExecReq) {
    yield* requireAuth(req.session);
    if (stopping || readinessState !== "ready") return yield* fail("placement-unavailable");
    const ctx = makeCtx(req);
    const existing = yield* resolveExisting(ctx);
    if (existing !== null) return existing;
    if (req.operationClass !== "filesystem") return yield* fail("review-invalid");
    const peeked = yield* reviews.peek(req.reviewId, ctx.rCtx).pipe(Effect.mapError(mapRErr));
    if (permitHeld) return yield* fail("busy");
    if (req.prepare !== undefined) {
      yield* req.prepare(peeked);
      const after = yield* resolveExisting(ctx);
      if (after !== null) return after;
    }
    return yield* yield* Effect.uninterruptible(admit(ctx));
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
    stop().pipe(Effect.ensuring(Scope.close(drainScope, Exit.void))),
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
