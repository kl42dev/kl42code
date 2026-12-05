// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous fixture inspection for real-worker and interruption tests.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  SkillOperationRefusalReason,
  SkillOperationRequestId,
} from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as Worker from "./SkillMutationWorker.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import {
  FULL_SCOPES,
  isSupportedPosixHost,
  makeSetupHarness,
  makeSqlFailure,
  ordinarySession,
  PRIMARY_PROJECT_ID,
  PRIMARY_SESSION_ID,
  READ_ONLY_SCOPES,
  SECONDARY_SESSION_ID,
  TEST_ENVIRONMENT_ID,
} from "./skillSetup.fixture.ts";

describe("skillSetup", () => {
  it.live(
    "runs full Setup and Undo Setup through the real worker child with umask 027 and atomic undo recording",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!(yield* isSupportedPosixHost)) return;
          const fixture = yield* makeSetupHarness({
            initGit: true,
            useRealWorker: true,
            workerLaunchUmask027: true,
          });
          const session = ordinarySession();
          const platform = yield* HostProcess.Platform;
          if (platform === "linux") {
            NodeFS.chmodSync(fixture.repository, 0o2775);
          }

          const preview = yield* fixture.setup.previewSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination: { kind: "registered", projectId: PRIMARY_PROJECT_ID },
            includeClaudeAlias: true,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;
          assert.deepStrictEqual(preview.steps, [
            "create-agents",
            "create-agents-skills",
            "create-claude",
            "create-claude-skills",
          ]);
          assert.deepStrictEqual(preview.wirePreview.action, { kind: "setup" });
          assert.propertyVal(preview.wirePreview, "reviewId", preview.reviewId);
          assert.propertyVal(preview.wirePreview, "expiresAt", preview.expiresAt);
          assert.deepStrictEqual(preview.wirePreview.undo, { available: true });
          assert.deepStrictEqual(preview.wirePreview.readiness, []);
          assert.notProperty(preview.wirePreview, "setupAcknowledgement");
          assert.deepStrictEqual(
            preview.wirePreview.targets.map(({ path, before, after, gitEffect }) => [
              path,
              before.entryKind,
              after.entryKind,
              gitEffect,
            ]),
            [
              [fixture.path.join(fixture.repository, ".agents"), "absent", "directory", "none"],
              [
                fixture.path.join(fixture.repository, ".agents/skills"),
                "absent",
                "directory",
                "none",
              ],
              [fixture.path.join(fixture.repository, ".claude"), "absent", "directory", "none"],
              [
                fixture.path.join(fixture.repository, ".claude/skills"),
                "absent",
                "link",
                "stageable-alias",
              ],
            ],
          );
          assert.isNull(preview.wirePreview.targets[3]!.after.treeFingerprint);
          assert.lengthOf(fixture.workerEvents, 0);

          const applied = yield* fixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-real-setup"),
          });
          assert.strictEqual(applied.receipt, "reserved");
          assert.strictEqual(applied.operation.status, "applied");
          assert.lengthOf(applied.operation.steps, 4);
          for (const step of applied.operation.steps) {
            assert.strictEqual(step.state, "done");
            assert.strictEqual(step.receipt?.kind, "setup");
          }

          const expectedMaskBits = platform === "linux" ? 0o2750 : 0o750;
          const modeMask = platform === "linux" ? 0o2777 : 0o777;
          for (const relativeDirectory of [".agents", ".agents/skills", ".claude"]) {
            assert.strictEqual(
              NodeFS.lstatSync(fixture.path.join(fixture.repository, relativeDirectory)).mode &
                modeMask,
              expectedMaskBits,
            );
          }
          assert.strictEqual(
            NodeFS.readlinkSync(fixture.path.join(fixture.repository, ".claude", "skills")),
            "../.agents/skills",
          );
          const unchanged = yield* fixture.setup.previewSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination: { kind: "registered", projectId: PRIMARY_PROJECT_ID },
            includeClaudeAlias: false,
          });
          assert.strictEqual(unchanged.status, "already-satisfied");
          assert.notProperty(unchanged, "reviewId");

          const settledBeforeReplay = fixture.workerEvents.filter(
            (event) => event.type === "settled",
          ).length;
          const replay = yield* fixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-real-setup"),
          });
          assert.strictEqual(replay.receipt, "existing");
          assert.strictEqual(replay.operation.opId, applied.operation.opId);
          assert.strictEqual(
            fixture.workerEvents.filter((event) => event.type === "settled").length,
            settledBeforeReplay,
          );

          const otherSession = ordinarySession(SECONDARY_SESSION_ID);
          const undoPreview = yield* fixture.setup.previewUndoSetup({
            session: otherSession,
            environmentId: TEST_ENVIRONMENT_ID,
            opId: applied.operation.opId,
          });
          assert.strictEqual(undoPreview.status, "ready");
          if (undoPreview.status !== "ready") return;
          assert.deepStrictEqual(undoPreview.steps, [
            "remove-claude-skills",
            "remove-claude",
            "remove-agents-skills",
            "remove-agents",
          ]);
          assert.notProperty(undoPreview.wirePreview, "setupAcknowledgement");
          assert.deepStrictEqual(undoPreview.wirePreview.undo, {
            available: false,
            reason: "undo-unavailable",
          });
          assert.strictEqual(undoPreview.wirePreview.direction, "undo");
          assert.strictEqual(undoPreview.wirePreview.targets[0]!.gitEffect, "stageable-alias");

          const undone = yield* fixture.setup.applyUndoSetup({
            session: otherSession,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: undoPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-real-undo"),
          });
          assert.strictEqual(undone.operation.status, "applied");
          assert.strictEqual(undone.operation.undoOfOpId, applied.operation.opId);
          for (const step of undone.operation.steps) {
            assert.strictEqual(step.state, "done");
            assert.deepStrictEqual(step.receipt, { version: 1, kind: "absent" });
          }
          assert.isFalse(NodeFS.existsSync(fixture.path.join(fixture.repository, ".agents")));
          assert.isFalse(NodeFS.existsSync(fixture.path.join(fixture.repository, ".claude")));

          const originalAfterUndo = yield* fixture.journal.findById(applied.operation.opId, {
            includePaths: true,
          });
          assert.strictEqual(originalAfterUndo?.undoneByOpId, undone.operation.opId);

          assert.deepStrictEqual(
            yield* fixture.setup.previewUndoSetup({
              session: otherSession,
              environmentId: TEST_ENVIRONMENT_ID,
              opId: applied.operation.opId,
            }),
            { status: "refused", reason: "already-undone" },
          );

          const spawns = fixture.workerEvents.filter((event) => event.type === "spawn");
          assert.lengthOf(spawns, 1);
          assert.strictEqual(spawns[0]!.copyMaskProbes, 1);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("enforces authority, write scopes, and TestClock review expiry", () =>
    Effect.gen(function* () {
      if (!(yield* isSupportedPosixHost)) return;
      const fixture = yield* makeSetupHarness({ initGit: true });
      const registeredDestination = {
        kind: "registered",
        projectId: PRIMARY_PROJECT_ID,
      } as const;

      for (const [authority, expectedReason] of [
        ["viewer", "team-host"],
        ["trusted-operator", "team-host"],
        ["peer-link", "route-forbidden"],
      ] as const) {
        const refused = yield* fixture.setup.previewSetup({
          session: { sessionId: PRIMARY_SESSION_ID, scopes: FULL_SCOPES, authority },
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.deepStrictEqual(refused, { status: "refused", reason: expectedReason });
      }

      const readOnlySession = ordinarySession(PRIMARY_SESSION_ID, READ_ONLY_SCOPES);
      const readOnlyPreview = yield* fixture.setup.previewSetup({
        session: readOnlySession,
        environmentId: TEST_ENVIRONMENT_ID,
        destination: registeredDestination,
        includeClaudeAlias: false,
      });
      assert.strictEqual(readOnlyPreview.status, "ready");
      if (readOnlyPreview.status !== "ready") return;
      const scopeError = yield* Effect.flip(
        fixture.setup.applySetup({
          session: readOnlySession,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: readOnlyPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-read-only-apply"),
        }),
      );
      assert.strictEqual(scopeError.reason, "scope-required");

      const fullSession = ordinarySession();
      const expiringPreview = yield* fixture.setup.previewSetup({
        session: fullSession,
        environmentId: TEST_ENVIRONMENT_ID,
        destination: registeredDestination,
        includeClaudeAlias: false,
      });
      assert.strictEqual(expiringPreview.status, "ready");
      if (expiringPreview.status !== "ready") return;
      yield* TestClock.adjust(Duration.millis(Reviews.SKILL_REVIEW_TTL_MS + 1));
      const expiredError = yield* Effect.flip(
        fixture.setup.applySetup({
          session: fullSession,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: expiringPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-expired"),
        }),
      );
      assert.strictEqual(expiredError.reason, "review-expired");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "handles every executor interruption point: before reserve, at COMMIT cut, between effect and marker, at finish, and worker delivery loss",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        // 1. Failure BEFORE reserve: leaves no row, no disk effect, retry answers review-used.
        const beforeReserveFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            reserve: () => Effect.fail(makeSqlFailure("fail before reserve")),
          }),
        });
        const beforeReservePreview = yield* beforeReserveFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(beforeReservePreview.status, "ready");
        if (beforeReservePreview.status !== "ready") return;
        const beforeReserveRequestId = SkillOperationRequestId.make("req-cut-before-reserve");
        const beforeReserveExit = yield* Effect.exit(
          beforeReserveFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: beforeReservePreview.reviewId,
            requestId: beforeReserveRequestId,
          }),
        );
        assert.isTrue(Exit.isFailure(beforeReserveExit));
        const beforeReserveRetryError = yield* Effect.flip(
          beforeReserveFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: beforeReservePreview.reviewId,
            requestId: beforeReserveRequestId,
          }),
        );
        assert.strictEqual(beforeReserveRetryError.reason, "review-used");
        assert.isUndefined(
          yield* beforeReserveFixture.journal.findByRequest(
            PRIMARY_SESSION_ID,
            beforeReserveRequestId,
          ),
        );
        assert.isFalse(
          NodeFS.existsSync(
            beforeReserveFixture.path.join(beforeReserveFixture.repository, ".agents"),
          ),
        );

        // 2. Failure AT the COMMIT cut: reserve commits then delivery fails -> conflict, retry returns existing with 0 writes.
        let commitCutWorkerCreates = 0;
        const commitCutFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            reserve: (input, admission) =>
              Effect.andThen(
                base.reserve(input, admission),
                Effect.fail(makeSqlFailure("delivery cut after COMMIT")),
              ),
          }),
          wrapWorker: (base) => ({
            ...base,
            createSetupParent: (proof, expected) => {
              commitCutWorkerCreates += 1;
              return base.createSetupParent(proof, expected);
            },
          }),
        });
        const commitCutPreview = yield* commitCutFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: true,
        });
        assert.strictEqual(commitCutPreview.status, "ready");
        if (commitCutPreview.status !== "ready") return;
        const commitCutRequestId = SkillOperationRequestId.make("req-commit-cut");
        const commitCutError = yield* Effect.flip(
          commitCutFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: commitCutPreview.reviewId,
            requestId: commitCutRequestId,
          }),
        );
        assert.isFalse(
          SkillOperationRefusalReason.literals.includes(commitCutError.reason as never),
        );
        assert.strictEqual(commitCutWorkerCreates, 0);

        const commitCutRetry = yield* commitCutFixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: commitCutPreview.reviewId,
          requestId: commitCutRequestId,
        });
        assert.strictEqual(commitCutRetry.receipt, "existing");
        assert.strictEqual(commitCutRetry.operation.status, "conflict");
        assert.strictEqual(commitCutRetry.operation.finishDetails?.reason, "reserve-cut-unchanged");
        assert.strictEqual(commitCutWorkerCreates, 0);

        // 3a. Transient failure BETWEEN effect and marker: settle observes unmarked .agents live -> repair-required (R-79).
        const transientMarkerFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            markStepDone: (opId, ordinal, receipt) =>
              ordinal === 0
                ? Effect.fail(makeSqlFailure("transient failure before step 0 marker"))
                : base.markStepDone(opId, ordinal, receipt),
          }),
        });
        const transientMarkerPreview = yield* transientMarkerFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(transientMarkerPreview.status, "ready");
        if (transientMarkerPreview.status !== "ready") return;
        const transientMarkerResult = yield* transientMarkerFixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: transientMarkerPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-between-effect-marker-transient"),
        });
        assert.strictEqual(transientMarkerResult.operation.status, "repair-required");
        assert.strictEqual(transientMarkerResult.operation.steps[0]?.state, "pending");
        assert.isTrue(
          NodeFS.existsSync(
            transientMarkerFixture.path.join(transientMarkerFixture.repository, ".agents"),
          ),
        );

        // 3b. Persistent SQLite outage BETWEEN effect and marker: storage-error naming opId, row left pending, startup classifies repair-required (R-79).
        let markerOutageStarted = false;
        const betweenMarkerFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            markStepDone: (opId, ordinal, receipt) => {
              if (ordinal === 0) {
                markerOutageStarted = true;
                return Effect.fail(makeSqlFailure("crash before step 0 marker"));
              }
              return base.markStepDone(opId, ordinal, receipt);
            },
            finish: (opId, status, details) =>
              markerOutageStarted
                ? Effect.fail(makeSqlFailure("crash persists during settlement finish"))
                : base.finish(opId, status, details),
          }),
        });
        const betweenMarkerPreview = yield* betweenMarkerFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(betweenMarkerPreview.status, "ready");
        if (betweenMarkerPreview.status !== "ready") return;
        const betweenMarkerRequestId = SkillOperationRequestId.make("req-between-effect-marker");
        const betweenMarkerError = yield* Effect.flip(
          betweenMarkerFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: betweenMarkerPreview.reviewId,
            requestId: betweenMarkerRequestId,
          }),
        );
        assert.strictEqual(betweenMarkerError.reason, "storage-error");
        assert.isTrue(
          NodeFS.existsSync(
            betweenMarkerFixture.path.join(betweenMarkerFixture.repository, ".agents"),
          ),
        );
        const pendingBetween = yield* betweenMarkerFixture.journal.findByRequest(
          PRIMARY_SESSION_ID,
          betweenMarkerRequestId,
        );
        assert.strictEqual(pendingBetween?.status, "pending");
        assert.strictEqual(betweenMarkerError.opId, pendingBetween?.opId);
        assert.strictEqual(pendingBetween?.steps[0]?.state, "pending");

        const betweenRestartFixture = yield* makeSetupHarness({
          root: betweenMarkerFixture.root,
          home: betweenMarkerFixture.home,
          repository: betweenMarkerFixture.repository,
          baseDir: betweenMarkerFixture.baseDir,
          dbPath: betweenMarkerFixture.dbPath,
          skipStart: true,
        });
        const reportBetween = yield* betweenRestartFixture.startup.classifyOnStart();
        assert.strictEqual(reportBetween.readiness, "ready");
        assert.deepStrictEqual(reportBetween.outcomes, [
          { opId: pendingBetween!.opId, status: "repair-required" },
        ]);

        // 4. Persistent SQLite outage AT final finish: unmarked .agents/skills -> storage-error naming opId, startup classifies repair-required (R-71).
        let finishOutageStarted = false;
        const finishCrashFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            finish: (opId, status, details) => {
              if (status === "applied" || finishOutageStarted) {
                finishOutageStarted = true;
                return Effect.fail(makeSqlFailure("crash at final finish"));
              }
              return base.finish(opId, status, details);
            },
          }),
        });
        const finishCrashPreview = yield* finishCrashFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(finishCrashPreview.status, "ready");
        if (finishCrashPreview.status !== "ready") return;
        const finishCrashRequestId = SkillOperationRequestId.make("req-at-finish");
        const finishCrashError = yield* Effect.flip(
          finishCrashFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: finishCrashPreview.reviewId,
            requestId: finishCrashRequestId,
          }),
        );
        assert.strictEqual(finishCrashError.reason, "storage-error");
        assert.isTrue(
          NodeFS.existsSync(
            finishCrashFixture.path.join(finishCrashFixture.repository, ".agents", "skills"),
          ),
        );
        const pendingFinish = yield* finishCrashFixture.journal.findByRequest(
          PRIMARY_SESSION_ID,
          finishCrashRequestId,
        );
        assert.strictEqual(pendingFinish?.status, "pending");
        assert.strictEqual(finishCrashError.opId, pendingFinish?.opId);
        assert.strictEqual(pendingFinish?.steps[0]?.state, "done");
        assert.strictEqual(pendingFinish?.steps[1]?.state, "pending");

        const finishRestartFixture = yield* makeSetupHarness({
          root: finishCrashFixture.root,
          home: finishCrashFixture.home,
          repository: finishCrashFixture.repository,
          baseDir: finishCrashFixture.baseDir,
          dbPath: finishCrashFixture.dbPath,
          skipStart: true,
        });
        const reportFinish = yield* finishRestartFixture.startup.classifyOnStart();
        assert.deepStrictEqual(reportFinish.outcomes, [
          { opId: pendingFinish!.opId, status: "repair-required" },
        ]);

        // 5. Worker delivery failures: never resend.
        for (const [scenarioName, workerReason, mutateBeforeFail, expectedStatus] of [
          ["worker-lost-unchanged", "worker-lost", false, "conflict"],
          ["worker-lost-mutated", "worker-lost", true, "repair-required"],
          ["result-undeliverable-unchanged", "result-undeliverable", false, "conflict"],
          ["result-undeliverable-mutated", "result-undeliverable", true, "repair-required"],
          ["message-too-large", "message-too-large", false, "conflict"],
        ] as const) {
          let createCalls = 0;
          const deliveryFixture = yield* makeSetupHarness({
            initGit: true,
            wrapWorker: (base) => ({
              ...base,
              createSetupParent: (proof, expected) =>
                Effect.gen(function* () {
                  createCalls += 1;
                  if (mutateBeforeFail) {
                    yield* base.createSetupParent(proof, expected);
                  }
                  return yield* new Worker.SkillMutationWorkerError({ reason: workerReason });
                }),
            }),
          });
          const preview = yield* deliveryFixture.setup.previewSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination: registeredDestination,
            includeClaudeAlias: false,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;
          const result = yield* deliveryFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make(`req-${scenarioName}`),
          });
          assert.strictEqual(createCalls, 1, `${scenarioName} must never resend`);
          assert.strictEqual(result.operation.status, expectedStatus, scenarioName);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps claims in repair-required when a marked Setup prefix drifts or a worker effect no longer maps to the reviewed names (R-55)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        // 1. Marked forward prefix drifts before step 1 conflict: move .agents after step 0 marker commits -> repair-required, claims kept.
        let driftedRepoPath = "";
        const driftedPrefixFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            markStepDone: (opId, ordinal, receipt) =>
              Effect.tap(base.markStepDone(opId, ordinal, receipt), () =>
                Effect.sync(() => {
                  if (ordinal === 0) {
                    NodeFS.renameSync(
                      `${driftedRepoPath}/.agents`,
                      `${driftedRepoPath}/.agents-moved-after-marker`,
                    );
                  }
                }),
              ),
          }),
        });
        driftedRepoPath = driftedPrefixFixture.repository;
        const driftedPreview = yield* driftedPrefixFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(driftedPreview.status, "ready");
        if (driftedPreview.status !== "ready") return;
        const driftedResult = yield* driftedPrefixFixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: driftedPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r55-setup-drifted-prefix"),
        });
        assert.strictEqual(driftedResult.operation.status, "repair-required");
        assert.strictEqual(driftedResult.operation.steps[0]?.state, "done");
        assert.strictEqual(driftedResult.operation.steps[1]?.state, "pending");
        assert.isTrue(
          NodeFS.existsSync(
            driftedPrefixFixture.path.join(
              driftedPrefixFixture.repository,
              ".agents-moved-after-marker",
            ),
          ),
        );
        // Root claim must remain held after repair-required.
        const followUpPreview = yield* driftedPrefixFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(followUpPreview.status, "ready");
        if (followUpPreview.status !== "ready") return;
        const followUpError = yield* Effect.flip(
          driftedPrefixFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: followUpPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-r55-setup-blocked-by-claim"),
          }),
        );
        assert.strictEqual(followUpError.reason, "target-conflict");

        // 2. Worker creates .agents, then .agents moves away BEFORE step 0 marker -> candidate
        //    proof rejects without marking step 0, and settle observes unchanged preimages matching
        //    fresh startup -> conflict with postimage-mismatch diagnosis (R-79 / P2-1).
        let movedBeforeMarkerRepo = "";
        const movedBeforeMarkerFixture = yield* makeSetupHarness({
          initGit: true,
          wrapWorker: (base) => ({
            ...base,
            createSetupParent: (proof, expected) =>
              Effect.tap(base.createSetupParent(proof, expected), () =>
                Effect.sync(() => {
                  if (expected[0] === null) {
                    NodeFS.renameSync(
                      `${movedBeforeMarkerRepo}/.agents`,
                      `${movedBeforeMarkerRepo}/.agents-moved-before-marker`,
                    );
                  }
                }),
              ),
          }),
        });
        movedBeforeMarkerRepo = movedBeforeMarkerFixture.repository;
        const beforeMarkerPreview = yield* movedBeforeMarkerFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(beforeMarkerPreview.status, "ready");
        if (beforeMarkerPreview.status !== "ready") return;
        const beforeMarkerResult = yield* movedBeforeMarkerFixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: beforeMarkerPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r55-setup-moved-before-marker"),
        });
        assert.strictEqual(beforeMarkerResult.operation.status, "conflict");
        assert.strictEqual(beforeMarkerResult.operation.steps[0]?.state, "pending");
        assert.strictEqual(
          beforeMarkerResult.operation.finishDetails?.reason,
          "postimage-mismatch",
        );

        // 3. Final Claude alias step succeeds in held renamed directory while reviewed .claude points to a decoy symlink -> NOT applied, step stays pending, repair-required, decoy untouched.
        let swapRepo = "";
        let decoyClaude = "";
        const swappedAliasFixture = yield* makeSetupHarness({
          initGit: true,
          wrapWorker: (base) => ({
            ...base,
            createSetupClaudeAlias: (proof, expected, claudeParent) =>
              Effect.tap(base.createSetupClaudeAlias(proof, expected, claudeParent), () =>
                Effect.sync(() => {
                  NodeFS.renameSync(`${swapRepo}/.claude`, `${swapRepo}/.held-claude`);
                  NodeFS.symlinkSync(decoyClaude, `${swapRepo}/.claude`);
                }),
              ),
          }),
        });
        swapRepo = swappedAliasFixture.repository;
        decoyClaude = swappedAliasFixture.path.join(swappedAliasFixture.root, "decoy-claude");
        NodeFS.mkdirSync(decoyClaude);
        NodeFS.mkdirSync(swappedAliasFixture.path.join(swapRepo, ".agents", "skills"), {
          recursive: true,
        });
        NodeFS.mkdirSync(swappedAliasFixture.path.join(swapRepo, ".claude"));
        const swapPreview = yield* swappedAliasFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: true,
        });
        assert.strictEqual(swapPreview.status, "ready");
        if (swapPreview.status !== "ready") return;
        assert.deepStrictEqual(swapPreview.steps, ["create-claude-skills"]);
        const swapResult = yield* swappedAliasFixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: swapPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r55-setup-swapped-claude"),
        });
        assert.strictEqual(swapResult.operation.status, "repair-required");
        assert.strictEqual(swapResult.operation.steps[0]?.state, "pending");
        assert.deepStrictEqual(NodeFS.readdirSync(decoyClaude), []);
        assert.strictEqual(
          NodeFS.readlinkSync(swappedAliasFixture.path.join(swapRepo, ".held-claude", "skills")),
          "../.agents/skills",
        );

        // 4. Stop during step 0 with intact .agents settles partial (step 0 done, step 1 pending, claim released).
        const step0Entered = Deferred.makeUnsafe<void>();
        const releaseStep0 = Deferred.makeUnsafe<void>();
        const stopIntactFixture = yield* makeSetupHarness({
          initGit: true,
          wrapWorker: (base) => ({
            ...base,
            createSetupParent: (proof, expected) =>
              expected[0] === null
                ? Deferred.succeed(step0Entered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseStep0)),
                    Effect.andThen(base.createSetupParent(proof, expected)),
                  )
                : base.createSetupParent(proof, expected),
          }),
        });
        const stopPreview = yield* stopIntactFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(stopPreview.status, "ready");
        if (stopPreview.status !== "ready") return;
        const stopApplyFiber = yield* Effect.forkScoped(
          stopIntactFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: stopPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-r55-setup-stop-intact"),
          }),
        );
        yield* Deferred.await(step0Entered);
        const stopExecutorFiber = yield* Effect.forkScoped(stopIntactFixture.executor.stop(), {
          startImmediately: true,
        });
        yield* Deferred.succeed(releaseStep0, undefined);
        yield* Fiber.join(stopExecutorFiber);
        const stopResult = yield* Fiber.join(stopApplyFiber);
        assert.strictEqual(stopResult.operation.status, "partial");
        assert.strictEqual(stopResult.operation.steps[0]?.state, "done");
        assert.strictEqual(stopResult.operation.steps[1]?.state, "pending");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "settles an explicit conflict at zero marked steps via cumulative observation so live settlement matches startup recovery (R-63)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const destination = { kind: "registered", projectId: PRIMARY_PROJECT_ID } as const;

        for (const failFinish of [true, false]) {
          let repository = "";
          const fixture = yield* makeSetupHarness({
            wrapJournal: (base) => ({
              ...base,
              reserve: (input, admission) =>
                Effect.tap(base.reserve(input, admission), () =>
                  Effect.sync(() => {
                    NodeFS.mkdirSync(`${repository}/.agents`);
                  }),
                ),
              finish: (opId, status, details) =>
                failFinish
                  ? Effect.fail(makeSqlFailure("exit before finish"))
                  : base.finish(opId, status, details),
            }),
          });
          repository = fixture.repository;

          const preview = yield* fixture.setup.previewSetup({
            session,
            destination,
            environmentId: TEST_ENVIRONMENT_ID,
            includeClaudeAlias: false,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;

          const requestId = SkillOperationRequestId.make("req-r63-zero-step-conflict");
          const applyExit = yield* Effect.exit(
            fixture.setup.applySetup({
              session,
              environmentId: TEST_ENVIRONMENT_ID,
              reviewId: preview.reviewId,
              requestId,
            }),
          );

          let reader = fixture;
          if (failFinish) {
            assert.isTrue(Exit.isFailure(applyExit));
            reader = yield* makeSetupHarness({
              root: fixture.root,
              home: fixture.home,
              repository,
              dbPath: fixture.dbPath,
              baseDir: fixture.baseDir,
              skipStart: true,
            });
            const startup = yield* reader.startup.classifyOnStart();
            assert.deepStrictEqual(
              startup.outcomes.map((item) => item.status),
              ["repair-required"],
            );
          } else {
            assert.isTrue(Exit.isSuccess(applyExit));
          }

          const operation = yield* reader.journal.findByRequest(PRIMARY_SESSION_ID, requestId);
          assert.strictEqual(operation?.steps[0]?.state, "pending");
          const claims = yield* reader.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims
            WHERE op_id = ${operation?.opId ?? ""}
          `;
          assert.deepStrictEqual(
            [operation?.status, claims[0]?.count],
            ["repair-required", 1],
            failFinish ? "startup recovery" : "live settlement",
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifies exact Claude parent and alias spelling in shared live and startup observation (R-64)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const destination = { kind: "registered", projectId: PRIMARY_PROJECT_ID } as const;

        // Probe volume case-sensitivity using a fixture directory.
        const probeFixture = yield* makeSetupHarness({ initGit: true });
        NodeFS.mkdirSync(probeFixture.path.join(probeFixture.repository, ".claude"));
        const caseInsensitive = NodeFS.existsSync(
          probeFixture.path.join(probeFixture.repository, ".CLAUDE"),
        );
        if (!caseInsensitive) return;

        // 1. Case-only rename of .claude/skills -> .claude/Skills after createSetupClaudeAlias returns:
        //    both live settlement and startup recovery must keep repair-required with step 0 pending and claim retained.
        for (const failFinish of [false, true]) {
          let repository = "";
          const aliasFixture = yield* makeSetupHarness({
            initGit: true,
            wrapWorker: (base) => ({
              ...base,
              createSetupClaudeAlias: (...args) =>
                Effect.tap(base.createSetupClaudeAlias(...args), () =>
                  Effect.sync(() => {
                    NodeFS.renameSync(
                      `${repository}/.claude/skills`,
                      `${repository}/.claude/Skills`,
                    );
                  }),
                ),
            }),
            wrapJournal: (base) => ({
              ...base,
              finish: (opId, status, details) =>
                failFinish
                  ? Effect.fail(makeSqlFailure("exit before finish"))
                  : base.finish(opId, status, details),
            }),
          });
          repository = aliasFixture.repository;
          NodeFS.mkdirSync(`${repository}/.agents/skills`, { recursive: true });
          NodeFS.mkdirSync(`${repository}/.claude`);

          const input = {
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination,
            includeClaudeAlias: true,
          };
          const preview = yield* aliasFixture.setup.previewSetup(input);
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;
          assert.deepStrictEqual(preview.steps, ["create-claude-skills"]);

          const requestId = SkillOperationRequestId.make("req-r64-alias-spelling");
          const applyExit = yield* Effect.exit(
            aliasFixture.setup.applySetup({
              ...input,
              reviewId: preview.reviewId,
              requestId,
            }),
          );

          let reader = aliasFixture;
          if (failFinish) {
            assert.isTrue(Exit.isFailure(applyExit));
            reader = yield* makeSetupHarness({
              root: aliasFixture.root,
              home: aliasFixture.home,
              repository,
              dbPath: aliasFixture.dbPath,
              baseDir: aliasFixture.baseDir,
              skipStart: true,
            });
            const startup = yield* reader.startup.classifyOnStart();
            assert.deepStrictEqual(
              startup.outcomes.map((item) => item.status),
              ["repair-required"],
            );
          } else {
            assert.isTrue(Exit.isSuccess(applyExit));
          }

          assert.deepStrictEqual(NodeFS.readdirSync(`${repository}/.claude`), ["Skills"]);
          assert.deepStrictEqual(yield* reader.setup.previewSetup(input), {
            status: "refused",
            reason: "claude-entry-conflict",
          });
          const operation = yield* reader.journal.findByRequest(PRIMARY_SESSION_ID, requestId);
          const claims = yield* reader.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims
            WHERE op_id = ${operation?.opId ?? ""}
          `;
          assert.deepStrictEqual(
            [operation?.status, operation?.steps[0]?.state, claims[0]?.count],
            ["repair-required", "pending", 2],
            failFinish ? "alias spelling startup recovery" : "alias spelling live settlement",
          );
        }

        // 2. Case-only rename of .claude -> .CLAUDE after createSetupClaudeParent returns (child skills still absent):
        //    observer still rejects wrong parent spelling without scanning siblings.
        let parentRepository = "";
        const parentFixture = yield* makeSetupHarness({
          initGit: true,
          wrapWorker: (base) => ({
            ...base,
            createSetupClaudeParent: (...args) =>
              Effect.tap(base.createSetupClaudeParent(...args), () =>
                Effect.sync(() => {
                  NodeFS.renameSync(`${parentRepository}/.claude`, `${parentRepository}/.CLAUDE`);
                }),
              ),
          }),
        });
        parentRepository = parentFixture.repository;
        NodeFS.mkdirSync(`${parentRepository}/.agents/skills`, { recursive: true });
        const parentInput = {
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination,
          includeClaudeAlias: true,
        };
        const parentPreview = yield* parentFixture.setup.previewSetup(parentInput);
        assert.strictEqual(parentPreview.status, "ready");
        if (parentPreview.status !== "ready") return;
        assert.deepStrictEqual(parentPreview.steps, ["create-claude", "create-claude-skills"]);

        const parentApplied = yield* parentFixture.setup.applySetup({
          ...parentInput,
          reviewId: parentPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r64-parent-spelling"),
        });
        const parentClaims = yield* parentFixture.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM skill_operation_claims
          WHERE op_id = ${parentApplied.operation.opId}
        `;
        assert.deepStrictEqual(
          [
            parentApplied.operation.status,
            parentApplied.operation.steps[0]?.state,
            parentApplied.operation.steps[1]?.state,
            parentClaims[0]?.count,
          ],
          ["repair-required", "pending", "pending", 2],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
