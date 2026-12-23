// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous filesystem verification in claim/live-guard tests.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as SqlError from "effect/sql/SqlError";

import {
  buildMaintenanceRootKeys,
  buildSetupClaims,
  buildSkillRootClaims,
  composeProjectLiveCheck,
  skillLogicalRootKey,
  skillPhysicalRootKey,
  skillWorktreeCheckoutKey,
} from "./skillOperationClaims.ts";
import {
  FIXTURE_TIMESTAMP,
  isSupportedPosixHost,
  makeSetupHarness,
  ordinarySession,
  PRIMARY_PROJECT_ID,
  PRIMARY_SESSION_ID,
  SECONDARY_PROJECT_ID,
  TEST_ENVIRONMENT_ID,
} from "./skillSetup.fixture.ts";

describe("skillOperationClaims", () => {
  it("builds deterministic canonical root keys and root-wide/leaf claims", () => {
    const cases = [
      {
        name: "registered-neutral-null-leaf",
        scope: "registered" as const,
        projectId: PRIMARY_PROJECT_ID,
        checkoutKey: "registered",
        rootFamilies: ["neutral"] as const,
        leafKey: null,
      },
      {
        name: "registered-neutral-and-claude-null-leaf",
        scope: "registered" as const,
        projectId: PRIMARY_PROJECT_ID,
        checkoutKey: "registered",
        rootFamilies: ["neutral", "claude"] as const,
        leafKey: null,
      },
      {
        name: "environment-leaf",
        scope: "environment" as const,
        projectId: null,
        checkoutKey: null,
        rootFamilies: ["neutral"] as const,
        leafKey: "demo-skill",
      },
    ] as const;

    for (const testCase of cases) {
      const claims = buildSkillRootClaims({
        scope: testCase.scope,
        projectId: testCase.projectId,
        checkoutKey: testCase.checkoutKey,
        boundaryIdentity: { dev: 11n, ino: 22n },
        rootFamilies: testCase.rootFamilies,
        leafKey: testCase.leafKey,
      });
      assert.lengthOf(claims, testCase.rootFamilies.length, testCase.name);
      for (let index = 0; index < testCase.rootFamilies.length; index += 1) {
        const family = testCase.rootFamilies[index]!;
        assert.deepStrictEqual(
          claims[index],
          {
            logicalRootKey: skillLogicalRootKey({
              scope: testCase.scope,
              projectId: testCase.projectId,
              checkoutKey: testCase.checkoutKey,
              rootFamily: family,
            }),
            physicalRootKey: skillPhysicalRootKey({
              boundaryIdentity: { dev: 11n, ino: 22n },
              rootFamily: family,
            }),
            leafKey: testCase.leafKey,
          },
          `${testCase.name}:${family}`,
        );
      }
      assert.strictEqual(claims.length, testCase.rootFamilies.length, `${testCase.name}:length`);
    }

    const worktreePath = "/tmp/example-worktree";
    const checkoutKey = skillWorktreeCheckoutKey(worktreePath);
    assert.match(checkoutKey, /^[a-f0-9]{64}$/u);
    assert.strictEqual(checkoutKey, skillWorktreeCheckoutKey(worktreePath));

    assert.deepStrictEqual(
      buildMaintenanceRootKeys({
        projectId: PRIMARY_PROJECT_ID,
        canonicalCheckoutPath: worktreePath,
        boundaryIdentity: { dev: 7n, ino: 9n },
      }),
      {
        logicalRootKeys: [
          skillLogicalRootKey({
            scope: "worktree",
            projectId: PRIMARY_PROJECT_ID,
            checkoutKey,
            rootFamily: "neutral",
          }),
          skillLogicalRootKey({
            scope: "worktree",
            projectId: PRIMARY_PROJECT_ID,
            checkoutKey,
            rootFamily: "claude",
          }),
        ],
        physicalRootKeys: [
          skillPhysicalRootKey({ boundaryIdentity: { dev: 7n, ino: 9n }, rootFamily: "neutral" }),
          skillPhysicalRootKey({ boundaryIdentity: { dev: 7n, ino: 9n }, rootFamily: "claude" }),
        ],
      },
    );

    assert.deepStrictEqual(
      buildMaintenanceRootKeys({
        projectId: PRIMARY_PROJECT_ID,
        canonicalCheckoutPath: worktreePath,
        boundaryIdentity: null,
      }),
      {
        logicalRootKeys: [
          skillLogicalRootKey({
            scope: "worktree",
            projectId: PRIMARY_PROJECT_ID,
            checkoutKey,
            rootFamily: "neutral",
          }),
          skillLogicalRootKey({
            scope: "worktree",
            projectId: PRIMARY_PROJECT_ID,
            checkoutKey,
            rootFamily: "claude",
          }),
        ],
        physicalRootKeys: [],
      },
    );

    assert.deepStrictEqual(
      buildMaintenanceRootKeys({
        projectId: null,
        canonicalCheckoutPath: worktreePath,
        boundaryIdentity: { dev: 7n, ino: 9n },
      }),
      {
        logicalRootKeys: [],
        physicalRootKeys: [
          skillPhysicalRootKey({ boundaryIdentity: { dev: 7n, ino: 9n }, rootFamily: "neutral" }),
          skillPhysicalRootKey({ boundaryIdentity: { dev: 7n, ino: 9n }, rootFamily: "claude" }),
        ],
      },
    );

    assert.deepStrictEqual(
      buildMaintenanceRootKeys({
        projectId: null,
        canonicalCheckoutPath: null,
        boundaryIdentity: null,
      }),
      { logicalRootKeys: [], physicalRootKeys: [] },
    );
  });

  it.effect(
    "enforces null-leaf mutual exclusion in both directions, across remount device changes, and across aliased projects while keeping busy reviews valid",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const fixture = yield* makeSetupHarness({ initGit: true });
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        const provedSetup = yield* fixture.target.proveSetup(session, registeredDestination);
        const setupClaims = buildSetupClaims(provedSetup, false);
        const logicalRootKey = skillLogicalRootKey({
          scope: "registered",
          projectId: PRIMARY_PROJECT_ID,
          checkoutKey: "registered",
          rootFamily: "neutral",
        });
        const physicalRootKey = skillPhysicalRootKey({
          boundaryIdentity: provedSetup.boundary.identity,
          rootFamily: "neutral",
        });
        assert.deepStrictEqual(setupClaims, [{ logicalRootKey, physicalRootKey, leafKey: null }]);

        // 1. Leaf reservation with a different device number (simulated remount) still blocks Setup via logicalRootKey.
        const remountLeafReservation = yield* fixture.journal.reserve(
          {
            issuerSessionId: PRIMARY_SESSION_ID,
            requestId: SkillOperationRequestId.make("req-leaf-remount"),
            targetIdentity: SkillOperationTargetIdentity.make("skill:v1:leaf-remount"),
            kind: "install-copy",
            preconditionDigest: "1".repeat(64),
            plan: { fixture: "leaf" },
            steps: [{ preimage: "pre", postimage: "post", undo: null }],
          },
          {
            projectId: PRIMARY_PROJECT_ID,
            claims: [
              {
                logicalRootKey,
                physicalRootKey: skillPhysicalRootKey({
                  boundaryIdentity: {
                    dev: provedSetup.boundary.identity.dev + 999n,
                    ino: provedSetup.boundary.identity.ino,
                  },
                  rootFamily: "neutral",
                }),
                leafKey: "demo-skill",
              },
            ],
            checkLive: Effect.succeed(true),
          },
        );
        assert.strictEqual(remountLeafReservation.kind, "reserved");

        const remountBlockedPreview = yield* fixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(remountBlockedPreview.status, "ready");
        if (remountBlockedPreview.status !== "ready") return;

        const remountBlockedError = yield* Effect.flip(
          fixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: remountBlockedPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-setup-blocked-by-leaf"),
          }),
        );
        assert.strictEqual(remountBlockedError.reason, "target-conflict");
        assert.isFalse(NodeFS.existsSync(fixture.path.join(fixture.repository, ".agents")));
        yield* fixture.journal.finish(remountLeafReservation.operation.opId, "conflict");

        // 2. Cross-project physical alias collides on physicalRootKey.
        yield* fixture.upsertProject(SECONDARY_PROJECT_ID, fixture.repository);
        const aliasedProjectLeaf = yield* fixture.journal.reserve(
          {
            issuerSessionId: PRIMARY_SESSION_ID,
            requestId: SkillOperationRequestId.make("req-leaf-aliased-project"),
            targetIdentity: SkillOperationTargetIdentity.make("skill:v1:leaf-aliased-project"),
            kind: "install-copy",
            preconditionDigest: "2".repeat(64),
            plan: { fixture: "leaf-aliased-project" },
            steps: [{ preimage: "pre", postimage: "post", undo: null }],
          },
          {
            projectId: SECONDARY_PROJECT_ID,
            claims: [
              {
                logicalRootKey: skillLogicalRootKey({
                  scope: "registered",
                  projectId: SECONDARY_PROJECT_ID,
                  checkoutKey: "registered",
                  rootFamily: "neutral",
                }),
                physicalRootKey,
                leafKey: "other-skill",
              },
            ],
            checkLive: Effect.succeed(true),
          },
        );
        assert.strictEqual(aliasedProjectLeaf.kind, "reserved");

        const aliasedPreview = yield* fixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(aliasedPreview.status, "ready");
        if (aliasedPreview.status !== "ready") return;
        const physicalConflictError = yield* Effect.flip(
          fixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: aliasedPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-setup-physical-conflict"),
          }),
        );
        assert.strictEqual(physicalConflictError.reason, "target-conflict");
        yield* fixture.journal.finish(aliasedProjectLeaf.operation.opId, "conflict");

        // 3. Reverse direction: active Setup blocks leaf reservation, and busy caller keeps its review unspent.
        const stepEntered = Deferred.makeUnsafe<void>();
        const releaseStep = Deferred.makeUnsafe<void>();
        const busyFixture = yield* makeSetupHarness({
          initGit: true,
          wrapWorker: (base) => ({
            ...base,
            createSetupParent: (proof, expected) =>
              Effect.gen(function* () {
                if (expected[0] === null) {
                  yield* Deferred.succeed(stepEntered, undefined);
                  yield* Deferred.await(releaseStep);
                }
                return yield* base.createSetupParent(proof, expected);
              }),
          }),
        });
        const firstPreview = yield* busyFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(firstPreview.status, "ready");
        if (firstPreview.status !== "ready") return;

        const environmentPreview = yield* busyFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: { kind: "environment" },
          includeClaudeAlias: false,
        });
        assert.strictEqual(environmentPreview.status, "ready");
        if (environmentPreview.status !== "ready") return;

        const firstFiber = yield* Effect.forkChild(
          busyFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: firstPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-busy-first"),
          }),
        );
        yield* Deferred.await(stepEntered);

        const provedBusy = yield* busyFixture.target.proveSetup(session, registeredDestination);
        const leafDuringSetupError = yield* Effect.flip(
          busyFixture.journal.reserve(
            {
              issuerSessionId: PRIMARY_SESSION_ID,
              requestId: SkillOperationRequestId.make("req-leaf-during-setup"),
              targetIdentity: SkillOperationTargetIdentity.make("skill:v1:leaf-during-setup"),
              kind: "install-copy",
              preconditionDigest: "3".repeat(64),
              plan: { fixture: "leaf-during-setup" },
              steps: [{ preimage: "pre", postimage: "post", undo: null }],
            },
            {
              projectId: PRIMARY_PROJECT_ID,
              claims: [
                {
                  logicalRootKey: skillLogicalRootKey({
                    scope: "registered",
                    projectId: PRIMARY_PROJECT_ID,
                    checkoutKey: "registered",
                    rootFamily: "neutral",
                  }),
                  physicalRootKey: skillPhysicalRootKey({
                    boundaryIdentity: provedBusy.boundary.identity,
                    rootFamily: "neutral",
                  }),
                  leafKey: "blocked-leaf",
                },
              ],
              checkLive: Effect.succeed(true),
            },
          ),
        );
        assert.strictEqual(leafDuringSetupError._tag, "SkillOperationJournalRefused");
        if (leafDuringSetupError._tag === "SkillOperationJournalRefused") {
          assert.strictEqual(leafDuringSetupError.reason, "target-conflict");
        }

        const busyError = yield* Effect.flip(
          busyFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: environmentPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-busy-second"),
          }),
        );
        assert.strictEqual(busyError.reason, "busy");

        yield* Deferred.succeed(releaseStep, undefined);
        const firstResult = yield* Fiber.join(firstFiber);
        assert.strictEqual(firstResult.operation.status, "applied");

        const secondResult = yield* busyFixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: environmentPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-busy-second"),
        });
        assert.strictEqual(secondResult.operation.status, "applied");
        assert.isTrue(
          NodeFS.lstatSync(
            busyFixture.path.join(busyFixture.home, ".agents", "skills"),
          ).isDirectory(),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "composeProjectLiveCheck validates active projection_projects row, workspace root, and caller grant inside reserve",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const fixture = yield* makeSetupHarness({ initGit: true });
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        // Direct unit assertions on composeProjectLiveCheck.
        assert.isUndefined(composeProjectLiveCheck(fixture.sql, null, null));
        const activeCheck = composeProjectLiveCheck(
          fixture.sql,
          PRIMARY_PROJECT_ID,
          fixture.repository,
        );
        assert.isDefined(activeCheck);
        assert.isTrue(yield* activeCheck!);

        const wrongRootCheck = composeProjectLiveCheck(
          fixture.sql,
          PRIMARY_PROJECT_ID,
          `${fixture.repository}-moved`,
        );
        assert.isFalse(yield* wrongRootCheck!);

        const callerDeniedCheck = composeProjectLiveCheck(
          fixture.sql,
          PRIMARY_PROJECT_ID,
          fixture.repository,
          Effect.succeed(false),
        );
        assert.isFalse(yield* callerDeniedCheck!);

        // Caller checkLive refusal during applySetup.
        const callerPreview = yield* fixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(callerPreview.status, "ready");
        if (callerPreview.status !== "ready") return;
        const callerStaleError = yield* Effect.flip(
          fixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: callerPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-stale-caller-grant"),
            checkLive: Effect.succeed(false),
          }),
        );
        assert.strictEqual(callerStaleError.reason, "stale-grant");
        assert.isFalse(NodeFS.existsSync(fixture.path.join(fixture.repository, ".agents")));

        // Built-in SQL checkLive refuses stale-grant when projection_projects is soft-deleted between seal and reserve.
        let deleteProjectInReserve: (() => Effect.Effect<void, SqlError.SqlError>) | null = null;
        const deletedFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            reserve: (input, admission) =>
              Effect.gen(function* () {
                if (deleteProjectInReserve !== null) {
                  const runDelete = deleteProjectInReserve;
                  deleteProjectInReserve = null;
                  yield* runDelete();
                }
                return yield* base.reserve(input, admission);
              }),
          }),
        });
        const deletedPreview = yield* deletedFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: false,
        });
        assert.strictEqual(deletedPreview.status, "ready");
        if (deletedPreview.status !== "ready") return;
        deleteProjectInReserve = () =>
          deletedFixture.upsertProject(
            PRIMARY_PROJECT_ID,
            deletedFixture.repository,
            FIXTURE_TIMESTAMP,
          );
        const deletedError = yield* Effect.flip(
          deletedFixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: deletedPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-deleted-project-in-reserve"),
          }),
        );
        assert.strictEqual(deletedError.reason, "stale-grant");
        assert.isFalse(
          NodeFS.existsSync(deletedFixture.path.join(deletedFixture.repository, ".agents")),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
