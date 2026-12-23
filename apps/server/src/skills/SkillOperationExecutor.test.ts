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
  SkillOperationRefusalReason,
  SkillOperationRequestId,
  SkillOperationReviewId,
  SkillOperationTargetIdentity,
  type SkillOperationId,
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
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import type { ProvedTarget } from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import { SkillPlacementChanges, type SkillPlacementChange } from "./SkillPlacementChanges.ts";
import * as Startup from "./SkillOperationStartup.ts";
import { encodeSkillTreeArchive } from "./skillTreeArchive.ts";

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

// Schedule one normal Effect yield in a chosen fiber.
const makeProbeScheduler = () => {
  const base = new Scheduler.MixedScheduler();
  const paused = Deferred.makeUnsafe<void>();
  let watchedId: number | undefined;
  let lastRunningId: number | undefined;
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
  readonly wrapReviews?: (
    real: Reviews.SkillOperationReviews["Service"],
  ) => Reviews.SkillOperationReviews["Service"];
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
  const dispatchFake: Worker.SkillMutationWorker["Service"]["dispatch"] = (job) => {
    if (options.worker?.dispatch) {
      dispatches.push(job);
      return options.worker.dispatch(job);
    }
    return defaultDispatch(job);
  };
  const unsupported = () =>
    Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
  const fakeWorkerLayer = Layer.succeed(
    Worker.SkillMutationWorker,
    Worker.SkillMutationWorker.of({
      createParkParent: unsupported,
      moveParkTree: unsupported,
      observeParkParent: unsupported,
      observeParkEndpoints: unsupported,
      prepareCopy: unsupported,
      publishCopy: unsupported,
      captureTree: unsupported,
      publishArchive: () =>
        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" })),
      placeLink: unsupported,
      replaceLink: unsupported,
      removeLink: unsupported,
      observeLink: unsupported,
      verifyArchive: (archive) =>
        dispatchFake({ op: "verifyArchive", archive }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["verifyArchive"]
        >,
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
      observeEntries: () =>
        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" })),
      quarantine: (proof, expected, operationId) =>
        dispatchFake({ op: "quarantine", proof, expected, operationId }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["quarantine"]
        >,
      restore: (proof, expected, operationId, quarantined) =>
        dispatchFake({ op: "restore", proof, expected, operationId, quarantined }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["restore"]
        >,
      createSetupParent: (proof, expected) =>
        dispatchFake({ op: "createSetupParent", proof, expected }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["createSetupParent"]
        >,
      createSetupClaudeParent: (proof, expected) =>
        dispatchFake({ op: "createSetupClaudeParent", proof, expected }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["createSetupClaudeParent"]
        >,
      createSetupClaudeAlias: (proof, expected, claudeParent) =>
        dispatchFake({
          op: "createSetupClaudeAlias",
          proof,
          expected,
          claudeParent,
        }) as ReturnType<Worker.SkillMutationWorker["Service"]["createSetupClaudeAlias"]>,
      removeSetupClaudeAlias: (proof, claudeParent, expected) =>
        dispatchFake({
          op: "removeSetupClaudeAlias",
          proof,
          claudeParent,
          expected,
        }) as ReturnType<Worker.SkillMutationWorker["Service"]["removeSetupClaudeAlias"]>,
      removeSetupDirectory: (proof, target, expected) =>
        dispatchFake({ op: "removeSetupDirectory", proof, target, expected }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["removeSetupDirectory"]
        >,
      observeSetup: (proof, opts) =>
        dispatchFake(
          opts?.includeClaude === undefined
            ? { op: "observeSetup", proof }
            : { op: "observeSetup", proof, includeClaude: opts.includeClaude },
        ) as ReturnType<Worker.SkillMutationWorker["Service"]["observeSetup"]>,
      dispatch: dispatchFake,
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
  const reviewsLayer = options.wrapReviews
    ? Layer.effect(
        Reviews.SkillOperationReviews,
        Effect.map(Reviews.SkillOperationReviews, options.wrapReviews),
      ).pipe(Layer.provide(Reviews.layer))
    : Reviews.layer;

  const fullLayer = Executor.layer.pipe(
    Layer.provideMerge(Startup.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        journalLayer,
        reviewsLayer,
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
    observeSteps: (operation) =>
      Effect.succeed(
        operation.steps.map((step) => (step.state === "done" ? step.postimage : step.preimage)),
      ),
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

  it.effect("replays an exact Apply after a duplicate preparation fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.executor.classifyOnStart();
      const review = yield* issueReview(h.reviews);
      const request = {
        session: ordinarySession(),
        environmentId: ENV_ID,
        reviewId: review.reviewId,
        requestId: SkillOperationRequestId.make("req-prep-failure"),
        operationClass: "filesystem",
        direction: "forward",
        seal: () => Effect.succeed(makeSimplePlan()),
      } satisfies Executor.SkillOperationExecuteRequest;
      const failure = new Executor.SkillOperationExecutorError({ reason: "changed" });
      const missed = yield* Effect.exit(
        h.executor.execute({ ...request, prepare: () => Effect.fail(failure) }),
      );
      assert.strictEqual(failReason(missed), "changed");

      const interrupted = yield* Effect.exit(
        h.executor.execute({ ...request, prepare: () => Effect.interrupt }),
      );
      assert.isTrue(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause));

      const entered = yield* Deferred.make<void>();
      const release = yield* makeGate();
      const duplicate = yield* Effect.forkScoped(
        h.executor.execute({
          ...request,
          prepare: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Effect.fail(failure)),
            ),
        }),
      );
      yield* Deferred.await(entered);
      const original = yield* h.executor.execute(request);
      yield* Deferred.succeed(release, undefined);
      const replay = yield* Fiber.join(duplicate);
      assert.strictEqual(replay.receipt, "existing");
      assert.strictEqual(replay.operation.opId, original.operation.opId);

      // P3-1: a placementReplay prepare failure during an occupied slot preserves its own error.
      const busyRev = yield* issueReview(h.reviews, { action: "install-link" });
      const holderRev = yield* issueReview(h.reviews);
      const busyEntered = yield* Deferred.make<void>();
      const releaseBusy = yield* makeGate();
      const holderEntered = yield* Deferred.make<void>();
      const releaseHolder = yield* makeGate();
      const occupiedFail = yield* Effect.forkScoped(
        Effect.exit(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: busyRev.reviewId,
            requestId: SkillOperationRequestId.make("req-prep-failure-busy"),
            operationClass: "filesystem",
            direction: "forward",
            placementReplay: true,
            prepare: () =>
              Deferred.succeed(busyEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseBusy)),
                Effect.andThen(Effect.fail(failure)),
              ),
            seal: () => Effect.succeed(makeSimplePlan({ kind: "install-link" })),
          }),
        ),
      );
      yield* Deferred.await(busyEntered);
      const holder = yield* Effect.forkScoped(
        h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: holderRev.reviewId,
          requestId: SkillOperationRequestId.make("req-prep-slot-holder"),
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
                      Deferred.succeed(holderEntered, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseHolder)),
                        Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                      ),
                  },
                ],
              }),
            ),
        }),
      );
      yield* Deferred.await(holderEntered);
      yield* Deferred.succeed(releaseBusy, undefined);
      assert.strictEqual(failReason(yield* Fiber.join(occupiedFail)), "changed");
      yield* Deferred.succeed(releaseHolder, undefined);
      yield* Fiber.join(holder);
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
    "decides a placement miss from the slot before peeking, then replays the compatible durable key (R-99k)",
    () =>
      Effect.gen(function* () {
        const sealEntered = yield* Deferred.make<void>();
        const resumeSeal = yield* makeGate();
        let reservations = 0;
        let steps = 0;
        const harness = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            reserve: (...args) =>
              journal.reserve(...args).pipe(
                Effect.tap((result) =>
                  Effect.sync(() => {
                    if (result.kind === "reserved") reservations += 1;
                  }),
                ),
              ),
          }),
        });
        const { executor, reviews, journal } = harness;
        yield* executor.classifyOnStart();
        const review = yield* issueReview(reviews, { action: "install-copy" });
        const request = {
          ...callerReadRequest(review.reviewId, SkillOperationRequestId.make("r99k-owner")),
          placementReplay: true as const,
          seal: () =>
            Deferred.succeed(sealEntered, undefined).pipe(
              Effect.andThen(Deferred.await(resumeSeal)),
              Effect.as(
                makeSimplePlan({
                  kind: "install-copy",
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
                }),
              ),
            ),
        };
        const initiator = yield* Effect.forkScoped(executor.execute(request));
        yield* Deferred.await(sealEntered);
        assert.isUndefined(yield* journal.findByRequest(SESSION_1, request.requestId));
        const secondKey = { ...request, requestId: SkillOperationRequestId.make("r99k-other-key") };
        assert.strictEqual((yield* Effect.flip(executor.execute(secondKey))).reason, "busy");
        const unknown = SkillOperationReviewId.make("0".repeat(32));
        for (const direction of ["forward", "inverse"] as const) {
          const candidate = { ...secondKey, direction };
          for (const reviewId of [review.reviewId, unknown]) {
            assert.strictEqual(
              (yield* Effect.flip(executor.probeApply({ ...candidate, reviewId }))).reason,
              "busy",
            );
          }
          assert.strictEqual(
            (yield* Effect.flip(executor.probeApply({ ...candidate, operationClass: "library" })))
              .reason,
            "review-invalid",
          );
        }
        const joiner = yield* Effect.forkScoped(
          executor.probeApply({ ...request, direction: "forward" }),
          {
            startImmediately: true,
          },
        );
        assert.isUndefined(joiner.pollUnsafe());
        yield* Deferred.succeed(resumeSeal, undefined);
        const accepted = yield* Fiber.join(initiator);
        const joined = yield* Fiber.join(joiner);
        assert.deepStrictEqual(joined, { receipt: "existing", operation: accepted.operation });
        yield* reviews.release(SESSION_1);
        assert.deepStrictEqual(yield* executor.probeApply({ ...request, direction: "forward" }), {
          receipt: "existing",
          operation: accepted.operation,
        });
        assert.strictEqual(
          (yield* Effect.flip(executor.probeApply({ ...request, direction: "inverse" }))).reason,
          "request-conflict",
        );
        assert.strictEqual(
          (yield* Effect.flip(executor.probeApply({ ...secondKey, direction: "forward" }))).reason,
          "review-invalid",
        );
        assert.strictEqual(reservations, 1);
        assert.strictEqual(steps, 1);

        const unsupported = yield* issueReview(reviews, { action: "park" });
        const otherAction = {
          ...callerReadRequest(unsupported.reviewId, secondKey.requestId),
          seal: () => Effect.succeed(makeSimplePlan({ kind: "install-link" })),
        };
        assert.strictEqual((yield* executor.execute(otherAction)).operation.status, "applied");
        assert.strictEqual(
          (yield* Effect.flip(executor.probeApply({ ...otherAction, direction: "forward" })))
            .reason,
          "request-conflict",
        );

        const otherDestination = yield* makeHarness();
        yield* otherDestination.executor.classifyOnStart();
        assert.strictEqual(
          (yield* Effect.flip(
            otherDestination.executor.probeApply({
              ...request,
              environmentId: EnvironmentId.make("r99k-other-destination"),
              direction: "forward",
            }),
          )).reason,
          "review-invalid",
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect.each(["forward", "inverse"] as const)(
    "answers busy for a %s Apply miss sampled under maintenance despite a replacement owner (R-99v)",
    (direction) =>
      Effect.gen(function* () {
        const missRead = yield* Deferred.make<void>();
        const deliverMiss = yield* makeGate();
        const maintenanceEntered = yield* Deferred.make<void>();
        const finishMaintenance = yield* makeGate();
        const sealEntered = yield* Deferred.make<void>();
        const finishSeal = yield* makeGate();
        let firstLookup = true;
        const { executor, reviews, journal } = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            findByRequest: (...args) => {
              const read = journal.findByRequest(...args);
              if (!firstLookup) return read;
              firstLookup = false;
              return read.pipe(
                Effect.tap((row) => {
                  assert.isUndefined(row);
                  return Deferred.succeed(missRead, undefined).pipe(
                    Effect.andThen(Deferred.await(deliverMiss)),
                  );
                }),
              );
            },
          }),
        });
        yield* executor.classifyOnStart();
        const review = yield* issueReview(reviews, {
          action: direction === "forward" ? "setup" : "undo-setup",
        });
        const input = callerReadRequest(review.reviewId, `r99v-${direction}`);
        const maintenance = yield* Effect.forkScoped(
          executor.withMaintenancePermit(
            Deferred.succeed(maintenanceEntered, undefined).pipe(
              Effect.andThen(Deferred.await(finishMaintenance)),
            ),
          ),
        );
        yield* Deferred.await(maintenanceEntered);
        const probe = yield* Effect.forkScoped(
          Effect.flip(executor.probeApply({ ...input, direction })),
        );
        yield* Deferred.await(missRead);
        yield* Deferred.succeed(finishMaintenance, undefined);
        yield* Fiber.join(maintenance);
        const owner = yield* Effect.forkScoped(
          Effect.flip(
            executor.execute({
              ...input,
              direction: direction === "forward" ? "forward" : "undo",
              placementReplay: true,
              seal: () =>
                Deferred.succeed(sealEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(finishSeal)),
                  Effect.andThen(
                    Effect.fail(new Executor.SkillOperationExecutorError({ reason: "changed" })),
                  ),
                ),
            }),
          ),
        );
        yield* Deferred.await(sealEntered);
        yield* Deferred.succeed(deliverMiss, undefined);
        probe.currentDispatcher.flush();
        const completedBeforeOwner = probe.pollUnsafe() !== undefined;
        yield* Deferred.succeed(finishSeal, undefined);
        assert.strictEqual((yield* Fiber.join(owner)).reason, "changed");
        assert.isUndefined(yield* journal.findByRequest(SESSION_1, input.requestId));
        assert.strictEqual((yield* Fiber.join(probe)).reason, "busy");
        assert.isTrue(completedBeforeOwner);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "keeps only the published owner's review across last close and drops it on every admission exit (R-99j)",
    () =>
      Effect.gen(function* () {
        for (const cut of ["accepted", "existing", "lookup", "seal", "expired", "stop"] as const) {
          const ownerEntered = yield* Deferred.make<void>();
          const resumeLookup = yield* makeGate();
          const requestId = SkillOperationRequestId.make(`r99j-${cut}`);
          let reads = 0;
          let sealed = 0;
          let held: ReturnType<Reviews.SkillOperationReviews["Service"]["hold"]>;
          const { executor, reviews, journal } = yield* makeHarness({
            wrapReviews: (reviews) => ({
              ...reviews,
              hold: (view) => (held = reviews.hold(view)),
            }),
            wrapJournal: (journal) => ({
              ...journal,
              findByRequest: (sessionId, key) => {
                const read = journal.findByRequest(sessionId, key);
                if (key !== requestId || ++reads !== 2) return read;
                return Deferred.succeed(ownerEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(resumeLookup)),
                  Effect.andThen(cut === "lookup" ? Effect.fail(sqlFailure()) : read),
                );
              },
            }),
          });
          yield* executor.classifyOnStart();
          const review = yield* issueReview(reviews, { action: "setup" });
          const unused = yield* issueReview(reviews, { action: "setup" });
          const request = {
            ...callerReadRequest(review.reviewId, requestId),
            placementReplay: true as const,
            seal: () =>
              Effect.suspend(() => {
                sealed += 1;
                return cut === "seal"
                  ? Effect.fail(new Executor.SkillOperationExecutorError({ reason: "changed" }))
                  : Effect.succeed(makeSimplePlan());
              }),
          };
          const requester = yield* Effect.forkScoped(Effect.exit(executor.execute(request)));
          yield* Deferred.await(ownerEntered);
          assert.isNull(
            (yield* reviews.peek(review.reviewId, callerReadReviewContext)).claimedByRequestId,
          );
          yield* reviews.release(SESSION_1);
          for (const id of [review.reviewId, unused.reviewId]) {
            assert.strictEqual(
              (yield* Effect.flip(reviews.peek(id, callerReadReviewContext))).reason,
              "unknown",
            );
          }
          const joiner = yield* Effect.forkScoped(Effect.exit(executor.execute(request)), {
            startImmediately: true,
          });
          assert.isUndefined(joiner.pollUnsafe());
          if (cut === "accepted") yield* Fiber.interrupt(requester);
          if (cut === "existing") {
            const reviewIdDigest = `sha256:${NodeCrypto.createHash("sha256")
              .update(`t3-skill-review-id:v1\0${review.reviewId}`)
              .digest("hex")}`;
            const existing = yield* journal.reserve(
              {
                issuerSessionId: SESSION_1,
                requestId,
                targetIdentity: TARGET_1,
                kind: "setup",
                preconditionDigest: DIGEST_1,
                plan: {
                  executorVersion: 1,
                  reviewIdDigest,
                  direction: "forward",
                  operationClass: "filesystem",
                  action: "setup",
                  plan: { test: true },
                },
                steps: [{ preimage: "pre-0", postimage: "post-0", undo: null }],
              },
              { projectId: null, claims: [defaultClaim(null)], checkLive: Effect.succeed(true) },
            );
            assert.strictEqual(existing.kind, "reserved");
            yield* journal.finish(existing.operation.opId, "conflict");
          }
          if (cut === "expired")
            yield* TestClock.adjust(Duration.millis(Reviews.SKILL_REVIEW_TTL_MS));
          if (cut === "stop") yield* executor.stop();
          else yield* Deferred.succeed(resumeLookup, undefined);
          const exit = yield* Fiber.join(joiner);
          if (cut === "accepted" || cut === "existing") {
            assert.isTrue(Exit.isSuccess(exit));
            if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
            assert.strictEqual(exit.value.receipt, "existing");
            assert.strictEqual(
              exit.value.operation.status,
              cut === "accepted" ? "applied" : "conflict",
            );
            assert.strictEqual(
              (yield* journal.findByRequest(SESSION_1, requestId))?.opId,
              exit.value.operation.opId,
            );
          } else {
            assert.strictEqual(
              failReason(exit),
              {
                lookup: "storage-error",
                seal: "changed",
                expired: "review-expired",
                stop: "placement-unavailable",
              }[cut],
            );
            assert.isUndefined(yield* journal.findByRequest(SESSION_1, requestId));
          }
          assert.strictEqual(sealed, cut === "accepted" || cut === "seal" ? 1 : 0);
          assert.isDefined(held);
          assert.strictEqual(
            (yield* Effect.flip(
              reviews.claim(review.reviewId, requestId, callerReadReviewContext, held),
            )).reason,
            "unknown",
          );
          if (cut !== "stop") {
            const retry = yield* Effect.flip(
              executor.execute({
                ...request,
                requestId: SkillOperationRequestId.make(`r99j-new-${cut}`),
              }),
            );
            assert.strictEqual(retry.reason, "review-invalid");
          }
        }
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
    "settles stop racing COMMIT via exact digest with zero steps and retained conflict row",
    () =>
      Effect.gen(function* () {
        const committedAfterCut = Deferred.makeUnsafe<void>();
        const blockDelivery = yield* makeGate();
        let stepCalls = 0;

        const h = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            reserve: (input, admission) =>
              real.reserve(input, admission).pipe(
                Effect.tap(() => Deferred.succeed(committedAfterCut, undefined)),
                Effect.tap(() => Deferred.await(blockDelivery)),
              ),
          }),
        });
        yield* h.executor.classifyOnStart();

        const revRace = yield* issueReview(h.reviews);
        const reqRace: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revRace.reviewId,
          requestId: SkillOperationRequestId.make("req-stop-commit-cut"),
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
                      Effect.sync(() => {
                        stepCalls += 1;
                        return { kind: "done" as const, receipt: absentReceipt };
                      }),
                  },
                ],
              }),
            ),
        };
        const fRace = yield* Effect.forkScoped(h.executor.execute(reqRace));
        yield* Deferred.await(committedAfterCut);
        yield* h.executor.stop();

        assert.strictEqual(failReason(yield* Fiber.await(fRace)), "placement-unavailable");
        const settledRow = yield* h.journal.findByRequest(SESSION_1, reqRace.requestId);
        assert.strictEqual(settledRow?.status, "conflict");
        assert.strictEqual(stepCalls, 0);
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

        // 2. Inject transient failure between markStepDone and finish -> marker, finish, and undo
        // record roll back atomically, and live settlement observes disk and settles (R-71).
        failFinishOnce = true;
        const failUndoRev = yield* issueReview(h.reviews);
        const failUndoRes = yield* h.executor.execute({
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
        });
        assert.strictEqual(failUndoRes.receipt, "reserved");
        assert.strictEqual(failUndoRes.operation.status, "conflict");
        assert.deepStrictEqual(events, [
          "prepareStepReceipt",
          "prepareFinishDetails",
          "markStepDone:0",
          "finish:applied",
          "prepareFinishDetails",
          "finish:conflict",
        ]);
        const rolledBack = yield* h.journal.findByRequest(
          SESSION_1,
          SkillOperationRequestId.make("req-atomic-rollback"),
        );
        assert.isDefined(rolledBack);
        assert.strictEqual(rolledBack.status, "conflict");
        assert.strictEqual(rolledBack.steps[0]?.state, "pending");
        assert.isNull(rolledBack.steps[0]?.receipt);
        const fwdAfterRollback = yield* h.journal.findById(fwd.operation.opId, {
          includePaths: false,
        });
        assert.isNull(fwdAfterRollback?.undoneByOpId);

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
                        new Worker.SkillMutationWorkerError({
                          reason: "message-too-large",
                          unsent: true,
                        }),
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

        // 4. R-72 / R-76: every step 1 exit (delivery loss, typed io/repair-required, defect,
        // interrupt, or non-done outcome) after step 0 is marked done goes through cumulative
        // observation without resending -> partial when prefix is safe, repair-required if step 1 mutated.
        type Step1FailureMode =
          | "worker-lost"
          | "result-undeliverable"
          | "io"
          | "repair-required"
          | "defect"
          | "interrupt"
          | "outcome-repair-required";
        for (const [mode, mutateStep1, expectedStatus] of [
          ["worker-lost", false, "partial"],
          ["result-undeliverable", false, "partial"],
          ["worker-lost", true, "repair-required"],
          ["io", false, "partial"],
          ["io", true, "repair-required"],
          ["repair-required", false, "partial"],
          ["defect", false, "partial"],
          ["defect", true, "repair-required"],
          ["interrupt", false, "partial"],
          ["outcome-repair-required", false, "partial"],
          ["outcome-repair-required", true, "repair-required"],
        ] as ReadonlyArray<readonly [Step1FailureMode, boolean, "partial" | "repair-required"]>) {
          const hm = yield* makeHarness();
          yield* hm.executor.classifyOnStart();
          const targetId = SkillOperationTargetIdentity.make(
            `skill:v1:r76-${mode}-${String(mutateStep1)}`,
          );
          const revMulti = yield* issueReview(hm.reviews, {
            evidence: { targetIdentity: targetId, version: "v1" },
          });
          let step0Done = false;
          let step1Mutated = false;
          let step1Calls = 0;
          const resMulti = yield* hm.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revMulti.reviewId,
            requestId: SkillOperationRequestId.make(`req-r76-${mode}-${String(mutateStep1)}`),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  targetIdentity: targetId,
                  claims: [defaultClaim(`r76-${mode}-${String(mutateStep1)}`)],
                  observer: {
                    proveTargets: () => Effect.succeed([fakeProof()]),
                    observeSteps: () =>
                      Effect.succeed([
                        step0Done ? "post-0" : "pre-0",
                        step1Mutated ? "post-1" : "pre-1",
                      ]),
                    isSafePartialPrefix: (operation, done) =>
                      done === 1 && operation.steps[0]?.state === "done",
                  },
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Effect.sync(() => {
                          step0Done = true;
                        }).pipe(Effect.as({ kind: "done" as const, receipt: absentReceipt })),
                    },
                    {
                      preimage: "pre-1",
                      postimage: "post-1",
                      undo: null,
                      run: () =>
                        Effect.sync(() => {
                          step1Calls += 1;
                          if (mutateStep1) {
                            step1Mutated = true;
                          }
                        }).pipe(
                          Effect.andThen(() => {
                            if (mode === "defect") return Effect.die(new Error("step boom"));
                            if (mode === "interrupt") return Effect.interrupt;
                            if (mode === "outcome-repair-required") {
                              return Effect.succeed({
                                kind: "repair-required" as const,
                                reason: "step-reported-repair",
                              });
                            }
                            return Effect.fail(
                              new Worker.SkillMutationWorkerError({ reason: mode }),
                            );
                          }),
                        ),
                    },
                  ],
                }),
              ),
          });
          assert.strictEqual(step1Calls, 1);
          assert.strictEqual(resMulti.operation.status, expectedStatus);
          assert.strictEqual(resMulti.operation.steps[0]?.state, "done");
          assert.strictEqual(resMulti.operation.steps[1]?.state, "pending");
          assert.isTrue(hm.dispatches.some((d) => d.op === "listLeftovers"));
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "stop closes admission, settles accepted in-flight step without starting next step, and preserves row/archive on SQL failure",
    () =>
      Effect.gen(function* () {
        // 1. Stop during step 0 of a 2-step action -> admission closes immediately, step 0 finishes + commits partial, step 1 NEVER starts!
        const h1 = yield* makeHarness();
        assert.isFalse(h1.executor.isAdmissionOpen());
        yield* h1.executor.classifyOnStart();
        assert.isTrue(h1.executor.isAdmissionOpen());

        const step0Entered = Deferred.makeUnsafe<void>();
        const releaseStep0 = yield* makeGate();
        let step0Applied = false;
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
                    observeSteps: () =>
                      Effect.succeed([step0Applied ? "post-0" : "pre-0", "pre-1"]),
                    isSafePartialPrefix: (operation, done) =>
                      done === 1 && operation.steps[0]?.state === "done",
                  },
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Deferred.succeed(step0Entered, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseStep0)),
                          Effect.tap(() =>
                            Effect.sync(() => {
                              step0Applied = true;
                            }),
                          ),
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
        assert.isFalse(h1.executor.isAdmissionOpen());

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
            finish: (opId, status, details) =>
              failSettlement
                ? Effect.fail(sqlFailure("sql failed on stop settlement finish"))
                : real.finish(opId, status, details),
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
    "abandons cleanly with review still claimable when the sole caller disconnects before hand-over (prepare, post-prepare lookup)",
    () =>
      Effect.gen(function* () {
        const reviewContext = {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary" as const,
          scopes: FULL_SCOPES,
          operationClass: "filesystem" as const,
        };

        for (const preHandOverCut of ["prepare", "post-prepare-lookup"] as const) {
          const cutEntered = Deferred.makeUnsafe<void>();
          const releaseCut = yield* makeGate();
          const requestId = SkillOperationRequestId.make(`req-pre-handover-${preHandOverCut}`);
          let findCalls = 0;
          let claims = 0;
          let seals = 0;

          const harness = yield* makeHarness({
            wrapReviews: (reviews) => ({
              ...reviews,
              claim: (...args) =>
                Effect.suspend(() => {
                  claims += 1;
                  return reviews.claim(...args);
                }),
            }),
            wrapJournal: (journal) => ({
              ...journal,
              findByRequest: (sessionId, key) => {
                if (preHandOverCut !== "post-prepare-lookup" || key !== requestId) {
                  return journal.findByRequest(sessionId, key);
                }
                findCalls += 1;
                if (findCalls !== 2) {
                  return journal.findByRequest(sessionId, key);
                }
                return journal.findByRequest(sessionId, key).pipe(
                  Effect.tap(() => Deferred.succeed(cutEntered, undefined)),
                  Effect.tap(() => Deferred.await(releaseCut)),
                );
              },
            }),
          });
          yield* harness.executor.classifyOnStart();
          const review = yield* issueReview(harness.reviews);
          const caller = yield* Effect.forkScoped(
            harness.executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: review.reviewId,
              requestId,
              operationClass: "filesystem",
              direction: "forward",
              prepare: () =>
                preHandOverCut === "prepare"
                  ? Deferred.succeed(cutEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCut)),
                    )
                  : Effect.void,
              seal: () =>
                Effect.sync(() => {
                  seals += 1;
                  return makeSimplePlan();
                }),
            }),
          );
          yield* Deferred.await(cutEntered);
          yield* Fiber.interrupt(caller);
          const callerExit = yield* Fiber.await(caller);
          assert.isTrue(Exit.isFailure(callerExit) && Cause.hasInterruptsOnly(callerExit.cause));
          assert.strictEqual(claims, 0);
          assert.strictEqual(seals, 0);
          assert.isUndefined(yield* harness.journal.findByRequest(SESSION_1, requestId));
          assert.strictEqual(
            (yield* harness.reviews.claim(review.reviewId, requestId, reviewContext)).reviewId,
            review.reviewId,
          );
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "joins exact duplicates, answers busy for mismatched same-key reuse while the owner runs its initial receipt lookup, and refuses with request-conflict after apply (R-59)",
    () =>
      Effect.gen(function* () {
        const lookupReached = Deferred.makeUnsafe<void>();
        const releaseLookup = Deferred.makeUnsafe<void>();
        let findCalls = 0;
        const targetRequestId = SkillOperationRequestId.make("req-samekey-hold");
        const reviewContext = {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary" as const,
          scopes: FULL_SCOPES,
          operationClass: "filesystem" as const,
        };

        const harness = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            findByRequest: (sessionId, requestId) => {
              if (requestId !== targetRequestId) {
                return journal.findByRequest(sessionId, requestId);
              }
              findCalls += 1;
              if (findCalls !== 2) {
                return journal.findByRequest(sessionId, requestId);
              }
              return journal.findByRequest(sessionId, requestId).pipe(
                Effect.tap(() => Deferred.succeed(lookupReached, undefined)),
                Effect.tap(() => Deferred.await(releaseLookup)),
              );
            },
          }),
        });
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(releaseLookup, undefined).pipe(Effect.asVoid),
        );
        yield* harness.executor.classifyOnStart();

        let stepCalls = 0;
        const primaryReview = yield* issueReview(harness.reviews);
        const mismatchedReview = yield* issueReview(harness.reviews);
        const unrelatedReview = yield* issueReview(harness.reviews);
        const primaryRequest: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: primaryReview.reviewId,
          requestId: targetRequestId,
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

        const firstCaller = yield* Effect.forkScoped(harness.executor.execute(primaryRequest));
        yield* Deferred.await(lookupReached);

        // Exact duplicate joins while the owner's initial receipt lookup is still running.
        const duplicateCaller = yield* Effect.forkScoped(harness.executor.execute(primaryRequest), {
          startImmediately: true,
        });

        // Different review under the same key sees an occupied slot before any row exists -> `busy`,
        // leaving mismatchedReview unspent (R-59).
        const mismatchDuringLookup = yield* Effect.exit(
          harness.executor.execute({
            ...primaryRequest,
            reviewId: mismatchedReview.reviewId,
          }),
        );
        const mismatchedPeekDuringLookup = yield* harness.reviews.peek(
          mismatchedReview.reviewId,
          reviewContext,
        );

        // A different request key also gets `busy` with unrelatedReview unspent.
        const otherExit = yield* Effect.exit(
          harness.executor.execute({
            ...primaryRequest,
            reviewId: unrelatedReview.reviewId,
            requestId: SkillOperationRequestId.make("req-samekey-other"),
          }),
        );
        const unrelatedPeek = yield* harness.reviews.peek(unrelatedReview.reviewId, reviewContext);

        yield* Deferred.succeed(releaseLookup, undefined);
        const firstResult = yield* Fiber.join(firstCaller);
        const duplicateExit = yield* Fiber.await(duplicateCaller);

        // Once the first owner applies, the journal row refuses mismatched same-key reuse with
        // `request-conflict` while still leaving mismatchedReview unspent.
        const mismatchAfterApply = yield* Effect.exit(
          harness.executor.execute({
            ...primaryRequest,
            reviewId: mismatchedReview.reviewId,
          }),
        );
        const mismatchedPeekAfterApply = yield* harness.reviews.peek(
          mismatchedReview.reviewId,
          reviewContext,
        );

        assert.strictEqual(failReason(mismatchDuringLookup), "busy");
        assert.isNull(mismatchedPeekDuringLookup.claimedByRequestId);
        assert.strictEqual(failReason(otherExit), "busy");
        assert.isNull(unrelatedPeek.claimedByRequestId);
        assert.strictEqual(firstResult.receipt, "reserved");
        assert.strictEqual(firstResult.operation.status, "applied");
        if (Exit.isFailure(duplicateExit)) {
          assert.fail(`expected duplicate to join, got ${duplicateExit.cause}`);
        }
        assert.strictEqual(duplicateExit.value.receipt, "existing");
        assert.strictEqual(duplicateExit.value.operation.opId, firstResult.operation.opId);
        assert.strictEqual(duplicateExit.value.operation.status, "applied");
        assert.strictEqual(stepCalls, 1);
        assert.strictEqual(failReason(mismatchAfterApply), "request-conflict");
        assert.isNull(mismatchedPeekAfterApply.claimedByRequestId);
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
    "settles initiator and joined duplicate with placement-unavailable without claiming or sealing when stop completes during the owner's initial receipt lookup",
    () =>
      Effect.gen(function* () {
        const lookupReached = Deferred.makeUnsafe<void>();
        const releaseLookup = yield* makeGate();
        let findCalls = 0;
        let sealCalls = 0;
        const targetRequestId = SkillOperationRequestId.make("req-stop-during-admit");
        const reviewContext = {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary" as const,
          scopes: FULL_SCOPES,
          operationClass: "filesystem" as const,
        };

        const harness = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            findByRequest: (sessionId, requestId) => {
              if (requestId !== targetRequestId) {
                return journal.findByRequest(sessionId, requestId);
              }
              findCalls += 1;
              if (findCalls !== 2) {
                return journal.findByRequest(sessionId, requestId);
              }
              return journal.findByRequest(sessionId, requestId).pipe(
                Effect.tap(() => Deferred.succeed(lookupReached, undefined)),
                Effect.tap(() => Deferred.await(releaseLookup)),
              );
            },
          }),
        });
        yield* harness.executor.classifyOnStart();

        const review = yield* issueReview(harness.reviews);
        const request: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: review.reviewId,
          requestId: targetRequestId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.sync(() => {
              sealCalls += 1;
              return makeSimplePlan();
            }),
        };

        const initiator = yield* Effect.forkScoped(harness.executor.execute(request));
        yield* Deferred.await(lookupReached);
        const duplicate = yield* Effect.forkScoped(harness.executor.execute(request), {
          startImmediately: true,
        });
        assert.isUndefined(duplicate.pollUnsafe());

        yield* harness.executor.stop();
        yield* Deferred.succeed(releaseLookup, undefined);

        const initiatorReason = failReason(yield* Fiber.await(initiator));
        const duplicateReason = failReason(yield* Fiber.await(duplicate));
        const peekedReview = yield* harness.reviews.peek(review.reviewId, reviewContext);
        assert.deepStrictEqual(
          {
            initiatorReason,
            duplicateReason,
            sealCalls,
            row: (yield* harness.journal.findByRequest(SESSION_1, targetRequestId))?.status ?? null,
            claimedBy: peekedReview.claimedByRequestId,
          },
          {
            initiatorReason: "placement-unavailable",
            duplicateReason: "placement-unavailable",
            sealCalls: 0,
            row: null,
            claimedBy: null,
          },
        );

        const stillClaimable = yield* harness.reviews.claim(
          review.reviewId,
          SkillOperationRequestId.make("req-stop-after-claim"),
          reviewContext,
        );
        assert.strictEqual(stillClaimable.reviewId, review.reviewId);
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
    "an exact duplicate held in prepare joins the live server-owned operation when the first caller disconnects during seal (R-48)",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();
        const review = yield* issueReview(h.reviews);
        const requestId = SkillOperationRequestId.make("req-join-after-disconnect");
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
        const releaseSeal = yield* makeGate();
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
                Effect.andThen(Deferred.await(releaseSeal)),
                Effect.as(makeCountingPlan()),
              ),
          }),
          { startImmediately: true },
        );
        yield* Deferred.await(sealEntered);
        yield* Fiber.interrupt(first);
        const firstExit = yield* Fiber.await(first);
        assert.isTrue(Exit.isFailure(firstExit) && Cause.hasInterruptsOnly(firstExit.cause));

        yield* Deferred.succeed(releasePrepare, undefined);
        yield* Deferred.succeed(releaseSeal, undefined);
        const duplicateResult = yield* Fiber.join(duplicate);

        assert.deepStrictEqual(
          {
            receipt: duplicateResult.receipt,
            status: duplicateResult.operation.status,
            duplicateSeals,
            steps,
            row: (yield* h.journal.findByRequest(SESSION_1, requestId))?.status ?? null,
          },
          { receipt: "existing", status: "applied", duplicateSeals: 0, steps: 1, row: "applied" },
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "completes server-owned execution when the sole caller disconnects at any point after hand-over (receipt lookup, claim, seal, reserve before COMMIT, reserve after COMMIT, between two steps, settlement)",
    () =>
      Effect.gen(function* () {
        const cuts = [
          "receipt-lookup",
          "claim",
          "seal",
          "reserve-before-commit",
          "reserve-after-commit",
          "between-steps",
          "settlement",
        ] as const;

        for (const cutName of cuts) {
          const enteredCut = Deferred.makeUnsafe<void>();
          const exitedGuard = Deferred.makeUnsafe<void>();
          const releaseCut = yield* makeGate();
          const ownerSettled = Deferred.makeUnsafe<void>();
          const requestId = SkillOperationRequestId.make(`req-after-handover-${cutName}`);
          let findCalls = 0;
          let claimCalls = 0;
          let guardCalls = 0;
          let steps = 0;

          const harness = yield* makeHarness({
            wrapReviews: (reviews) => ({
              ...reviews,
              claim: (reviewId, claimRequestId, context) => {
                if (claimRequestId !== requestId) {
                  return reviews.claim(reviewId, claimRequestId, context);
                }
                claimCalls += 1;
                if (claimCalls !== 1) {
                  return reviews.claim(reviewId, claimRequestId, context);
                }
                return Effect.withFiber((fiber) => {
                  fiber.addObserver(() => Deferred.doneUnsafe(ownerSettled, Exit.void));
                  if (cutName !== "claim") {
                    return reviews.claim(reviewId, claimRequestId, context);
                  }
                  return Deferred.succeed(enteredCut, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseCut)),
                    Effect.andThen(reviews.claim(reviewId, claimRequestId, context)),
                  );
                });
              },
            }),
            wrapJournal: (journal) => ({
              ...journal,
              findByRequest: (sessionId, key) => {
                if (cutName !== "receipt-lookup" || key !== requestId) {
                  return journal.findByRequest(sessionId, key);
                }
                findCalls += 1;
                if (findCalls !== 2) {
                  return journal.findByRequest(sessionId, key);
                }
                return Effect.withFiber((fiber) => {
                  fiber.addObserver(() => Deferred.doneUnsafe(ownerSettled, Exit.void));
                  return Deferred.succeed(enteredCut, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseCut)),
                    Effect.andThen(journal.findByRequest(sessionId, key)),
                  );
                });
              },
              reserve: (input, admission) => {
                const reserved = journal.reserve(input, admission);
                if (cutName !== "reserve-after-commit" || input.requestId !== requestId) {
                  return reserved;
                }
                return reserved.pipe(
                  Effect.tap(() => Deferred.succeed(enteredCut, undefined)),
                  Effect.tap(() => Deferred.await(releaseCut)),
                );
              },
              finish: (operationId, status, details) => {
                if (cutName !== "settlement") {
                  return journal.finish(operationId, status, details);
                }
                return Deferred.succeed(enteredCut, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCut)),
                  Effect.andThen(journal.finish(operationId, status, details)),
                );
              },
            }),
          });
          yield* harness.executor.classifyOnStart();
          const review = yield* issueReview(harness.reviews);

          const makeCutPlan = (): Executor.SkillOperationSealedPlan => {
            const planSteps: Array<Executor.SkillOperationStep> =
              cutName === "between-steps"
                ? [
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
                    {
                      preimage: "pre-1",
                      postimage: "post-1",
                      undo: null,
                      run: () =>
                        Deferred.succeed(enteredCut, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseCut)),
                          Effect.andThen(
                            Effect.sync(() => {
                              steps += 1;
                              return { kind: "done" as const, receipt: absentReceipt };
                            }),
                          ),
                        ),
                    },
                  ]
                : [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo:
                        cutName === "reserve-before-commit"
                          ? new TextEncoder().encode("r48-archive")
                          : null,
                      run: () =>
                        Effect.sync(() => {
                          steps += 1;
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                  ];

            return makeSimplePlan({
              steps: planSteps,
              ...(cutName === "reserve-before-commit"
                ? {
                    checkLive: Effect.suspend(() => {
                      guardCalls += 1;
                      if (guardCalls !== 2) {
                        return Effect.succeed(true);
                      }
                      return Deferred.succeed(enteredCut, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseCut)),
                        Effect.as(true),
                        Effect.ensuring(Deferred.succeed(exitedGuard, undefined)),
                      );
                    }),
                  }
                : {}),
            });
          };

          const request: Executor.SkillOperationExecuteRequest = {
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: review.reviewId,
            requestId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              cutName === "seal"
                ? Deferred.succeed(enteredCut, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseCut)),
                    Effect.andThen(Effect.sync(makeCutPlan)),
                  )
                : Effect.sync(makeCutPlan),
          };

          const caller = yield* Effect.forkScoped(harness.executor.execute(request), {
            startImmediately: true,
          });
          yield* Deferred.await(enteredCut);
          if (cutName === "between-steps") {
            const middleRow = yield* harness.journal.findByRequest(SESSION_1, requestId);
            assert.strictEqual(middleRow?.steps[0]?.state, "done");
            assert.strictEqual(middleRow?.steps[1]?.state, "pending");
          }

          yield* Fiber.interrupt(caller);
          const callerExit = yield* Fiber.await(caller);
          assert.isTrue(
            Exit.isFailure(callerExit) && Cause.hasInterruptsOnly(callerExit.cause),
            `expected caller interrupted at cut=${cutName}`,
          );

          yield* Deferred.succeed(releaseCut, undefined);
          if (cutName === "reserve-before-commit") {
            yield* Deferred.await(exitedGuard);
          }
          yield* Deferred.await(ownerSettled);

          const stored = yield* harness.journal.findByRequest(SESSION_1, requestId);
          const retry = yield* harness.executor.execute(request);
          const expectedSteps = cutName === "between-steps" ? 2 : 1;
          assert.deepStrictEqual(
            {
              cutName,
              steps,
              storedStatus: stored?.status ?? null,
              retryReceipt: retry.receipt,
              retryStatus: retry.operation.status,
            },
            {
              cutName,
              steps: expectedSteps,
              storedStatus: "applied",
              retryReceipt: "existing",
              retryStatus: "applied",
            },
          );
          if (cutName === "reserve-before-commit") {
            assert.isDefined(stored);
            const storedUndo = yield* harness.journal.readUndo(stored.opId, "filesystem", "undo");
            assert.strictEqual(new TextDecoder().decode(storedUndo.preimages[0]!), "r48-archive");
          }
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "completes the server-owned operation when the caller pauses right after synchronous hand-over (live caller and disconnected caller)",
    () =>
      Effect.gen(function* () {
        for (const callerMode of ["live-caller", "disconnected-caller"] as const) {
          const handOverScheduler = makeProbeScheduler();
          const ownerFiberCaptured = Deferred.makeUnsafe<Fiber.Fiber<unknown, unknown>>();
          const releaseSeal = yield* makeGate();
          const requestId = SkillOperationRequestId.make(`req-handover-pause-${callerMode}`);
          let callerFiberId: number | undefined;
          let seals = 0;
          let steps = 0;

          const harness = yield* makeHarness();
          yield* harness.executor.classifyOnStart();
          const review = yield* issueReview(harness.reviews);
          const request: Executor.SkillOperationExecuteRequest = {
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: review.reviewId,
            requestId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.withFiber((ownerFiber) => {
                seals += 1;
                handOverScheduler.armNextYield(callerFiberId);
                const plan = makeSimplePlan({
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
                const captured = Deferred.succeed(ownerFiberCaptured, ownerFiber);
                return callerMode === "disconnected-caller"
                  ? captured.pipe(Effect.andThen(Deferred.await(releaseSeal)), Effect.as(plan))
                  : captured.pipe(Effect.as(plan));
              }),
          };

          const caller = yield* Effect.forkScoped(
            Effect.withFiber((callerFiber) => {
              callerFiberId = callerFiber.id;
              return harness.executor.execute(request);
            }).pipe(Effect.provideService(Scheduler.Scheduler, handOverScheduler.scheduler)),
            { startImmediately: true },
          );
          yield* Effect.addFinalizer(() => handOverScheduler.release);
          yield* Deferred.await(handOverScheduler.paused);
          const ownerFiber = yield* Deferred.await(ownerFiberCaptured);

          if (callerMode === "live-caller") {
            const ownerExit = yield* Fiber.await(ownerFiber);
            yield* handOverScheduler.release;
            const callerExit = yield* Fiber.await(caller);
            const storedRow = yield* harness.journal.findByRequest(SESSION_1, requestId);
            assert.deepStrictEqual(
              {
                owner: ownerExit._tag,
                caller: callerExit._tag,
                seals,
                steps,
                status: storedRow?.status ?? null,
              },
              { owner: "Success", caller: "Success", seals: 1, steps: 1, status: "applied" },
            );
          } else {
            yield* Effect.sync(() => caller.interruptUnsafe());
            yield* Deferred.succeed(releaseSeal, undefined);
            yield* Fiber.await(ownerFiber);
            yield* handOverScheduler.release;

            const callerExit = yield* Fiber.await(caller);
            const storedRow = yield* harness.journal.findByRequest(SESSION_1, requestId);
            const retryResult = yield* harness.executor.execute(request);
            assert.deepStrictEqual(
              {
                callerInterrupted:
                  Exit.isFailure(callerExit) && Cause.hasInterruptsOnly(callerExit.cause),
                seals,
                steps,
                row: storedRow?.status ?? null,
                retryReceipt: retryResult.receipt,
                retryStatus: retryResult.operation.status,
              },
              {
                callerInterrupted: true,
                seals: 1,
                steps: 1,
                row: "applied",
                retryReceipt: "existing",
                retryStatus: "applied",
              },
            );
          }
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "stops a server-owned operation when the caller is paused right after synchronous hand-over or the owner yields before its first instruction",
    () =>
      Effect.gen(function* () {
        const stopWhileCallerPausedAfterHandOver = Effect.gen(function* () {
          const pausedCallerScheduler = makeProbeScheduler();
          const enteredSeal = Deferred.makeUnsafe<void>();
          const releaseSeal = yield* makeGate();
          const requestId = SkillOperationRequestId.make("req-stop-owner-fork");
          let pausedCallerFiberId: number | undefined;
          let sealClosed = false;

          const pausedCallerHarness = yield* makeHarness();
          yield* pausedCallerHarness.executor.classifyOnStart();
          const review = yield* issueReview(pausedCallerHarness.reviews);

          const caller = yield* Effect.forkScoped(
            Effect.withFiber((callerFiber) => {
              pausedCallerFiberId = callerFiber.id;
              return pausedCallerHarness.executor.execute({
                session: ordinarySession(),
                environmentId: ENV_ID,
                reviewId: review.reviewId,
                requestId,
                operationClass: "filesystem",
                direction: "forward",
                seal: () => {
                  pausedCallerScheduler.armNextYield(pausedCallerFiberId);
                  return Deferred.succeed(enteredSeal, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseSeal)),
                    Effect.as(makeSimplePlan()),
                    Effect.ensuring(
                      Effect.sync(() => {
                        sealClosed = true;
                      }),
                    ),
                  );
                },
              });
            }).pipe(Effect.provideService(Scheduler.Scheduler, pausedCallerScheduler.scheduler)),
            { startImmediately: true },
          );
          yield* Effect.addFinalizer(() => pausedCallerScheduler.release);
          yield* Deferred.await(pausedCallerScheduler.paused);
          yield* Deferred.await(enteredSeal);
          yield* pausedCallerHarness.executor.stop();
          const closedAtStop = sealClosed;
          yield* Deferred.succeed(releaseSeal, undefined);
          yield* pausedCallerScheduler.release;

          assert.strictEqual(failReason(yield* Fiber.await(caller)), "placement-unavailable");
          assert.isUndefined(
            yield* pausedCallerHarness.journal.findByRequest(SESSION_1, requestId),
          );
          assert.isTrue(closedAtStop);
        });

        const stopWhileOwnerYieldedBeforeFirstInstruction = Effect.gen(function* () {
          const baseScheduler = new Scheduler.MixedScheduler();
          let hostileCallerFiberId: number | undefined;
          let ownerFiberId: number | undefined;
          let didHoldOwner = false;
          const ownerHeld = Deferred.makeUnsafe<void>();
          let heldOwnerTask: (() => void) | undefined;
          const hostileScheduler: Scheduler.Scheduler = {
            executionMode: baseScheduler.executionMode,
            shouldYield(fiber) {
              if (
                hostileCallerFiberId !== undefined &&
                fiber.id !== hostileCallerFiberId &&
                ownerFiberId === undefined
              ) {
                ownerFiberId = fiber.id;
                return true;
              }
              return baseScheduler.shouldYield(fiber);
            },
            makeDispatcher() {
              const delegate = baseScheduler.makeDispatcher();
              return {
                flush: () => delegate.flush(),
                scheduleTask(task, priority) {
                  if (ownerFiberId !== undefined && !didHoldOwner) {
                    didHoldOwner = true;
                    heldOwnerTask = () => delegate.scheduleTask(task, priority);
                    Deferred.doneUnsafe(ownerHeld, Exit.void);
                    return;
                  }
                  delegate.scheduleTask(task, priority);
                },
              };
            },
          };
          const releaseOwnerTask = Effect.sync(() => {
            const task = heldOwnerTask;
            heldOwnerTask = undefined;
            task?.();
          });
          yield* Effect.addFinalizer(() => releaseOwnerTask);

          const hostileOwnerHarness = yield* makeHarness();
          yield* hostileOwnerHarness.executor.classifyOnStart();
          const hostileReview = yield* issueReview(hostileOwnerHarness.reviews);
          const hostileRequestId = SkillOperationRequestId.make("req-stop-owner-yield-zero");
          let hostileSeals = 0;
          const hostileRequest: Executor.SkillOperationExecuteRequest = {
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: hostileReview.reviewId,
            requestId: hostileRequestId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.sync(() => {
                hostileSeals += 1;
                return makeSimplePlan();
              }),
          };

          const hostileCaller = yield* Effect.forkScoped(
            Effect.withFiber((callerFiber) => {
              hostileCallerFiberId = callerFiber.id;
              return hostileOwnerHarness.executor.execute(hostileRequest);
            }).pipe(Effect.provideService(Scheduler.Scheduler, hostileScheduler)),
            { startImmediately: true },
          );
          yield* Deferred.await(ownerHeld);
          const hostileDuplicate = yield* Effect.forkScoped(
            hostileOwnerHarness.executor.execute(hostileRequest),
            { startImmediately: true },
          );
          assert.isUndefined(hostileDuplicate.pollUnsafe());

          const stopFiber = yield* Effect.forkScoped(hostileOwnerHarness.executor.stop(), {
            startImmediately: true,
          });
          yield* releaseOwnerTask;
          yield* Fiber.join(stopFiber);

          const hostileCallerReason = failReason(yield* Fiber.await(hostileCaller));
          const hostileDuplicateReason = failReason(yield* Fiber.await(hostileDuplicate));
          const hostilePeek = yield* hostileOwnerHarness.reviews.peek(hostileReview.reviewId, {
            environmentId: ENV_ID,
            sessionId: SESSION_1,
            authority: "ordinary",
            scopes: FULL_SCOPES,
            operationClass: "filesystem",
          });
          assert.deepStrictEqual(
            {
              hostileCallerReason,
              hostileDuplicateReason,
              hostileSeals,
              row:
                (yield* hostileOwnerHarness.journal.findByRequest(SESSION_1, hostileRequestId))
                  ?.status ?? null,
              claimed: hostilePeek.claimedByRequestId,
            },
            {
              hostileCallerReason: "placement-unavailable",
              hostileDuplicateReason: "placement-unavailable",
              hostileSeals: 0,
              row: null,
              claimed: null,
            },
          );
        });

        yield* stopWhileCallerPausedAfterHandOver;
        yield* stopWhileOwnerYieldedBeforeFirstInstruction;
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "replays the recovered receipt to a joined duplicate when stop interrupts reserve delivery (R-49)",
    () =>
      Effect.gen(function* () {
        const committed = Deferred.makeUnsafe<void>();
        const delivery = yield* makeGate();
        const enteredRecovery = Deferred.makeUnsafe<void>();
        const releaseRecovery = yield* makeGate();
        let steps = 0;
        const requestId = SkillOperationRequestId.make("req-r49-joined-stop-commit");

        const harness = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            reserve: (input, admission) =>
              journal.reserve(input, admission).pipe(
                Effect.tap(() => Deferred.succeed(committed, undefined)),
                Effect.tap(() => Deferred.await(delivery)),
              ),
          }),
        });
        yield* harness.executor.classifyOnStart();
        const review = yield* issueReview(harness.reviews);
        const request: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: review.reviewId,
          requestId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () =>
                    Deferred.succeed(enteredRecovery, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseRecovery)),
                      Effect.as([fakeProof()]),
                    ),
                  observeSteps: () => Effect.succeed(["pre-0"]),
                },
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
              }),
            ),
        };

        const initiator = yield* Effect.forkScoped(harness.executor.execute(request));
        yield* Deferred.await(committed);
        const duplicate = yield* Effect.forkScoped(harness.executor.execute(request), {
          startImmediately: true,
        });
        assert.isUndefined(duplicate.pollUnsafe());

        const stopFiber = yield* Effect.forkScoped(harness.executor.stop(), {
          startImmediately: true,
        });
        yield* Deferred.await(enteredRecovery);
        const pending = yield* harness.journal.findByRequest(SESSION_1, requestId);
        assert.strictEqual(pending?.status, "pending");
        yield* Deferred.succeed(releaseRecovery, undefined);
        yield* Fiber.join(stopFiber);

        const initiatorExit = yield* Fiber.await(initiator);
        const duplicateExit = yield* Fiber.await(duplicate);
        const stored = yield* harness.journal.findByRequest(SESSION_1, requestId);
        const duplicateOutcome = Exit.isSuccess(duplicateExit)
          ? {
              receipt: duplicateExit.value.receipt,
              status: duplicateExit.value.operation.status,
              sameOperation: duplicateExit.value.operation.opId === pending?.opId,
            }
          : Cause.hasInterruptsOnly(duplicateExit.cause)
            ? "interrupted"
            : failReason(duplicateExit);

        assert.deepStrictEqual(
          {
            duplicate: duplicateOutcome,
            status: stored?.status,
            steps,
            initiatorReason: failReason(initiatorExit),
          },
          {
            duplicate: { receipt: "existing", status: "conflict", sameOperation: true },
            status: "conflict",
            steps: 0,
            initiatorReason: "placement-unavailable",
          },
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect("cannot start classification after executor stop has closed admission (R-50)", () =>
    Effect.gen(function* () {
      const cut = makeProbeScheduler();
      let classifications = 0;
      const tracer = Tracer.make({
        span(options) {
          if (options.name === "SkillOperationStartup.stop") {
            cut.armNextYield(cut.lastRunningFiberId());
          }
          return Tracer.nativeTracer.span(options);
        },
      });
      const harness = yield* makeHarness({
        wrapJournal: (journal) => ({
          ...journal,
          classifyOnStart: (observe) => {
            classifications += 1;
            return journal.classifyOnStart(observe);
          },
        }),
      });
      const stopFiber = yield* Effect.forkScoped(
        harness.executor
          .stop()
          .pipe(
            Effect.provideService(Scheduler.Scheduler, cut.scheduler),
            Effect.provideService(Tracer.Tracer, tracer),
          ),
        { startImmediately: true },
      );
      yield* Effect.addFinalizer(() => cut.release);
      const handoff = yield* Effect.raceFirst(
        Deferred.await(cut.paused).pipe(Effect.as("paused after executor admission closed")),
        Fiber.await(stopFiber).pipe(Effect.as("stop completed without a startup handoff")),
      );
      const report = yield* harness.executor.classifyOnStart();
      yield* cut.release;
      yield* Fiber.join(stopFiber);

      assert.deepStrictEqual(
        { readiness: report.readiness, classifications },
        { readiness: "unavailable", classifications: 0 },
        handoff,
      );
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "resolves a pending receipt by joining a live exact owner or re-reading once after the owner drains (R-59)",
    () =>
      Effect.gen(function* () {
        for (const mode of ["owner-live", "owner-drained"] as const) {
          const lookupEntered = Deferred.makeUnsafe<void>();
          const allowRead = yield* makeGate();
          const receiptRead = Deferred.makeUnsafe<string | undefined>();
          const allowDelivery = yield* makeGate();
          const stepEntered = Deferred.makeUnsafe<void>();
          const releaseStep = yield* makeGate();
          const requestId = SkillOperationRequestId.make(`req-r59-pending-${mode}`);
          let reads = 0;

          const harness = yield* makeHarness({
            wrapJournal: (journal) => ({
              ...journal,
              findByRequest: (sessionId, key) => {
                const read = journal.findByRequest(sessionId, key);
                if (key !== requestId) {
                  return read;
                }
                reads += 1;
                if (reads !== 1) {
                  return read;
                }
                return Deferred.succeed(lookupEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(allowRead)),
                  Effect.andThen(read),
                  Effect.tap((row) => Deferred.succeed(receiptRead, row?.status)),
                  Effect.tap(() => Deferred.await(allowDelivery)),
                );
              },
            }),
          });
          yield* harness.executor.classifyOnStart();
          const review = yield* issueReview(harness.reviews);
          const request: Executor.SkillOperationExecuteRequest = {
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: review.reviewId,
            requestId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  steps: [
                    {
                      preimage: "pre",
                      postimage: "post",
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
          };

          const duplicate = yield* Effect.forkScoped(harness.executor.execute(request));
          yield* Deferred.await(lookupEntered);
          const owner = yield* Effect.forkScoped(harness.executor.execute(request));
          yield* Deferred.await(stepEntered);
          yield* Deferred.succeed(allowRead, undefined);
          assert.strictEqual(yield* Deferred.await(receiptRead), "pending");

          let applied: Executor.SkillOperationExecuteResult;
          if (mode === "owner-live") {
            yield* Deferred.succeed(allowDelivery, undefined);
            yield* Deferred.succeed(releaseStep, undefined);
            applied = yield* Fiber.join(owner);
          } else {
            yield* Deferred.succeed(releaseStep, undefined);
            applied = yield* Fiber.join(owner);
            yield* Deferred.succeed(allowDelivery, undefined);
          }
          const replay = yield* Fiber.join(duplicate);

          assert.deepStrictEqual(
            {
              mode,
              ownerStatus: applied.operation.status,
              receipt: replay.receipt,
              duplicateStatus: replay.operation.status,
              sameOperation: replay.operation.opId === applied.operation.opId,
            },
            {
              mode,
              ownerStatus: "applied",
              receipt: "existing",
              duplicateStatus: "applied",
              sameOperation: true,
            },
          );
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "replays a matching durable row when a stale mismatched request becomes the provisional owner (R-59)",
    () =>
      Effect.gen(function* () {
        const mismatchedPeeked = Deferred.makeUnsafe<void>();
        const allowMismatchedAdmission = yield* makeGate();
        const exactRead = Deferred.makeUnsafe<Executor.SkillJournalOperation>();
        const deliverExact = yield* makeGate();
        const mismatchedOwnerReading = Deferred.makeUnsafe<void>();
        const allowMismatchedRead = yield* makeGate();
        const requestId = SkillOperationRequestId.make("req-r59-applied-masked-by-mismatch");
        const reviewContext = {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary" as const,
          scopes: FULL_SCOPES,
          operationClass: "filesystem" as const,
        };
        let holdMismatchedPeek = false;
        let nextRead: "none" | "exact" | "mismatch" = "none";

        const harness = yield* makeHarness({
          wrapReviews: (reviews) => ({
            ...reviews,
            peek: (reviewId, context) => {
              const peek = reviews.peek(reviewId, context);
              if (!holdMismatchedPeek) {
                return peek;
              }
              holdMismatchedPeek = false;
              return peek.pipe(
                Effect.tap(() => Deferred.succeed(mismatchedPeeked, undefined)),
                Effect.tap(() => Deferred.await(allowMismatchedAdmission)),
              );
            },
          }),
          wrapJournal: (journal) => ({
            ...journal,
            findByRequest: (sessionId, key) => {
              const read = journal.findByRequest(sessionId, key);
              if (key !== requestId || nextRead === "none") {
                return read;
              }
              const gatedRead = nextRead;
              nextRead = "none";
              if (gatedRead === "mismatch") {
                return Deferred.succeed(mismatchedOwnerReading, undefined).pipe(
                  Effect.andThen(Deferred.await(allowMismatchedRead)),
                  Effect.andThen(read),
                );
              }
              return read.pipe(
                Effect.tap((row) => {
                  assert.isDefined(row);
                  return Deferred.succeed(exactRead, row).pipe(
                    Effect.andThen(Deferred.await(deliverExact)),
                  );
                }),
              );
            },
          }),
        });
        yield* harness.executor.classifyOnStart();
        const exactReview = yield* issueReview(harness.reviews);
        const refreshedReview = yield* issueReview(harness.reviews);
        const exactRequest: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: exactReview.reviewId,
          requestId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(makeSimplePlan()),
        };
        const mismatchedRequest: Executor.SkillOperationExecuteRequest = {
          ...exactRequest,
          reviewId: refreshedReview.reviewId,
        };
        const describeOutcome = (
          exit: Exit.Exit<
            Executor.SkillOperationExecuteResult,
            Executor.SkillOperationExecutorError
          >,
        ) =>
          Exit.isSuccess(exit)
            ? `${exit.value.receipt}:${exit.value.operation.status}`
            : failReason(exit);

        holdMismatchedPeek = true;
        const staleCaller = yield* Effect.forkScoped(harness.executor.execute(mismatchedRequest));
        yield* Deferred.await(mismatchedPeeked);
        const applied = yield* harness.executor.execute(exactRequest);
        assert.strictEqual(applied.operation.status, "applied");

        nextRead = "exact";
        const retryDuringRead = yield* Effect.forkScoped(harness.executor.execute(exactRequest));
        const row = yield* Deferred.await(exactRead);
        assert.strictEqual(row.opId, applied.operation.opId);
        assert.strictEqual(row.status, "applied");

        nextRead = "mismatch";
        yield* Deferred.succeed(allowMismatchedAdmission, undefined);
        yield* Deferred.await(mismatchedOwnerReading);
        yield* Deferred.succeed(deliverExact, undefined);
        const duringReadExit = yield* Fiber.await(retryDuringRead);
        const beforeReadExit = yield* Effect.exit(harness.executor.execute(exactRequest));
        yield* Deferred.succeed(allowMismatchedRead, undefined);

        const staleExit = yield* Fiber.await(staleCaller);
        const refreshedPeek = yield* harness.reviews.peek(refreshedReview.reviewId, reviewContext);
        const finalRetryExit = yield* Effect.exit(harness.executor.execute(exactRequest));

        assert.deepStrictEqual(
          {
            duringRead: describeOutcome(duringReadExit),
            beforeRead: describeOutcome(beforeReadExit),
            staleOutcome: describeOutcome(staleExit),
            refreshedClaimedBy: refreshedPeek.claimedByRequestId,
            finalRetry: describeOutcome(finalRetryExit),
          },
          {
            duringRead: "existing:applied",
            beforeRead: "existing:applied",
            staleOutcome: "request-conflict",
            refreshedClaimedBy: null,
            finalRetry: "existing:applied",
          },
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "answers busy on a miss under contention without spending the review, and exact retry answers existing:applied (R-60)",
    () =>
      Effect.gen(function* () {
        const reviewContext = {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary" as const,
          scopes: FULL_SCOPES,
          operationClass: "filesystem" as const,
        };
        const describeOutcome = (
          exit: Exit.Exit<
            Executor.SkillOperationExecuteResult,
            Executor.SkillOperationExecutorError
          >,
        ) =>
          Exit.isSuccess(exit)
            ? `${exit.value.receipt}:${exit.value.operation.status}`
            : failReason(exit);

        for (const contentionCut of ["early-busy", "late-busy"] as const) {
          const cutScheduler = makeProbeScheduler();
          let callerFiberId: number | undefined;
          let watchForMiss = false;
          const tracer = Tracer.make({
            span: Tracer.nativeTracer.span,
            context(primitive, fiber) {
              const next = primitive["~effect/Effect/evaluate"](fiber);
              if (
                watchForMiss &&
                fiber.id === callerFiberId &&
                typeof next === "object" &&
                next !== null &&
                "_tag" in next &&
                next._tag === "Success" &&
                "value" in next &&
                next.value === null
              ) {
                watchForMiss = false;
                cutScheduler.armNextYield(fiber.id);
              }
              return next;
            },
          });

          const requestId = SkillOperationRequestId.make(`req-r60-${contentionCut}`);
          const startedPrepare = Deferred.makeUnsafe<void>();
          const releasePrepare = yield* makeGate();
          const unrelatedAtSeal = Deferred.makeUnsafe<void>();
          const releaseUnrelated = yield* makeGate();
          const nextUnrelatedAtSeal = Deferred.makeUnsafe<void>();
          const releaseNextUnrelated = yield* makeGate();
          let reads = 0;
          let claimCallsForExact = 0;

          const harness = yield* makeHarness({
            wrapJournal: (journal) => ({
              ...journal,
              findByRequest: (sessionId, key) => {
                const read = journal.findByRequest(sessionId, key);
                if (key !== requestId) {
                  return read;
                }
                reads += 1;
                if (reads !== (contentionCut === "early-busy" ? 2 : 3)) {
                  return read;
                }
                return read.pipe(
                  Effect.tap((row) =>
                    Effect.sync(() => {
                      assert.isUndefined(row);
                      watchForMiss = true;
                    }),
                  ),
                );
              },
            }),
            wrapReviews: (reviews) => ({
              ...reviews,
              claim: (reviewId, key, context) =>
                Effect.suspend(() => {
                  if (key === requestId) {
                    claimCallsForExact += 1;
                  }
                  return reviews.claim(reviewId, key, context);
                }),
            }),
          });
          yield* harness.executor.classifyOnStart();
          const exactReview = yield* issueReview(harness.reviews);
          const unrelatedReview = yield* issueReview(harness.reviews);
          const nextUnrelatedReview = yield* issueReview(harness.reviews);
          const exactRequest: Executor.SkillOperationExecuteRequest = {
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: exactReview.reviewId,
            requestId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.succeed(makeSimplePlan()),
          };
          const startUnrelated = Effect.forkScoped(
            harness.executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: unrelatedReview.reviewId,
              requestId: SkillOperationRequestId.make(`req-r60-unrelated-${contentionCut}`),
              operationClass: "filesystem",
              direction: "forward",
              seal: () =>
                Deferred.succeed(unrelatedAtSeal, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseUnrelated)),
                  Effect.as(makeSimplePlan()),
                ),
            }),
            { startImmediately: true },
          );

          if (contentionCut === "early-busy") {
            yield* startUnrelated;
            yield* Deferred.await(unrelatedAtSeal);
          }

          const caller = yield* Effect.forkScoped(
            Effect.withFiber((fiber) => {
              callerFiberId = fiber.id;
              return harness.executor.execute(
                contentionCut === "early-busy"
                  ? exactRequest
                  : {
                      ...exactRequest,
                      prepare: () =>
                        Deferred.succeed(startedPrepare, undefined).pipe(
                          Effect.andThen(Deferred.await(releasePrepare)),
                        ),
                    },
              );
            }).pipe(
              Effect.provideService(Tracer.Tracer, tracer),
              Effect.provideService(Scheduler.Scheduler, cutScheduler.scheduler),
            ),
            { startImmediately: true },
          );
          yield* Effect.addFinalizer(() => cutScheduler.release);

          if (contentionCut === "late-busy") {
            yield* Deferred.await(startedPrepare);
            yield* startUnrelated;
            yield* Deferred.await(unrelatedAtSeal);
            yield* Deferred.succeed(releasePrepare, undefined);
          }

          const paused = yield* Effect.raceFirst(
            Deferred.await(cutScheduler.paused).pipe(Effect.as(true)),
            Fiber.await(caller).pipe(Effect.as(false)),
          );
          assert.isTrue(paused, `caller exited before miss cut for ${contentionCut}`);
          yield* Deferred.succeed(releaseUnrelated, undefined);

          const unrelatedReplay = yield* harness.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: unrelatedReview.reviewId,
            requestId: SkillOperationRequestId.make(`req-r60-unrelated-${contentionCut}`),
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.succeed(makeSimplePlan()),
          });
          assert.strictEqual(unrelatedReplay.operation.status, "applied");

          const applied = yield* harness.executor.execute(exactRequest);
          assert.strictEqual(applied.receipt, "reserved");
          assert.strictEqual(applied.operation.status, "applied");
          const claimsBeforeResume = claimCallsForExact;

          if (contentionCut === "early-busy") {
            yield* Effect.forkScoped(
              harness.executor.execute({
                session: ordinarySession(),
                environmentId: ENV_ID,
                reviewId: nextUnrelatedReview.reviewId,
                requestId: SkillOperationRequestId.make("req-r60-next-unrelated"),
                operationClass: "filesystem",
                direction: "forward",
                seal: () =>
                  Deferred.succeed(nextUnrelatedAtSeal, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseNextUnrelated)),
                    Effect.as(makeSimplePlan()),
                  ),
              }),
              { startImmediately: true },
            );
            yield* Deferred.await(nextUnrelatedAtSeal);
          }

          yield* cutScheduler.release;
          const busyExit = yield* Fiber.await(caller);
          yield* Deferred.succeed(releaseNextUnrelated, undefined);
          const retryExit = yield* Effect.exit(harness.executor.execute(exactRequest));

          assert.deepStrictEqual(
            {
              contentionCut,
              busyOutcome: describeOutcome(busyExit),
              extraClaimsFromBusyCaller: claimCallsForExact - claimsBeforeResume,
              retryOutcome: describeOutcome(retryExit),
            },
            {
              contentionCut,
              busyOutcome: "busy",
              extraClaimsFromBusyCaller: 0,
              retryOutcome: "existing:applied",
            },
          );
        }

        // Different-key contender appearing during a caller's miss answers `busy` with the
        // waiting caller's review unspent; retrying after the contender finishes applies cleanly.
        const missRead = Deferred.makeUnsafe<void>();
        const deliverMiss = yield* makeGate();
        const contenderAtSeal = Deferred.makeUnsafe<void>();
        const releaseContender = yield* makeGate();
        const waitingRequestId = SkillOperationRequestId.make("req-r60-different-across-read");
        let waitingReads = 0;

        const harnessContended = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            findByRequest: (sessionId, key) => {
              const read = journal.findByRequest(sessionId, key);
              if (key !== waitingRequestId) {
                return read;
              }
              waitingReads += 1;
              if (waitingReads !== 1) {
                return read;
              }
              return read.pipe(
                Effect.tap((row) =>
                  Effect.sync(() => {
                    assert.isUndefined(row);
                  }),
                ),
                Effect.tap(() => Deferred.succeed(missRead, undefined)),
                Effect.tap(() => Deferred.await(deliverMiss)),
              );
            },
          }),
        });
        yield* harnessContended.executor.classifyOnStart();
        const waitingReview = yield* issueReview(harnessContended.reviews);
        const contenderReview = yield* issueReview(harnessContended.reviews);
        const waitingRequest: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: waitingReview.reviewId,
          requestId: waitingRequestId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(makeSimplePlan()),
        };

        const waitingCaller = yield* Effect.forkScoped(
          harnessContended.executor.execute(waitingRequest),
        );
        yield* Deferred.await(missRead);
        const contenderCaller = yield* Effect.forkScoped(
          harnessContended.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: contenderReview.reviewId,
            requestId: SkillOperationRequestId.make("req-r60-contender"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Deferred.succeed(contenderAtSeal, undefined).pipe(
                Effect.andThen(Deferred.await(releaseContender)),
                Effect.as(makeSimplePlan()),
              ),
          }),
        );
        yield* Deferred.await(contenderAtSeal);
        yield* Deferred.succeed(deliverMiss, undefined);

        const waitingBusyExit = yield* Fiber.await(waitingCaller);
        const waitingPeek = yield* harnessContended.reviews.peek(
          waitingReview.reviewId,
          reviewContext,
        );
        assert.strictEqual(describeOutcome(waitingBusyExit), "busy");
        assert.isNull(waitingPeek.claimedByRequestId);
        assert.isUndefined(
          yield* harnessContended.journal.findByRequest(SESSION_1, waitingRequestId),
        );

        yield* Deferred.succeed(releaseContender, undefined);
        assert.strictEqual(
          describeOutcome(yield* Fiber.await(contenderCaller)),
          "reserved:applied",
        );
        const retryApplied = yield* harnessContended.executor.execute(waitingRequest);
        assert.strictEqual(retryApplied.receipt, "reserved");
        assert.strictEqual(retryApplied.operation.status, "applied");
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "gives a joined duplicate the owner's typed failure before reservation while a fresh retry gets review-used (R-52)",
    () =>
      Effect.gen(function* () {
        const cut = makeProbeScheduler();
        const lookupRead = Deferred.makeUnsafe<void>();
        const releaseLookup = yield* makeGate();
        const requestId = SkillOperationRequestId.make("req-r52-joined-failure");
        let reads = 0;

        const harness = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            findByRequest: (sessionId, key) => {
              const read = journal.findByRequest(sessionId, key);
              if (key !== requestId) {
                return read;
              }
              reads += 1;
              if (reads !== 2) {
                return read;
              }
              return read.pipe(
                Effect.tap(() => Deferred.succeed(lookupRead, undefined)),
                Effect.tap(() => Deferred.await(releaseLookup)),
              );
            },
          }),
        });
        yield* harness.executor.classifyOnStart();
        const review = yield* issueReview(harness.reviews);
        const request: Executor.SkillOperationExecuteRequest = {
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: review.reviewId,
          requestId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(makeSimplePlan()),
        };

        const original = yield* Effect.forkScoped(
          harness.executor.execute({
            ...request,
            seal: () =>
              Effect.fail(new Executor.SkillOperationExecutorError({ reason: "storage-error" })),
          }),
        );
        yield* Deferred.await(lookupRead);
        const duplicate = yield* Effect.forkScoped(
          harness.executor
            .execute(request)
            .pipe(Effect.provideService(Scheduler.Scheduler, cut.scheduler)),
          { startImmediately: true },
        );
        yield* Effect.addFinalizer(() => cut.release);
        assert.isUndefined(duplicate.pollUnsafe());

        cut.armNextYield(duplicate.id);
        yield* Deferred.succeed(releaseLookup, undefined);
        const paused = yield* Effect.raceFirst(
          Deferred.await(cut.paused).pipe(Effect.as(true)),
          Fiber.await(duplicate).pipe(Effect.as(false)),
        );
        assert.isTrue(paused);
        const originalReason = failReason(yield* Fiber.await(original));
        yield* cut.release;
        const duplicateReason = failReason(yield* Fiber.await(duplicate));
        const laterRetryReason = failReason(yield* Effect.exit(harness.executor.execute(request)));

        assert.isUndefined(yield* harness.journal.findByRequest(SESSION_1, requestId));
        assert.deepStrictEqual(
          { originalReason, duplicateReason, laterRetryReason },
          {
            originalReason: "storage-error",
            duplicateReason: "storage-error",
            laterRetryReason: "review-used",
          },
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect("joins an active step after the first caller and one duplicate disconnect (R-48)", () =>
    Effect.gen(function* () {
      const stepEntered = Deferred.makeUnsafe<void>();
      const releaseStep = yield* makeGate();
      const harness = yield* makeHarness();
      yield* harness.executor.classifyOnStart();
      const review = yield* issueReview(harness.reviews);
      let steps = 0;
      const request: Executor.SkillOperationExecuteRequest = {
        session: ordinarySession(),
        environmentId: ENV_ID,
        reviewId: review.reviewId,
        requestId: SkillOperationRequestId.make("req-r48-active-step-rejoin"),
        operationClass: "filesystem",
        direction: "forward",
        seal: () =>
          Effect.succeed(
            makeSimplePlan({
              steps: [
                {
                  preimage: "pre",
                  postimage: "post",
                  undo: null,
                  run: () =>
                    Effect.sync(() => {
                      steps += 1;
                    }).pipe(
                      Effect.andThen(Deferred.succeed(stepEntered, undefined)),
                      Effect.andThen(Deferred.await(releaseStep)),
                      Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                    ),
                },
              ],
            }),
          ),
      };

      const original = yield* Effect.forkScoped(harness.executor.execute(request));
      yield* Deferred.await(stepEntered);
      yield* Fiber.interrupt(original);
      const disconnectingDuplicate = yield* Effect.forkScoped(harness.executor.execute(request), {
        startImmediately: true,
      });
      assert.isUndefined(disconnectingDuplicate.pollUnsafe());
      yield* Fiber.interrupt(disconnectingDuplicate);
      const joined = yield* Effect.forkScoped(harness.executor.execute(request), {
        startImmediately: true,
      });
      assert.isUndefined(joined.pollUnsafe());
      yield* Deferred.succeed(releaseStep, undefined);
      const joinedResult = yield* Fiber.join(joined);
      assert.strictEqual(joinedResult.receipt, "existing");
      assert.strictEqual(joinedResult.operation.status, "applied");
      assert.strictEqual(
        (yield* harness.journal.findByRequest(SESSION_1, request.requestId))?.status,
        "applied",
      );
      assert.strictEqual(steps, 1);
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "admits in one synchronous block with no suspension point across every pre-admission yield (R-52)",
    () =>
      Effect.gen(function* () {
        const reviewCtx = {
          environmentId: ENV_ID,
          sessionId: SESSION_1,
          authority: "ordinary" as const,
          scopes: FULL_SCOPES,
          operationClass: "filesystem" as const,
        };

        const runAtYieldIndex = Effect.fnUntraced(function* (
          yieldIndex: number,
          mode: "contender" | "disconnect" | "stop",
        ) {
          const base = new Scheduler.MixedScheduler();
          const paused = Deferred.makeUnsafe<void>();
          const ownerLookupEntered = Deferred.makeUnsafe<void>();
          const requestId = SkillOperationRequestId.make(`req-r52-sync-${mode}-${yieldIndex}`);
          let callerId: number | undefined;
          let watching = false;
          let ownerStarted = false;
          let seenYields = 0;
          let holdNextTask = false;
          let heldTask: (() => void) | undefined;
          let findReads = 0;
          let callerSeals = 0;

          const scheduler: Scheduler.Scheduler = {
            executionMode: base.executionMode,
            shouldYield(fiber) {
              if (watching && !ownerStarted && callerId !== undefined && fiber.id === callerId) {
                seenYields += 1;
                if (seenYields === yieldIndex) {
                  holdNextTask = true;
                  return true;
                }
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
                    heldTask = () => delegate.scheduleTask(task, priority);
                    Deferred.doneUnsafe(paused, Exit.void);
                    return;
                  }
                  delegate.scheduleTask(task, priority);
                },
              };
            },
          };
          const releasePaused = Effect.sync(() => {
            const task = heldTask;
            heldTask = undefined;
            task?.();
          });
          yield* Effect.addFinalizer(() => releasePaused);

          const harness = yield* makeHarness({
            wrapReviews: (reviews) => ({
              ...reviews,
              peek: (reviewId, ctx) =>
                reviews.peek(reviewId, ctx).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (!ownerStarted && callerId !== undefined) {
                        watching = true;
                      }
                    }),
                  ),
                ),
            }),
            wrapJournal: (journal) => ({
              ...journal,
              findByRequest: (sessionId, key) => {
                if (key === requestId) {
                  findReads += 1;
                  if (findReads === 2) {
                    ownerStarted = true;
                    watching = false;
                    Deferred.doneUnsafe(ownerLookupEntered, Exit.void);
                  }
                }
                return journal.findByRequest(sessionId, key);
              },
            }),
          });
          yield* harness.executor.classifyOnStart();
          const review = yield* issueReview(harness.reviews);
          const otherReview = yield* issueReview(harness.reviews);
          const request: Executor.SkillOperationExecuteRequest = {
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: review.reviewId,
            requestId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.sync(() => {
                callerSeals += 1;
                return makeSimplePlan();
              }),
          };

          const caller = yield* Effect.forkScoped(
            Effect.withFiber((fiber) => {
              callerId = fiber.id;
              return harness.executor.execute(request);
            }).pipe(Effect.provideService(Scheduler.Scheduler, scheduler)),
            { startImmediately: true },
          );

          const reached = yield* Effect.raceFirst(
            Deferred.await(paused).pipe(Effect.as("paused" as const)),
            Deferred.await(ownerLookupEntered).pipe(Effect.as("owner-started" as const)),
          );
          if (reached === "owner-started") {
            yield* Fiber.join(caller);
            return false;
          }

          if (mode === "contender") {
            const contenderAtSeal = Deferred.makeUnsafe<void>();
            const releaseContender = yield* makeGate();
            const contender = yield* Effect.forkScoped(
              harness.executor.execute({
                session: ordinarySession(),
                environmentId: ENV_ID,
                reviewId: otherReview.reviewId,
                requestId: SkillOperationRequestId.make(`req-r52-contender-${yieldIndex}`),
                operationClass: "filesystem",
                direction: "forward",
                seal: () =>
                  Deferred.succeed(contenderAtSeal, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseContender)),
                    Effect.as(makeSimplePlan()),
                  ),
              }),
              { startImmediately: true },
            );
            const contenderOutcome = yield* Effect.raceFirst(
              Deferred.await(contenderAtSeal).pipe(Effect.as("entered-seal" as const)),
              Fiber.await(contender).pipe(
                Effect.map((exit) => `exited:${Exit.isSuccess(exit) ? "ok" : failReason(exit)}`),
              ),
            );
            assert.strictEqual(
              contenderOutcome,
              "entered-seal",
              `slot was already held without a forked owner at yield=${yieldIndex}`,
            );

            yield* releasePaused;
            const callerExit = yield* Fiber.await(caller);
            assert.strictEqual(
              failReason(callerExit),
              "busy",
              `caller bypassed the slot check across yield=${yieldIndex}`,
            );
            assert.strictEqual(callerSeals, 0);

            yield* Deferred.succeed(releaseContender, undefined);
            const contenderResult = yield* Fiber.join(contender);
            assert.strictEqual(contenderResult.receipt, "reserved");
            assert.strictEqual(contenderResult.operation.status, "applied");
            return true;
          }

          if (mode === "disconnect") {
            yield* Effect.sync(() => caller.interruptUnsafe());
            yield* releasePaused;
            const interrupted = yield* Fiber.await(caller);
            const nextResult = yield* harness.executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: otherReview.reviewId,
              requestId: SkillOperationRequestId.make(`req-r52-next-${yieldIndex}`),
              operationClass: "filesystem",
              direction: "forward",
              seal: () => Effect.succeed(makeSimplePlan()),
            });
            const originalReview = yield* harness.reviews.peek(review.reviewId, reviewCtx);
            assert.deepStrictEqual(
              {
                callerInterrupted:
                  Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause),
                callerSeals,
                row: (yield* harness.journal.findByRequest(SESSION_1, requestId))?.status ?? null,
                reviewClaimable: originalReview.claimedByRequestId === null,
                nextReceipt: nextResult.receipt,
                nextStatus: nextResult.operation.status,
              },
              {
                callerInterrupted: true,
                callerSeals: 0,
                row: null,
                reviewClaimable: true,
                nextReceipt: "reserved",
                nextStatus: "applied",
              },
            );
            return true;
          }

          yield* harness.executor.stop();
          const duplicateExit = yield* Effect.exit(harness.executor.execute(request));
          yield* releasePaused;
          const callerExit = yield* Fiber.await(caller);
          const originalReview = yield* harness.reviews.peek(review.reviewId, reviewCtx);
          assert.deepStrictEqual(
            {
              callerReason: failReason(callerExit),
              duplicateReason: failReason(duplicateExit),
              callerSeals,
              row: (yield* harness.journal.findByRequest(SESSION_1, requestId))?.status ?? null,
              claimed: originalReview.claimedByRequestId,
            },
            {
              callerReason: "placement-unavailable",
              duplicateReason: "placement-unavailable",
              callerSeals: 0,
              row: null,
              claimed: null,
            },
          );
          return true;
        });

        let yieldsTested = 0;
        for (let yieldIndex = 1; ; yieldIndex += 1) {
          const hit = yield* runAtYieldIndex(yieldIndex, "contender");
          if (!hit) {
            break;
          }
          yieldsTested += 1;
          assert.isTrue(yield* runAtYieldIndex(yieldIndex, "disconnect"));
          assert.isTrue(yield* runAtYieldIndex(yieldIndex, "stop"));
        }
        assert.isTrue(yieldsTested >= 1, "expected at least one pre-admission yield boundary");
      }).pipe(Effect.provide(runLayer)),
  );

  it.live("exercises a test action calling the real worker observe on a supported host", () =>
    Effect.gen(function* () {
      const [platform, arch] = yield* Effect.all([HostProcess.Platform, HostProcess.Architecture]);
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
        Layer.provideMerge(Startup.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            Journal.layer,
            Reviews.layer,
            Worker.layer,
            Layer.succeed(HostProcess.Platform, platform),
            Layer.succeed(HostProcess.Architecture, arch),
            Layer.succeed(HostProcess.ExecutablePath, process.execPath),
            Layer.succeed(HostProcess.IsExecutable, false),
          ),
        ),
        Layer.provideMerge(realBaseDeps),
      );

      yield* Effect.gen(function* () {
        const ex = yield* Executor.SkillOperationExecutor;
        const reviews = yield* Reviews.SkillOperationReviews;
        const worker = yield* Worker.SkillMutationWorker;

        yield* ex.classifyOnStart();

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
                observer: {
                  proveTargets: () => Effect.succeed([proof]),
                  observeSteps: (operation) =>
                    worker
                      .observe(proof)
                      .pipe(
                        Effect.map((img) =>
                          img.kind === "absent"
                            ? [operation.steps[0]?.state === "done" ? "post-0" : "pre-0"]
                            : null,
                        ),
                      ),
                },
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

const callerReadReviewContext = {
  environmentId: ENV_ID,
  sessionId: SESSION_1,
  authority: "ordinary",
  scopes: FULL_SCOPES,
  operationClass: "filesystem",
} as const;

const callerReadRequest = (reviewId: Reviews.SkillOperationReview["reviewId"], key: string) => ({
  session: ordinarySession(),
  environmentId: ENV_ID,
  reviewId,
  requestId: SkillOperationRequestId.make(key),
  operationClass: "filesystem" as const,
  direction: "forward" as const,
  seal: () => Effect.succeed(makeSimplePlan()),
});

const callerReadOutcome = (
  exit: Exit.Exit<Executor.SkillOperationExecuteResult, Executor.SkillOperationExecutorError>,
) =>
  Exit.isSuccess(exit) ? exit.value.receipt + ":" + exit.value.operation.status : failReason(exit);

describe("SkillOperationExecutor caller reads answer from what they read (R-59, R-60)", () => {
  it.effect.each(["evicted", "replaced"] as const)(
    "keeps a read pending receipt when the real journal row is %s",
    (refreshOrder) =>
      Effect.gen(function* () {
        const firstReadStarted = Deferred.makeUnsafe<void>();
        const allowRead = yield* makeGate();
        const pendingRead = Deferred.makeUnsafe<Executor.SkillJournalOperation>();
        const deliverPending = yield* makeGate();
        const refreshStarted = Deferred.makeUnsafe<void>();
        const allowRefresh = yield* makeGate();
        const refreshResult = Deferred.makeUnsafe<Executor.SkillJournalOperation | undefined>();
        const stepStarted = Deferred.makeUnsafe<void>();
        const allowStep = yield* makeGate();
        const requestId = SkillOperationRequestId.make("caller-read-pending-" + refreshOrder);
        let readerId: number | undefined;
        let readerReads = 0;
        const harness = yield* makeHarness({
          wrapJournal: (journal) => ({
            ...journal,
            findByRequest: (sessionId, key) => {
              const lookup = journal.findByRequest(sessionId, key);
              if (key !== requestId) return lookup;
              return Effect.withFiber((fiber) => {
                if (fiber.id !== readerId) return lookup;
                readerReads += 1;
                if (readerReads === 1) {
                  return Deferred.succeed(firstReadStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(allowRead)),
                    Effect.andThen(lookup),
                    Effect.tap((row) => {
                      assert.isDefined(row);
                      return Deferred.succeed(pendingRead, row).pipe(
                        Effect.andThen(Deferred.await(deliverPending)),
                      );
                    }),
                  );
                }
                if (readerReads === 2) {
                  return Deferred.succeed(refreshStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(allowRefresh)),
                    Effect.andThen(lookup),
                    Effect.tap((row) => Deferred.succeed(refreshResult, row)),
                  );
                }
                return lookup;
              });
            },
          }),
        });
        yield* harness.executor.classifyOnStart();
        const review = yield* issueReview(harness.reviews);
        const request = callerReadRequest(review.reviewId, requestId);
        const reader = yield* Effect.forkScoped(
          Effect.withFiber((fiber) => {
            readerId = fiber.id;
            return harness.executor.execute(request);
          }),
        );
        yield* Deferred.await(firstReadStarted);
        const owner = yield* Effect.forkScoped(
          harness.executor.execute({
            ...request,
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  steps: [
                    {
                      preimage: "pre",
                      postimage: "post",
                      undo: null,
                      run: () =>
                        Deferred.succeed(stepStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(allowStep)),
                          Effect.as({ kind: "done" as const, receipt: absentReceipt }),
                        ),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(stepStarted);
        yield* Deferred.succeed(allowRead, undefined);
        const snapshot = yield* Deferred.await(pendingRead);
        assert.strictEqual(snapshot.status, "pending");
        yield* Deferred.succeed(allowStep, undefined);
        const applied = yield* Fiber.join(owner);
        assert.strictEqual(applied.operation.status, "applied");
        assert.strictEqual(applied.operation.opId, snapshot.opId);

        yield* Deferred.succeed(deliverPending, undefined);
        yield* Deferred.await(refreshStarted);
        yield* TestClock.adjust(
          refreshOrder === "evicted" ? Duration.days(31) : Duration.millis(1),
        );
        const newerOperations = refreshOrder === "evicted" ? 1 : 100;
        for (let index = 0; index < newerOperations; index += 1) {
          const otherReview = yield* issueReview(harness.reviews);
          const other = yield* harness.executor.execute(
            callerReadRequest(otherReview.reviewId, "caller-read-prune-" + index),
          );
          assert.strictEqual(other.operation.status, "applied");
        }
        assert.isUndefined(yield* harness.journal.findByRequest(SESSION_1, requestId));

        let replacementId: string | undefined;
        if (refreshOrder === "replaced") {
          const replacementReview = yield* issueReview(harness.reviews);
          const replacement = yield* harness.executor.execute(
            callerReadRequest(replacementReview.reviewId, requestId),
          );
          assert.strictEqual(replacement.operation.status, "applied");
          replacementId = replacement.operation.opId;
          assert.notStrictEqual(replacementId, snapshot.opId);
        }

        yield* Deferred.succeed(allowRefresh, undefined);
        assert.strictEqual((yield* Deferred.await(refreshResult))?.opId, replacementId);
        const readerExit = yield* Fiber.await(reader);
        assert.strictEqual(callerReadOutcome(readerExit), "existing:pending");
        if (Exit.isSuccess(readerExit)) {
          assert.strictEqual(readerExit.value.operation.opId, snapshot.opId);
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect("never answers busy when the only owner was exact and failed before claim", () =>
    Effect.gen(function* () {
      const cut = makeProbeScheduler();
      const peeked = Deferred.makeUnsafe<void>();
      const deliverPeek = yield* makeGate();
      const ownerInLookup = Deferred.makeUnsafe<void>();
      const failOwnerLookup = yield* makeGate();
      const requestId = SkillOperationRequestId.make("caller-read-exact-owner-failed");
      let callerId: number | undefined;
      let peekDelivery: unknown;
      let deliveringPeek = false;
      let reads = 0;
      let peeks = 0;
      let seals = 0;
      yield* Effect.addFinalizer(() => cut.release);

      const tracer = Tracer.make({
        span: Tracer.nativeTracer.span,
        context(primitive, fiber) {
          const next = primitive["~effect/Effect/evaluate"](fiber);
          if (fiber.id === callerId) {
            if (primitive === peekDelivery) deliveringPeek = true;
            const nextOperation = (Object(next) as { readonly _op?: string })._op;
            if (deliveringPeek && nextOperation !== "Success") {
              deliveringPeek = false;
              cut.armNextYield(fiber.id);
            }
          }
          return next;
        },
      });

      const harness = yield* makeHarness({
        wrapReviews: (reviews) => ({
          ...reviews,
          peek: (id, context) => {
            const peek = reviews.peek(id, context);
            if (++peeks !== 1) return peek;
            return peek.pipe(
              Effect.flatMap((review) => {
                const delivery = Effect.sync(() => review);
                peekDelivery = delivery;
                return Deferred.succeed(peeked, undefined).pipe(
                  Effect.andThen(Deferred.await(deliverPeek)),
                  Effect.andThen(delivery),
                );
              }),
            );
          },
        }),
        wrapJournal: (journal) => ({
          ...journal,
          findByRequest: (sessionId, key) => {
            const read = journal.findByRequest(sessionId, key);
            if (key !== requestId || ++reads !== 3) return read;
            return Deferred.succeed(ownerInLookup, undefined).pipe(
              Effect.andThen(Deferred.await(failOwnerLookup)),
              Effect.andThen(Effect.fail(sqlFailure("owner lookup unavailable"))),
            );
          },
        }),
      });
      yield* harness.executor.classifyOnStart();
      const review = yield* issueReview(harness.reviews);
      const request = {
        ...callerReadRequest(review.reviewId, requestId),
        seal: () =>
          Effect.sync(() => {
            seals += 1;
            return makeSimplePlan();
          }),
      };

      const caller = yield* Effect.forkScoped(
        Effect.withFiber((fiber) => {
          callerId = fiber.id;
          return harness.executor.execute(request);
        }).pipe(
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provideService(Scheduler.Scheduler, cut.scheduler),
        ),
      );
      yield* Deferred.await(peeked);
      const first = yield* Effect.forkScoped(harness.executor.execute(request));
      yield* Deferred.await(ownerInLookup);
      yield* Deferred.succeed(deliverPeek, undefined);
      assert.isTrue(
        yield* Effect.raceFirst(
          Deferred.await(cut.paused).pipe(Effect.as(true)),
          Fiber.await(caller).pipe(Effect.as(false)),
        ),
      );
      yield* Deferred.succeed(failOwnerLookup, undefined);
      assert.strictEqual(callerReadOutcome(yield* Fiber.await(first)), "storage-error");
      assert.strictEqual(seals, 0);
      assert.isUndefined(yield* harness.journal.findByRequest(SESSION_1, requestId));

      yield* cut.release;
      const callerOutcome = callerReadOutcome(yield* Fiber.await(caller));
      const sealsBeforeRetry = seals;
      assert.isNull(
        (yield* harness.reviews.peek(review.reviewId, callerReadReviewContext)).claimedByRequestId,
      );
      assert.isUndefined(yield* harness.journal.findByRequest(SESSION_1, requestId));
      const replay = yield* Effect.exit(harness.executor.execute(request));
      assert.deepStrictEqual(
        { callerOutcome, sealsBeforeRetry, retryOutcome: callerReadOutcome(replay), seals },
        {
          callerOutcome: "storage-error",
          sealsBeforeRetry: 0,
          retryOutcome: "reserved:applied",
          seals: 1,
        },
      );
    }).pipe(Effect.provide(runLayer)),
  );
});

describe("SkillOperationExecutor unified live settlement (R-55)", () => {
  it.effect(
    "settles live conflicts, stops, and step effects with the same observation and slot proof as start-up recovery (R-55)",
    () =>
      Effect.gen(function* () {
        // 1. Changed prefix under conflict after step 0 marked done -> repair-required with claim kept.
        let diskImages: ReadonlyArray<string | null> | null = ["pre-0", "pre-1"];
        const driftedConflictHarness = yield* makeHarness();
        yield* driftedConflictHarness.executor.classifyOnStart();
        const driftedReview = yield* issueReview(driftedConflictHarness.reviews);
        const driftedResult = yield* driftedConflictHarness.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: driftedReview.reviewId,
          requestId: SkillOperationRequestId.make("req-r55-drifted-conflict"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof()]),
                  observeSteps: () => Effect.succeed(diskImages),
                  isSafePartialPrefix: (_operation, done) => done === 1,
                },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => {
                        diskImages = ["post-0", "pre-1"];
                        return { kind: "done" as const, receipt: absentReceipt };
                      }),
                  },
                  {
                    preimage: "pre-1",
                    postimage: "post-1",
                    undo: null,
                    run: () =>
                      Effect.sync(() => {
                        diskImages = ["drifted-0", "pre-1"];
                        return { kind: "conflict" as const, reason: "changed" };
                      }),
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(driftedResult.operation.status, "repair-required");
        assert.strictEqual(driftedResult.operation.steps[0]?.state, "done");
        assert.strictEqual(driftedResult.operation.steps[1]?.state, "pending");
        const blockedByRepairReview = yield* issueReview(driftedConflictHarness.reviews);
        assert.strictEqual(
          failReason(
            yield* Effect.exit(
              driftedConflictHarness.executor.execute({
                session: ordinarySession(),
                environmentId: ENV_ID,
                reviewId: blockedByRepairReview.reviewId,
                requestId: SkillOperationRequestId.make("req-r55-after-drifted"),
                operationClass: "filesystem",
                direction: "forward",
                seal: () => Effect.succeed(makeSimplePlan()),
              }),
            ),
          ),
          "target-conflict",
        );

        // 2. Leftover slot under conflict after step 0 marked done -> repair-required with claim kept.
        let leftoverImages: ReadonlyArray<string | null> = ["pre-0", "pre-1"];
        let injectedLeftoverOpId: SkillOperationId | null = null;
        const leftoverHarness = yield* makeHarness({
          worker: {
            dispatch: (job) => {
              if (job.op === "listLeftovers") {
                return Effect.succeed(
                  injectedLeftoverOpId === null
                    ? []
                    : [{ operationId: injectedLeftoverOpId, kind: "stage" as const }],
                );
              }
              return Effect.succeed({ kind: "absent" });
            },
          },
        });
        yield* leftoverHarness.executor.classifyOnStart();
        const leftoverReview = yield* issueReview(leftoverHarness.reviews);
        const leftoverResult = yield* leftoverHarness.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: leftoverReview.reviewId,
          requestId: SkillOperationRequestId.make("req-r55-leftover-conflict"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof()]),
                  observeSteps: () => Effect.succeed(leftoverImages),
                  isSafePartialPrefix: (_operation, done) => done === 1,
                },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => {
                        leftoverImages = ["post-0", "pre-1"];
                        return { kind: "done" as const, receipt: absentReceipt };
                      }),
                  },
                  {
                    preimage: "pre-1",
                    postimage: "post-1",
                    undo: null,
                    run: (opId) =>
                      Effect.sync(() => {
                        injectedLeftoverOpId = opId;
                        return { kind: "conflict" as const, reason: "leftover-present" };
                      }),
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(leftoverResult.operation.status, "repair-required");

        // 3. Successful worker step whose postimage no longer maps to reviewed names -> NOT marked done, repair-required, claim kept.
        const unmappedHarness = yield* makeHarness();
        yield* unmappedHarness.executor.classifyOnStart();
        const unmappedReview = yield* issueReview(unmappedHarness.reviews);
        const unmappedResult = yield* unmappedHarness.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: unmappedReview.reviewId,
          requestId: SkillOperationRequestId.make("req-r55-unmapped-effect"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof()]),
                  observeSteps: () => Effect.succeed(["wrong-reviewed-name"]),
                },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () => Effect.succeed({ kind: "done" as const, receipt: absentReceipt }),
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(unmappedResult.operation.status, "repair-required");
        assert.strictEqual(unmappedResult.operation.steps[0]?.state, "pending");

        // 4. Uncertain observation during stop after step 0 -> repair-required (claims kept), NOT partial.
        const stopUncertainHarness = yield* makeHarness();
        yield* stopUncertainHarness.executor.classifyOnStart();
        const step0Entered = Deferred.makeUnsafe<void>();
        const releaseStep0 = yield* makeGate();
        const stopUncertainReview = yield* issueReview(stopUncertainHarness.reviews);
        const stopExecFiber = yield* Effect.forkScoped(
          stopUncertainHarness.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: stopUncertainReview.reviewId,
            requestId: SkillOperationRequestId.make("req-r55-stop-uncertain"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  observer: {
                    proveTargets: () => Effect.succeed([fakeProof()]),
                    observeSteps: () => Effect.succeed(null),
                    isSafePartialPrefix: (_operation, done) => done === 1,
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
                      run: () => Effect.succeed({ kind: "done" as const, receipt: absentReceipt }),
                    },
                  ],
                }),
              ),
          }),
        );
        yield* Deferred.await(step0Entered);
        const stopFiber = yield* Effect.forkScoped(stopUncertainHarness.executor.stop(), {
          startImmediately: true,
        });
        yield* Deferred.succeed(releaseStep0, undefined);
        yield* Fiber.join(stopFiber);
        const stopResult = yield* Fiber.join(stopExecFiber);
        assert.strictEqual(stopResult.operation.status, "repair-required");
        assert.strictEqual(stopResult.operation.steps[0]?.state, "pending");

        // 5. Verified cumulative prefix under conflict -> settles partial with live receipts passed and claims released.
        let cleanImages: ReadonlyArray<string | null> = ["pre-0", "pre-1"];
        let sawLiveDoneReceipt = false;
        const cleanPartialHarness = yield* makeHarness();
        yield* cleanPartialHarness.executor.classifyOnStart();
        const cleanReview = yield* issueReview(cleanPartialHarness.reviews);
        const cleanResult = yield* cleanPartialHarness.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: cleanReview.reviewId,
          requestId: SkillOperationRequestId.make("req-r55-clean-partial"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof()]),
                  observeSteps: () => Effect.succeed(cleanImages),
                  isSafePartialPrefix: (operation, done) => {
                    sawLiveDoneReceipt =
                      done === 1 &&
                      operation.steps[0]?.state === "done" &&
                      operation.steps[0]?.receipt !== null;
                    return sawLiveDoneReceipt;
                  },
                },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => {
                        cleanImages = ["post-0", "pre-1"];
                        return { kind: "done" as const, receipt: absentReceipt };
                      }),
                  },
                  {
                    preimage: "pre-1",
                    postimage: "post-1",
                    undo: null,
                    run: () => Effect.succeed({ kind: "conflict" as const, reason: "blocked" }),
                  },
                ],
              }),
            ),
        });
        assert.isTrue(sawLiveDoneReceipt);
        assert.strictEqual(cleanResult.operation.status, "partial");
        assert.strictEqual(cleanResult.operation.steps[0]?.state, "done");
        assert.strictEqual(cleanResult.operation.steps[1]?.state, "pending");
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "preserves optional-observer settlement when no observer is configured while keeping per-step proof when an observer is present",
    () =>
      Effect.gen(function* () {
        // 1. Action with no observer and no startup inspector settles applied without worker observation dispatches.
        const noObserverHarness = yield* makeHarness();
        yield* noObserverHarness.executor.classifyOnStart();
        const noObserverReview = yield* issueReview(noObserverHarness.reviews);
        const { observer: _omittedObserver, ...planWithoutObserver } = makeSimplePlan();
        const noObserverResult = yield* noObserverHarness.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: noObserverReview.reviewId,
          requestId: SkillOperationRequestId.make("req-r62-no-observer"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(planWithoutObserver),
        });
        const noObserverClaims = yield* noObserverHarness.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM skill_operation_claims
          WHERE op_id = ${noObserverResult.operation.opId}
        `;
        assert.deepStrictEqual(
          {
            status: noObserverResult.operation.status,
            marker: noObserverResult.operation.steps[0]?.state,
            claims: noObserverClaims[0]?.count,
            dispatches: noObserverHarness.dispatches.map((job) => job.op),
          },
          { status: "applied", marker: "done", claims: 0, dispatches: [] },
        );

        // 2. Action with an observer keeps per-step proof: mismatch fails closed to repair-required with claim kept.
        const mismatchHarness = yield* makeHarness();
        yield* mismatchHarness.executor.classifyOnStart();
        const mismatchReview = yield* issueReview(mismatchHarness.reviews);
        const mismatchResult = yield* mismatchHarness.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: mismatchReview.reviewId,
          requestId: SkillOperationRequestId.make("req-r62-observer-mismatch"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof()]),
                  observeSteps: () => Effect.succeed(["unexpected-postimage"]),
                },
              }),
            ),
        });
        const mismatchClaims = yield* mismatchHarness.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM skill_operation_claims
          WHERE op_id = ${mismatchResult.operation.opId}
        `;
        assert.deepStrictEqual(
          {
            status: mismatchResult.operation.status,
            marker: mismatchResult.operation.steps[0]?.state,
            claims: mismatchClaims[0]?.count,
          },
          { status: "repair-required", marker: "pending", claims: 1 },
        );
        assert.isTrue(mismatchHarness.dispatches.some((job) => job.op === "listLeftovers"));

        // 3. Action with an observer that confirms the postimage settles applied and releases claims.
        const provedHarness = yield* makeHarness();
        yield* provedHarness.executor.classifyOnStart();
        const provedReview = yield* issueReview(provedHarness.reviews);
        const provedResult = yield* provedHarness.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: provedReview.reviewId,
          requestId: SkillOperationRequestId.make("req-r62-observer-proved"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(makeSimplePlan()),
        });
        const provedClaims = yield* provedHarness.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM skill_operation_claims
          WHERE op_id = ${provedResult.operation.opId}
        `;
        assert.deepStrictEqual(
          {
            status: provedResult.operation.status,
            marker: provedResult.operation.steps[0]?.state,
            claims: provedClaims[0]?.count,
          },
          { status: "applied", marker: "done", claims: 0 },
        );
        assert.isTrue(provedHarness.dispatches.some((job) => job.op === "listLeftovers"));
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "settles explicit and worker-returned conflicts via observation at zero recorded steps while keeping pre-dispatch shortcuts (R-63)",
    () =>
      Effect.gen(function* () {
        // 1. Worker-returned conflict at step 0 observes disk: drift -> repair-required with claim kept; unchanged -> conflict with claim released.
        for (const observedImage of ["drifted-0", "pre-0"] as const) {
          const workerConflictHarness = yield* makeHarness();
          yield* workerConflictHarness.executor.classifyOnStart();
          const review = yield* issueReview(workerConflictHarness.reviews);
          const result = yield* workerConflictHarness.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: review.reviewId,
            requestId: SkillOperationRequestId.make(`req-r63-worker-conflict-${observedImage}`),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  observer: {
                    proveTargets: () => Effect.succeed([fakeProof()]),
                    observeSteps: () => Effect.succeed([observedImage]),
                  },
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "conflict" })),
                    },
                  ],
                }),
              ),
          });
          const claims = yield* workerConflictHarness.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims
            WHERE op_id = ${result.operation.opId}
          `;
          const expected =
            observedImage === "pre-0"
              ? { status: "conflict", claims: 0 }
              : { status: "repair-required", claims: 1 };
          assert.deepStrictEqual(
            { status: result.operation.status, claims: claims[0]?.count ?? -1 },
            expected,
          );
          assert.isTrue(workerConflictHarness.dispatches.some((job) => job.op === "listLeftovers"));
        }

        // 2. Explicit step conflict at step 0 observes disk: drift -> repair-required with claim kept; unchanged -> conflict with claim released.
        for (const observedImage of ["drifted-0", "pre-0"] as const) {
          const stepConflictHarness = yield* makeHarness();
          yield* stepConflictHarness.executor.classifyOnStart();
          const review = yield* issueReview(stepConflictHarness.reviews);
          const result = yield* stepConflictHarness.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: review.reviewId,
            requestId: SkillOperationRequestId.make(`req-r63-step-conflict-${observedImage}`),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  observer: {
                    proveTargets: () => Effect.succeed([fakeProof()]),
                    observeSteps: () => Effect.succeed([observedImage]),
                  },
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () => Effect.succeed({ kind: "conflict" as const, reason: "exists" }),
                    },
                  ],
                }),
              ),
          });
          const claims = yield* stepConflictHarness.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims
            WHERE op_id = ${result.operation.opId}
          `;
          const expected =
            observedImage === "pre-0"
              ? { status: "conflict", claims: 0 }
              : { status: "repair-required", claims: 1 };
          assert.deepStrictEqual(
            { status: result.operation.status, claims: claims[0]?.count ?? -1 },
            expected,
          );
          assert.isTrue(stepConflictHarness.dispatches.some((job) => job.op === "listLeftovers"));
        }

        // 3. Positively unsent pre-dispatch failures still settle conflict at step 0 with zero worker dispatches.
        for (const reason of ["message-too-large", "invalid-job", "unsupported"] as const) {
          const preDispatchHarness = yield* makeHarness();
          yield* preDispatchHarness.executor.classifyOnStart();
          const review = yield* issueReview(preDispatchHarness.reviews);
          const result = yield* preDispatchHarness.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: review.reviewId,
            requestId: SkillOperationRequestId.make(`req-r63-predispatch-${reason}`),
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
                        Effect.fail(new Worker.SkillMutationWorkerError({ reason, unsent: true })),
                    },
                  ],
                }),
              ),
          });
          const claims = yield* preDispatchHarness.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims
            WHERE op_id = ${result.operation.opId}
          `;
          assert.deepStrictEqual(
            {
              status: result.operation.status,
              claims: claims[0]?.count,
              dispatches: preDispatchHarness.dispatches.map((job) => job.op),
            },
            { status: "conflict", claims: 0, dispatches: [] },
          );
        }

        // 4. The same reasons returned by the child after dispatch are settled by observation.
        for (const reason of ["invalid-job", "unsupported"] as const) {
          for (const observedImage of ["drifted-0", "pre-0"] as const) {
            const dispatchedHarness = yield* makeHarness();
            yield* dispatchedHarness.executor.classifyOnStart();
            const review = yield* issueReview(dispatchedHarness.reviews);
            const result = yield* dispatchedHarness.executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: review.reviewId,
              requestId: SkillOperationRequestId.make(
                `req-r63-dispatched-${reason}-${observedImage}`,
              ),
              operationClass: "filesystem",
              direction: "forward",
              seal: () =>
                Effect.succeed(
                  makeSimplePlan({
                    observer: {
                      proveTargets: () => Effect.succeed([fakeProof()]),
                      observeSteps: () => Effect.succeed([observedImage]),
                    },
                    steps: [
                      {
                        preimage: "pre-0",
                        postimage: "post-0",
                        undo: null,
                        run: () => Effect.fail(new Worker.SkillMutationWorkerError({ reason })),
                      },
                    ],
                  }),
                ),
            });
            const claims = yield* dispatchedHarness.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM skill_operation_claims
              WHERE op_id = ${result.operation.opId}
            `;
            assert.deepStrictEqual(
              { status: result.operation.status, claims: claims[0]?.count ?? -1 },
              observedImage === "pre-0"
                ? { status: "conflict", claims: 0 }
                : { status: "repair-required", claims: 1 },
            );
            assert.isTrue(dispatchedHarness.dispatches.some((job) => job.op === "listLeftovers"));
          }
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "runs commitApplied inside the final settlement durable transaction and rolls back marker, finish, and rows together on SQL error",
    () =>
      Effect.gen(function* () {
        const changes = yield* SkillPlacementChanges;
        let committed = false;
        const notices: Array<{
          readonly change: SkillPlacementChange;
          readonly committed: boolean;
        }> = [];
        yield* changes.subscribe((change) => {
          notices.push({ change, committed });
        });
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();

        // 1. Success path: commitApplied commits atomically with final markStepDone and finish("applied").
        yield* h.sql`CREATE TABLE test_commit_applied (op_id TEXT PRIMARY KEY)`;
        const revOk = yield* issueReview(h.reviews);
        const resOk = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revOk.reviewId,
          requestId: SkillOperationRequestId.make("req-commit-applied-ok"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                commitApplied: (opId) =>
                  h.sql`INSERT INTO test_commit_applied (op_id) VALUES (${opId})`.pipe(
                    Effect.andThen(
                      h.sql.afterCommit(
                        Effect.sync(() => {
                          committed = true;
                        }),
                      ),
                    ),
                  ),
              }),
            ),
        });
        assert.strictEqual(resOk.operation.status, "applied");
        assert.strictEqual(resOk.operation.steps[0]?.state, "done");
        const committedRows = yield* h.sql<{ readonly op_id: string }>`
          SELECT op_id FROM test_commit_applied
        `;
        assert.deepStrictEqual(committedRows, [{ op_id: resOk.operation.opId }]);
        assert.deepEqual(notices, [
          {
            change: {
              kind: "operation",
              environmentId: ENV_ID,
              projectId: null,
              logicalRootKeys: [defaultClaim().logicalRootKey],
            },
            committed: true,
          },
        ]);

        // 2. Rollback path (SqlError): rolls back markStepDone, finish, and table write together,
        // then settles live via observation of the published tree to repair-required (R-71).
        const publishedObserver: Executor.SkillOperationObserver = {
          proveTargets: () => Effect.succeed([fakeProof()]),
          observeSteps: () => Effect.succeed(["post-0"]),
        };
        const sqlRollbackTarget = SkillOperationTargetIdentity.make("skill:v1:commit-sql-rollback");
        const revRollback = yield* issueReview(h.reviews, {
          evidence: { targetIdentity: sqlRollbackTarget, version: "v1" },
        });
        const rollbackReqId = SkillOperationRequestId.make("req-commit-applied-rollback");
        const rollbackRes = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revRollback.reviewId,
          requestId: rollbackReqId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                targetIdentity: sqlRollbackTarget,
                claims: [defaultClaim("rollback-sql")],
                observer: publishedObserver,
                commitApplied: (opId) =>
                  Effect.gen(function* () {
                    yield* h.sql`INSERT INTO test_commit_applied (op_id) VALUES (${opId})`;
                    // Trigger a real SQLite constraint error inside the same durable transaction.
                    yield* h.sql`INSERT INTO test_commit_applied (op_id) VALUES (${opId})`;
                  }),
              }),
            ),
        });
        assert.strictEqual(rollbackRes.receipt, "reserved");
        assert.strictEqual(rollbackRes.operation.status, "repair-required");
        assert.strictEqual(rollbackRes.operation.steps[0]?.state, "pending");

        const settledRow = yield* h.journal.findByRequest(SESSION_1, rollbackReqId);
        assert.isDefined(settledRow);
        assert.strictEqual(settledRow?.status, "repair-required");
        assert.strictEqual(settledRow?.steps[0]?.state, "pending");
        const rowsAfterRollback = yield* h.sql<{ readonly op_id: string }>`
          SELECT op_id FROM test_commit_applied
        `;
        assert.deepStrictEqual(rowsAfterRollback, [{ op_id: resOk.operation.opId }]);
        assert.lengthOf(notices, 2);

        // 3. Rollback path (SkillOperationSettlementError): narrowed settlement refusal rolls back
        // and settles live to repair-required without ever returning admission reasons.
        const conflictTarget = SkillOperationTargetIdentity.make(
          "skill:v1:commit-settlement-conflict",
        );
        const revConflict = yield* issueReview(h.reviews, {
          evidence: { targetIdentity: conflictTarget, version: "v1" },
        });
        const conflictReqId = SkillOperationRequestId.make("req-commit-applied-conflict");
        const conflictRes = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revConflict.reviewId,
          requestId: conflictReqId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                targetIdentity: conflictTarget,
                claims: [defaultClaim("rollback-conflict")],
                observer: publishedObserver,
                commitApplied: (opId) =>
                  Effect.gen(function* () {
                    yield* h.sql`INSERT INTO test_commit_applied (op_id) VALUES (${opId})`;
                    return yield* new Executor.SkillOperationSettlementError({
                      reason: "placement-conflict",
                    });
                  }),
              }),
            ),
        });
        assert.strictEqual(conflictRes.receipt, "reserved");
        assert.strictEqual(conflictRes.operation.status, "repair-required");
        assert.strictEqual(conflictRes.operation.steps[0]?.state, "pending");
        const rowsAfterConflict = yield* h.sql<{ readonly op_id: string }>`
          SELECT op_id FROM test_commit_applied
        `;
        assert.deepStrictEqual(rowsAfterConflict, [{ op_id: resOk.operation.opId }]);

        // 3b. Rollback path (defect and interrupt inside commitApplied, R-76):
        // captured under the owner mask, rolls back table write + marker, and settles live to repair-required.
        for (const exitKind of ["defect", "interrupt"] as const) {
          const exitTarget = SkillOperationTargetIdentity.make(`skill:v1:commit-${exitKind}`);
          const revExit = yield* issueReview(h.reviews, {
            evidence: { targetIdentity: exitTarget, version: "v1" },
          });
          const exitReqId = SkillOperationRequestId.make(`req-commit-applied-${exitKind}`);
          const exitRes = yield* h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revExit.reviewId,
            requestId: exitReqId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  targetIdentity: exitTarget,
                  claims: [defaultClaim(`rollback-${exitKind}`)],
                  observer: publishedObserver,
                  commitApplied: (opId) =>
                    Effect.gen(function* () {
                      yield* h.sql`INSERT INTO test_commit_applied (op_id) VALUES (${opId})`;
                      return yield* exitKind === "defect"
                        ? Effect.die(new Error("commitApplied defect"))
                        : Effect.interrupt;
                    }),
                }),
              ),
          });
          assert.strictEqual(exitRes.receipt, "reserved");
          assert.strictEqual(exitRes.operation.status, "repair-required");
          assert.strictEqual(exitRes.operation.steps[0]?.state, "pending");
          const settledExitRow = yield* h.journal.findByRequest(SESSION_1, exitReqId);
          assert.strictEqual(settledExitRow?.status, "repair-required");
          const rowsAfterExit = yield* h.sql<{ readonly op_id: string }>`
            SELECT op_id FROM test_commit_applied
          `;
          assert.deepStrictEqual(rowsAfterExit, [{ op_id: resOk.operation.opId }]);
        }

        // 4. Persistent SQLite unavailability during fallback settlement returns storage-error naming opId.
        let failAllFinishes = false;
        const hDown = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            finish: (opId, status, details) =>
              failAllFinishes
                ? Effect.fail(sqlFailure("sqlite remains unavailable"))
                : real.finish(opId, status, details),
          }),
        });
        yield* hDown.executor.classifyOnStart();
        const revDown = yield* issueReview(hDown.reviews);
        const downReqId = SkillOperationRequestId.make("req-commit-applied-sqlite-down");
        failAllFinishes = true;
        const downErr = yield* Effect.flip(
          hDown.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revDown.reviewId,
            requestId: downReqId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.succeed(makeSimplePlan()),
          }),
        );
        failAllFinishes = false;
        assert.strictEqual(downErr.reason, "storage-error");
        const pendingDown = yield* hDown.journal.findByRequest(SESSION_1, downReqId);
        assert.isDefined(pendingDown);
        assert.strictEqual(pendingDown?.status, "pending");
        assert.strictEqual(downErr.opId, pendingDown?.opId);
      }).pipe(Effect.provide(Layer.merge(runLayer, Executor.layerPlacementChanges))),
  );

  it.effect(
    "rejects mismatched opId or unreadable receipts after settlement without writing from a local snapshot (R-77)",
    () =>
      Effect.gen(function* () {
        // 1. Mismatched opId (terminal or pending) returned by findByRequest after failed final
        // settlement tx is rejected with storage-error(reservedOpId) and ZERO recovery finishes.
        for (const fakeStatus of ["applied", "pending"] as const) {
          let recoveryFinishes = 0;
          let tamperRead = false;
          let reservedOpId: SkillOperationId | undefined;
          const h = yield* makeHarness({
            wrapJournal: (real) => ({
              ...real,
              finish: (opId, status, details) => {
                if (status !== "applied") {
                  recoveryFinishes += 1;
                }
                return real.finish(opId, status, details);
              },
              findByRequest: (sessionId, requestId) =>
                Effect.map(real.findByRequest(sessionId, requestId), (row) => {
                  if (tamperRead && row !== undefined) {
                    tamperRead = false;
                    return {
                      ...row,
                      opId: "f".repeat(32) as SkillOperationId,
                      status: fakeStatus,
                    };
                  }
                  return row;
                }),
            }),
          });
          yield* h.executor.classifyOnStart();
          const rev = yield* issueReview(h.reviews);
          const reqId = SkillOperationRequestId.make(`req-r77-mismatch-${fakeStatus}`);
          const err = yield* Effect.flip(
            h.executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: rev.reviewId,
              requestId: reqId,
              operationClass: "filesystem",
              direction: "forward",
              seal: () =>
                Effect.succeed(
                  makeSimplePlan({
                    commitApplied: (opId) =>
                      Effect.sync(() => {
                        reservedOpId = opId;
                        tamperRead = true;
                      }).pipe(Effect.andThen(Effect.fail(sqlFailure("commit boom")))),
                  }),
                ),
            }),
          );
          assert.isDefined(reservedOpId);
          assert.strictEqual(err.reason, "storage-error");
          assert.strictEqual(err.opId, reservedOpId);
          assert.strictEqual(recoveryFinishes, 0);
        }

        // 2. Missing row returned by findByRequest after successful finish returns storage-error(opId),
        // never falling back to the stale local pending currentOperation snapshot.
        let dropPostFinishRead = false;
        let finishedOpId: SkillOperationId | undefined;
        const hDrop = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            finish: (opId, status, details) =>
              Effect.tap(real.finish(opId, status, details), () =>
                Effect.sync(() => {
                  finishedOpId = opId;
                  dropPostFinishRead = true;
                }),
              ),
            findByRequest: (sessionId, requestId) =>
              dropPostFinishRead
                ? Effect.sync(() => {
                    dropPostFinishRead = false;
                    return undefined;
                  })
                : real.findByRequest(sessionId, requestId),
          }),
        });
        yield* hDrop.executor.classifyOnStart();
        const revDrop = yield* issueReview(hDrop.reviews);
        const dropErr = yield* Effect.flip(
          hDrop.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revDrop.reviewId,
            requestId: SkillOperationRequestId.make("req-r77-missing-post-finish"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.succeed(makeSimplePlan()),
          }),
        );
        assert.isDefined(finishedOpId);
        assert.strictEqual(dropErr.reason, "storage-error");
        assert.strictEqual(dropErr.opId, finishedOpId);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "classifies invalid receipt by durable prefix and omits unencodable or failing finish details without changing status (R-79 / P2-1)",
    () =>
      Effect.gen(function* () {
        // 1. Invalid step receipt on an unchanged zero prefix -> conflict (matching fresh startup).
        const observer: Executor.SkillOperationObserver = {
          proveTargets: () => Effect.succeed([fakeProof()]),
          observeSteps: () => Effect.succeed(["pre-0"]),
        };
        const h1 = yield* makeHarness({ startupInspectors: { setup: observer } });
        yield* h1.executor.classifyOnStart();
        const rev1 = yield* issueReview(h1.reviews);
        const malformedReceipt = {
          version: 1 as const,
          kind: "tree" as const,
          identity: { dev: "bad-dev", ino: "1" },
          contentModeDigest: "invalid",
        };
        const resInvalid = yield* h1.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: rev1.reviewId,
          requestId: SkillOperationRequestId.make("req-r79-invalid-receipt"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer,
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.succeed({
                        kind: "done" as const,
                        receipt: malformedReceipt,
                      }),
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(resInvalid.receipt, "reserved");
        assert.strictEqual(resInvalid.operation.status, "conflict");
        assert.strictEqual(resInvalid.operation.steps[0]?.state, "pending");
        assert.isTrue(h1.dispatches.some((d) => d.op === "listLeftovers"));

        // 2. Unencodable, throwing, defecting, or interrupting finish details omit details without
        // changing status away from applied.
        for (const mode of ["unencodable", "throw", "prep-defect", "prep-interrupt"] as const) {
          const h2 = yield* makeHarness({
            wrapJournal: (real) => ({
              ...real,
              prepareFinishDetails: (details) => {
                if (mode === "prep-defect") return Effect.die(new Error("details prep defect"));
                if (mode === "prep-interrupt") return Effect.interrupt;
                return real.prepareFinishDetails(details);
              },
            }),
          });
          yield* h2.executor.classifyOnStart();
          const rev2 = yield* issueReview(h2.reviews);
          const resDetails = yield* h2.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev2.reviewId,
            requestId: SkillOperationRequestId.make(`req-r79-details-${mode}`),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  observer: {
                    proveTargets: () => Effect.succeed([fakeProof()]),
                    observeSteps: () => Effect.succeed(["post-0"]),
                    buildFinishDetails: () => {
                      if (mode === "throw") {
                        throw new Error("boom in buildFinishDetails");
                      }
                      return {
                        version: 1,
                        reason: mode === "unencodable" ? "x".repeat(20_000) : "ok",
                        targets: [{ ordinal: 0, status: "applied" }],
                      };
                    },
                  },
                }),
              ),
          });
          assert.strictEqual(resDetails.receipt, "reserved");
          assert.strictEqual(resDetails.operation.status, "applied");
          assert.isNull(resDetails.operation.finishDetails);
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "settles landed intermediate marker with lost acknowledgement live to partial matching startup without running step 1 (R-79 / P2-2)",
    () =>
      Effect.gen(function* () {
        let sqlClient!: SqlClient.SqlClient;
        let failAck = false;
        let step1Calls = 0;
        let finishCalls = 0;
        const images = ["pre-0", "pre-1"];
        const observer: Executor.SkillOperationObserver = {
          proveTargets: () => Effect.succeed([fakeProof()]),
          observeSteps: () => Effect.sync(() => images.slice()),
          isSafePartialPrefix: (_op, done) => done === 1,
        };
        const h = yield* makeHarness({
          startupInspectors: { setup: observer },
          wrapSql: (real) => {
            sqlClient = real;
            const durable = NodeSqliteClient.withDurableTransaction(real);
            return Object.assign(real, {
              withDurableTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                Effect.tap(durable(effect), () =>
                  Effect.suspend(() => {
                    if (!failAck) return Effect.void;
                    failAck = false;
                    return Effect.fail(sqlFailure("lost ack after step 0 marker commit"));
                  }),
                ),
            });
          },
          wrapJournal: (real) => ({
            ...real,
            markStepDone: (...args) =>
              Effect.andThen(
                real.markStepDone(...args),
                sqlClient.afterCommit(
                  Effect.sync(() => {
                    failAck = true;
                  }),
                ),
              ),
            finish: (...args) =>
              Effect.andThen(
                Effect.sync(() => {
                  finishCalls += 1;
                }),
                real.finish(...args),
              ),
          }),
        });
        yield* h.executor.classifyOnStart();
        const rev = yield* issueReview(h.reviews);
        const reqId = SkillOperationRequestId.make("req-r79-intermediate-ack");
        const result = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: rev.reviewId,
          requestId: reqId,
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer,
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => {
                        images[0] = "post-0";
                        return { kind: "done" as const, receipt: absentReceipt };
                      }),
                  },
                  {
                    preimage: "pre-1",
                    postimage: "post-1",
                    undo: null,
                    run: () =>
                      Effect.sync(() => {
                        step1Calls += 1;
                        return { kind: "done" as const, receipt: absentReceipt };
                      }),
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(result.receipt, "reserved");
        assert.strictEqual(result.operation.status, "partial");
        assert.deepStrictEqual(
          result.operation.steps.map((step) => step.state),
          ["done", "pending"],
        );
        assert.strictEqual(step1Calls, 0);
        assert.strictEqual(finishCalls, 1);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "preserves pending R-59 receipt and settles COMMIT-cut when refresh/finish/reread defects or internally interrupts while keeping external caller cancellation effective (R-79 / P2-3)",
    () =>
      Effect.gen(function* () {
        for (const mode of ["defect", "sync-throw", "internal-interrupt"] as const) {
          let failFinish = true;
          let armRefreshFault = false;
          let replayReads = 0;
          const h = yield* makeHarness({
            wrapJournal: (real) => ({
              ...real,
              finish: (...args) =>
                failFinish ? Effect.fail(sqlFailure("outage")) : real.finish(...args),
              findByRequest: (...args) =>
                Effect.suspend(() => {
                  if (armRefreshFault) {
                    replayReads += 1;
                    if (replayReads === 2) {
                      if (mode === "defect") return Effect.die(new Error("refresh defect"));
                      if (mode === "sync-throw") throw new Error("refresh sync throw");
                      return Effect.interrupt;
                    }
                  }
                  return real.findByRequest(...args);
                }),
            }),
          });
          yield* h.executor.classifyOnStart();
          const rev = yield* issueReview(h.reviews);
          const reqId = SkillOperationRequestId.make(`req-r79-refresh-${mode}`);
          const firstErr = yield* Effect.flip(
            h.executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: rev.reviewId,
              requestId: reqId,
              operationClass: "filesystem",
              direction: "forward",
              seal: () => Effect.succeed(makeSimplePlan()),
            }),
          );
          assert.strictEqual(firstErr.reason, "storage-error");
          assert.isDefined(firstErr.opId);

          armRefreshFault = true;
          const replay = yield* h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev.reviewId,
            requestId: reqId,
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.succeed(makeSimplePlan()),
          });
          armRefreshFault = false;
          assert.strictEqual(replayReads, 2);
          assert.strictEqual(replay.receipt, "existing");
          assert.strictEqual(replay.operation.opId, firstErr.opId);
          assert.strictEqual(replay.operation.status, "pending");
          failFinish = false;
        }

        // External caller cancellation while awaiting R-59 refresh still interrupts the caller.
        let failFinish = true;
        let armHoldRefresh = false;
        let holdReads = 0;
        const enteredRefresh = Deferred.makeUnsafe<void>();
        const releaseRefresh = yield* makeGate();
        const hCancel = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            finish: (...args) =>
              failFinish ? Effect.fail(sqlFailure("outage")) : real.finish(...args),
            findByRequest: (...args) =>
              Effect.suspend(() => {
                if (armHoldRefresh) {
                  holdReads += 1;
                  if (holdReads === 2) {
                    return Deferred.succeed(enteredRefresh, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseRefresh)),
                      Effect.andThen(real.findByRequest(...args)),
                    );
                  }
                }
                return real.findByRequest(...args);
              }),
          }),
        });
        yield* hCancel.executor.classifyOnStart();
        const revCancel = yield* issueReview(hCancel.reviews);
        const reqCancel = SkillOperationRequestId.make("req-r79-refresh-cancel");
        yield* Effect.flip(
          hCancel.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revCancel.reviewId,
            requestId: reqCancel,
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.succeed(makeSimplePlan()),
          }),
        );
        armHoldRefresh = true;
        const caller = yield* Effect.forkScoped(
          hCancel.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revCancel.reviewId,
            requestId: reqCancel,
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.succeed(makeSimplePlan()),
          }),
        );
        yield* Deferred.await(enteredRefresh);
        yield* Fiber.interrupt(caller);
        const callerExit = yield* Fiber.await(caller);
        assert.isTrue(Exit.isFailure(callerExit) && Cause.hasInterruptsOnly(callerExit.cause));
        failFinish = false;

        // Reserve COMMIT-cut: if finish commits then defects, reread returns the terminal row to joiner;
        // if reread defects/interrupts, joiner still receives the found snapshot without leaking a defect.
        for (const cut of [
          "finish-lost-ack-defect",
          "reread-defect",
          "reread-interrupt",
        ] as const) {
          const reserveCommitted = Deferred.makeUnsafe<void>();
          const releaseReserve = yield* makeGate();
          let cutReads = 0;
          let failNextReread = false;
          const hCut = yield* makeHarness({
            wrapJournal: (real) => ({
              ...real,
              reserve: (...args) =>
                Effect.gen(function* () {
                  yield* real.reserve(...args);
                  yield* Deferred.succeed(reserveCommitted, undefined);
                  yield* Deferred.await(releaseReserve);
                  return yield* sqlFailure("lost reserve reply");
                }),
              finish: (...args) =>
                Effect.suspend(() => {
                  if (cut === "finish-lost-ack-defect") {
                    return Effect.andThen(
                      real.finish(...args),
                      Effect.die(new Error("commit-cut finish defect")),
                    );
                  }
                  return Effect.tap(real.finish(...args), () =>
                    Effect.sync(() => {
                      failNextReread = true;
                    }),
                  );
                }),
              findByRequest: (...args) =>
                Effect.suspend(() => {
                  if (failNextReread) {
                    cutReads += 1;
                    failNextReread = false;
                    if (cut === "reread-defect") return Effect.die(new Error("cut reread defect"));
                    return Effect.interrupt;
                  }
                  return real.findByRequest(...args);
                }),
            }),
          });
          yield* hCut.executor.classifyOnStart();
          const revCut = yield* issueReview(hCut.reviews);
          const reqCut = SkillOperationRequestId.make(`req-r79-commit-cut-${cut}`);
          const makeReq = () => ({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revCut.reviewId,
            requestId: reqCut,
            operationClass: "filesystem" as const,
            direction: "forward" as const,
            seal: () => Effect.succeed(makeSimplePlan()),
          });
          const initiator = yield* Effect.forkScoped(Effect.exit(hCut.executor.execute(makeReq())));
          yield* Deferred.await(reserveCommitted);
          const joiner = yield* Effect.forkScoped(hCut.executor.execute(makeReq()), {
            startImmediately: true,
          });
          yield* Deferred.succeed(releaseReserve, undefined);

          const initiatorExit = yield* Fiber.join(initiator);
          assert.strictEqual(failReason(initiatorExit), "storage-error", cut);
          const joinerRes = yield* Fiber.join(joiner);
          assert.strictEqual(joinerRes.receipt, "existing", cut);
          if (cut === "finish-lost-ack-defect") {
            assert.strictEqual(joinerRes.operation.status, "conflict", cut);
          } else {
            assert.strictEqual(cutReads, 1, cut);
            assert.strictEqual(joinerRes.operation.status, "pending", cut);
          }
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "captures step construction throws, observer/worker defects and interrupts, and isSafePartialPrefix throws to durable receipts and keeps no-observer matrix (R-79 / P3-1 / P3-2)",
    () =>
      Effect.gen(function* () {
        // 1. Synchronous throw while constructing step effect settles via observation (conflict when unchanged).
        const hSync = yield* makeHarness();
        yield* hSync.executor.classifyOnStart();
        const revSync = yield* issueReview(hSync.reviews);
        const syncRes = yield* hSync.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revSync.reviewId,
          requestId: SkillOperationRequestId.make("req-r79-step-sync-throw"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof()]),
                  observeSteps: () => Effect.succeed(["pre-0"]),
                },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () => {
                      throw new Error("sync throw building step effect");
                    },
                  },
                ],
              }),
            ),
        });
        assert.strictEqual(syncRes.receipt, "reserved");
        assert.strictEqual(syncRes.operation.status, "conflict");

        // 2. Observer defect/interrupt (proveTargets, listLeftovers, observeSteps) and
        // isSafePartialPrefix throw settle live to repair-required with a receipt.
        for (const cut of [
          "prove-defect",
          "prove-interrupt",
          "leftovers-defect",
          "leftovers-interrupt",
          "observe-defect",
          "observe-interrupt",
          "safe-partial-throw",
        ] as const) {
          const hObs = yield* makeHarness({
            worker: {
              dispatch: (job) => {
                if (job.op === "listLeftovers") {
                  if (cut === "leftovers-defect") return Effect.die(new Error("leftovers defect"));
                  if (cut === "leftovers-interrupt") return Effect.interrupt;
                  return Effect.succeed([]);
                }
                return Effect.succeed({ kind: "absent" });
              },
            },
          });
          yield* hObs.executor.classifyOnStart();
          const targetId = SkillOperationTargetIdentity.make(`skill:v1:r79-obs-${cut}`);
          const revObs = yield* issueReview(hObs.reviews, {
            evidence: { targetIdentity: targetId, version: "v1" },
          });
          let step0Done = false;
          const resObs = yield* hObs.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revObs.reviewId,
            requestId: SkillOperationRequestId.make(`req-r79-obs-${cut}`),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  targetIdentity: targetId,
                  claims: [defaultClaim(`obs-${cut}`)],
                  observer: {
                    proveTargets: () => {
                      if (cut === "prove-defect") return Effect.die(new Error("prove defect"));
                      if (cut === "prove-interrupt") return Effect.interrupt;
                      return Effect.succeed([fakeProof()]);
                    },
                    observeSteps: (op) => {
                      if (cut === "observe-defect" && op.steps[0]?.state === "pending") {
                        return Effect.die(new Error("observe defect"));
                      }
                      if (cut === "observe-interrupt" && op.steps[0]?.state === "pending") {
                        return Effect.interrupt;
                      }
                      return Effect.succeed([step0Done ? "post-0" : "pre-0", "pre-1"]);
                    },
                    isSafePartialPrefix: () => {
                      if (cut === "safe-partial-throw") {
                        throw new Error("isSafePartialPrefix throw");
                      }
                      return true;
                    },
                  },
                  steps:
                    cut === "safe-partial-throw"
                      ? [
                          {
                            preimage: "pre-0",
                            postimage: "post-0",
                            undo: null,
                            run: () =>
                              Effect.sync(() => {
                                step0Done = true;
                                return { kind: "done" as const, receipt: absentReceipt };
                              }),
                          },
                          {
                            preimage: "pre-1",
                            postimage: "post-1",
                            undo: null,
                            run: () =>
                              Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" })),
                          },
                        ]
                      : [
                          {
                            preimage: "pre-0",
                            postimage: "post-0",
                            undo: null,
                            run: () =>
                              Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" })),
                          },
                        ],
                }),
              ),
          });
          assert.strictEqual(resObs.receipt, "reserved", cut);
          assert.strictEqual(resObs.operation.status, "repair-required", cut);
          const rowObs = yield* hObs.journal.findByRequest(
            SESSION_1,
            SkillOperationRequestId.make(`req-r79-obs-${cut}`),
          );
          assert.strictEqual(rowObs?.status, "repair-required", cut);
        }

        // 3. P3-2 / R-79 no-observer matrix: valid done -> applied, unsent -> conflict, all other exits -> repair-required.
        const hNoObs = yield* makeHarness();
        yield* hNoObs.executor.classifyOnStart();
        const { observer: _omitted, ...noObsBase } = makeSimplePlan();
        const doneStep = Effect.succeed({ kind: "done" as const, receipt: absentReceipt });
        const noObsCases = [
          ["done", () => doneStep, undefined, "applied"],
          [
            "unsent",
            () =>
              Effect.fail(
                new Worker.SkillMutationWorkerError({ reason: "message-too-large", unsent: true }),
              ),
            undefined,
            "conflict",
          ],
          [
            "worker-io",
            () => Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" })),
            undefined,
            "repair-required",
          ],
          [
            "step-defect",
            () => Effect.die(new Error("no-obs defect")),
            undefined,
            "repair-required",
          ],
          ["step-interrupt", () => Effect.interrupt, undefined, "repair-required"],
          ["tx-sql", () => doneStep, () => Effect.fail(sqlFailure()), "repair-required"],
          [
            "tx-defect",
            () => doneStep,
            () => Effect.die(new Error("no-obs tx defect")),
            "repair-required",
          ],
          ["tx-interrupt", () => doneStep, () => Effect.interrupt, "repair-required"],
        ] as const;
        for (const [name, runStep, commitApplied, expected] of noObsCases) {
          const targetId = SkillOperationTargetIdentity.make(`skill:v1:r79-noobs-${name}`);
          const rev = yield* issueReview(hNoObs.reviews, {
            evidence: { targetIdentity: targetId, version: "v1" },
          });
          const res = yield* hNoObs.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev.reviewId,
            requestId: SkillOperationRequestId.make(`req-r79-noobs-${name}`),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed({
                ...noObsBase,
                targetIdentity: targetId,
                claims: [],
                steps: [{ preimage: "pre-0", postimage: "post-0", undo: null, run: runStep }],
                ...(commitApplied ? { commitApplied } : {}),
              }),
          });
          assert.strictEqual(res.operation.status, expected, `no-observer ${name}`);
        }
        assert.lengthOf(hNoObs.dispatches, 0);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "matches fresh runtime startup classification across every way forward can end (R-79 parity table)",
    () =>
      Effect.gen(function* () {
        type ForwardCut =
          | "stop-after-step-0"
          | "step-1-worker-io"
          | "step-1-worker-lost-drifted"
          | "step-1-defect"
          | "step-1-interrupt"
          | "step-1-constructor-throw"
          | "step-1-outcome-conflict"
          | "step-1-outcome-repair"
          | "step-0-invalid-receipt-unchanged"
          | "step-0-invalid-receipt-drifted"
          | "step-1-receipt-prep-defect"
          | "step-1-receipt-prep-interrupt"
          | "step-1-rejected-candidate-provable"
          | "step-0-rejected-candidate-drifted"
          | "step-0-marker-rollback-mutated"
          | "step-0-marker-lost-ack"
          | "final-tx-rollback-mutated"
          | "final-tx-commit-success"
          | "final-tx-commit-lost-ack-sql"
          | "final-tx-commit-lost-ack-defect"
          | "final-tx-commit-lost-ack-interrupt"
          | "step-0-unsent-first-step-drifted";

        type ParitySpec =
          | {
              readonly kind: "pending-parity";
              readonly cut: ForwardCut;
              readonly expected: "conflict" | "partial" | "repair-required";
            }
          | {
              readonly kind: "terminal-commit";
              readonly cut:
                | "final-tx-commit-success"
                | "final-tx-commit-lost-ack-sql"
                | "final-tx-commit-lost-ack-defect"
                | "final-tx-commit-lost-ack-interrupt";
            }
          | {
              readonly kind: "r63-unsent-exception";
              readonly cut: "step-0-unsent-first-step-drifted";
            };

        const cases: ReadonlyArray<ParitySpec> = [
          { kind: "pending-parity", cut: "stop-after-step-0", expected: "partial" },
          { kind: "pending-parity", cut: "step-1-worker-io", expected: "partial" },
          {
            kind: "pending-parity",
            cut: "step-1-worker-lost-drifted",
            expected: "repair-required",
          },
          { kind: "pending-parity", cut: "step-1-defect", expected: "partial" },
          { kind: "pending-parity", cut: "step-1-interrupt", expected: "partial" },
          { kind: "pending-parity", cut: "step-1-constructor-throw", expected: "partial" },
          { kind: "pending-parity", cut: "step-1-outcome-conflict", expected: "partial" },
          { kind: "pending-parity", cut: "step-1-outcome-repair", expected: "partial" },
          { kind: "pending-parity", cut: "step-0-invalid-receipt-unchanged", expected: "conflict" },
          {
            kind: "pending-parity",
            cut: "step-0-invalid-receipt-drifted",
            expected: "repair-required",
          },
          {
            kind: "pending-parity",
            cut: "step-1-receipt-prep-defect",
            expected: "repair-required",
          },
          { kind: "pending-parity", cut: "step-1-receipt-prep-interrupt", expected: "partial" },
          {
            kind: "pending-parity",
            cut: "step-1-rejected-candidate-provable",
            expected: "partial",
          },
          {
            kind: "pending-parity",
            cut: "step-0-rejected-candidate-drifted",
            expected: "repair-required",
          },
          {
            kind: "pending-parity",
            cut: "step-0-marker-rollback-mutated",
            expected: "repair-required",
          },
          { kind: "pending-parity", cut: "step-0-marker-lost-ack", expected: "partial" },
          { kind: "pending-parity", cut: "final-tx-rollback-mutated", expected: "repair-required" },
          { kind: "terminal-commit", cut: "final-tx-commit-success" },
          { kind: "terminal-commit", cut: "final-tx-commit-lost-ack-sql" },
          { kind: "terminal-commit", cut: "final-tx-commit-lost-ack-defect" },
          { kind: "terminal-commit", cut: "final-tx-commit-lost-ack-interrupt" },
          { kind: "r63-unsent-exception", cut: "step-0-unsent-first-step-drifted" },
        ];

        const invalidReceipt = {
          version: 1 as const,
          kind: "tree" as const,
          identity: { dev: "bad", ino: "1" },
          contentModeDigest: "invalid",
        };

        const runCut = (cut: ForwardCut, mode: "live" | "startup") =>
          Effect.gen(function* () {
            const images = ["pre-0", "pre-1"];
            let sqlClient!: SqlClient.SqlClient;
            let failAckMode: "none" | "sql" | "defect" | "interrupt" = "none";
            let receiptPrepCalls = 0;
            let observeCalls = 0;
            let reserved = false;
            let postReserveReads = 0;
            const finishes: Array<string> = [];
            const step0Committed = Deferred.makeUnsafe<void>();
            const releaseAfterStep0 = yield* makeGate();

            const observer: Executor.SkillOperationObserver = {
              proveTargets: () => Effect.succeed([fakeProof()]),
              observeSteps: () =>
                Effect.sync(() => {
                  observeCalls += 1;
                  return images.slice();
                }),
              isSafePartialPrefix: (op, done) => done === 1 && op.steps[0]?.state === "done",
            };

            const h = yield* makeHarness({
              startupInspectors: { setup: observer },
              wrapSql: (real) => {
                sqlClient = real;
                const durable = NodeSqliteClient.withDurableTransaction(real);
                return Object.assign(real, {
                  withDurableTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                    Effect.tap(durable(effect), () =>
                      Effect.suspend(() => {
                        const ack = failAckMode;
                        failAckMode = "none";
                        if (ack === "sql") return Effect.fail(sqlFailure("lost commit ack"));
                        if (ack === "defect")
                          return Effect.die(new Error("lost commit ack defect"));
                        if (ack === "interrupt") return Effect.interrupt;
                        return Effect.void;
                      }),
                    ),
                });
              },
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), () =>
                    Effect.sync(() => {
                      reserved = true;
                    }),
                  ),
                findByRequest: (...args) =>
                  Effect.suspend(() => {
                    if (reserved) postReserveReads += 1;
                    return real.findByRequest(...args);
                  }),
                prepareStepReceipt: (receipt) =>
                  Effect.suspend(() => {
                    receiptPrepCalls += 1;
                    if (cut === "step-1-receipt-prep-defect" && receiptPrepCalls === 2) {
                      return Effect.die(new Error("receipt prep defect"));
                    }
                    if (cut === "step-1-receipt-prep-interrupt" && receiptPrepCalls === 2) {
                      return Effect.interrupt;
                    }
                    return real.prepareStepReceipt(receipt);
                  }),
                markStepDone: (opId, ord, receipt) =>
                  Effect.gen(function* () {
                    const res = yield* real.markStepDone(opId, ord, receipt);
                    if (cut === "step-0-marker-rollback-mutated" && ord === 0) {
                      return yield* sqlFailure("marker rollback");
                    }
                    if (cut === "step-0-marker-lost-ack" && ord === 0) {
                      yield* sqlClient.afterCommit(
                        Effect.sync(() => {
                          failAckMode = "sql";
                        }),
                      );
                    }
                    if (cut === "stop-after-step-0" && ord === 0) {
                      yield* sqlClient.afterCommit(
                        Deferred.succeed(step0Committed, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseAfterStep0)),
                        ),
                      );
                    }
                    return res;
                  }),
                finish: (opId, status, details) =>
                  Effect.gen(function* () {
                    finishes.push(status);
                    if (mode === "startup" && status !== "applied") {
                      return yield* sqlFailure("block live settle for startup parity");
                    }
                    yield* real.finish(opId, status, details);
                    if (status === "applied") {
                      const nextAck =
                        cut === "final-tx-commit-lost-ack-sql"
                          ? "sql"
                          : cut === "final-tx-commit-lost-ack-defect"
                            ? "defect"
                            : cut === "final-tx-commit-lost-ack-interrupt"
                              ? "interrupt"
                              : "none";
                      if (nextAck !== "none") {
                        yield* sqlClient.afterCommit(
                          Effect.sync(() => {
                            failAckMode = nextAck;
                          }),
                        );
                      }
                    }
                  }),
              }),
            });
            yield* h.executor.classifyOnStart();
            const rev = yield* issueReview(h.reviews);
            const reqId = SkillOperationRequestId.make(`req-parity-${cut}-${mode}`);

            const plan = makeSimplePlan({
              observer,
              steps: [
                {
                  preimage: "pre-0",
                  postimage: "post-0",
                  undo: null,
                  run: () => {
                    if (cut === "step-0-unsent-first-step-drifted") {
                      // Unrelated drift proves live uses R-63's zero-marker unsent shortcut without
                      // observing, while startup (without the in-memory unsent fact) observes drift.
                      images[0] = "unrelated-drift";
                      return Effect.fail(
                        new Worker.SkillMutationWorkerError({
                          reason: "message-too-large",
                          unsent: true,
                        }),
                      );
                    }
                    if (cut === "step-0-invalid-receipt-unchanged") {
                      return Effect.succeed({ kind: "done" as const, receipt: invalidReceipt });
                    }
                    if (cut === "step-0-invalid-receipt-drifted") {
                      images[0] = "drifted-0";
                      return Effect.succeed({ kind: "done" as const, receipt: invalidReceipt });
                    }
                    if (cut === "step-0-rejected-candidate-drifted") {
                      images[0] = "unexpected-0";
                      return Effect.succeed({ kind: "done" as const, receipt: absentReceipt });
                    }
                    images[0] = "post-0";
                    return Effect.succeed({ kind: "done" as const, receipt: absentReceipt });
                  },
                },
                {
                  preimage: "pre-1",
                  postimage: "post-1",
                  undo: null,
                  run: () => {
                    if (cut === "step-1-constructor-throw") {
                      throw new Error("constructor throw");
                    }
                    if (cut === "step-1-worker-io") {
                      return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" }));
                    }
                    if (cut === "step-1-worker-lost-drifted") {
                      images[1] = "post-1";
                      return Effect.fail(
                        new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                      );
                    }
                    if (cut === "step-1-defect") {
                      return Effect.die(new Error("step 1 defect"));
                    }
                    if (cut === "step-1-interrupt") {
                      return Effect.interrupt;
                    }
                    if (cut === "step-1-outcome-conflict") {
                      return Effect.succeed({ kind: "conflict" as const, reason: "blocked" });
                    }
                    if (cut === "step-1-outcome-repair") {
                      return Effect.succeed({
                        kind: "repair-required" as const,
                        reason: "step-repair",
                      });
                    }
                    if (
                      cut === "step-1-rejected-candidate-provable" ||
                      cut === "step-1-receipt-prep-interrupt"
                    ) {
                      // Step 1 reports done, but disk remains [post-0, pre-1].
                      return Effect.succeed({ kind: "done" as const, receipt: absentReceipt });
                    }
                    images[1] = "post-1";
                    return Effect.succeed({ kind: "done" as const, receipt: absentReceipt });
                  },
                },
              ],
              ...(cut === "final-tx-rollback-mutated"
                ? { commitApplied: () => Effect.fail(sqlFailure("final tx rollback")) }
                : {}),
            });

            const executeEffect = h.executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: rev.reviewId,
              requestId: reqId,
              operationClass: "filesystem",
              direction: "forward",
              seal: () => Effect.succeed(plan),
            });

            let liveOutcome: Exit.Exit<
              Executor.SkillOperationExecuteResult,
              Executor.SkillOperationExecutorError
            >;
            if (cut === "stop-after-step-0") {
              const fiber = yield* Effect.forkScoped(executeEffect);
              yield* Deferred.await(step0Committed);
              const stopFiber = yield* Effect.forkScoped(h.executor.stop(), {
                startImmediately: true,
              });
              yield* Deferred.succeed(releaseAfterStep0, undefined);
              yield* Fiber.join(stopFiber);
              liveOutcome = yield* Fiber.await(fiber);
            } else {
              liveOutcome = yield* Effect.exit(executeEffect);
            }

            if (mode === "live") {
              assert.isTrue(Exit.isSuccess(liveOutcome), `expected live success for ${cut}`);
              if (Exit.isFailure(liveOutcome)) return yield* Effect.die("unexpected live failure");
              if (cut === "step-1-receipt-prep-defect" || cut === "step-1-receipt-prep-interrupt") {
                assert.strictEqual(receiptPrepCalls, 2, cut);
              }
              return {
                operation: liveOutcome.value.operation,
                finishes,
                postReserveReads,
                observeCalls,
                dispatches: h.dispatches.length,
                dbPath: h.dbPath,
                baseDir: h.baseDir,
                reqId,
                scope: h.scope,
                observer,
              };
            }

            assert.strictEqual(failReason(liveOutcome), "storage-error", `startup setup ${cut}`);
            const pendingRow = yield* h.journal.findByRequest(SESSION_1, reqId);
            assert.isDefined(pendingRow);
            assert.strictEqual(pendingRow.status, "pending");
            yield* Scope.close(h.scope, Exit.void);

            const restarted = yield* makeHarness({
              dbPath: h.dbPath,
              baseDir: h.baseDir,
              startupInspectors: { setup: observer },
            });
            const report = yield* restarted.executor.classifyOnStart();
            assert.strictEqual(report.readiness, "ready");
            assert.lengthOf(report.outcomes, 1);
            assert.strictEqual(report.outcomes[0]?.opId, pendingRow.opId);
            return {
              operation: { status: report.outcomes[0]!.status },
              finishes,
              postReserveReads,
              observeCalls,
              dispatches: h.dispatches.length,
              dbPath: h.dbPath,
              baseDir: h.baseDir,
              reqId,
              scope: restarted.scope,
              observer,
            };
          });

        for (const spec of cases) {
          if (spec.kind === "terminal-commit") {
            const live = yield* runCut(spec.cut, "live");
            assert.strictEqual(live.operation.status, "applied", spec.cut);
            assert.deepStrictEqual(live.finishes, ["applied"], spec.cut);
            assert.strictEqual(live.postReserveReads, 1, spec.cut);
            yield* Scope.close(live.scope, Exit.void);

            const restarted = yield* makeHarness({
              dbPath: live.dbPath,
              baseDir: live.baseDir,
              startupInspectors: { setup: live.observer },
            });
            const report = yield* restarted.executor.classifyOnStart();
            assert.deepStrictEqual(report, { readiness: "ready", outcomes: [] }, spec.cut);
            const stored = yield* restarted.journal.findByRequest(SESSION_1, live.reqId);
            assert.deepStrictEqual(stored, live.operation, spec.cut);
            continue;
          }

          const live = yield* runCut(spec.cut, "live");
          const startup = yield* runCut(spec.cut, "startup");
          if (spec.kind === "r63-unsent-exception") {
            assert.strictEqual(live.operation.status, "conflict", spec.cut);
            assert.strictEqual(live.observeCalls, 0, "R-63 unsent must run zero observations");
            assert.strictEqual(live.dispatches, 0, "R-63 unsent must dispatch zero worker jobs");
            assert.strictEqual(
              startup.operation.status,
              "repair-required",
              "fresh startup observes unrelated drift without the in-memory R-63 unsent fact",
            );
            continue;
          }

          assert.strictEqual(
            live.operation.status,
            spec.expected,
            `live status mismatch for ${spec.cut}`,
          );
          assert.strictEqual(
            live.operation.status,
            startup.operation.status,
            `live (${live.operation.status}) diverged from startup (${startup.operation.status}) for ${spec.cut}`,
          );
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "completes settle, mandatory reread, and COMMIT-cut reread even when a warning logger throws (R-79 / P3-1)",
    () =>
      Effect.gen(function* () {
        for (const cut of ["after-forward", "after-finish"] as const) {
          const images = ["pre-0", "pre-1"];
          let warningCount = 0;
          let postReserveReads = 0;
          let finishCalls = 0;
          let reserved = false;
          const observer: Executor.SkillOperationObserver = {
            proveTargets: () => Effect.succeed([fakeProof()]),
            observeSteps: () => Effect.succeed(images.slice()),
          };
          const h = yield* makeHarness({
            startupInspectors: { setup: observer },
            wrapJournal: (real) => ({
              ...real,
              reserve: (...args) =>
                Effect.tap(real.reserve(...args), () =>
                  Effect.sync(() => {
                    reserved = true;
                  }),
                ),
              findByRequest: (...args) =>
                Effect.suspend(() => {
                  if (reserved) postReserveReads += 1;
                  return real.findByRequest(...args);
                }),
              markStepDone: (...args) =>
                cut === "after-forward"
                  ? real
                      .markStepDone(...args)
                      .pipe(Effect.andThen(sqlFailure("intermediate marker rollback")))
                  : real.markStepDone(...args),
              finish: (...args) =>
                Effect.suspend(() => {
                  finishCalls += 1;
                  return cut === "after-finish"
                    ? real
                        .finish(...args)
                        .pipe(Effect.andThen(sqlFailure("finish acknowledged as failed")))
                    : real.finish(...args);
                }),
            }),
          });
          yield* h.executor.classifyOnStart();
          const rev = yield* issueReview(h.reviews);
          const requestId = SkillOperationRequestId.make(`req-r79-p3-1-logger-${cut}`);
          const throwingLogger = Logger.make(({ message }) => {
            if (Array.isArray(message) && message[0] === "Settlement SQL failed") {
              warningCount += 1;
              throw new Error(`logger diagnostic defect ${cut}`);
            }
          });
          const result = yield* h.executor
            .execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: rev.reviewId,
              requestId,
              operationClass: "filesystem",
              direction: "forward",
              seal: () =>
                Effect.succeed(
                  makeSimplePlan({
                    observer,
                    steps: [
                      {
                        preimage: "pre-0",
                        postimage: "post-0",
                        undo: null,
                        run: () =>
                          cut === "after-forward"
                            ? Effect.sync(() => {
                                images[0] = "post-0";
                                return { kind: "done" as const, receipt: absentReceipt };
                              })
                            : Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" })),
                      },
                      {
                        preimage: "pre-1",
                        postimage: "post-1",
                        undo: null,
                        run: () => Effect.die("unexpected step replay or advancement"),
                      },
                    ],
                  }),
                ),
            })
            .pipe(Effect.provide(Logger.layer([throwingLogger], { mergeWithExisting: false })));

          assert.strictEqual(result.receipt, "reserved", cut);
          assert.strictEqual(
            result.operation.status,
            cut === "after-forward" ? "repair-required" : "conflict",
            cut,
          );
          assert.deepStrictEqual(
            result.operation.steps.map((step) => step.state),
            ["pending", "pending"],
            cut,
          );
          assert.strictEqual(warningCount, 1, cut);
          assert.strictEqual(postReserveReads, 2, cut);
          assert.strictEqual(finishCalls, 1, cut);
        }

        // Throwing logger on COMMIT-cut settlement warning still allows the COMMIT-cut reread.
        let commitCutWarnings = 0;
        const reserveCommitted = Deferred.makeUnsafe<void>();
        const releaseReserve = yield* makeGate();
        const hCut = yield* makeHarness({
          wrapJournal: (real) => ({
            ...real,
            reserve: (...args) =>
              Effect.gen(function* () {
                yield* real.reserve(...args);
                yield* Deferred.succeed(reserveCommitted, undefined);
                yield* Deferred.await(releaseReserve);
                return yield* sqlFailure("lost reserve reply");
              }),
            finish: (...args) =>
              real.finish(...args).pipe(Effect.andThen(sqlFailure("lost commit-cut finish ack"))),
          }),
        });
        yield* hCut.executor.classifyOnStart();
        const revCut = yield* issueReview(hCut.reviews);
        const reqCut = SkillOperationRequestId.make("req-r79-p3-1-logger-commit-cut");
        const commitCutLogger = Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "COMMIT-cut settlement failed") {
            commitCutWarnings += 1;
            throw new Error("logger diagnostic defect commit-cut");
          }
        });
        const makeCutReq = () => ({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revCut.reviewId,
          requestId: reqCut,
          operationClass: "filesystem" as const,
          direction: "forward" as const,
          seal: () => Effect.succeed(makeSimplePlan()),
        });
        const initiator = yield* Effect.forkScoped(
          Effect.exit(
            hCut.executor
              .execute(makeCutReq())
              .pipe(Effect.provide(Logger.layer([commitCutLogger], { mergeWithExisting: false }))),
          ),
        );
        yield* Deferred.await(reserveCommitted);
        const joiner = yield* Effect.forkScoped(hCut.executor.execute(makeCutReq()), {
          startImmediately: true,
        });
        yield* Deferred.succeed(releaseReserve, undefined);

        const initiatorExit = yield* Fiber.join(initiator);
        assert.strictEqual(failReason(initiatorExit), "storage-error");
        const joinerRes = yield* Fiber.join(joiner);
        assert.strictEqual(joinerRes.receipt, "existing");
        assert.strictEqual(joinerRes.operation.status, "conflict");
        assert.strictEqual(commitCutWarnings, 1);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "captures proof result interpretation and callback/observer lookups as inconclusive or omitted diagnostics live and at startup (R-79 / P3-2)",
    () =>
      Effect.gen(function* () {
        for (const cut of [
          "targets-iterator",
          "images-getter",
          "details-getter",
          "safe-partial-getter",
        ] as const) {
          let step0Done = false;
          const makeObserver = (): Executor.SkillOperationObserver => {
            const observer: Executor.SkillOperationObserver = {
              proveTargets: () => {
                const targets = [fakeProof()];
                if (cut === "targets-iterator") {
                  Object.defineProperty(targets, Symbol.iterator, {
                    get: () => {
                      throw new Error("observer target iteration defect");
                    },
                  });
                }
                return Effect.succeed(targets);
              },
              observeSteps: (op) => {
                if (cut === "images-getter" && op.steps[0]?.state === "pending") {
                  const badImages: Array<string | null> = ["pre-0"];
                  Object.defineProperty(badImages, 0, {
                    get: () => {
                      throw new Error("observer image index getter defect");
                    },
                  });
                  return Effect.succeed(badImages);
                }
                return Effect.succeed(
                  cut === "safe-partial-getter"
                    ? [step0Done ? "post-0" : "pre-0", "pre-1"]
                    : ["pre-0"],
                );
              },
            };
            if (cut === "safe-partial-getter") {
              Object.defineProperty(observer, "isSafePartialPrefix", {
                enumerable: true,
                get: () => {
                  throw new Error("isSafePartialPrefix lookup defect");
                },
              });
            }
            if (cut === "details-getter") {
              Object.defineProperty(observer, "buildFinishDetails", {
                enumerable: true,
                get: () => {
                  throw new Error("buildFinishDetails lookup defect");
                },
              });
            }
            return observer;
          };

          const expectedStatus = cut === "details-getter" ? "conflict" : "repair-required";
          const runCase = (mode: "live" | "startup") =>
            Effect.gen(function* () {
              step0Done = false;
              const observer = makeObserver();
              const h = yield* makeHarness({
                startupInspectors: { setup: observer },
                wrapJournal: (real) => ({
                  ...real,
                  finish: (opId, status, details) =>
                    mode === "startup" && status !== "applied"
                      ? Effect.fail(sqlFailure("block live settle for startup comparison"))
                      : real.finish(opId, status, details),
                }),
              });
              yield* h.executor.classifyOnStart();
              const rev = yield* issueReview(h.reviews);
              const requestId = SkillOperationRequestId.make(`req-r79-p3-2-${cut}-${mode}`);
              const steps =
                cut === "safe-partial-getter"
                  ? [
                      {
                        preimage: "pre-0",
                        postimage: "post-0",
                        undo: null,
                        run: () =>
                          Effect.sync(() => {
                            step0Done = true;
                            return { kind: "done" as const, receipt: absentReceipt };
                          }),
                      },
                      {
                        preimage: "pre-1",
                        postimage: "post-1",
                        undo: null,
                        run: () =>
                          Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" })),
                      },
                    ]
                  : [
                      {
                        preimage: "pre-0",
                        postimage: "post-0",
                        undo: null,
                        run: () =>
                          Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" })),
                      },
                    ];

              const exec = h.executor.execute({
                session: ordinarySession(),
                environmentId: ENV_ID,
                reviewId: rev.reviewId,
                requestId,
                operationClass: "filesystem",
                direction: "forward",
                seal: () => Effect.succeed(makeSimplePlan({ observer, steps })),
              });

              if (mode === "live") {
                const res = yield* exec;
                assert.strictEqual(res.receipt, "reserved", cut);
                assert.strictEqual(res.operation.status, expectedStatus, cut);
                assert.isNull(res.operation.finishDetails, cut);
                return;
              }

              const err = yield* Effect.flip(exec);
              assert.strictEqual(err.reason, "storage-error", cut);
              const pending = yield* h.journal.findByRequest(SESSION_1, requestId);
              assert.strictEqual(pending?.status, "pending", cut);
              yield* Scope.close(h.scope, Exit.void);

              const fresh = yield* makeHarness({
                baseDir: h.baseDir,
                dbPath: h.dbPath,
                startupInspectors: { setup: makeObserver() },
              });
              const report = yield* fresh.executor.classifyOnStart();
              assert.strictEqual(report.readiness, "ready", cut);
              assert.deepStrictEqual(
                report.outcomes,
                [{ opId: pending!.opId, status: expectedStatus }],
                cut,
              );
            });

          yield* runCase("live");
          yield* runCase("startup");
        }

        // Throwing observer getter on sealedPlan is captured inside forward/settle -> repair-required with receipt.
        const hObsGetter = yield* makeHarness();
        yield* hObsGetter.executor.classifyOnStart();
        const revObsGetter = yield* issueReview(hObsGetter.reviews);
        const reqObsGetter = SkillOperationRequestId.make("req-r79-p3-2-observer-getter");
        let stepRuns = 0;
        const basePlan = makeSimplePlan({
          steps: [
            {
              preimage: "pre-0",
              postimage: "post-0",
              undo: null,
              run: () =>
                Effect.sync(() => {
                  stepRuns += 1;
                  return { kind: "done" as const, receipt: absentReceipt };
                }),
            },
          ],
        });
        const planWithThrowingObserver = { ...basePlan };
        Object.defineProperty(planWithThrowingObserver, "observer", {
          enumerable: true,
          get: () => {
            throw new Error("sealedPlan.observer getter defect");
          },
        });
        const obsGetterRes = yield* hObsGetter.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revObsGetter.reviewId,
          requestId: reqObsGetter,
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(planWithThrowingObserver),
        });
        assert.strictEqual(obsGetterRes.receipt, "reserved");
        assert.strictEqual(obsGetterRes.operation.status, "repair-required");
        assert.strictEqual(stepRuns, 0);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "requires a usable Undo archive before settling a live non-zero prefix to partial, keeping claims on corrupted archives to match startup (R-79 / P3-3)",
    () =>
      Effect.gen(function* () {
        for (const archiveState of ["corrupted", "intact"] as const) {
          const expectedStatus = archiveState === "corrupted" ? "repair-required" : "partial";
          const runArchiveCase = (mode: "live" | "startup") =>
            Effect.gen(function* () {
              const images = ["pre-0", "pre-1"];
              let sqlClient!: SqlClient.SqlClient;
              let failMarkerAck = false;
              const observer: Executor.SkillOperationObserver = {
                proveTargets: () => Effect.succeed([fakeProof()]),
                observeSteps: () => Effect.sync(() => images.slice()),
                isSafePartialPrefix: (op, done) => done === 1 && op.steps[0]?.state === "done",
              };
              let baseDir = "";
              const h = yield* makeHarness({
                startupInspectors: { setup: observer },
                wrapSql: (real) => {
                  sqlClient = real;
                  const durable = NodeSqliteClient.withDurableTransaction(real);
                  return Object.assign(real, {
                    withDurableTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                      Effect.tap(durable(effect), () =>
                        Effect.suspend(() => {
                          if (!failMarkerAck) return Effect.void;
                          failMarkerAck = false;
                          return Effect.fail(sqlFailure("lost marker ack"));
                        }),
                      ),
                  });
                },
                wrapJournal: (real) => ({
                  ...real,
                  markStepDone: (opId, ord, receipt) =>
                    Effect.gen(function* () {
                      const res = yield* real.markStepDone(opId, ord, receipt);
                      if (ord === 0) {
                        yield* sqlClient.afterCommit(
                          Effect.sync(() => {
                            failMarkerAck = true;
                            if (archiveState === "corrupted") {
                              NodeFS.writeFileSync(
                                `${baseDir}/userdata/library/undo/v1/${opId}/0.bin`,
                                "bad",
                              );
                            }
                          }),
                        );
                      }
                      return res;
                    }),
                  finish: (opId, status, details) =>
                    mode === "startup" && status !== "applied"
                      ? Effect.fail(sqlFailure("block live settle for startup comparison"))
                      : real.finish(opId, status, details),
                }),
              });
              baseDir = h.baseDir;
              yield* h.executor.classifyOnStart();
              const rev = yield* issueReview(h.reviews);
              const requestId = SkillOperationRequestId.make(
                `req-r79-p3-3-${archiveState}-${mode}`,
              );
              const exec = h.executor.execute({
                session: ordinarySession(),
                environmentId: ENV_ID,
                reviewId: rev.reviewId,
                requestId,
                operationClass: "filesystem",
                direction: "forward",
                seal: () =>
                  Effect.succeed(
                    makeSimplePlan({
                      observer,
                      steps: [
                        {
                          preimage: "pre-0",
                          postimage: "post-0",
                          undo: new TextEncoder().encode("reviewed undo bytes"),
                          run: () =>
                            Effect.sync(() => {
                              images[0] = "post-0";
                              return { kind: "done" as const, receipt: absentReceipt };
                            }),
                        },
                        {
                          preimage: "pre-1",
                          postimage: "post-1",
                          undo: null,
                          run: () => Effect.die("unexpected step 1 run"),
                        },
                      ],
                    }),
                  ),
              });

              if (mode === "live") {
                const res = yield* exec;
                assert.strictEqual(res.receipt, "reserved", archiveState);
                assert.strictEqual(res.operation.status, expectedStatus, archiveState);
                const [claims] = yield* h.sql<{ count: number }>`
                  SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${res.operation.opId}
                `;
                if (archiveState === "corrupted") {
                  assert.isAbove(claims?.count ?? 0, 0, "corrupted archive must retain claim");
                } else {
                  assert.strictEqual(claims?.count, 0, "intact archive partial releases claim");
                }
                return res.operation.status;
              }

              const err = yield* Effect.flip(exec);
              assert.strictEqual(err.reason, "storage-error", archiveState);
              const pending = yield* h.journal.findByRequest(SESSION_1, requestId);
              assert.strictEqual(pending?.status, "pending", archiveState);
              yield* Scope.close(h.scope, Exit.void);

              const fresh = yield* makeHarness({
                baseDir: h.baseDir,
                dbPath: h.dbPath,
                startupInspectors: { setup: observer },
              });
              const report = yield* fresh.executor.classifyOnStart();
              assert.strictEqual(report.readiness, "ready", archiveState);
              assert.deepStrictEqual(
                report.outcomes,
                [{ opId: pending!.opId, status: expectedStatus }],
                archiveState,
              );
              return report.outcomes[0]!.status;
            });

          const liveStatus = yield* runArchiveCase("live");
          const startupStatus = yield* runArchiveCase("startup");
          assert.strictEqual(liveStatus, startupStatus, archiveState);
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "closes the seal-to-reserve scope so unadopted capture slots abort on refusal and adopted slots survive",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;
        if (
          (platform !== "darwin" && platform !== "linux") ||
          (architecture !== "arm64" && architecture !== "x64")
        ) {
          return;
        }
        const h = yield* makeHarness();
        yield* h.executor.classifyOnStart();
        const bytes = new TextEncoder().encode("executor-staged-slot");
        const digest = `sha256:${"c".repeat(64)}` as const;

        // 1. seal allocates a slot, writes a file, then fails -> finalizer removes the file.
        let sealFailPath = "";
        const mapJournalError = (
          error: Effect.Error<
            ReturnType<Journal.SkillOperationJournal["Service"]["allocateCaptureSlot"]>
          >,
        ) =>
          new Executor.SkillOperationExecutorError({
            reason: error._tag === "SqlError" ? "storage-error" : error.reason,
          });
        const rev1 = yield* issueReview(h.reviews);
        const failSeal = yield* Effect.flip(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev1.reviewId,
            requestId: SkillOperationRequestId.make("req-slot-seal-fail"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.gen(function* () {
                const slot = yield* h.journal
                  .allocateCaptureSlot()
                  .pipe(Effect.mapError(mapJournalError));
                sealFailPath = `${slot.locator.directory.path}/${slot.locator.fileName}`;
                NodeFS.writeFileSync(sealFailPath, bytes, { mode: 0o600 });
                return yield* new Executor.SkillOperationExecutorError({ reason: "changed" });
              }),
          }),
        );
        assert.strictEqual(failSeal.reason, "changed");
        assert.isFalse(NodeFS.existsSync(sealFailPath));

        // 2. seal returns an invalid plan after allocating a slot -> executor rejects invalid-plan and finalizer aborts slot.
        let invalidPlanPath = "";
        const rev2 = yield* issueReview(h.reviews);
        const failInvalid = yield* Effect.flip(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: rev2.reviewId,
            requestId: SkillOperationRequestId.make("req-slot-invalid-plan"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.gen(function* () {
                const slot = yield* h.journal.allocateCaptureSlot();
                invalidPlanPath = `${slot.locator.directory.path}/${slot.locator.fileName}`;
                NodeFS.writeFileSync(invalidPlanPath, bytes, { mode: 0o600 });
                const st = NodeFS.lstatSync(invalidPlanPath, { bigint: true });
                yield* slot.recordCaptured({ dev: st.dev, ino: st.ino });
                return makeSimplePlan({ steps: [] });
              }).pipe(Effect.mapError(mapJournalError)),
          }),
        );
        assert.strictEqual(failInvalid.reason, "invalid-plan");
        assert.isFalse(NodeFS.existsSync(invalidPlanPath));

        // 3. seal returns a valid plan carrying the staged slot -> reserve adopts it and scope close keeps adopted file intact.
        let adoptedSlotRef: Journal.SkillOperationCaptureSlot | null = null;
        const rev3 = yield* issueReview(h.reviews);
        const adopted = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: rev3.reviewId,
          requestId: SkillOperationRequestId.make("req-slot-adopted"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () =>
            Effect.gen(function* () {
              const slot = yield* h.journal.allocateCaptureSlot();
              adoptedSlotRef = slot;
              const staged = `${slot.locator.directory.path}/${slot.locator.fileName}`;
              NodeFS.writeFileSync(staged, bytes, { mode: 0o600 });
              const st = NodeFS.lstatSync(staged, { bigint: true });
              const fileIdentity = { dev: st.dev, ino: st.ino };
              yield* slot.recordCaptured(fileIdentity);
              return makeSimplePlan({
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: {
                      kind: "staged-archive",
                      slot,
                      sha256: digest,
                      byteLength: bytes.byteLength,
                      fileIdentity,
                    },
                    run: () => Effect.succeed({ kind: "done" as const, receipt: absentReceipt }),
                  },
                ],
              });
            }).pipe(Effect.mapError(mapJournalError)),
        });
        assert.strictEqual(adopted.operation.status, "applied");
        const finalFile = `${h.baseDir}/userdata/library/undo/v1/${adopted.operation.opId}/0.bin`;
        assert.isTrue(NodeFS.existsSync(finalFile));
        assert.isNotNull(adoptedSlotRef);
        assert.propertyVal(
          yield* Effect.flip(h.journal.abortCaptureSlot(adoptedSlotRef!)),
          "reason",
          "invalid-transition",
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "live partial settlement verifies adopted tree archives off-loop via worker.verifyArchive without reading archive bytes on the server loop",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;
        if (!WorkerMain.isSupportedWorkerHost(platform, architecture)) {
          return;
        }
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const encoded = encodeSkillTreeArchive([
          { kind: "directory", path: "", mode: 0o755 },
          {
            kind: "file",
            path: "SKILL.md",
            mode: 0o644,
            bytes: new TextEncoder().encode("---\nname: live-partial-tree\n---\nhello\n"),
          },
        ]);
        assert.isTrue(encoded.ok);
        if (!encoded.ok) return;

        for (const variant of ["intact", "truncated", "foreign", "wrong-digest"] as const) {
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: `t3-exec-tree-partial-${variant}-` }),
          );
          const baseDir = path.join(root, "t3");
          const dbPath = path.join(root, "statev2.sqlite");
          const undoRoot = path.join(baseDir, "userdata", "library", "undo", "v1");
          const archiveReads: Array<string> = [];
          const verifyCalls: Array<WorkerMain.ArchiveFileSource> = [];

          const trackingFsLayer = Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.make({
              ...fs,
              readFile: (filePath) => {
                if (filePath.startsWith(undoRoot)) {
                  archiveReads.push(filePath);
                }
                return fs.readFile(filePath);
              },
            }),
          );
          const realWorkerWrapped = Layer.effect(
            Worker.SkillMutationWorker,
            Effect.map(Worker.SkillMutationWorker, (realWorker) =>
              Worker.SkillMutationWorker.of({
                ...realWorker,
                verifyArchive: (archive) => {
                  verifyCalls.push(archive);
                  return realWorker.verifyArchive(archive);
                },
                dispatch: (job) =>
                  job.op === "listLeftovers" ? Effect.succeed([]) : realWorker.dispatch(job),
              }),
            ),
          ).pipe(Layer.provide(Layer.fresh(Worker.layer)));

          const images: Array<string | null> = ["pre-0", "pre-1"];
          const observer: Executor.SkillOperationObserver = {
            proveTargets: () => Effect.succeed([fakeProof()]),
            observeSteps: () => Effect.succeed([...images]),
            isSafePartialPrefix: () => true,
          };

          const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
          );
          const baseDeps = Layer.mergeAll(
            sqlLayer,
            ServerConfig.layerTest(root, baseDir),
            PlatformNodeCrypto.layer,
          ).pipe(Layer.provideMerge(trackingFsLayer), Layer.provideMerge(NodeServices.layer));
          const fullLayer = Executor.layer.pipe(
            Layer.provideMerge(Startup.layer),
            Layer.provideMerge(
              Layer.mergeAll(
                Journal.layer,
                Reviews.layer,
                realWorkerWrapped,
                Layer.succeed(Executor.SkillOperationExecutorConfig, {
                  startupInspectors: { update: observer },
                }),
              ),
            ),
            Layer.provideMerge(baseDeps),
          );

          const scope = yield* Scope.make();
          const ctx = yield* Layer.buildWithScope(fullLayer, scope);
          const sql = ctx.mapUnsafe.get(SqlClient.SqlClient.key) as SqlClient.SqlClient;
          const journal = ctx.mapUnsafe.get(
            Journal.SkillOperationJournal.key,
          ) as Journal.SkillOperationJournal["Service"];
          const reviews = ctx.mapUnsafe.get(
            Reviews.SkillOperationReviews.key,
          ) as Reviews.SkillOperationReviews["Service"];
          const executor = ctx.mapUnsafe.get(
            Executor.SkillOperationExecutor.key,
          ) as Executor.SkillOperationExecutor["Service"];

          yield* Effect.gen(function* () {
            yield* executor.classifyOnStart();
            const mapJournalError = (
              error: Effect.Error<
                ReturnType<Journal.SkillOperationJournal["Service"]["allocateCaptureSlot"]>
              >,
            ) =>
              new Executor.SkillOperationExecutorError({
                reason: error._tag === "SqlError" ? "storage-error" : error.reason,
              });
            const rev = yield* issueReview(reviews, { action: "update" });
            const res = yield* executor.execute({
              session: ordinarySession(),
              environmentId: ENV_ID,
              reviewId: rev.reviewId,
              requestId: SkillOperationRequestId.make(`req-live-tree-${variant}`),
              operationClass: "filesystem",
              direction: "forward",
              seal: () =>
                Effect.gen(function* () {
                  const slot = yield* journal.allocateCaptureSlot();
                  const stagedPath = path.join(slot.locator.directory.path, slot.locator.fileName);
                  const stageBytes =
                    variant === "foreign"
                      ? new TextEncoder().encode("NOT-A-T3SKARC-ARCHIVE")
                      : encoded.archive.bytes;
                  const stageDigest =
                    variant === "foreign" ? sha256Digest(stageBytes) : encoded.archive.sha256;
                  NodeFS.writeFileSync(stagedPath, stageBytes, { mode: 0o600 });
                  const st = NodeFS.lstatSync(stagedPath, { bigint: true });
                  const fileIdentity = { dev: st.dev, ino: st.ino };
                  yield* slot.recordCaptured(fileIdentity);
                  return makeSimplePlan({
                    kind: "update",
                    observer,
                    steps: [
                      {
                        preimage: "pre-0",
                        postimage: "post-0",
                        undo: {
                          kind: "staged-archive",
                          slot,
                          sha256: stageDigest,
                          byteLength: stageBytes.byteLength,
                          fileIdentity,
                        },
                        run: (opId) =>
                          Effect.sync(() => {
                            images[0] = "post-0";
                            const adoptedPath = path.join(undoRoot, opId, "0.bin");
                            if (variant === "truncated") {
                              NodeFS.truncateSync(
                                adoptedPath,
                                Math.max(1, encoded.archive.byteLength - 4),
                              );
                            } else if (variant === "wrong-digest") {
                              const tampered = Buffer.from(encoded.archive.bytes);
                              tampered[tampered.byteLength - 1] =
                                tampered[tampered.byteLength - 1]! ^ 0xff;
                              NodeFS.writeFileSync(adoptedPath, tampered, { mode: 0o600 });
                            }
                            return { kind: "done" as const, receipt: absentReceipt };
                          }),
                      },
                      {
                        preimage: "pre-1",
                        postimage: "post-1",
                        undo: null,
                        run: () =>
                          Effect.succeed({ kind: "conflict" as const, reason: "step-1-conflict" }),
                      },
                    ],
                  });
                }).pipe(Effect.mapError(mapJournalError)),
            });

            const expectedStatus = variant === "intact" ? "partial" : "repair-required";
            assert.strictEqual(res.receipt, "reserved", variant);
            assert.strictEqual(res.operation.status, expectedStatus, variant);
            assert.lengthOf(verifyCalls, 1, `verifyArchive called once for ${variant}`);
            assert.deepStrictEqual(
              archiveReads,
              [],
              `zero server-loop archive reads for ${variant}`,
            );

            const [claims] = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${res.operation.opId}
            `;
            if (variant === "intact") {
              assert.strictEqual(claims?.count, 0, "intact tree archive partial releases claim");
            } else {
              assert.isAbove(claims?.count ?? 0, 0, `${variant} archive must retain claim`);
            }
          }).pipe(Effect.ensuring(Scope.close(scope, Exit.void)));
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "permits observer-declared live quarantine slots during intermediate forward verification while rejecting them on final step and settlement",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-exec-live-slot-" });

        let activeLeftovers: Array<{
          readonly kind: "stage" | "quarantine" | "swap";
          readonly operationId: SkillOperationId;
        }> = [];
        let images = ["pre-0", "pre-1"];
        const worker = {
          dispatch: (job: { readonly op: string }) => {
            if (job.op === "listLeftovers") {
              return Effect.succeed([...activeLeftovers]);
            }
            return Effect.succeed({ kind: "absent" });
          },
        } as unknown as Worker.SkillMutationWorker["Service"];

        const observer: Executor.SkillOperationObserver = {
          proveTargets: () => Effect.succeed([fakeProof()]),
          expectedLiveSlots: (operation) =>
            operation.steps[0]?.state === "done" && operation.steps[1]?.state === "pending"
              ? ["quarantine"]
              : [],
          observeSteps: () => Effect.succeed([...images]),
          isSafePartialPrefix: () => true,
        };

        const dbPath = path.join(root, "statev2.sqlite");
        const baseDeps = Layer.mergeAll(
          NodeSqliteClient.layer({ filename: dbPath }),
          ServerConfig.layerTest(root, root),
          Layer.succeed(Worker.SkillMutationWorker, worker),
          Reviews.layer,
        );
        const fullLayer = Executor.layer.pipe(
          Layer.provideMerge(
            Startup.layer.pipe(
              Layer.provide(
                Layer.succeed(Executor.SkillOperationExecutorConfig, {
                  startupInspectors: { update: observer },
                }),
              ),
            ),
          ),
          Layer.provideMerge(Journal.layer),
          Layer.provideMerge(baseDeps),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations();
          const reviews = yield* Reviews.SkillOperationReviews;
          const executor = yield* Executor.SkillOperationExecutor;
          yield* executor.classifyOnStart();

          // 1. Happy path: step 0 creates quarantine slot, step 1 removes it -> applied.
          const revOk = yield* issueReview(reviews, { action: "update" });
          const resOk = yield* executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revOk.reviewId,
            requestId: SkillOperationRequestId.make("req-live-slot-ok"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  kind: "update",
                  observer,
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: (opId) =>
                        Effect.sync(() => {
                          activeLeftovers = [{ kind: "quarantine", operationId: opId }];
                          images = ["post-0", "pre-1"];
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                    {
                      preimage: "pre-1",
                      postimage: "post-1",
                      undo: null,
                      run: () =>
                        Effect.sync(() => {
                          activeLeftovers = [];
                          images = ["post-0", "post-1"];
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                  ],
                }),
              ),
          });
          assert.strictEqual(resOk.operation.status, "applied");

          // 2. Failure on step 1 while quarantine remains -> settlement NEVER allows live slots -> repair-required!
          activeLeftovers = [];
          images = ["pre-0", "pre-1"];
          const revFail = yield* issueReview(reviews, { action: "update" });
          const resFail = yield* executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revFail.reviewId,
            requestId: SkillOperationRequestId.make("req-live-slot-fail"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  kind: "update",
                  observer,
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: (opId) =>
                        Effect.sync(() => {
                          activeLeftovers = [{ kind: "quarantine", operationId: opId }];
                          images = ["post-0", "pre-1"];
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                    {
                      preimage: "pre-1",
                      postimage: "post-1",
                      undo: null,
                      run: () =>
                        Effect.succeed({ kind: "conflict" as const, reason: "step-1-failed" }),
                    },
                  ],
                }),
              ),
          });
          assert.strictEqual(resFail.operation.status, "repair-required");

          // Clear repair claim so next scenario can test unexpected stage slot.
          yield* sql`DELETE FROM skill_operation_claims WHERE op_id = ${resFail.operation.opId}`;
          yield* sql`UPDATE skill_operations SET status = 'retired' WHERE op_id = ${resFail.operation.opId}`;

          // 3. Unexpected stage slot during step 0 is rejected even during forward verification ->
          // step 0 marker must NOT commit and step 1 must NEVER be dispatched.
          activeLeftovers = [];
          images = ["pre-0", "pre-1"];
          let step1Dispatches = 0;
          const revStage = yield* issueReview(reviews, { action: "update" });
          const resStage = yield* executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revStage.reviewId,
            requestId: SkillOperationRequestId.make("req-live-slot-stage"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  kind: "update",
                  observer,
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: (opId) =>
                        Effect.sync(() => {
                          activeLeftovers = [
                            { kind: "quarantine", operationId: opId },
                            { kind: "stage", operationId: opId },
                          ];
                          images = ["post-0", "pre-1"];
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                    {
                      preimage: "pre-1",
                      postimage: "post-1",
                      undo: null,
                      run: () =>
                        Effect.sync(() => {
                          step1Dispatches += 1;
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                  ],
                }),
              ),
          });
          assert.strictEqual(resStage.operation.status, "repair-required");
          assert.strictEqual(step1Dispatches, 0);
          assert.deepStrictEqual(
            resStage.operation.steps.map((step) => step.state),
            ["pending", "pending"],
          );

          // Clear repair claim so final-candidate scenario can run on the same target.
          yield* sql`DELETE FROM skill_operation_claims WHERE op_id = ${resStage.operation.opId}`;
          yield* sql`UPDATE skill_operations SET status = 'retired' WHERE op_id = ${resStage.operation.opId}`;

          // 4. Final candidate with a remaining slot MUST be refused even when an observer
          // willingly declares that slot allowed on the final step.
          const willingFinalObserver: Executor.SkillOperationObserver = {
            ...observer,
            expectedLiveSlots: () => ["quarantine"],
          };
          activeLeftovers = [];
          images = ["pre-0", "pre-1"];
          const revFinalSlot = yield* issueReview(reviews, { action: "update" });
          const resFinalSlot = yield* executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revFinalSlot.reviewId,
            requestId: SkillOperationRequestId.make("req-live-slot-final"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  kind: "update",
                  observer: willingFinalObserver,
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: (opId) =>
                        Effect.sync(() => {
                          activeLeftovers = [{ kind: "quarantine", operationId: opId }];
                          images = ["post-0", "pre-1"];
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                    {
                      preimage: "pre-1",
                      postimage: "post-1",
                      undo: null,
                      run: () =>
                        Effect.sync(() => {
                          // Leave the quarantine slot behind on the final step!
                          images = ["post-0", "post-1"];
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                  ],
                }),
              ),
          });
          assert.strictEqual(resFinalSlot.operation.status, "repair-required");
          assert.deepStrictEqual(
            resFinalSlot.operation.steps.map((step) => step.state),
            ["done", "pending"],
          );
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "executes repair plans via finishRepair atomically with commitApplied and supports allowZeroTargets for verified-gone acknowledge (C4 part 3)",
    () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        let failCommitAppliedOnce = false;
        let step0Applied = false;
        let leftoverCalls = 0;

        const h = yield* makeHarness({
          worker: {
            dispatch: (job) => {
              if (job.op === "listLeftovers") {
                leftoverCalls += 1;
                return Effect.succeed([]);
              }
              return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
            },
          },
          wrapJournal: (real) => ({
            ...real,
            markStepDone: (opId, ord, r) => {
              events.push(`markStepDone:${ord}`);
              return real.markStepDone(opId, ord, r);
            },
            finish: (opId, status, details) => {
              events.push(`finish:${status}`);
              return real.finish(opId, status, details);
            },
            finishRepair: (repairId, originalId, disposition, priorRepairId, details) => {
              events.push(`finishRepair:${disposition}:${priorRepairId ?? "none"}`);
              return real.finishRepair(repairId, originalId, disposition, priorRepairId, details);
            },
          }),
        });
        yield* h.executor.classifyOnStart();

        // Seed parent in repair-required.
        const parentTarget = SkillOperationTargetIdentity.make("skill:v1:exec-repair-parent");
        const parentClaim = defaultClaim("exec-repair-leaf");
        const parentReserved = yield* h.journal.reserve(
          {
            issuerSessionId: SESSION_1,
            requestId: SkillOperationRequestId.make("req-exec-repair-parent"),
            targetIdentity: parentTarget,
            kind: "update",
            preconditionDigest: DIGEST_1,
            plan: {
              executorVersion: 1,
              reviewIdDigest: `sha256:${"b".repeat(64)}`,
              direction: "forward",
              operationClass: "filesystem",
              action: "update",
              plan: { role: "parent" },
            },
            steps: [{ preimage: "p-pre", postimage: "p-post", undo: null }],
          },
          {
            projectId: null,
            claims: [parentClaim],
            checkLive: Effect.succeed(true),
          },
        );
        yield* h.journal.finish(parentReserved.operation.opId, "repair-required");

        // 1. Missing repairFinishDisposition on direction="repair" refuses invalid-plan before reserve.
        const repairTarget = SkillOperationTargetIdentity.make(
          `skill:repair:v1:fs:${parentReserved.operation.opId}`,
        );
        const revMissingDisp = yield* issueReview(h.reviews, {
          action: "repair-copy",
          evidence: { targetIdentity: repairTarget, version: "v1" },
        });
        const errMissingDisp = yield* Effect.flip(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: revMissingDisp.reviewId,
            requestId: SkillOperationRequestId.make("req-exec-repair-missing-disp"),
            operationClass: "filesystem",
            direction: "repair",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  kind: "update",
                  targetIdentity: repairTarget,
                  claims: [parentClaim],
                  related: { opId: parentReserved.operation.opId, purpose: "repair" },
                }),
              ),
          }),
        );
        assert.strictEqual(errMissingDisp.reason, "invalid-plan");

        // 2. commitApplied failure rolls back markStepDone and does not call finishRepair;
        // repair settles repair-required because disk already changed to post-0.
        events.length = 0;
        failCommitAppliedOnce = true;
        step0Applied = false;
        const revFailCas = yield* issueReview(h.reviews, {
          action: "repair-copy",
          evidence: { targetIdentity: repairTarget, version: "v1" },
        });
        const resFailCas = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revFailCas.reviewId,
          requestId: SkillOperationRequestId.make("req-exec-repair-fail-cas"),
          operationClass: "filesystem",
          direction: "repair",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                kind: "update",
                targetIdentity: repairTarget,
                claims: [parentClaim],
                related: { opId: parentReserved.operation.opId, purpose: "repair" },
                repairFinishDisposition: "restored",
                observer: {
                  proveTargets: () => Effect.succeed([fakeProof("exec-repair-leaf")]),
                  observeSteps: () => Effect.succeed([step0Applied ? "post-0" : "pre-0"]),
                },
                steps: [
                  {
                    preimage: "pre-0",
                    postimage: "post-0",
                    undo: null,
                    run: () =>
                      Effect.sync(() => {
                        step0Applied = true;
                        return { kind: "done" as const, receipt: absentReceipt };
                      }),
                  },
                ],
                commitApplied: () => {
                  events.push("commitApplied");
                  if (failCommitAppliedOnce) {
                    failCommitAppliedOnce = false;
                    return Effect.fail(
                      new Executor.SkillOperationSettlementError({
                        reason: "placement-conflict",
                      }),
                    );
                  }
                  return Effect.void;
                },
              }),
            ),
        });
        assert.strictEqual(resFailCas.operation.status, "repair-required");
        assert.strictEqual(resFailCas.operation.steps[0]?.state, "pending");
        assert.strictEqual(
          (yield* h.journal.findById(parentReserved.operation.opId, { includePaths: false }))
            ?.status,
          "repair-required",
        );
        assert.deepStrictEqual(events, [
          "markStepDone:0",
          "commitApplied",
          "finish:repair-required",
        ]);

        // 3. Verified-gone acknowledge with allowZeroTargets covers parent + priorRepairId without
        // calling listLeftovers and finishes via finishRepair("checkout-gone", priorRepairId).
        events.length = 0;
        leftoverCalls = 0;
        let ackMarked = false;
        const ackTarget = SkillOperationTargetIdentity.make(
          `skill:repair:v1:ack:${parentReserved.operation.opId}:${resFailCas.operation.opId}`,
        );
        const revAckGone = yield* issueReview(h.reviews, {
          action: "repair-copy",
          evidence: { targetIdentity: ackTarget, version: "v1" },
        });
        const resAckGone = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: revAckGone.reviewId,
          requestId: SkillOperationRequestId.make("req-exec-repair-ack-gone"),
          operationClass: "filesystem",
          direction: "repair",
          seal: () =>
            Effect.succeed(
              makeSimplePlan({
                kind: "update",
                targetIdentity: ackTarget,
                claims: [parentClaim],
                related: {
                  opId: parentReserved.operation.opId,
                  purpose: "repair",
                  mode: "acknowledge",
                  priorRepairId: resFailCas.operation.opId,
                },
                repairFinishDisposition: "checkout-gone",
                observer: {
                  allowZeroTargets: () => true,
                  proveTargets: () => Effect.succeed([]),
                  observeSteps: (_op, targets) => {
                    assert.lengthOf(targets, 0);
                    return Effect.succeed([ackMarked ? "ack-done" : "ack-pending"]);
                  },
                },
                steps: [
                  {
                    preimage: "ack-pending",
                    postimage: "ack-done",
                    undo: null,
                    run: () =>
                      Effect.sync(() => {
                        ackMarked = true;
                        return {
                          kind: "done" as const,
                          receipt: {
                            version: 1 as const,
                            kind: "repair-ack" as const,
                            disposition: "checkout-gone" as const,
                            placementId: null,
                          },
                        };
                      }),
                  },
                ],
                commitApplied: () => {
                  events.push("commitApplied");
                  return Effect.void;
                },
              }),
            ),
        });
        assert.strictEqual(resAckGone.operation.status, "applied");
        assert.strictEqual(leftoverCalls, 0);
        assert.deepStrictEqual(events, [
          "markStepDone:0",
          "commitApplied",
          `finishRepair:checkout-gone:${resFailCas.operation.opId}`,
        ]);
        assert.strictEqual(
          (yield* h.journal.findById(parentReserved.operation.opId, { includePaths: false }))
            ?.status,
          "retired",
        );
        assert.strictEqual(
          (yield* h.journal.findById(resFailCas.operation.opId, { includePaths: false }))?.status,
          "retired",
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "enforces nonwaiting maintenance permit mutual exclusion, preserves reviews on busy, and releases on failure, defect, and interrupt (C4 part 4)",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();

        // 1. Before startup settles ready, maintenance permit is unavailable without running callback.
        let ranBeforeReady = false;
        const beforeReady = yield* h.executor.withMaintenancePermit(
          Effect.sync(() => {
            ranBeforeReady = true;
            return "never";
          }),
        );
        assert.deepStrictEqual(beforeReady, { kind: "unavailable" });
        assert.isFalse(ranBeforeReady);

        yield* h.executor.classifyOnStart();

        // 2. Idle & ready: acquires without taking any review and returns callback value.
        const idleAcquired = yield* h.executor.withMaintenancePermit(Effect.succeed("cleaned"));
        assert.deepStrictEqual(idleAcquired, { kind: "acquired", value: "cleaned" });

        // 3. While an operation executes, maintenance permit returns busy immediately without waiting.
        const stepEntered = yield* Deferred.make<void>();
        const allowStepFinish = yield* Deferred.make<void>();
        const opTarget = SkillOperationTargetIdentity.make("skill:v1:maint-permit-op-1");
        const opReview = yield* issueReview(h.reviews, {
          action: "install-copy",
          evidence: { targetIdentity: opTarget, version: "v1" },
        });
        const runningOpFiber = yield* Effect.forkChild(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: opReview.reviewId,
            requestId: SkillOperationRequestId.make("req-maint-op-running"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () =>
              Effect.succeed(
                makeSimplePlan({
                  targetIdentity: opTarget,
                  steps: [
                    {
                      preimage: "pre-0",
                      postimage: "post-0",
                      undo: null,
                      run: () =>
                        Effect.gen(function* () {
                          yield* Deferred.succeed(stepEntered, undefined);
                          yield* Deferred.await(allowStepFinish);
                          return { kind: "done" as const, receipt: absentReceipt };
                        }),
                    },
                  ],
                }),
              ),
          }),
        );

        yield* Deferred.await(stepEntered);
        let ranWhileOpActive = false;
        const whileOpActive = yield* h.executor.withMaintenancePermit(
          Effect.sync(() => {
            ranWhileOpActive = true;
            return "nope";
          }),
        );
        assert.deepStrictEqual(whileOpActive, { kind: "busy" });
        assert.isFalse(ranWhileOpActive);

        yield* Deferred.succeed(allowStepFinish, undefined);
        const completedOp = yield* Fiber.join(runningOpFiber);
        assert.strictEqual(completedOp.operation.status, "applied");

        // 4. While maintenance holds the permit:
        //    - incoming operation fails immediately with typed busy, leaving its review valid;
        //    - second maintenance permit fails immediately with busy;
        //    - read-only replay of an already-persisted operation still succeeds.
        const maintEntered = yield* Deferred.make<void>();
        const releaseMaint = yield* Deferred.make<void>();
        const maintFiber = yield* Effect.forkChild(
          h.executor.withMaintenancePermit(
            Effect.gen(function* () {
              yield* Deferred.succeed(maintEntered, undefined);
              yield* Deferred.await(releaseMaint);
              return "removed";
            }),
          ),
        );
        yield* Deferred.await(maintEntered);

        const secondTarget = SkillOperationTargetIdentity.make("skill:v1:maint-permit-op-2");
        const secondReview = yield* issueReview(h.reviews, {
          action: "install-copy",
          evidence: { targetIdentity: secondTarget, version: "v1" },
        });
        let secondSealCalled = false;
        const busyDuringMaint = yield* Effect.flip(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: secondReview.reviewId,
            requestId: SkillOperationRequestId.make("req-maint-blocked-op"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () => {
              secondSealCalled = true;
              return Effect.succeed(makeSimplePlan({ targetIdentity: secondTarget }));
            },
          }),
        );
        assert.strictEqual(busyDuringMaint.reason, "busy");
        assert.isFalse(secondSealCalled);

        const concurrentMaint = yield* h.executor.withMaintenancePermit(Effect.succeed("nested"));
        assert.deepStrictEqual(concurrentMaint, { kind: "busy" });

        const replayDuringMaint = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: opReview.reviewId,
          requestId: SkillOperationRequestId.make("req-maint-op-running"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.die("replay must not call seal"),
        });
        assert.strictEqual(replayDuringMaint.receipt, "existing");
        assert.strictEqual(replayDuringMaint.operation.opId, completedOp.operation.opId);

        yield* Deferred.succeed(releaseMaint, undefined);
        const maintResult = yield* Fiber.join(maintFiber);
        assert.deepStrictEqual(maintResult, { kind: "acquired", value: "removed" });

        // The review preserved from the busy refusal succeeds once maintenance returns.
        const afterMaintOp = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: secondReview.reviewId,
          requestId: SkillOperationRequestId.make("req-maint-blocked-op"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(makeSimplePlan({ targetIdentity: secondTarget })),
        });
        assert.strictEqual(afterMaintOp.receipt, "reserved");
        assert.strictEqual(afterMaintOp.operation.status, "applied");

        // 5. Permit is released unconditionally on typed failure, thrown defect, and interruption.
        const typedFailure = yield* Effect.flip(
          h.executor.withMaintenancePermit(Effect.fail("removal-failed" as const)),
        );
        assert.strictEqual(typedFailure, "removal-failed");
        assert.deepStrictEqual(
          yield* h.executor.withMaintenancePermit(Effect.succeed("after-typed-failure")),
          { kind: "acquired", value: "after-typed-failure" },
        );

        const defectExit = yield* Effect.exit(
          h.executor.withMaintenancePermit(
            Effect.sync(() => {
              throw new Error("removal-threw");
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(defectExit));
        assert.deepStrictEqual(
          yield* h.executor.withMaintenancePermit(Effect.succeed("after-defect")),
          { kind: "acquired", value: "after-defect" },
        );

        const interruptEntered = yield* Deferred.make<void>();
        const interruptFiber = yield* Effect.forkChild(
          h.executor.withMaintenancePermit(
            Effect.gen(function* () {
              yield* Deferred.succeed(interruptEntered, undefined);
              return yield* Effect.never;
            }),
          ),
        );
        yield* Deferred.await(interruptEntered);
        yield* Fiber.interrupt(interruptFiber);
        assert.deepStrictEqual(
          yield* h.executor.withMaintenancePermit(Effect.succeed("after-interrupt")),
          { kind: "acquired", value: "after-interrupt" },
        );

        // 6. Operation paused in prepare (after peek, before admit) gets busy when maintenance
        //    takes the permit in the middle, and its review remains valid.
        const prepEntered = yield* Deferred.make<void>();
        const releasePrep = yield* Deferred.make<void>();
        const prepTarget = SkillOperationTargetIdentity.make("skill:v1:maint-permit-op-prepare");
        const prepReview = yield* issueReview(h.reviews, {
          action: "install-copy",
          evidence: { targetIdentity: prepTarget, version: "v1" },
        });
        const prepFiber = yield* Effect.forkChild(
          h.executor.execute({
            session: ordinarySession(),
            environmentId: ENV_ID,
            reviewId: prepReview.reviewId,
            requestId: SkillOperationRequestId.make("req-maint-prepare-race"),
            operationClass: "filesystem",
            direction: "forward",
            prepare: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(prepEntered, undefined);
                yield* Deferred.await(releasePrep);
              }),
            seal: () => Effect.succeed(makeSimplePlan({ targetIdentity: prepTarget })),
          }),
        );
        yield* Deferred.await(prepEntered);

        const maintDuringPrepEntered = yield* Deferred.make<void>();
        const releaseMaintDuringPrep = yield* Deferred.make<void>();
        const maintDuringPrepFiber = yield* Effect.forkChild(
          h.executor.withMaintenancePermit(
            Effect.gen(function* () {
              yield* Deferred.succeed(maintDuringPrepEntered, undefined);
              yield* Deferred.await(releaseMaintDuringPrep);
              return "held-across-prepare";
            }),
          ),
        );
        yield* Deferred.await(maintDuringPrepEntered);
        yield* Deferred.succeed(releasePrep, undefined);
        const prepRaceError = yield* Effect.flip(Fiber.join(prepFiber));
        assert.strictEqual(prepRaceError.reason, "busy");
        yield* Deferred.succeed(releaseMaintDuringPrep, undefined);
        assert.deepStrictEqual(yield* Fiber.join(maintDuringPrepFiber), {
          kind: "acquired",
          value: "held-across-prepare",
        });

        const retryAfterPrepRace = yield* h.executor.execute({
          session: ordinarySession(),
          environmentId: ENV_ID,
          reviewId: prepReview.reviewId,
          requestId: SkillOperationRequestId.make("req-maint-prepare-race"),
          operationClass: "filesystem",
          direction: "forward",
          seal: () => Effect.succeed(makeSimplePlan({ targetIdentity: prepTarget })),
        });
        assert.strictEqual(retryAfterPrepRace.operation.status, "applied");

        // 7. After stop(), maintenance permit returns unavailable without running callback.
        yield* h.executor.stop();
        let ranAfterStop = false;
        const afterStop = yield* h.executor.withMaintenancePermit(
          Effect.sync(() => {
            ranAfterStop = true;
            return "stopped";
          }),
        );
        assert.deepStrictEqual(afterStop, { kind: "unavailable" });
        assert.isFalse(ranAfterStop);

        // 8. When startup settles unavailable (storage prevented classification), permit is unavailable.
        const unavailableHarness = yield* makeHarness({
          wrapJournal: (base) => ({
            ...base,
            classifyOnStart: () =>
              Effect.fail(
                new SqlError.SqlError({
                  reason: new SqlError.UnknownError({
                    cause: new Error("startup sql error"),
                    message: "startup sql error",
                  }),
                }),
              ),
          }),
        });
        const unavailableReport = yield* unavailableHarness.executor.classifyOnStart();
        assert.strictEqual(unavailableReport.readiness, "unavailable");
        let ranWhenUnavailable = false;
        const whenUnavailable = yield* unavailableHarness.executor.withMaintenancePermit(
          Effect.sync(() => {
            ranWhenUnavailable = true;
            return "never";
          }),
        );
        assert.deepStrictEqual(whenUnavailable, { kind: "unavailable" });
        assert.isFalse(ranWhenUnavailable);
      }).pipe(Effect.provide(runLayer)),
  );
});
