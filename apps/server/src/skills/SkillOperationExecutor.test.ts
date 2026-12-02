// @effect-diagnostics-next-line nodeBuiltinImport:off -- Real-worker fixture prepares local directories and leftover stage slots.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Real-worker fixture prepares local directories and leftover stage slots.
import * as NodeFS from "node:fs";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  SkillOperationId,
  SkillOperationRefusalReason,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
  type SkillOperationKind,
} from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import type { ProvedTarget } from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Reviews from "./SkillOperationReviews.ts";

const ENV_ID = EnvironmentId.make("env-executor-test");
const SESSION_1 = AuthSessionId.make("session-exec-1");
const TARGET_1 = SkillOperationTargetIdentity.make("environment:.agents/skills:demo");
const DIGEST_1 = "1".repeat(64);
const DIGEST_2 = "2".repeat(64);
const FULL_SCOPES = [
  AuthOrchestrationReadScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
] as const;

const ordinarySession = (
  sessionId = SESSION_1,
  scopes: ReadonlyArray<(typeof FULL_SCOPES)[number]> = FULL_SCOPES,
) => ({ sessionId, scopes, authority: "ordinary" as const });

const fakeProof = (leaf = "demo"): ProvedTarget => ({
  rootKind: ".agents/skills",
  boundary: { path: "/fake-root", identity: { dev: 1n, ino: 10n } },
  parents: [
    { path: "/fake-root/.agents", identity: { dev: 1n, ino: 11n } },
    { path: "/fake-root/.agents/skills", identity: { dev: 1n, ino: 12n } },
  ],
  parent: { path: "/fake-root/.agents/skills", identity: { dev: 1n, ino: 12n } },
  leaf,
  entry: { kind: "absent" },
  sourceDefinition: null,
  projectId: null,
  checkoutKey: null,
  git: { kind: "none", reason: "environment" },
  projectWideLink: "unavailable",
  operationClasses: ["filesystem"],
  targetIdentity: TARGET_1,
  observedAt: "obs-1",
});

const defaultClaim = (leafKey: string | null = "demo"): Journal.SkillOperationClaim => ({
  logicalRootKey: "env:neutral",
  physicalRootKey: "dev:1:ino:12:neutral",
  leafKey,
});

const absentReceipt: Journal.SkillStepReceipt = { version: 1, kind: "absent" };

const makeGate = () => {
  const gate = Deferred.makeUnsafe<void>();
  return Effect.addFinalizer(() => Deferred.succeed(gate, undefined).pipe(Effect.asVoid)).pipe(
    Effect.as(gate),
  );
};

// Schedule one normal Effect yield in a chosen fiber, or hold a specific fiber's next dispatched
// task. On a fork cut, the child task queues normally and only the parent's continuation is held.
const makeProbeScheduler = () => {
  const base = new Scheduler.MixedScheduler();
  const paused = Deferred.makeUnsafe<void>();
  let watchedId: number | undefined;
  let lastRunningId: number | undefined;
  let armAfterDispatch = false;
  let holdDispatchFromId: number | undefined;
  let armYield = false;
  let holdNextTask = false;
  let held: (() => void) | undefined;

  const scheduler: Scheduler.Scheduler = {
    executionMode: base.executionMode,
    shouldYield(fiber) {
      lastRunningId = fiber.id;
      if (armYield && (watchedId === undefined || fiber.id === watchedId)) {
        armYield = false;
        holdNextTask = true;
        return true;
      }
      return base.shouldYield(fiber);
    },
    makeDispatcher() {
      const delegate = base.makeDispatcher();
      return {
        flush: () => delegate.flush(),
        scheduleTask(task, priority) {
          if (holdNextTask) {
            holdNextTask = false;
            held = () => delegate.scheduleTask(task, priority);
            Deferred.doneUnsafe(paused, Exit.void);
            return;
          }
          if (holdDispatchFromId !== undefined && lastRunningId === holdDispatchFromId) {
            holdDispatchFromId = undefined;
            held = () => delegate.scheduleTask(task, priority);
            Deferred.doneUnsafe(paused, Exit.void);
            return;
          }
          if (armAfterDispatch && watchedId === lastRunningId) {
            armAfterDispatch = false;
            armYield = true;
          }
          delegate.scheduleTask(task, priority);
        },
      };
    },
  };

  return {
    scheduler,
    paused,
    lastRunningFiberId: () => lastRunningId,
    armNextYield: (fiberId?: number) => {
      watchedId = fiberId;
      armYield = true;
    },
    holdNextDispatchFrom: (fiberId: number) => {
      holdDispatchFromId = fiberId;
    },
    pauseParentAfterFork: Effect.withFiber((fiber) => {
      watchedId = fiber.id;
      armAfterDispatch = true;
      return Effect.void;
    }),
    release: Effect.sync(() => {
      const task = held;
      held = undefined;
      task?.();
    }),
  };
};

const sqlFailure = (msg = "simulated sql failure") =>
  new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: new Error(msg) }) });

const failReason = <A>(exit: Exit.Exit<A, Executor.SkillOperationExecutorError>) => {
  if (Exit.isSuccess(exit)) assert.fail("expected failure exit");
  const err = Cause.findErrorOption(exit.cause);
  if (Option.isNone(err)) assert.fail("expected typed executor error");
  return err.value.reason;
};

type FakeWorkerOptions = {
  readonly dispatch?: Worker.SkillMutationWorker["Service"]["dispatch"];
  readonly observe?: Worker.SkillMutationWorker["Service"]["observe"];
};

interface HarnessOptions {
  readonly startupInspectors?: Partial<Record<SkillOperationKind, Executor.SkillOperationObserver>>;
  readonly config?: {
    readonly startupInspectors?: Partial<
      Record<SkillOperationKind, Executor.SkillOperationObserver>
    >;
  };
  readonly worker?: FakeWorkerOptions;
  readonly wrapJournal?: (
    real: Journal.SkillOperationJournal["Service"],
  ) => Journal.SkillOperationJournal["Service"];
  readonly wrapSql?: (real: SqlClient.SqlClient) => SqlClient.SqlClient;
  readonly dbPath?: string;
  readonly baseDir?: string;
}

const makeHarness = Effect.fn("SkillOperationExecutor.testHarness")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-exec-" }));
  const baseDir = options.baseDir ?? path.join(root, "t3");
  const dbPath = options.dbPath ?? path.join(root, "statev2.sqlite");

  const dispatches: Array<WorkerMain.SkillMutationWorkerJob> = [];
  const defaultDispatch: Worker.SkillMutationWorker["Service"]["dispatch"] = (job) => {
    dispatches.push(job);
    if (job.op === "listLeftovers") return Effect.succeed([]);
    if (job.op === "observe") return Effect.succeed({ kind: "absent" });
    return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
  };
  const fakeWorkerLayer = Layer.succeed(
    Worker.SkillMutationWorker,
    Worker.SkillMutationWorker.of({
      publishCopy: () =>
        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" })),
      observe: (...args) => {
        if (options.worker?.observe) return options.worker.observe(...args);
        const [proof, slot] = args;
        const job: WorkerMain.SkillMutationWorkerJob =
          "rootKind" in proof
            ? slot
              ? { op: "observe", proof, slot }
              : { op: "observe", proof }
            : { op: "observe", proof, slot: slot as WorkerMain.WorkerRootSlot };
        return defaultDispatch(job) as Effect.Effect<
          Effect.Success<ReturnType<Worker.SkillMutationWorker["Service"]["observe"]>>,
          Worker.SkillMutationWorkerError
        >;
      },
      dispatch: (job) => {
        if (options.worker?.dispatch) {
          dispatches.push(job);
          return options.worker.dispatch(job);
        }
        return defaultDispatch(job);
      },
    }),
  );

  const realSqlLayer = Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
  );
  const sqlLayer = options.wrapSql
    ? Layer.effect(SqlClient.SqlClient, Effect.map(SqlClient.SqlClient, options.wrapSql)).pipe(
        Layer.provide(realSqlLayer),
      )
    : realSqlLayer;

  const baseDeps = Layer.mergeAll(
    sqlLayer,
    ServerConfig.layerTest(root, baseDir),
    PlatformNodeCrypto.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const journalLayer = options.wrapJournal
    ? Layer.effect(
        Journal.SkillOperationJournal,
        Effect.map(Journal.SkillOperationJournal, options.wrapJournal),
      ).pipe(Layer.provide(Journal.layer))
    : Journal.layer;

  const fullLayer = Executor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        journalLayer,
        Reviews.layer,
        fakeWorkerLayer,
        Layer.succeed(
          Executor.SkillOperationExecutorConfig,
          options.config ??
            (options.startupInspectors ? { startupInspectors: options.startupInspectors } : {}),
        ),
      ),
    ),
    Layer.provideMerge(baseDeps),
  );

  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const ctx = yield* Layer.buildWithScope(fullLayer, scope);
  return {
    root,
    baseDir,
    dbPath,
    dispatches,
    scope,
    sql: ctx.mapUnsafe.get(SqlClient.SqlClient.key) as SqlClient.SqlClient,
    journal: ctx.mapUnsafe.get(
      Journal.SkillOperationJournal.key,
    ) as Journal.SkillOperationJournal["Service"],
    reviews: ctx.mapUnsafe.get(
      Reviews.SkillOperationReviews.key,
    ) as Reviews.SkillOperationReviews["Service"],
    worker: ctx.mapUnsafe.get(
      Worker.SkillMutationWorker.key,
    ) as Worker.SkillMutationWorker["Service"],
    executor: ctx.mapUnsafe.get(
      Executor.SkillOperationExecutor.key,
    ) as Executor.SkillOperationExecutor["Service"],
  };
});

const issueReview = (
  reviews: Reviews.SkillOperationReviews["Service"],
  overrides: Partial<Reviews.SkillOperationReviewIssueInput> = {},
) =>
  reviews.issue({
    environmentId: ENV_ID,
    sessionId: SESSION_1,
    authority: "ordinary",
    scopes: FULL_SCOPES,
    operationClass: "filesystem",
    action: "test-action",
    evidence: { targetIdentity: TARGET_1, version: "v1" },
    ...overrides,
  });

const makeSimplePlan = (
  overrides: Partial<Executor.SkillOperationSealedPlan> = {},
): Executor.SkillOperationSealedPlan => ({
  kind: "setup",
  targetIdentity: TARGET_1,
  preconditionDigest: DIGEST_1,
  operationClasses: ["filesystem"],
  projectId: null,
  claims: [defaultClaim(null)],
  plan: { test: true },
  steps: [
    {
      preimage: "pre-0",
      postimage: "post-0",
      undo: new TextEncoder().encode("undo-0"),
      run: () => Effect.succeed({ kind: "done", receipt: absentReceipt }),
    },
  ],
  observer: {
    proveTargets: () => Effect.succeed([fakeProof()]),
    observeSteps: () => Effect.succeed(["pre-0"]),
    buildFinishDetails: (_op, status, _done, reason) => ({
      version: 1,
      ...(reason ? { reason } : {}),
      targets: [{ ordinal: 0, status }],
    }),
  },
  ...overrides,
});

const runLayer = Layer.merge(NodeServices.layer, PlatformNodeCrypto.layer);

describe("SkillOperationExecutor", () => {
  it.effect(
    "refuses team-host, peer-link, missing scopes, unready state, and non-filesystem class before spending a review",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const rev = yield* issueReview(h.reviews);
        const reqId = SkillOperationRequestId.make("req-auth-1");

        const mkReq = (
          overrides: Partial<Executor.SkillOperationExecuteRequest> = {},
        ): Executor.SkillOperationExecuteRequest => ({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: rev.reviewId,
          requestId: reqId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(makeSimplePlan()),
          ...overrides,
        });

        // Before classifyOnStart, admission is closed.
        assert.strictEqual(
          failReason(yield* Effect.exit(h.executor.execute(mkReq()))),
          "placement-unavailable",
        );

        yield* h.executor.classifyOnStart();

        assert.strictEqual(
          failReason(
            yield* Effect.exit(
              h.executor.execute(
                mkReq({
                  session: { sessionId: SESSION_1, scopes: FULL_SCOPES, authority: "viewer" },
                }),
              ),
            ),
          ),
          "team-host",
        );
        assert.strictEqual(
          failReason(
            yield* Effect.exit(
              h.executor.execute(
                mkReq({
                  session: { sessionId: SESSION_1, scopes: FULL_SCOPES, authority: "peer-link" },
                }),
              ),
            ),
          ),
          "route-forbidden",
        );
        assert.strictEqual(
          failReason(
            yield* Effect.exit(
              h.executor.execute(
                mkReq({
                  session: ordinarySession(SESSION_1, [
                    AuthOrchestrationReadScope,
                    AuthFilesystemReadScope,
                  ]),
                }),
              ),
            ),
          ),
          "scope-required",
        );
        assert.strictEqual(
          failReason(yield* Effect.exit(h.executor.execute(mkReq({ operationClass: "library" })))),
          "review-invalid",
        );

        // Review is still unspent after all refusals above.
        const peeked = yield* h.reviews.peek(rev.reviewId, {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary",
          scopes: FULL_SCOPES,
          operationClass: "filesystem",
        });
        assert.strictEqual(peeked.reviewId, rev.reviewId);
        assert.strictEqual(peeked.claimedByRequestId, null);

        // Sealed plan missing "filesystem" class refuses invalid-plan without reserving.
        const badPlanExit = yield* Effect.exit(
          h.executor.execute(
            mkReq({
              seal: () => Effect.succeed(makeSimplePlan({ operationClasses: ["library"] })),
            }),
          ),
        );
        assert.strictEqual(failReason(badPlanExit), "invalid-plan");
        assert.isUndefined(yield* h.journal.findByRequest(SESSION_1, reqId));
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "refuses a different request with busy before spending its review, and preserves the token for retry",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();

        const rev1 = yield* issueReview(h.reviews);
        const rev2 = yield* issueReview(h.reviews);
        const stepEntered = Deferred.makeUnsafe<void>();
        const releaseStep = yield* makeGate();

        const f1 = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev1.reviewId,
            requestId: SkillOperationRequestId.make("req-busy-1"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Deferred.succeed(stepEntered, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseStep)),
                          Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                        ),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(stepEntered);

        let prepare2Calls = 0;
        let seal2Calls = 0;
        const req2: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: rev2.reviewId,
          requestId: SkillOperationRequestId.make("req-busy-2"),
          operationClass: "filesystem",
          direction: "forward",
          prepare: () => Effect.sync(() => (prepare2Calls += 1)),
          seal: () =>
            Effect.sync(() => {
              seal2Calls += 1;
              return makeSimplePlan({
                targetIdentity: TARGET_1,
                preconditionDigest: DIGEST_2,
              });
            }),
        };

        const busyExit = yield* Effect.exit(h.executor.execute(req2));
        assert.strictEqual(failReason(busyExit), "busy");
        assert.strictEqual(prepare2Calls, 0);
        assert.strictEqual(seal2Calls, 0);

        // Review 2 MUST still be unspent and peekable.
        const stillLive = yield* h.reviews.peek(rev2.reviewId, {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary",
          scopes: FULL_SCOPES,
          operationClass: "filesystem",
        });
        assert.strictEqual(stillLive.claimedByRequestId, null);

        // Release request 1, then retry request 2 with the exact same review 2.
        yield* Deferred.succeed(releaseStep, undefined);
        const r1 = yield* Fiber.join(f1);
        assert.strictEqual(r1.receipt, "reserved");
        assert.strictEqual(r1.operation.status, "applied");

        const r2 = yield* h.executor.execute(req2);
        assert.strictEqual(r2.receipt, "reserved");
        assert.strictEqual(r2.operation.status, "applied");
        assert.strictEqual(prepare2Calls, 1);
        assert.strictEqual(seal2Calls, 1);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "rechecks permit after outside-permit prepare and leaves review unspent when contended",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();

        const rev1 = yield* issueReview(h.reviews);
        const rev2 = yield* issueReview(h.reviews);
        const prep2Entered = Deferred.makeUnsafe<void>();
        const releasePrep2 = yield* makeGate();
        const step1Entered = Deferred.makeUnsafe<void>();
        const releaseStep1 = yield* makeGate();

        const f2 = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev2.reviewId,
            requestId: SkillOperationRequestId.make("req-prep-race-2"),
            operationClass: "filesystem",
            direction: "forward",
            prepare: () =>
              Deferred.succeed(prep2Entered, undefined).pipe(
                Effect.andThen(Deferred.await(releasePrep2)),
              ),
            seal: () => Effect.succeed(makeSimplePlan()),
          }),
        );
        yield* Deferred.await(prep2Entered);

        // While req2 is in outside-permit prepare, req1 takes the permit.
        const f1 = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev1.reviewId,
            requestId: SkillOperationRequestId.make("req-prep-race-1"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Deferred.succeed(step1Entered, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseStep1)),
                          Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                        ),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(step1Entered);

        yield* Deferred.succeed(releasePrep2, undefined);
        assert.strictEqual(failReason(yield* Fiber.await(f2)), "busy");

        // rev2 is still unspent.
        const peeked = yield* h.reviews.peek(rev2.reviewId, {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary",
          scopes: FULL_SCOPES,
          operationClass: "filesystem",
        });
        assert.strictEqual(peeked.claimedByRequestId, null);

        yield* Deferred.succeed(releaseStep1, undefined);
        yield* Fiber.join(f1);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "replays exact issuer/request/identity in-flight and durably (even after review expiry or aged-out Undo source) and refuses mismatched reuse before spending a new review",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();

        const rev1 = yield* issueReview(h.reviews);
        const revOther = yield* issueReview(h.reviews);
        const stepEntered = Deferred.makeUnsafe<void>();
        const releaseStep = yield* makeGate();
        let workerStepCalls = 0;

        const req1: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: rev1.reviewId,
          requestId: SkillOperationRequestId.make("req-replay-1"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (workerStepCalls += 1)).pipe(
                        Effect.andThen(Deferred.succeed(stepEntered, undefined)),
                        Effect.andThen(Deferred.await(releaseStep)),
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        };

        const fOwner = yield* Effect.forkScoped(h.executor.execute(req1));
        yield* Deferred.await(stepEntered);

        // In-flight exact replay joins owner.
        const fJoined = yield* Effect.forkScoped(h.executor.execute(req1));

        // In-flight mismatched reuse (different reviewId, different direction) refuses BEFORE spending revOther.
        assert.strictEqual(
          failReason(
            yield* Effect.exit(h.executor.execute({ ...req1, reviewId: revOther.reviewId })),
          ),
          "request-conflict",
        );
        assert.strictEqual(
          failReason(yield* Effect.exit(h.executor.execute({ ...req1, direction: "undo" }))),
          "request-conflict",
        );

        yield* Deferred.succeed(releaseStep, undefined);
        const ownerRes = yield* Fiber.join(fOwner);
        const joinedRes = yield* Fiber.join(fJoined);
        assert.strictEqual(ownerRes.receipt, "reserved");
        assert.strictEqual(joinedRes.receipt, "existing");
        assert.strictEqual(joinedRes.operation.opId, ownerRes.operation.opId);
        assert.strictEqual(workerStepCalls, 1);

        // Durable mismatch refuses before spending revOther.
        assert.strictEqual(
          failReason(
            yield* Effect.exit(h.executor.execute({ ...req1, reviewId: revOther.reviewId })),
          ),
          "request-conflict",
        );
        assert.strictEqual(
          failReason(yield* Effect.exit(h.executor.execute({ ...req1, direction: "repair" }))),
          "request-conflict",
        );
        const revOtherPeek = yield* h.reviews.peek(revOther.reviewId, {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary",
          scopes: FULL_SCOPES,
          operationClass: "filesystem",
        });
        assert.strictEqual(revOtherPeek.claimedByRequestId, null);

        // Advance past review TTL and release session reviews; exact durable replay still succeeds with 0 extra calls!
        yield* TestClock.adjust(Duration.millis(Reviews.SKILL_REVIEW_TTL_MS + 1000));
        yield* h.reviews.release(SESSION_1);
        const durableReplay = yield* h.executor.execute(req1);
        assert.strictEqual(durableReplay.receipt, "existing");
        assert.strictEqual(durableReplay.operation.opId, ownerRes.operation.opId);
        assert.strictEqual(workerStepCalls, 1);

        // Also test Undo exact replay after source row ages out (ON DELETE SET NULL on undo_of_op_id).
        const undoRev = yield* issueReview(h.reviews);
        const undoReq: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: undoRev.reviewId,
          requestId: SkillOperationRequestId.make("req-undo-replay"),
          operationClass: "filesystem",
          direction: "undo",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                related: { opId: ownerRes.operation.opId, purpose: "undo" },
              }),
            ),
        };
        const undoRes = yield* h.executor.execute(undoReq);
        assert.strictEqual(undoRes.receipt, "reserved");
        assert.strictEqual(undoRes.operation.status, "applied");

        // Evict/delete the original source row (simulating retention aging out -> undo_of_op_id becomes NULL).
        yield* h.sql`DELETE FROM skill_operations WHERE op_id = ${ownerRes.operation.opId}`;
        const undoReplay = yield* h.executor.execute(undoReq);
        assert.strictEqual(undoReplay.receipt, "existing");
        assert.strictEqual(undoReplay.operation.opId, undoRes.operation.opId);
        assert.isNull(undoReplay.operation.undoOfOpId);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "rechecks review deadline, S1 generation currentness, and checkLive before durable admission",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();

        // 1. Review expires during seal (before reserve).
        const revTtl = yield* issueReview(h.reviews);
        const ttlExit = yield* Effect.exit(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revTtl.reviewId,
            requestId: SkillOperationRequestId.make("req-ttl"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              TestClock.adjust(Duration.millis(Reviews.SKILL_REVIEW_TTL_MS + 1)).pipe(
                Effect.as(makeSimplePlan()),
              ),
          }),
        );
        assert.strictEqual(failReason(ttlExit), "review-expired");
        assert.isUndefined(
          yield* h.journal.findByRequest(SESSION_1, SkillOperationRequestId.make("req-ttl")),
        );

        // 2. S1 source generation ends inside seal / checkLive without touching inventory.
        let current = true;
        const now = yield* Clock.currentTimeMillis;
        const revGen = yield* issueReview(h.reviews, {
          sourceGeneration: {
            generationId: "gen-1",
            expiresAt: now + 60_000_000,
            isCurrent: () => current,
          },
        });
        const genExit = yield* Effect.exit(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revGen.reviewId,
            requestId: SkillOperationRequestId.make("req-gen"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.sync(() => {
                current = false;
                return makeSimplePlan();
              }),
          }),
        );
        assert.strictEqual(failReason(genExit), "generation-ended");
        assert.isUndefined(
          yield* h.journal.findByRequest(SESSION_1, SkillOperationRequestId.make("req-gen")),
        );

        // 3. sealed.checkLive returns false inside reserve's durable commit -> stale-grant.
        const revGrant = yield* issueReview(h.reviews);
        const grantExit = yield* Effect.exit(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revGrant.reviewId,
            requestId: SkillOperationRequestId.make("req-grant"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.succeed(makeSimplePlan({ checkLive: Effect.succeed(false) })),
          }),
        );
        assert.strictEqual(failReason(grantExit), "stale-grant");
        assert.isUndefined(
          yield* h.journal.findByRequest(SESSION_1, SkillOperationRequestId.make("req-grant")),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "handles failure before reserve and failure at the exact COMMIT/delivery cut with at most one execution and retained replay",
    () =>
      Effect.gen(function* () {
        let mode: "before" | "after-commit" | "pass" = "before";
        const h = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            reserve: (input, admission) => {
              if (mode === "before") return Effect.fail(sqlFailure("fail before reserve"));
              if (mode === "after-commit") {
                return real
                  .reserve(input, admission)
                  .pipe(Effect.andThen(Effect.fail(sqlFailure("cut right after COMMIT"))));
              }
              return real.reserve(input, admission);
            },
          }),
        });
        yield* h.executor.classifyOnStart();

        // 1. Failure injected BEFORE reserve commits -> no row, 0 step calls (R-37).
        let stepCalls = 0;
        const revBefore = yield* issueReview(h.reviews);
        const reqBefore: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revBefore.reviewId,
          requestId: SkillOperationRequestId.make("req-cut-before"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (stepCalls += 1)).pipe(
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        };
        const beforeExit = yield* Effect.exit(h.executor.execute(reqBefore));
        assert.isTrue(Exit.isFailure(beforeExit));
        const beforeReason = failReason(beforeExit);
        // R-37 / R-46: failure between claim and reservation is distinguishable from a refusal and leaves no row.
        assert.isFalse(
          (SkillOperationRefusalReason.literals as ReadonlyArray<string>).includes(beforeReason),
        );
        assert.strictEqual(stepCalls, 0);
        assert.isUndefined(
          yield* h.journal.findByRequest(SESSION_1, SkillOperationRequestId.make("req-cut-before")),
        );
        // R-37 / R-46: the claimed review remains spent; an exact retry answers `review-used` with no row.
        mode = "pass";
        const retryBeforeExit = yield* Effect.exit(h.executor.execute(reqBefore));
        assert.strictEqual(failReason(retryBeforeExit), "review-used");
        assert.strictEqual(stepCalls, 0);
        assert.isUndefined(
          yield* h.journal.findByRequest(SESSION_1, SkillOperationRequestId.make("req-cut-before")),
        );

        // 2. Failure injected AT THE EXACT CUT between COMMIT and delivery (unchanged -> conflict).
        mode = "after-commit";
        const revCutOk = yield* issueReview(h.reviews);
        const reqCutOk: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revCutOk.reviewId,
          requestId: SkillOperationRequestId.make("req-cut-after-ok"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (stepCalls += 1)).pipe(
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        };
        const cutOkExit = yield* Effect.exit(h.executor.execute(reqCutOk));
        assert.strictEqual(failReason(cutOkExit), "storage-error");
        assert.strictEqual(stepCalls, 0);

        const rowOk = yield* h.journal.findByRequest(
          SESSION_1,
          SkillOperationRequestId.make("req-cut-after-ok"),
        );
        assert.isDefined(rowOk);
        assert.strictEqual(rowOk.status, "conflict");
        const claimsAfterConflict = yield* h.sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${rowOk.opId}
        `;
        assert.strictEqual(claimsAfterConflict[0]?.count, 0);

        // Identical retry returns retained existing receipt and NEVER runs a step!
        mode = "pass";
        const retryOk = yield* h.executor.execute(reqCutOk);
        assert.strictEqual(retryOk.receipt, "existing");
        assert.strictEqual(retryOk.operation.opId, rowOk.opId);
        assert.strictEqual(retryOk.operation.status, "conflict");
        assert.strictEqual(stepCalls, 0);

        // 3. Exact cut when observation is ambiguous (changed on disk) -> repair-required (claims kept).
        mode = "after-commit";
        const revCutRepair = yield* issueReview(h.reviews);
        const reqCutRepair: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revCutRepair.reviewId,
          requestId: SkillOperationRequestId.make("req-cut-after-repair"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof()]),
                  observeSteps: () => Effect.succeed(["unexpected-image"]),
                },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (stepCalls += 1)).pipe(
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        };
        assert.strictEqual(
          failReason(yield* Effect.exit(h.executor.execute(reqCutRepair))),
          "storage-error",
        );
        const rowRepair = yield* h.journal.findByRequest(
          SESSION_1,
          SkillOperationRequestId.make("req-cut-after-repair"),
        );
        assert.isDefined(rowRepair);
        assert.strictEqual(rowRepair.status, "repair-required");

        mode = "pass";
        const retryRepair = yield* h.executor.execute(reqCutRepair);
        assert.strictEqual(retryRepair.receipt, "existing");
        assert.strictEqual(retryRepair.operation.status, "repair-required");
        assert.strictEqual(stepCalls, 0);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "abandons preparation on pre-reserve cancel, settles cancellation racing COMMIT via exact digest, and keeps server execution alive on disconnect after reserve",
    () =>
      Effect.gen(function* () {
        const committedAfterCut = Deferred.makeUnsafe<void>();
        const blockDelivery = yield* makeGate();
        let holdReserveDelivery = false;

        const h = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            reserve: (input, admission) => {
              if (!holdReserveDelivery) return real.reserve(input, admission);
              return real.reserve(input, admission).pipe(
                Effect.tap(() => Deferred.succeed(committedAfterCut, undefined)),
                Effect.tap(() => Deferred.await(blockDelivery)),
              );
            },
          }),
        });
        yield* h.executor.classifyOnStart();

        // 1. Cancellation BEFORE reserve (during seal) abandons preparation cleanly.
        const sealEntered = Deferred.makeUnsafe<void>();
        const sealBlock = yield* makeGate();
        const revPre = yield* issueReview(h.reviews);
        const fPre = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revPre.reviewId,
            requestId: SkillOperationRequestId.make("req-cancel-pre"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Deferred.succeed(sealEntered, undefined).pipe(
                Effect.andThen(Deferred.await(sealBlock)),
                Effect.as(makeSimplePlan()),
              ),
          }),
        );
        yield* Deferred.await(sealEntered);
        yield* Fiber.interrupt(fPre);
        assert.isUndefined(
          yield* h.journal.findByRequest(SESSION_1, SkillOperationRequestId.make("req-cancel-pre")),
        );

        // 2. Cancellation RACING COMMIT: reserve committed, caller interrupts before delivery.
        holdReserveDelivery = true;
        let raceStepCalls = 0;
        const revRace = yield* issueReview(h.reviews);
        const reqRace: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revRace.reviewId,
          requestId: SkillOperationRequestId.make("req-cancel-commit"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (raceStepCalls += 1)).pipe(
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        };
        const fRace = yield* Effect.forkScoped(h.executor.execute(reqRace));
        yield* Deferred.await(committedAfterCut);
        yield* Fiber.interrupt(fRace);

        // Identical retry deterministically awaits owner's COMMIT-cut finalizer if still finishing
        // or reads the settled durable row.
        holdReserveDelivery = false;
        const raceReplay = yield* h.executor.execute(reqRace);
        assert.strictEqual(raceReplay.receipt, "existing");
        assert.strictEqual(raceReplay.operation.status, "conflict");
        assert.strictEqual(raceStepCalls, 0);

        // 3. Disconnect AFTER reserve drops only the waiter; server-scoped owner completes step.
        const stepEntered = Deferred.makeUnsafe<void>();
        const releaseStep = yield* makeGate();
        let disconnectStepCalls = 0;
        const revDisc = yield* issueReview(h.reviews);
        const reqDisc: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revDisc.reviewId,
          requestId: SkillOperationRequestId.make("req-disconnect-after"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (disconnectStepCalls += 1)).pipe(
                        Effect.andThen(Deferred.succeed(stepEntered, undefined)),
                        Effect.andThen(Deferred.await(releaseStep)),
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        };
        const fDisc = yield* Effect.forkScoped(h.executor.execute(reqDisc));
        yield* Deferred.await(stepEntered);
        // Caller disconnects while step is in flight.
        yield* Fiber.interrupt(fDisc);
        // Reconnect / replay joins the still-running server-scoped owner!
        const fRejoin = yield* Effect.forkScoped(h.executor.execute(reqDisc));
        yield* Deferred.succeed(releaseStep, undefined);
        const afterDisc = yield* Fiber.join(fRejoin);
        assert.strictEqual(afterDisc.receipt, "existing");
        assert.strictEqual(afterDisc.operation.status, "applied");
        assert.strictEqual(disconnectStepCalls, 1);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect("never executes steps when journal.reserve returns existing", () =>
    Effect.gen(function* () {
      let hideFromFindByRequest = false;
      const h = yield* makeHarness({
        wrapJournal: (real) => ({
          ...real,
          findByRequest: (sid, rid) =>
            hideFromFindByRequest && rid === SkillOperationRequestId.make("req-race-existing")
              ? Effect.undefined
              : real.findByRequest(sid, rid),
        }),
      });
      yield* h.executor.classifyOnStart();

      // Seed an already-committed operation row matching a fresh, unspent review so the raced
      // call bypasses pre-reserve findByRequest (simulating a DB race) and real journal.reserve
      // returns `{ kind: "existing" }`.
      const rev = yield* issueReview(h.reviews);
      const reqId = SkillOperationRequestId.make("req-race-existing");
      const reviewIdDigest = `sha256:${NodeCrypto.createHash("sha256")
        .update(`t3-skill-review-id:v1\0${rev.reviewId}`)
        .digest("hex")}`;
      const seeded = yield* h.journal.reserve(
        {
          issuerSessionId: SESSION_1,
          requestId: reqId,
          targetIdentity: TARGET_1,
          kind: "setup",
          preconditionDigest: DIGEST_1,
          plan: {
            executorVersion: 1,
            reviewIdDigest,
            direction: "forward",
            operationClass: "filesystem",
            action: "test-action",
            plan: { test: true },
          },
          steps: [{ preimage: "pre-0", postimage: "post-0", undo: null }],
        },
        { projectId: null, claims: [defaultClaim(null)], checkLive: Effect.succeed(true) },
      );
      assert.strictEqual(seeded.kind, "reserved");
      hideFromFindByRequest = true;

      let stepCalls = 0;
      const raced = yield* h.executor.execute({
        session: ordinarySession(),
        environmentId: ENV_ID,
        reviewId: rev.reviewId,
        requestId: reqId,
        operationClass: "filesystem",
        direction: "forward",
        seal: () =>
          Effect.succeed(
            makeSimplePlan({
              steps: [
                {
                  preimage: "pre-0",
                  postimage: "post-0",
                  undo: null,
                  run: () =>
                    Effect.sync(() => (stepCalls += 1)).pipe(
                      Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                    ),
                },
              ],
            }),
          ),
      });
      assert.strictEqual(raced.receipt, "existing");
      assert.strictEqual(raced.operation.opId, seeded.operation.opId);
      assert.strictEqual(stepCalls, 0);
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "commits final marker, finish, and Undo record in one durable transaction with pre-transaction preparation, and rolls back all on mid-tx failure",
    () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        let failFinishOnce = false;

        const h = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            prepareStepReceipt: (r) => {
              events.push("prepareStepReceipt");
              return real.prepareStepReceipt(r);
            },
            prepareFinishDetails: (d) => {
              events.push("prepareFinishDetails");
              return real.prepareFinishDetails(d);
            },
            markStepDone: (opId, ord, r) => {
              events.push(`markStepDone:${ord}`);
              return real.markStepDone(opId, ord, r);
            },
            finish: (opId, status, details) => {
              events.push(`finish:${status}`);
              if (failFinishOnce) {
                failFinishOnce = false;
                return Effect.fail(sqlFailure("injected failure between marker and finish"));
              }
              return real.finish(opId, status, details);
            },
            recordUndo: (orig, inv) => {
              events.push("recordUndo");
              return real.recordUndo(orig, inv);
            },
          }),
        });
        yield* h.executor.classifyOnStart();

        // 1. Seed a completed forward operation to be undone.
        const fwdRev = yield* issueReview(h.reviews);
        const fwd = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: fwdRev.reviewId,
          requestId: SkillOperationRequestId.make("req-atomic-fwd"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(makeSimplePlan()),
        });
        assert.strictEqual(fwd.operation.status, "applied");
        events.length = 0;

        // 2. Inject failure between markStepDone and finish -> BOTH marker and finish roll back!
        failFinishOnce = true;
        const failUndoRev = yield* issueReview(h.reviews);
        const failUndoExit = yield* Effect.exit(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: failUndoRev.reviewId,
            requestId: SkillOperationRequestId.make("req-atomic-rollback"),
            operationClass: "filesystem",
            direction: "undo",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  related: { opId: fwd.operation.opId, purpose: "undo" },
                }),
              ),
          }),
        );
        assert.strictEqual(failReason(failUndoExit), "storage-error");
        assert.deepStrictEqual(events, [
          "prepareStepReceipt",
          "prepareFinishDetails",
          "markStepDone:0",
          "finish:applied",
        ]);
        const rolledBack = yield* h.journal.findByRequest(
          SESSION_1,
          SkillOperationRequestId.make("req-atomic-rollback"),
        );
        assert.isDefined(rolledBack);
        assert.strictEqual(rolledBack.status, "pending");
        assert.strictEqual(rolledBack.steps[0]?.state, "pending");
        assert.isNull(rolledBack.steps[0]?.receipt);
        assert.isNull(rolledBack.finishDetails);
        const fwdAfterRollback = yield* h.journal.findById(fwd.operation.opId, {
          includePaths: false,
        });
        assert.isNull(fwdAfterRollback?.undoneByOpId);
        // Clean up the pending rollback row so claims don't block the happy-path Undo below.
        yield* h.journal.finish(rolledBack.opId, "conflict");

        // 3. Happy-path Undo: prepareStepReceipt + prepareFinishDetails run BEFORE durable tx,
        // and markStepDone + finish + recordUndo commit together atomically!
        events.length = 0;
        const undoRev = yield* issueReview(h.reviews);
        const undo = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: undoRev.reviewId,
          requestId: SkillOperationRequestId.make("req-atomic-undo-ok"),
          operationClass: "filesystem",
          direction: "undo",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                related: { opId: fwd.operation.opId, purpose: "undo" },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: new TextEncoder().encode("undo-inv"),
                    run: () => Effect.succeed({ kind: "done", receipt: absentReceipt }),
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(undo.operation.status, "applied");
        assert.deepStrictEqual(undo.operation.steps[0]?.receipt, absentReceipt);
        assert.deepStrictEqual(undo.operation.finishDetails, {
          version: 1,
          targets: [{ ordinal: 0, status: "applied" }],
        });
        assert.deepStrictEqual(events, [
          "prepareStepReceipt",
          "prepareFinishDetails",
          "markStepDone:0",
          "finish:applied",
          "recordUndo",
        ]);
        const fwdAfterUndo = yield* h.journal.findById(fwd.operation.opId, { includePaths: false });
        assert.strictEqual(fwdAfterUndo?.undoneByOpId, undo.operation.opId);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "treats message-too-large as unsent conflict and never resends after worker-lost/result-undeliverable",
    () =>
      Effect.gen(function* () {
        let observedImg = "pre-0";
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();

        // 1. message-too-large -> conflict without calling listLeftovers.
        const revBig = yield* issueReview(h.reviews);
        const bigRes = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revBig.reviewId,
          requestId: SkillOperationRequestId.make("req-too-large"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.fail(
                        new Worker.SkillMutationWorkerError({ reason: "message-too-large" }),
                      ),
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(bigRes.operation.status, "conflict");
        assert.lengthOf(h.dispatches, 0);

        // 2. worker-lost -> never resends, calls listLeftovers + observe -> conflict when unchanged.
        let lostCalls = 0;
        const revLostOk = yield* issueReview(h.reviews);
        const lostOk = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revLostOk.reviewId,
          requestId: SkillOperationRequestId.make("req-lost-unchanged"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof()]),
                  observeSteps: () => Effect.succeed([observedImg]),
                },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (lostCalls += 1)).pipe(
                        Effect.andThen(
                          Effect.fail(
                            new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                          ),
                        ),
                      ),
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(lostCalls, 1);
        assert.strictEqual(lostOk.operation.status, "conflict");
        assert.isTrue(h.dispatches.some((d) => d.op === "listLeftovers"));

        // 3. result-undeliverable when disk changed -> repair-required, never resends.
        observedImg = "post-0";
        let undelivCalls = 0;
        const revUndeliv = yield* issueReview(h.reviews);
        const undeliv = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revUndeliv.reviewId,
          requestId: SkillOperationRequestId.make("req-undeliverable"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof()]),
                  observeSteps: () => Effect.succeed([observedImg]),
                },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (undelivCalls += 1)).pipe(
                        Effect.andThen(
                          Effect.fail(
                            new Worker.SkillMutationWorkerError({ reason: "result-undeliverable" }),
                          ),
                        ),
                      ),
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(undelivCalls, 1);
        assert.strictEqual(undeliv.operation.status, "repair-required");
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "runs startup classification once, spawns no worker on empty startup (even on unsupported host), checks leftovers first, rejects pending postimages, normalizes continuable without replay, and handles unavailable worker/storage",
    () =>
      Effect.gen(function* () {
        // 1. Empty startup on unsupported host (win32 / ia32) spawns no worker and settles ready.
        const workerEvents: Array<Worker.SkillMutationWorkerEvent> = [];
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-exec-empty-win-" }),
          );
          const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          );
          const layer = Executor.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Journal.layer,
                Reviews.layer,
                Worker.layer,
                Layer.succeed(Worker.SkillMutationWorkerConfig, {
                  onEvent: (ev) => workerEvents.push(ev),
                }),
                Layer.succeed(HostProcess.Platform, "win32"),
                Layer.succeed(HostProcess.Architecture, "ia32"),
                Layer.succeed(HostProcess.ExecutablePath, process.execPath),
                Layer.succeed(HostProcess.IsExecutable, false),
              ),
            ),
            Layer.provideMerge(
              Layer.mergeAll(
                sqlLayer,
                ServerConfig.layerTest(root, path.join(root, "t3")),
                PlatformNodeCrypto.layer,
              ).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          );
          yield* Effect.gen(function* () {
            const ex = yield* Executor.SkillOperationExecutor;
            const rep = yield* ex.classifyOnStart();
            assert.deepStrictEqual(rep, { readiness: "ready", outcomes: [] });
            assert.strictEqual(yield* ex.readiness, "ready");
            assert.strictEqual(yield* ex.awaitReady, "ready");
          }).pipe(Effect.provide(layer));
        });
        assert.lengthOf(workerEvents, 0);

        // 2. Startup classification matrix + once-only guarantee.
        const observedByOp = new Map<string, ReadonlyArray<string | null>>();
        const leftoversByOp = new Map<
          string,
          ReadonlyArray<{ operationId: SkillOperationId; kind: "stage" }>
        >();
        const failLeftoversFor = new Set<string>();
        const safePartialOps = new Set<string>();
        const observeStepsCalls = new Map<string, number>();
        let classifyCalls = 0;

        const h = yield* makeHarness({
          worker: {
            dispatch: (job) => {
              if (job.op !== "listLeftovers")
                return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
              const tag = "leaf" in job.proof ? job.proof.leaf : "setup";
              if (failLeftoversFor.has(tag))
                return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
              return Effect.succeed(leftoversByOp.get(tag) ?? []);
            },
          },
          wrapJournal: (real) => ({
            ...real,
            classifyOnStart: (obs) => {
              classifyCalls += 1;
              return real.classifyOnStart(obs);
            },
          }),
          startupInspectors: {
            setup: {
              proveTargets: (op) => Effect.succeed([fakeProof(op.opId)]),
              observeSteps: (op) =>
                Effect.sync(() => {
                  observeStepsCalls.set(op.opId, (observeStepsCalls.get(op.opId) ?? 0) + 1);
                  return observedByOp.get(op.opId) ?? null;
                }),
              isSafePartialPrefix: (op) => safePartialOps.has(op.opId),
            },
          },
        });

        const seedPending = (
          req: string,
          steps: ReadonlyArray<{ preimage: string; postimage: string; undo: Uint8Array | null }>,
          related?: { readonly opId: SkillOperationId; readonly purpose: "undo" | "repair" },
        ) =>
          h.journal.reserve(
            {
              issuerSessionId: SESSION_1,
              requestId: SkillOperationRequestId.make(req),
              targetIdentity: SkillOperationTargetIdentity.make(
                `environment:.agents/skills:${req}`,
              ),
              kind: "setup",
              preconditionDigest: DIGEST_1,
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"a".repeat(64)}`,
                direction: related?.purpose ?? "forward",
                operationClass: "filesystem",
                action: "setup",
                plan: { req },
              },
              steps,
            },
            {
              projectId: null,
              claims: [defaultClaim(req)],
              ...(related ? { related } : {}),
              checkLive: Effect.succeed(true),
            },
          );

        // (a) Pending with matching preimage -> conflict.
        const opPre = (yield* seedPending("start-pre", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        observedByOp.set(opPre.opId, ["pre-0"]);

        // (b) Pending matching ONLY postimage (journal's visiblePrefix alone would allow continuable!) -> repair-required!
        const opPost = (yield* seedPending("start-post", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        observedByOp.set(opPost.opId, ["post-0"]);

        // (c) Attributed leftover -> listLeftovers runs FIRST, observeSteps NEVER called -> repair-required!
        const opLeftover = (yield* seedPending("start-leftover", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        leftoversByOp.set(opLeftover.opId, [{ operationId: opLeftover.opId, kind: "stage" }]);
        observedByOp.set(opLeftover.opId, ["pre-0"]);

        // (d) Unavailable worker during listLeftovers -> repair-required, latch STILL settles ready!
        const opUnavail = (yield* seedPending("start-unavail", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        failLeftoversFor.add(opUnavail.opId);

        // (e) Continuable with safe marked prefix (step 0 done, step 1 pending matching preimage) -> partial (NO replay!).
        const opPartial = (yield* seedPending("start-partial", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
          { preimage: "pre-1", postimage: "post-1", undo: null },
        ])).operation;
        yield* h.journal.markStepDone(opPartial.opId, 0, absentReceipt);
        observedByOp.set(opPartial.opId, ["post-0", "pre-1"]);
        safePartialOps.add(opPartial.opId);

        // (f) Continuable with unsafe marked prefix -> repair-required (NO replay!).
        const opUnsafePartial = (yield* seedPending("start-unsafe", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
          { preimage: "pre-1", postimage: "post-1", undo: null },
        ])).operation;
        yield* h.journal.markStepDone(opUnsafePartial.opId, 0, absentReceipt);
        observedByOp.set(opUnsafePartial.opId, ["post-0", "pre-1"]);

        // (g) Continuable with corrupted/missing undo evidence -> repair-required, latch STILL settles ready!
        const opBadUndo = (yield* seedPending("start-bad-undo", [
          {
            preimage: "pre-0",
            postimage: "post-0",
            undo: new TextEncoder().encode("will-corrupt"),
          },
          { preimage: "pre-1", postimage: "post-1", undo: null },
        ])).operation;
        yield* h.journal.markStepDone(opBadUndo.opId, 0, absentReceipt);
        observedByOp.set(opBadUndo.opId, ["post-0", "pre-1"]);
        safePartialOps.add(opBadUndo.opId);
        // Remove private undo archive on disk so verifyUndo fails on startup.
        const pathSvc = yield* Path.Path;
        const fsSvc = yield* FileSystem.FileSystem;
        yield* fsSvc.remove(
          pathSvc.join(h.baseDir, "userdata", "library", "undo", "v1", opBadUndo.opId, "0.bin"),
        );

        // (h) Continuable complete Undo op (crashed after final markStepDone, before finish + recordUndo) -> applied + recordUndo!
        const opSource = (yield* seedPending("start-undo-src", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        yield* h.journal.markStepDone(opSource.opId, 0, absentReceipt);
        yield* h.journal.finish(opSource.opId, "applied");
        const opUndoComplete = (yield* seedPending(
          "start-undo-done",
          [{ preimage: "u-pre-0", postimage: "u-post-0", undo: null }],
          { opId: opSource.opId, purpose: "undo" },
        )).operation;
        yield* h.journal.markStepDone(opUndoComplete.opId, 0, absentReceipt);
        observedByOp.set(opUndoComplete.opId, ["u-post-0"]);

        // Run classifyOnStart concurrently twice + sequentially once -> journal.classifyOnStart runs ONCE!
        const [repA, repB] = yield* Effect.all(
          [h.executor.classifyOnStart(), h.executor.classifyOnStart()],
          { concurrency: "unbounded" },
        );
        const repC = yield* h.executor.classifyOnStart();
        assert.strictEqual(classifyCalls, 1);
        assert.strictEqual(repA.readiness, "ready");
        assert.deepStrictEqual(repB, repA);
        assert.deepStrictEqual(repC, repA);
        assert.strictEqual(yield* h.executor.awaitReady, "ready");

        const byId = new Map(repA.outcomes.map((o) => [o.opId, o.status]));
        assert.strictEqual(byId.get(opPre.opId), "conflict");
        assert.strictEqual(byId.get(opPost.opId), "repair-required");
        assert.strictEqual(byId.get(opLeftover.opId), "repair-required");
        assert.strictEqual(observeStepsCalls.get(opLeftover.opId) ?? 0, 0);
        assert.strictEqual(byId.get(opUnavail.opId), "repair-required");
        assert.strictEqual(byId.get(opPartial.opId), "partial");
        assert.strictEqual(byId.get(opUnsafePartial.opId), "repair-required");
        assert.strictEqual(byId.get(opBadUndo.opId), "repair-required");
        assert.strictEqual(byId.get(opUndoComplete.opId), "applied");

        const srcAfter = yield* h.journal.findById(opSource.opId, { includePaths: false });
        assert.strictEqual(srcAfter?.undoneByOpId, opUndoComplete.opId);

        // 3. Storage failure during classifyOnStart settles latch unavailable and preserves rows/claims/inverses.
        let failClassifySql = false;
        const hErr = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            classifyOnStart: (obs) =>
              failClassifySql
                ? Effect.fail(sqlFailure("startup storage failure"))
                : real.classifyOnStart(obs),
          }),
        });
        const opKept = (yield* hErr.journal.reserve(
          {
            issuerSessionId: SESSION_1,
            requestId: SkillOperationRequestId.make("req-start-sql-err"),
            targetIdentity: TARGET_1,
            kind: "setup",
            preconditionDigest: DIGEST_1,
            plan: { kept: true },
            steps: [
              {
                preimage: "pre-0",
                postimage: "post-0",
                undo: new TextEncoder().encode("kept-undo"),
              },
            ],
          },
          { projectId: null, claims: [defaultClaim("kept")], checkLive: Effect.succeed(true) },
        )).operation;
        failClassifySql = true;
        const errRep = yield* hErr.executor.classifyOnStart();
        assert.deepStrictEqual(errRep, { readiness: "unavailable", outcomes: [] });
        assert.strictEqual(yield* hErr.executor.readiness, "unavailable");
        assert.strictEqual(yield* hErr.executor.awaitReady, "unavailable");
        const keptRow = yield* hErr.journal.findByRequest(
          SESSION_1,
          SkillOperationRequestId.make("req-start-sql-err"),
        );
        assert.strictEqual(keptRow?.status, "pending");
        const keptClaims = yield* hErr.sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${opKept.opId}
        `;
        assert.strictEqual(keptClaims[0]?.count, 1);
        const keptUndo = yield* hErr.journal.readUndo(opKept.opId, "filesystem", "continuation");
        assert.strictEqual(new TextDecoder().decode(keptUndo.preimages[0]!), "kept-undo");
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "stop closes admission, settles accepted in-flight step without starting next step, and preserves row/archive on SQL failure",
    () =>
      Effect.gen(function* () {
        // 1. Stop during step 0 of a 2-step action -> admission closes immediately, step 0 finishes + commits partial, step 1 NEVER starts!
        const h1 = yield* makeHarness();
        yield* h1.executor.classifyOnStart();

        const step0Entered = Deferred.makeUnsafe<void>();
        const releaseStep0 = yield* makeGate();
        let step1Calls = 0;

        const rev1 = yield* issueReview(h1.reviews);
        const revAfterStop = yield* issueReview(h1.reviews);
        const fExec = yield* Effect.forkScoped(
          h1.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev1.reviewId,
            requestId: SkillOperationRequestId.make("req-stop-inflight"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  observer: {
                    proveTargets: () => Effect.succeed([fakeProof()]),
                    observeSteps: () => Effect.succeed(["pre-0", "pre-1"]),
                    isSafePartialPrefix: (_op, done) => done === 1,
                  },
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Deferred.succeed(step0Entered, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseStep0)),
                          Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                        ),
                    },
                    {
                      preimage: "pre-1",
                      postimage: "post-1",
                      undo: null,
                      run: () =>
                        Effect.sync(() => (step1Calls += 1)).pipe(
                          Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                        ),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(step0Entered);

        // Start stop() while step 0 is blocked.
        const fStop = yield* Effect.forkScoped(h1.executor.stop(), { startImmediately: true });
        assert.isUndefined(fStop.pollUnsafe());

        // Admission is already closed -> new request fails placement-unavailable without spending revAfterStop.
        assert.strictEqual(
          failReason(
            yield* Effect.exit(
              h1.executor.execute({
                session: ordinarySession(),
                environmentId: ENV_ID,
                reviewId: revAfterStop.reviewId,
                requestId: SkillOperationRequestId.make("req-during-stop"),
                operationClass: "filesystem",
                direction: "forward",
                seal: () => Effect.succeed(makeSimplePlan()),
              }),
            ),
          ),
          "placement-unavailable",
        );

        // Release step 0 -> settles step 0 marker + partial in one durable tx, never calls step 1.
        yield* Deferred.succeed(releaseStep0, undefined);
        yield* Fiber.join(fStop);
        const execRes = yield* Fiber.join(fExec);
        assert.strictEqual(execRes.operation.status, "partial");
        assert.strictEqual(execRes.operation.steps[0]?.state, "done");
        assert.strictEqual(execRes.operation.steps[1]?.state, "pending");
        assert.strictEqual(step1Calls, 0);

        // 2. Stop when settlement SQL fails -> stop completes cleanly, pending row and undo archive preserved on disk!
        let failSettlement = false;
        const h2 = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            markStepDone: (opId, ord, rcpt) =>
              failSettlement
                ? Effect.fail(sqlFailure("sql failed on stop settlement"))
                : real.markStepDone(opId, ord, rcpt),
          }),
        });
        yield* h2.executor.classifyOnStart();

        const step2Entered = Deferred.makeUnsafe<void>();
        const releaseStep2 = yield* makeGate();
        const rev2 = yield* issueReview(h2.reviews);
        const fExec2 = yield* Effect.forkScoped(
          h2.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev2.reviewId,
            requestId: SkillOperationRequestId.make("req-stop-sql-fail"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: new TextEncoder().encode("keep-this-archive"),
                      run: () =>
                        Deferred.succeed(step2Entered, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseStep2)),
                          Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                        ),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(step2Entered);
        failSettlement = true;
        const fStop2 = yield* Effect.forkScoped(h2.executor.stop(), { startImmediately: true });
        yield* Deferred.succeed(releaseStep2, undefined);
        yield* Fiber.join(fStop2);
        assert.strictEqual(failReason(yield* Fiber.await(fExec2)), "storage-error");

        const preserved = yield* h2.journal.findByRequest(
          SESSION_1,
          SkillOperationRequestId.make("req-stop-sql-fail"),
        );
        assert.isDefined(preserved);
        assert.strictEqual(preserved.status, "pending");
        const undo = yield* h2.journal.readUndo(preserved.opId, "filesystem", "continuation");
        assert.strictEqual(new TextDecoder().decode(undo.preimages[0]!), "keep-this-archive");
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "cancels admission without running steps or applying a row when the sole caller disconnects during the under-permit lookup",
    () =>
      Effect.gen(function* () {
        const lookupReached = Deferred.makeUnsafe<void>();
        const releaseLookup = Deferred.makeUnsafe<void>();
        let findCalls = 0;
        const targetReq = SkillOperationRequestId.make("req-disconnect-admit");

        const h = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            findByRequest: (sid, rid) => {
              if (rid !== targetReq) return real.findByRequest(sid, rid);
              findCalls += 1;
              if (findCalls !== 2) return real.findByRequest(sid, rid);
              return real.findByRequest(sid, rid).pipe(
                Effect.tap(() => Deferred.succeed(lookupReached, undefined)),
                Effect.tap(() => Deferred.await(releaseLookup)),
              );
            },
          }),
        });
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(releaseLookup, undefined).pipe(Effect.asVoid),
        );
        yield* h.executor.classifyOnStart();

        let stepCalls = 0;
        const rev = yield* issueReview(h.reviews);
        const fCaller = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev.reviewId,
            requestId: targetReq,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Effect.sync(() => (stepCalls += 1)).pipe(
                          Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                        ),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(lookupReached);
        const fInt = yield* Effect.forkScoped(Fiber.interrupt(fCaller), { startImmediately: true });
        yield* Deferred.succeed(releaseLookup, undefined);
        yield* Fiber.join(fInt);

        // Follow-up with the same key and a seal that always fails: if the canceled caller's
        // mutation had leaked through, this would return `existing` with `status === "applied"`.
        const followUpExit = yield* Effect.exit(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev.reviewId,
            requestId: targetReq,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.fail(new Executor.SkillOperationExecutorError({ reason: "changed" })),
          }),
        );
        assert.strictEqual(stepCalls, 0);
        assert.isUndefined(yield* h.journal.findByRequest(SESSION_1, targetReq));
        assert.strictEqual(failReason(followUpExit), "changed");
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "joins exact duplicates and refuses mismatched same-key reuse while admission holds the under-permit lookup",
    () =>
      Effect.gen(function* () {
        const lookupReached = Deferred.makeUnsafe<void>();
        const releaseLookup = Deferred.makeUnsafe<void>();
        let findCalls = 0;
        const targetReq = SkillOperationRequestId.make("req-samekey-hold");

        const h = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            findByRequest: (sid, rid) => {
              if (rid !== targetReq) return real.findByRequest(sid, rid);
              findCalls += 1;
              if (findCalls !== 2) return real.findByRequest(sid, rid);
              return real.findByRequest(sid, rid).pipe(
                Effect.tap(() => Deferred.succeed(lookupReached, undefined)),
                Effect.tap(() => Deferred.await(releaseLookup)),
              );
            },
          }),
        });
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(releaseLookup, undefined).pipe(Effect.asVoid),
        );
        yield* h.executor.classifyOnStart();

        let stepCalls = 0;
        const rev1 = yield* issueReview(h.reviews);
        const rev2 = yield* issueReview(h.reviews);
        const rev3 = yield* issueReview(h.reviews);
        const req1: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: rev1.reviewId,
          requestId: targetReq,
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (stepCalls += 1)).pipe(
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        };

        const fFirst = yield* Effect.forkScoped(h.executor.execute(req1));
        yield* Deferred.await(lookupReached);

        // Exact duplicate joins while under-permit lookup is still running (not `busy`).
        const fDup = yield* Effect.forkScoped(h.executor.execute(req1), { startImmediately: true });

        // Different review under the same key is refused as `request-conflict` (not `busy`),
        // leaving rev2 unspent.
        const mismatchExit = yield* Effect.exit(
          h.executor.execute({
            ...req1,
            reviewId: rev2.reviewId,
          }),
        );
        const rev2Peek = yield* Effect.exit(
          h.reviews.peek(rev2.reviewId, {
            environmentId: ENV_ID,
            sessionId: SESSION_1,
            authority: "ordinary",
            scopes: FULL_SCOPES,
            operationClass: "filesystem",
          }),
        );

        // A different request key still gets `busy` with rev3 unspent.
        const otherExit = yield* Effect.exit(
          h.executor.execute({
            ...req1,
            reviewId: rev3.reviewId,
            requestId: SkillOperationRequestId.make("req-samekey-other"),
          }),
        );
        const rev3Peek = yield* Effect.exit(
          h.reviews.peek(rev3.reviewId, {
            environmentId: ENV_ID,
            sessionId: SESSION_1,
            authority: "ordinary",
            scopes: FULL_SCOPES,
            operationClass: "filesystem",
          }),
        );

        yield* Deferred.succeed(releaseLookup, undefined);
        const first = yield* Fiber.join(fFirst);
        const dupExit = yield* Fiber.await(fDup);

        assert.strictEqual(failReason(mismatchExit), "request-conflict");
        assert.isTrue(Exit.isSuccess(rev2Peek));
        assert.strictEqual(failReason(otherExit), "busy");
        assert.isTrue(Exit.isSuccess(rev3Peek));
        assert.strictEqual(first.receipt, "reserved");
        assert.strictEqual(first.operation.status, "applied");
        if (Exit.isFailure(dupExit)) assert.fail(`expected dup to join, got ${dupExit.cause}`);
        assert.strictEqual(dupExit.value.receipt, "existing");
        assert.strictEqual(dupExit.value.operation.opId, first.operation.opId);
        assert.strictEqual(dupExit.value.operation.status, "applied");
        assert.strictEqual(stepCalls, 1);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "recovers durable and in-flight replay after a stale empty lookup instead of returning review-used or busy",
    () =>
      Effect.gen(function* () {
        const staleDoneReached = Deferred.makeUnsafe<void>();
        const releaseStaleDone = Deferred.makeUnsafe<void>();
        const staleLiveReached = Deferred.makeUnsafe<void>();
        const releaseStaleLive = Deferred.makeUnsafe<void>();
        const staleConflictReached = Deferred.makeUnsafe<void>();
        const releaseStaleConflict = Deferred.makeUnsafe<void>();
        const heldRequests = new Set<string>();
        const reqDoneId = SkillOperationRequestId.make("req-stale-done");
        const reqLiveId = SkillOperationRequestId.make("req-stale-inflight");
        const reqConflictId = SkillOperationRequestId.make("req-stale-conflict");

        const h = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            findByRequest: (sid, rid) => {
              if (rid === reqDoneId && !heldRequests.has(rid)) {
                heldRequests.add(rid);
                return real.findByRequest(sid, rid).pipe(
                  Effect.tap(() => Deferred.succeed(staleDoneReached, undefined)),
                  Effect.tap(() => Deferred.await(releaseStaleDone)),
                );
              }
              if (rid === reqLiveId && !heldRequests.has(rid)) {
                heldRequests.add(rid);
                return real.findByRequest(sid, rid).pipe(
                  Effect.tap(() => Deferred.succeed(staleLiveReached, undefined)),
                  Effect.tap(() => Deferred.await(releaseStaleLive)),
                );
              }
              if (rid === reqConflictId && !heldRequests.has(rid)) {
                heldRequests.add(rid);
                return real.findByRequest(sid, rid).pipe(
                  Effect.tap(() => Deferred.succeed(staleConflictReached, undefined)),
                  Effect.tap(() => Deferred.await(releaseStaleConflict)),
                );
              }
              return real.findByRequest(sid, rid);
            },
          }),
        });
        yield* Effect.addFinalizer(() =>
          Effect.all([
            Deferred.succeed(releaseStaleDone, undefined),
            Deferred.succeed(releaseStaleLive, undefined),
            Deferred.succeed(releaseStaleConflict, undefined),
          ]).pipe(Effect.asVoid),
        );
        yield* h.executor.classifyOnStart();

        // (a) Stale miss released AFTER the duplicate already completed to SQLite -> `existing`.
        let doneSteps = 0;
        const revDone = yield* issueReview(h.reviews);
        const reqDone: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revDone.reviewId,
          requestId: reqDoneId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (doneSteps += 1)).pipe(
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        };
        const fStaleDone = yield* Effect.forkScoped(h.executor.execute(reqDone));
        yield* Deferred.await(staleDoneReached);
        const appliedDone = yield* h.executor.execute(reqDone);
        assert.strictEqual(appliedDone.receipt, "reserved");
        assert.strictEqual(appliedDone.operation.status, "applied");
        yield* Deferred.succeed(releaseStaleDone, undefined);
        const recoveredDone = yield* Fiber.join(fStaleDone);
        assert.strictEqual(recoveredDone.receipt, "existing");
        assert.strictEqual(recoveredDone.operation.opId, appliedDone.operation.opId);
        assert.strictEqual(recoveredDone.operation.status, "applied");
        assert.strictEqual(doneSteps, 1);

        // (b) Stale miss released WHILE the duplicate already claimed & runs in-flight -> joins as `existing`.
        const liveStepEntered = Deferred.makeUnsafe<void>();
        const releaseLiveStep = yield* makeGate();
        let liveSteps = 0;
        const revLive = yield* issueReview(h.reviews);
        const reqLive: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revLive.reviewId,
          requestId: reqLiveId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => (liveSteps += 1)).pipe(
                        Effect.andThen(Deferred.succeed(liveStepEntered, undefined)),
                        Effect.andThen(Deferred.await(releaseLiveStep)),
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        };
        const fStaleLive = yield* Effect.forkScoped(h.executor.execute(reqLive));
        yield* Deferred.await(staleLiveReached);
        const fOwnerLive = yield* Effect.forkScoped(h.executor.execute(reqLive));
        yield* Deferred.await(liveStepEntered);
        yield* Deferred.succeed(releaseStaleLive, undefined);
        yield* Deferred.succeed(releaseLiveStep, undefined);
        const ownerLive = yield* Fiber.join(fOwnerLive);
        const recoveredLive = yield* Fiber.join(fStaleLive);
        assert.strictEqual(ownerLive.receipt, "reserved");
        assert.strictEqual(recoveredLive.receipt, "existing");
        assert.strictEqual(recoveredLive.operation.opId, ownerLive.operation.opId);
        assert.strictEqual(liveSteps, 1);

        // (c) Stale miss for a mismatched review while a third key holds the permit -> `request-conflict` (not `busy`).
        const revA = yield* issueReview(h.reviews);
        const revB = yield* issueReview(h.reviews);
        const revC = yield* issueReview(h.reviews);
        const fStaleMismatch = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revB.reviewId,
            requestId: reqConflictId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.succeed(makeSimplePlan()),
          }),
        );
        yield* Deferred.await(staleConflictReached);
        yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revA.reviewId,
          requestId: reqConflictId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(makeSimplePlan()),
        });
        const thirdEntered = Deferred.makeUnsafe<void>();
        const releaseThird = yield* makeGate();
        const fThird = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revC.reviewId,
            requestId: SkillOperationRequestId.make("req-third-busy"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Deferred.succeed(thirdEntered, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseThird)),
                          Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                        ),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(thirdEntered);
        yield* Deferred.succeed(releaseStaleConflict, undefined);
        const mismatchExit = yield* Fiber.await(fStaleMismatch);
        yield* Deferred.succeed(releaseThird, undefined);
        yield* Fiber.join(fThird);
        assert.strictEqual(failReason(mismatchExit), "request-conflict");
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "rechecks review deadline and source generation after the durable guard completes",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();

        // (a) Exact review deadline reached while the durable guard is in flight inside the writer
        // (2nd `checkLive` call; 1st call is the preflight before `BEGIN IMMEDIATE`).
        const guardEntered = Deferred.makeUnsafe<void>();
        const releaseGuard = yield* makeGate();
        let guardCalls = 0;
        let stepCalls = 0;
        const reqGuard = SkillOperationRequestId.make("req-guard-deadline");
        const revGuard = yield* issueReview(h.reviews);
        const fGuard = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revGuard.reviewId,
            requestId: reqGuard,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  checkLive: Effect.gen(function* () {
                    guardCalls += 1;
                    if (guardCalls === 2) {
                      yield* Deferred.succeed(guardEntered, undefined);
                      yield* Deferred.await(releaseGuard);
                    }
                    const rows = yield* h.sql<{ op_id: string }>`
                      SELECT op_id FROM skill_operations
                      WHERE issuer_session_id = ${SESSION_1} AND request_id = ${reqGuard}
                    `;
                    return rows.length === 0;
                  }),
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Effect.sync(() => (stepCalls += 1)).pipe(
                          Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                        ),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(guardEntered);
        yield* TestClock.adjust(Duration.millis(Reviews.SKILL_REVIEW_TTL_MS));
        yield* Deferred.succeed(releaseGuard, undefined);
        const guardExit = yield* Fiber.await(fGuard);
        assert.strictEqual(failReason(guardExit), "review-expired");
        assert.strictEqual(stepCalls, 0);
        assert.isUndefined(yield* h.journal.findByRequest(SESSION_1, reqGuard));

        // (b) Source generation ends while the durable guard is in flight inside the writer.
        const now = yield* Clock.currentTimeMillis;
        let genCurrent = true;
        const revGen = yield* issueReview(h.reviews, {
          sourceGeneration: {
            generationId: "gen-guard-1",
            expiresAt: now + 60_000,
            isCurrent: () => genCurrent,
          },
        });
        const genEntered = Deferred.makeUnsafe<void>();
        const releaseGen = yield* makeGate();
        let genGuardCalls = 0;
        const reqGen = SkillOperationRequestId.make("req-guard-gen");
        const fGen = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revGen.reviewId,
            requestId: reqGen,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  checkLive: Effect.gen(function* () {
                    genGuardCalls += 1;
                    if (genGuardCalls === 2) {
                      yield* Deferred.succeed(genEntered, undefined);
                      yield* Deferred.await(releaseGen);
                    }
                    return true;
                  }),
                }),
              ),
          }),
        );
        yield* Deferred.await(genEntered);
        genCurrent = false;
        yield* Deferred.succeed(releaseGen, undefined);
        assert.strictEqual(failReason(yield* Fiber.await(fGen)), "generation-ended");
        assert.isUndefined(yield* h.journal.findByRequest(SESSION_1, reqGen));

        // (c) Exact deadline between peek and claim -> `review-expired`, no seal, no row.
        let sealCalls = 0;
        const reqBeforeSeal = SkillOperationRequestId.make("req-deadline-pre-seal");
        const revBeforeSeal = yield* issueReview(h.reviews);
        const preSealExit = yield* Effect.exit(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revBeforeSeal.reviewId,
            requestId: reqBeforeSeal,
            operationClass: "filesystem",
            direction: "forward",
            prepare: () => TestClock.adjust(Duration.millis(Reviews.SKILL_REVIEW_TTL_MS)),
            seal: () => Effect.sync(() => (sealCalls += 1)).pipe(Effect.as(makeSimplePlan())),
          }),
        );
        assert.strictEqual(failReason(preSealExit), "review-expired");
        assert.strictEqual(sealCalls, 0);
        assert.isUndefined(yield* h.journal.findByRequest(SESSION_1, reqBeforeSeal));
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "does not strand the once-only startup latch if the first starter is interrupted at handoff",
    () =>
      Effect.gen(function* () {
        const cut1 = makeProbeScheduler();
        let starterId1: number | undefined;
        let getterFired1 = false;
        let getterOnStarter1 = false;
        let classifyCalls1 = 0;

        const h1 = yield* makeHarness({
          config: {
            get startupInspectors() {
              if (!getterFired1) {
                getterFired1 = true;
                const runningId = cut1.lastRunningFiberId();
                getterOnStarter1 = starterId1 !== undefined && runningId === starterId1;
                cut1.armNextYield(runningId);
              }
              return {};
            },
          },
          wrapJournal: (real) => ({
            ...real,
            classifyOnStart: (obs) => {
              classifyCalls1 += 1;
              return real.classifyOnStart(obs);
            },
          }),
        });

        const f1 = yield* Effect.forkScoped(
          Effect.withFiber((fiber) => {
            starterId1 = fiber.id;
            return h1.executor.classifyOnStart();
          }).pipe(Effect.provideService(Scheduler.Scheduler, cut1.scheduler)),
        );
        yield* Effect.addFinalizer(() => cut1.release);
        yield* Deferred.await(cut1.paused);
        const fInt1 = yield* Effect.forkScoped(Fiber.interrupt(f1), { startImmediately: true });
        yield* cut1.release;
        yield* Fiber.join(fInt1);

        assert.isTrue(getterOnStarter1);
        yield* h1.executor.stop();
        const ready = yield* h1.executor.awaitReady;

        // After `stop()`, a second classification call must resolve immediately and never hang.
        const f2 = yield* Effect.forkScoped(h1.executor.classifyOnStart(), {
          startImmediately: true,
        });
        assert.isDefined(f2.pollUnsafe());
        const second = yield* Fiber.join(f2);
        assert.strictEqual(second.readiness, ready);

        // Without `stop()`, interrupting the starter at the same handoff still lets the
        // server-scoped classification finish once and settle readiness to `ready`.
        const cut2 = makeProbeScheduler();
        let starterId2: number | undefined;
        let getterFired2 = false;
        let getterOnStarter2 = false;
        let classifyCalls2 = 0;

        const h2 = yield* makeHarness({
          config: {
            get startupInspectors() {
              if (!getterFired2) {
                getterFired2 = true;
                const runningId = cut2.lastRunningFiberId();
                getterOnStarter2 = starterId2 !== undefined && runningId === starterId2;
                cut2.armNextYield(runningId);
              }
              return {};
            },
          },
          wrapJournal: (real) => ({
            ...real,
            classifyOnStart: (obs) => {
              classifyCalls2 += 1;
              return real.classifyOnStart(obs);
            },
          }),
        });
        const f3 = yield* Effect.forkScoped(
          Effect.withFiber((fiber) => {
            starterId2 = fiber.id;
            return h2.executor.classifyOnStart();
          }).pipe(Effect.provideService(Scheduler.Scheduler, cut2.scheduler)),
        );
        yield* Effect.addFinalizer(() => cut2.release);
        yield* Deferred.await(cut2.paused);
        const fInt2 = yield* Effect.forkScoped(Fiber.interrupt(f3), { startImmediately: true });
        yield* cut2.release;
        yield* Fiber.join(fInt2);

        assert.isTrue(getterOnStarter2);
        assert.strictEqual(yield* h2.executor.awaitReady, "ready");
        const rep2 = yield* h2.executor.classifyOnStart();
        assert.deepStrictEqual(rep2, { readiness: "ready", outcomes: [] });
        assert.strictEqual(classifyCalls2, 1);
        assert.isAtMost(classifyCalls1, 1);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect("publishes the startup slot before another caller can fork classification", () =>
    Effect.gen(function* () {
      const cut = makeProbeScheduler();
      const firstEntered = Deferred.makeUnsafe<void>();
      const releaseFirst = yield* makeGate();
      let classifications = 0;

      const h = yield* makeHarness({
        wrapJournal: (journal) => ({
          ...journal,
          classifyOnStart: (observe) =>
            Effect.suspend(() => {
              classifications += 1;
              const classify = journal.classifyOnStart(observe);
              return classifications === 1
                ? Deferred.succeed(firstEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirst)),
                    Effect.andThen(classify),
                  )
                : classify;
            }),
        }),
      });

      const first = yield* Effect.forkScoped(
        cut.pauseParentAfterFork.pipe(
          Effect.andThen(h.executor.classifyOnStart()),
          Effect.provideService(Scheduler.Scheduler, cut.scheduler),
        ),
        { startImmediately: true },
      );
      yield* Effect.addFinalizer(() => cut.release);
      yield* Deferred.await(cut.paused);
      yield* Deferred.await(firstEntered);
      const second = yield* Effect.forkScoped(h.executor.classifyOnStart(), {
        startImmediately: true,
      });
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* cut.release;

      assert.deepStrictEqual(yield* Fiber.join(first), { readiness: "ready", outcomes: [] });
      assert.deepStrictEqual(yield* Fiber.join(second), { readiness: "ready", outcomes: [] });
      assert.strictEqual(classifications, 1);
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect("stop sees the startup task at the fork handoff", () =>
    Effect.gen(function* () {
      const cut = makeProbeScheduler();
      const entered = Deferred.makeUnsafe<void>();
      const release = yield* makeGate();
      let exited = false;

      const h = yield* makeHarness({
        wrapJournal: (journal) => ({
          ...journal,
          classifyOnStart: (observe) =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(journal.classifyOnStart(observe)),
              Effect.ensuring(
                Effect.sync(() => {
                  exited = true;
                }),
              ),
            ),
        }),
      });

      const starter = yield* Effect.forkScoped(
        cut.pauseParentAfterFork.pipe(
          Effect.andThen(h.executor.classifyOnStart()),
          Effect.provideService(Scheduler.Scheduler, cut.scheduler),
        ),
        { startImmediately: true },
      );
      yield* Effect.addFinalizer(() => cut.release);
      yield* Deferred.await(cut.paused);
      yield* Deferred.await(entered);
      yield* h.executor.stop();
      const exitedByStop = exited;
      const readyAfterStop = yield* h.executor.awaitReady;
      yield* Deferred.succeed(release, undefined);
      yield* cut.release;

      const first = yield* Fiber.join(starter);
      const second = yield* h.executor.classifyOnStart();
      assert.deepStrictEqual(
        { exitedByStop, readyAfterStop, first: first.readiness, second: second.readiness },
        {
          exitedByStop: true,
          readyAfterStop: "unavailable",
          first: "unavailable",
          second: "unavailable",
        },
      );
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "does not claim the review or call seal when stop completes during the under-permit lookup",
    () =>
      Effect.gen(function* () {
        const lookupReached = Deferred.makeUnsafe<void>();
        const releaseLookup = Deferred.makeUnsafe<void>();
        let findCalls = 0;
        const targetReq = SkillOperationRequestId.make("req-stop-during-admit");

        const h = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            findByRequest: (sid, rid) => {
              if (rid !== targetReq) return real.findByRequest(sid, rid);
              findCalls += 1;
              if (findCalls !== 2) return real.findByRequest(sid, rid);
              return real.findByRequest(sid, rid).pipe(
                Effect.tap(() => Deferred.succeed(lookupReached, undefined)),
                Effect.tap(() => Deferred.await(releaseLookup)),
              );
            },
          }),
        });
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(releaseLookup, undefined).pipe(Effect.asVoid),
        );
        yield* h.executor.classifyOnStart();

        let sealCalls = 0;
        const rev = yield* issueReview(h.reviews);
        const fCall = yield* Effect.forkScoped(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev.reviewId,
            requestId: targetReq,
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.sync(() => (sealCalls += 1)).pipe(Effect.as(makeSimplePlan())),
          }),
        );
        yield* Deferred.await(lookupReached);
        yield* h.executor.stop();
        yield* Deferred.succeed(releaseLookup, undefined);

        const callExit = yield* Fiber.await(fCall);
        assert.strictEqual(failReason(callExit), "placement-unavailable");
        assert.strictEqual(sealCalls, 0);
        assert.isUndefined(yield* h.journal.findByRequest(SESSION_1, targetReq));

        // Review must still be unspent and claimable.
        const stillClaimable = yield* h.reviews.claim(
          rev.reviewId,
          SkillOperationRequestId.make("req-stop-after-claim"),
          {
            environmentId: ENV_ID,
            sessionId: SESSION_1,
            authority: "ordinary",
            scopes: FULL_SCOPES,
            operationClass: "filesystem",
          },
        );
        assert.strictEqual(stillClaimable.reviewId, rev.reviewId);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "an exact duplicate held in prepare does not reuse a claim whose attempt failed before reserve",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();
        const review = yield* issueReview(h.reviews);
        const requestId = SkillOperationRequestId.make("req-reopen-after-failure");
        const base = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: review.reviewId,
          requestId,
          operationClass: "filesystem" as const,
          direction: "forward" as const,
        };
        const prepareEntered = Deferred.makeUnsafe<void>();
        const releasePrepare = yield* makeGate();
        let duplicateSeals = 0;
        let steps = 0;
        const makeCountingPlan = () =>
          makeSimplePlan({
            steps: [
              {
                preimage: "pre-0",
                postimage: "post-0",
                undo: null,
                run: () =>
                  Effect.sync(() => {
                    steps += 1;
                    return { kind: "done" as const, receipt: absentReceipt };
                  }),
              },
            ],
          });
        const formatOutcome = (
          exit: Exit.Exit<
            Executor.SkillOperationExecuteResult,
            Executor.SkillOperationExecutorError
          >,
        ) =>
          Exit.isSuccess(exit)
            ? `${exit.value.receipt}:${exit.value.operation.status}`
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupted"
              : failReason(exit);

        const duplicate = yield* Effect.forkScoped(
          h.executor.execute({
            ...base,
            prepare: () =>
              Deferred.succeed(prepareEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releasePrepare)),
              ),
            seal: () =>
              Effect.sync(() => {
                duplicateSeals += 1;
                return makeCountingPlan();
              }),
          }),
          { startImmediately: true },
        );
        yield* Deferred.await(prepareEntered);

        const first = yield* Effect.exit(
          h.executor.execute({
            ...base,
            seal: () =>
              Effect.fail(new Executor.SkillOperationExecutorError({ reason: "storage-error" })),
          }),
        );
        yield* Deferred.succeed(releasePrepare, undefined);
        const duplicateExit = yield* Fiber.await(duplicate);
        const retry = yield* Effect.exit(
          h.executor.execute({
            ...base,
            seal: () => Effect.succeed(makeCountingPlan()),
          }),
        );

        assert.deepStrictEqual(
          {
            first: formatOutcome(first),
            duplicate: formatOutcome(duplicateExit),
            duplicateSeals,
            steps,
            row: (yield* h.journal.findByRequest(SESSION_1, requestId))?.status ?? null,
            retry: formatOutcome(retry),
          },
          {
            first: "storage-error",
            duplicate: "review-used",
            duplicateSeals: 0,
            steps: 0,
            row: null,
            retry: "review-used",
          },
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "an exact duplicate held in prepare does not reuse a claim whose sole caller disconnected",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();
        const review = yield* issueReview(h.reviews);
        const requestId = SkillOperationRequestId.make("req-reopen-after-disconnect");
        const base = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: review.reviewId,
          requestId,
          operationClass: "filesystem" as const,
          direction: "forward" as const,
        };
        const prepareEntered = Deferred.makeUnsafe<void>();
        const releasePrepare = yield* makeGate();
        const sealEntered = Deferred.makeUnsafe<void>();
        const neverReleased = yield* makeGate();
        let duplicateSeals = 0;
        let steps = 0;
        const makeCountingPlan = () =>
          makeSimplePlan({
            steps: [
              {
                preimage: "pre-0",
                postimage: "post-0",
                undo: null,
                run: () =>
                  Effect.sync(() => {
                    steps += 1;
                    return { kind: "done" as const, receipt: absentReceipt };
                  }),
              },
            ],
          });
        const formatOutcome = (
          exit: Exit.Exit<
            Executor.SkillOperationExecuteResult,
            Executor.SkillOperationExecutorError
          >,
        ) =>
          Exit.isSuccess(exit)
            ? `${exit.value.receipt}:${exit.value.operation.status}`
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupted"
              : failReason(exit);

        const duplicate = yield* Effect.forkScoped(
          h.executor.execute({
            ...base,
            prepare: () =>
              Deferred.succeed(prepareEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releasePrepare)),
              ),
            seal: () =>
              Effect.sync(() => {
                duplicateSeals += 1;
                return makeCountingPlan();
              }),
          }),
          { startImmediately: true },
        );
        yield* Deferred.await(prepareEntered);

        const first = yield* Effect.forkScoped(
          h.executor.execute({
            ...base,
            seal: () =>
              Deferred.succeed(sealEntered, undefined).pipe(
                Effect.andThen(Deferred.await(neverReleased)),
                Effect.as(makeCountingPlan()),
              ),
          }),
          { startImmediately: true },
        );
        yield* Deferred.await(sealEntered);
        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(releasePrepare, undefined);
        const duplicateExit = yield* Fiber.await(duplicate);

        assert.deepStrictEqual(
          {
            duplicate: formatOutcome(duplicateExit),
            duplicateSeals,
            steps,
            row: (yield* h.journal.findByRequest(SESSION_1, requestId))?.status ?? null,
          },
          { duplicate: "review-used", duplicateSeals: 0, steps: 0, row: null },
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect("starts the owner only after registering the first waiter", () =>
    Effect.gen(function* () {
      const cut = makeProbeScheduler();
      const ownerFiber = Deferred.makeUnsafe<Fiber.Fiber<unknown, unknown>>();
      const requestId = SkillOperationRequestId.make("req-first-waiter-handoff");
      let reads = 0;
      let seals = 0;

      const h = yield* makeHarness({
        wrapJournal: (journal) => ({
          ...journal,
          findByRequest: (sid, rid) => {
            if (rid !== requestId) return journal.findByRequest(sid, rid);
            reads += 1;
            if (reads === 1) return Effect.undefined;
            return Effect.withFiber((fiber) =>
              Deferred.succeed(ownerFiber, fiber).pipe(
                Effect.andThen(journal.findByRequest(sid, rid)),
              ),
            );
          },
        }),
      });
      yield* h.executor.classifyOnStart();
      const review = yield* issueReview(h.reviews);

      const caller = yield* Effect.forkScoped(
        cut.pauseParentAfterFork.pipe(
          Effect.andThen(
            h.executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: review.reviewId,
              requestId,
              operationClass: "filesystem",
              direction: "forward",
              seal: () =>
                Effect.sync(() => {
                  seals += 1;
                  return makeSimplePlan();
                }),
            }),
          ),
          Effect.provideService(Scheduler.Scheduler, cut.scheduler),
        ),
        { startImmediately: true },
      );
      yield* Effect.addFinalizer(() => cut.release);
      yield* Deferred.await(cut.paused);
      const ownerExit = yield* Fiber.await(yield* Deferred.await(ownerFiber));
      yield* cut.release;
      const callerExit = yield* Fiber.await(caller);
      const stored = yield* h.journal.findByRequest(SESSION_1, requestId);

      assert.deepStrictEqual(
        {
          owner: ownerExit._tag,
          caller: callerExit._tag,
          callerInterrupted:
            Exit.isFailure(callerExit) && Cause.hasInterruptsOnly(callerExit.cause),
          seals,
          status: stored?.status ?? null,
        },
        {
          owner: "Success",
          caller: "Success",
          callerInterrupted: false,
          seals: 1,
          status: "applied",
        },
      );
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect("stops a published operation whose fiber handle is still being installed", () =>
    Effect.gen(function* () {
      const cut = makeProbeScheduler();
      const enteredRead = Deferred.makeUnsafe<void>();
      const releaseRead = yield* makeGate();
      const requestId = SkillOperationRequestId.make("req-stop-owner-fork");
      let reads = 0;
      let readClosed = false;

      const h = yield* makeHarness({
        wrapJournal: (journal) => ({
          ...journal,
          findByRequest: (sid, rid) => {
            if (rid !== requestId) return journal.findByRequest(sid, rid);
            reads += 1;
            if (reads === 1) return Effect.undefined;
            return journal.findByRequest(sid, rid).pipe(
              Effect.tap(() => Deferred.succeed(enteredRead, undefined)),
              Effect.tap(() => Deferred.await(releaseRead)),
              Effect.ensuring(
                Effect.sync(() => {
                  readClosed = true;
                }),
              ),
            );
          },
        }),
      });
      yield* h.executor.classifyOnStart();
      const review = yield* issueReview(h.reviews);

      const caller = yield* Effect.forkScoped(
        cut.pauseParentAfterFork.pipe(
          Effect.andThen(
            h.executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: review.reviewId,
              requestId,
              operationClass: "filesystem",
              direction: "forward",
              seal: () => Effect.succeed(makeSimplePlan()),
            }),
          ),
          Effect.provideService(Scheduler.Scheduler, cut.scheduler),
        ),
        { startImmediately: true },
      );
      yield* Effect.addFinalizer(() => cut.release);
      yield* Deferred.await(cut.paused);
      yield* Deferred.await(enteredRead);
      yield* h.executor.stop();
      const closedAtStop = readClosed;
      yield* Deferred.succeed(releaseRead, undefined);
      yield* cut.release;

      assert.strictEqual(failReason(yield* Fiber.await(caller)), "placement-unavailable");
      assert.strictEqual(
        (yield* h.reviews.peek(review.reviewId, {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary",
          scopes: FULL_SCOPES,
          operationClass: "filesystem",
        })).claimedByRequestId,
        null,
      );
      assert.isTrue(closedAtStop);
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "aborts on sole-caller disconnect before COMMIT and completes server-owned execution once reservation commits (R-45)",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;

        // Branch 1: sole caller disconnects while reserve is inside the durable writer before COMMIT.
        const enteredWriter = Deferred.makeUnsafe<void>();
        const exitedWriter = Deferred.makeUnsafe<void>();
        const releaseWriter = yield* makeGate();
        const ownerSettledBefore = Deferred.makeUnsafe<void>();
        const reqBefore = SkillOperationRequestId.make("req-r45-before-commit");
        let guardCalls = 0;
        let stepsBefore = 0;

        const hBefore = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            reserve: (input, admission) =>
              Effect.withFiber((fiber) => {
                fiber.addObserver(() => Deferred.doneUnsafe(ownerSettledBefore, Exit.void));
                return journal.reserve(input, admission);
              }),
          }),
        });
        yield* hBefore.executor.classifyOnStart();
        const reviewBefore = yield* issueReview(hBefore.reviews);
        const callerBefore = yield* Effect.forkScoped(
          hBefore.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: reviewBefore.reviewId,
            requestId: reqBefore,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  checkLive: Effect.suspend(() => {
                    guardCalls += 1;
                    if (guardCalls !== 2) return Effect.succeed(true);
                    return Deferred.succeed(enteredWriter, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseWriter)),
                      Effect.as(true),
                      Effect.ensuring(Deferred.succeed(exitedWriter, undefined)),
                    );
                  }),
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: new TextEncoder().encode("r45-archive"),
                      run: () =>
                        Effect.sync(() => {
                          stepsBefore += 1;
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(enteredWriter);
        yield* Fiber.interrupt(callerBefore);
        yield* Deferred.await(exitedWriter);
        yield* Deferred.await(ownerSettledBefore);

        assert.strictEqual(stepsBefore, 0);
        assert.isUndefined(yield* hBefore.journal.findByRequest(SESSION_1, reqBefore));
        assert.deepStrictEqual(
          yield* fs.readDirectory(path.join(hBefore.baseDir, "userdata", "library", "undo", "v1")),
          [],
        );

        // Branch 2: reservation commits and returns after the sole caller disconnects during reserving.
        const cut = makeProbeScheduler();
        const committed = Deferred.makeUnsafe<void>();
        const releaseDelivery = yield* makeGate();
        const stepEntered = Deferred.makeUnsafe<void>();
        const releaseStep = yield* makeGate();
        const ownerSettledAfter = Deferred.makeUnsafe<void>();
        const reqAfter = SkillOperationRequestId.make("req-r45-after-commit");
        let stepsAfter = 0;

        const hAfter = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            reserve: (input, admission) =>
              Effect.withFiber((fiber) => {
                fiber.addObserver(() => Deferred.doneUnsafe(ownerSettledAfter, Exit.void));
                return journal.reserve(input, admission).pipe(
                  Effect.tap(() => Deferred.succeed(committed, undefined)),
                  Effect.tap(() => Deferred.await(releaseDelivery)),
                );
              }),
          }),
        });
        yield* hAfter.executor.classifyOnStart();
        const reviewAfter = yield* issueReview(hAfter.reviews);
        const requestAfter: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: reviewAfter.reviewId,
          requestId: reqAfter,
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Deferred.succeed(stepEntered, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseStep)),
                        Effect.andThen(
                          Effect.sync(() => {
                            stepsAfter += 1;
                            return { kind: "done" as const, receipt: absentReceipt };
                          }),
                        ),
                      ),
                  },
                ],
              }),
            ),
        };
        const callerAfter = yield* Effect.forkScoped(
          hAfter.executor
            .execute(requestAfter)
            .pipe(Effect.provideService(Scheduler.Scheduler, cut.scheduler)),
          { startImmediately: true },
        );
        yield* Effect.addFinalizer(() => cut.release);
        yield* Deferred.await(committed);

        // Hold only the forked Fiber.interrupt(owner) dispatched by callerAfter's onInterrupt so
        // owner.aborted is set during `reserving` while delivery completes deterministically.
        cut.holdNextDispatchFrom(callerAfter.id);
        yield* Fiber.interrupt(callerAfter);
        yield* Deferred.await(cut.paused);

        yield* Deferred.succeed(releaseDelivery, undefined);
        yield* Effect.raceFirst(Deferred.await(stepEntered), Deferred.await(ownerSettledAfter));
        yield* cut.release;
        yield* Deferred.succeed(releaseStep, undefined);
        yield* Deferred.await(ownerSettledAfter);

        const replay = yield* hAfter.executor.execute(requestAfter);
        assert.deepStrictEqual(
          { receipt: replay.receipt, status: replay.operation.status, steps: stepsAfter },
          { receipt: "existing", status: "applied", steps: 1 },
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "exercises a test action calling the real worker observe and startup listLeftovers on a supported host",
    () =>
      Effect.gen(function* () {
        const [platform, arch] = yield* Effect.all([
          HostProcess.Platform,
          HostProcess.Architecture,
        ]);
        if (!WorkerMain.isSupportedWorkerHost(platform, arch)) return;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-exec-real-worker-" }),
        );
        const checkout = path.join(root, "checkout");
        const agents = path.join(checkout, ".agents");
        const parent = path.join(agents, "skills");
        NodeFS.mkdirSync(parent, { recursive: true });
        const dir = (p: string) => {
          const st = NodeFS.lstatSync(p, { bigint: true });
          return { path: p, identity: { dev: st.dev, ino: st.ino } };
        };
        const makeRealProof = (leaf: string): ProvedTarget => ({
          rootKind: ".agents/skills",
          boundary: dir(checkout),
          parents: [dir(agents), dir(parent)],
          parent: dir(parent),
          leaf,
          entry: { kind: "absent" },
          sourceDefinition: null,
          projectId: null,
          checkoutKey: null,
          git: { kind: "none", reason: "environment" },
          projectWideLink: "unavailable",
          operationClasses: ["filesystem"],
          targetIdentity: SkillOperationTargetIdentity.make(`environment:.agents/skills:${leaf}`),
          observedAt: "obs-real",
        });

        const baseDir = path.join(root, "t3");
        const dbPath = path.join(root, "statev2.sqlite");
        const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
        );
        const realBaseDeps = Layer.mergeAll(
          sqlLayer,
          ServerConfig.layerTest(root, baseDir),
          PlatformNodeCrypto.layer,
        ).pipe(Layer.provideMerge(NodeServices.layer));
        const realLayer = Executor.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Journal.layer,
              Reviews.layer,
              Worker.layer,
              Layer.succeed(HostProcess.Platform, platform),
              Layer.succeed(HostProcess.Architecture, arch),
              Layer.succeed(HostProcess.ExecutablePath, process.execPath),
              Layer.succeed(HostProcess.IsExecutable, false),
              Layer.succeed(Executor.SkillOperationExecutorConfig, {
                startupInspectors: {
                  setup: {
                    proveTargets: () => Effect.succeed([makeRealProof("leftover-skill")]),
                    observeSteps: () => Effect.succeed(["pre-0"]),
                  },
                },
              }),
            ),
          ),
          Layer.provideMerge(realBaseDeps),
        );

        // Seed a pending op AND create a real attributed stage leftover directory on disk.
        const seeded = yield* Effect.gen(function* () {
          const journal = yield* Journal.SkillOperationJournal;
          return yield* journal.reserve(
            {
              issuerSessionId: SESSION_1,
              requestId: SkillOperationRequestId.make("req-real-leftover"),
              targetIdentity: TARGET_1,
              kind: "setup",
              preconditionDigest: DIGEST_1,
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"b".repeat(64)}`,
                direction: "forward",
                operationClass: "filesystem",
                action: "setup",
                plan: { real: true },
              },
              steps: [{ preimage: "pre-0", postimage: "post-0", undo: null }],
            },
            {
              projectId: null,
              claims: [defaultClaim("leftover-skill")],
              checkLive: Effect.succeed(true),
            },
          );
        }).pipe(Effect.provide(Journal.layer.pipe(Layer.provide(realBaseDeps))));
        NodeFS.mkdirSync(path.join(checkout, `.t3-skill-stage-${seeded.operation.opId}`), {
          mode: 0o700,
        });

        yield* Effect.gen(function* () {
          const ex = yield* Executor.SkillOperationExecutor;
          const reviews = yield* Reviews.SkillOperationReviews;
          const worker = yield* Worker.SkillMutationWorker;

          // Real worker listLeftovers detects the real .t3-skill-stage-<opId> directory -> repair-required!
          const startReport = yield* ex.classifyOnStart();
          assert.strictEqual(startReport.readiness, "ready");
          assert.deepStrictEqual(startReport.outcomes, [
            { opId: seeded.operation.opId, status: "repair-required" },
          ]);

          // Execute a 1-step test action calling the real worker's observe on a non-conflicting leaf.
          const proof = makeRealProof("observed-skill");
          const observedTarget = SkillOperationTargetIdentity.make(
            "environment:.agents/skills:observed-skill",
          );
          const rev = yield* issueReview(reviews, {
            evidence: { targetIdentity: observedTarget, version: "v1" },
          });
          const result = yield* ex.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev.reviewId,
            requestId: SkillOperationRequestId.make("req-real-observe"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  targetIdentity: observedTarget,
                  claims: [defaultClaim("observed-skill")],
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        worker
                          .observe(proof)
                          .pipe(
                            Effect.map((img) =>
                              img.kind === "absent"
                                ? { kind: "done" as const, receipt: absentReceipt }
                                : { kind: "conflict" as const, reason: "occupied" },
                            ),
                          ),
                    },
                  ],
                }),
              ),
          });
          assert.strictEqual(result.receipt, "reserved");
          assert.strictEqual(result.operation.status, "applied");
        }).pipe(Effect.provide(realLayer));
      }).pipe(Effect.provide(runLayer)),
  );
});
