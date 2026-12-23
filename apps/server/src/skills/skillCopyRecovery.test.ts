import { assert, describe, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import type {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import {
  SkillOperationId,
  SkillOperationRequestId,
  SkillOperationReviewId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import * as Excludes from "./GitSkillExcludes.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import type * as Journal from "./SkillOperationJournal.ts";
import {
  SkillOperationExecutorError,
  observeOperationOutcome,
  type SkillJournalOperation,
} from "./SkillOperationObservation.ts";
import type { SkillTreeSummary } from "./skillTreeObservation.ts";
import { applyCopyInstall, previewCopyInstall, type CopyDependencies } from "./skillCopy.ts";
import { planOwnedGitExcludesForPreview, verifyGitStateForSeal } from "./skillCopySteps.ts";
import {
  copyInstallStepImages,
  copyPersistedStepImages,
  decodeCopyPersistedPlan,
  makeCopyOperationObserver,
  makeCopyStartupObserver,
  type CopyInstallPersistedPlan,
  type CopyRemovePersistedPlan,
  type CopyUndoInstallPersistedPlan,
  type CopyUndoRemovePersistedPlan,
  type CopyUndoUpdatePersistedPlan,
  type CopyUpdatePersistedPlan,
} from "./skillCopyRecovery.ts";
import { SkillPlacementId } from "./SkillPlacementStore.ts";

const ENV_ID = EnvironmentId.make("env-test-copy");
const PROJECT_ID = ProjectId.make("project-1");
const OP_ID = SkillOperationId.make("a".repeat(32));
const TARGET_ID = SkillOperationTargetIdentity.make(`skill:v1:${"1".repeat(64)}`);
const PKG_ID = "pkg-demo" as LibraryPackageId;
const REV_ID = `sha256:${"2".repeat(64)}` as LibraryRevisionId;
const COMP_ID = "skill-demo" as LibraryComponentId;
const DESC_DIGEST = `sha256:${"3".repeat(64)}` as LibraryContentDigest;
const TREE_DIGEST = `sha256:${"4".repeat(64)}` as LibraryContentDigest;
const BLOCK_DIGEST = `sha256:${"5".repeat(64)}` as LibraryContentDigest;

const makePlan = (twoStep: boolean): CopyInstallPersistedPlan => ({
  copyVersion: 1,
  mode: "install-copy",
  witness: {
    version: 1,
    requested: { kind: "registered", projectId: PROJECT_ID },
    scope: "registered",
    projectId: PROJECT_ID,
    checkoutKey: "registered",
    workspaceRoot: "/repo",
    rootKind: ".agents/skills",
    boundaryPath: "/repo",
    boundaryIdentity: { dev: "1", ino: "10" },
    parentIdentities: [
      { dev: "1", ino: "11" },
      { dev: "1", ino: "12" },
    ],
    git: {
      kind: "owned",
      commonDirPath: "/repo/.git",
      commonDirIdentity: { dev: "1", ino: "13" },
      gitDirPath: "/repo/.git",
      gitDirIdentity: { dev: "1", ino: "13" },
    },
  },
  leaf: "Demo-Skill",
  packageId: PKG_ID,
  revisionId: REV_ID,
  componentId: COMP_ID,
  provenanceKind: "frontmatter",
  portableDigest: "6".repeat(64),
  descriptorDigest: DESC_DIGEST,
  fileCount: 2,
  totalBytes: 256,
  git: {
    kind: "owned",
    environmentId: ENV_ID,
    initialBlockPresent: !twoStep,
    initialBlockDigest: twoStep ? null : BLOCK_DIGEST,
    expectedBlockDigest: BLOCK_DIGEST,
    managedLinkLeaves: [],
  },
  steps: twoStep ? ["ensure-git-exclude", "publish-copy"] : ["publish-copy"],
});

const makeProved = (overrides?: Partial<Target.ProvedTarget>): Target.ProvedTarget => ({
  rootKind: ".agents/skills",
  boundary: { path: "/repo", identity: { dev: 1n, ino: 10n } },
  parents: [
    { path: "/repo/.agents", identity: { dev: 1n, ino: 11n } },
    { path: "/repo/.agents/skills", identity: { dev: 1n, ino: 12n } },
  ],
  parent: { path: "/repo/.agents/skills", identity: { dev: 1n, ino: 12n } },
  leaf: "Demo-Skill",
  entry: { kind: "absent" },
  sourceDefinition: null,
  projectId: PROJECT_ID,
  checkoutKey: "registered",
  scope: "registered",
  workspaceRoot: "/repo",
  git: {
    kind: "owned",
    commonDir: { path: "/repo/.git", identity: { dev: 1n, ino: 13n } },
    gitDir: { path: "/repo/.git", identity: { dev: 1n, ino: 13n } },
  },
  projectWideLink: "registered",
  operationClasses: ["filesystem"],
  targetIdentity: TARGET_ID,
  observedAt: "obs-1",
  ...overrides,
});

const makeOperation = (
  plan: CopyInstallPersistedPlan,
  stepStates: ReadonlyArray<{
    readonly state: "pending" | "done";
    readonly receipt: Journal.SkillStepReceipt | null;
  }>,
): SkillJournalOperation => {
  const images = copyInstallStepImages(plan);
  return {
    opId: OP_ID,
    issuerSessionId: "session-1" as never,
    requestId: "req-1" as never,
    targetIdentity: TARGET_ID,
    kind: "install-copy",
    schemaVersion: 1,
    status: "pending",
    preconditionDigest: "7".repeat(64),
    planJson: JSON.stringify({
      executorVersion: 1,
      reviewIdDigest: `sha256:${"8".repeat(64)}`,
      direction: "forward",
      operationClass: "filesystem",
      action: "install-copy",
      plan,
    }),
    preimageRef: null,
    projectId: PROJECT_ID,
    undoOfOpId: null,
    repairsOpId: null,
    undoneByOpId: null,
    finishDetails: null,
    reservedBytes: 0,
    createdAt: 1,
    finishedAt: null,
    steps: plan.steps.map((_, ordinal) => ({
      ordinal,
      preimage: images[ordinal]!.preimage,
      postimage: images[ordinal]!.postimage,
      state: stepStates[ordinal]!.state,
      receipt: stepStates[ordinal]!.receipt,
      undo: null,
    })),
  };
};

const sampleTreeSummary: SkillTreeSummary = {
  kind: "tree-summary",
  identity: { dev: 1n, ino: 99n },
  digest: TREE_DIGEST,
  descriptorDigest: DESC_DIGEST,
  rawFingerprint: `sha256:${"a".repeat(64)}` as LibraryContentDigest,
  entryCount: 1,
  fileCount: 0,
  directoryCount: 1,
  totalBytes: 0,
};

const excludeReceipt: Journal.SkillStepReceipt = {
  version: 1,
  kind: "git-exclude",
  blockPresent: true,
  ruleDigest: BLOCK_DIGEST,
};

const treeReceipt: Journal.SkillStepReceipt = {
  version: 1,
  kind: "tree",
  identity: { dev: "1", ino: "99" },
  contentModeDigest: TREE_DIGEST,
  descriptorDigest: DESC_DIGEST,
};

describe("skillCopyRecovery", () => {
  it.effect(
    "classifies unchanged, safe exclude-only partial, unmarked exclude, leftover stage, unmarked publish, R-64 case drift, and exact publish receipts",
    () =>
      Effect.gen(function* () {
        const plan = makePlan(true);
        const images = copyInstallStepImages(plan);
        assert.lengthOf(images, 2);
        assert.notStrictEqual(images[0]!.preimage, images[0]!.postimage);
        assert.notStrictEqual(images[1]!.preimage, images[1]!.postimage);

        let currentProved = makeProved();
        let currentExclude: Excludes.GitSkillExcludeInspection = {
          status: "ok",
          blockPresent: false,
          blockDigest: null,
          hasReservedSlotRules: false,
          managedLeaves: [],
        };
        let currentLeftovers: ReadonlyArray<{
          readonly operationId: SkillOperationId;
          readonly kind: "stage" | "quarantine" | "swap";
        }> = [];
        let currentObserveResult: { readonly kind: "absent" } | SkillTreeSummary = {
          kind: "absent",
        };
        let observeCalls = 0;

        const targets = {
          proveDestinationRecovery: () => Effect.succeed(currentProved),
        } as unknown as Target.SkillMutationTarget["Service"];
        const excludes = {
          inspect: () => Effect.succeed(currentExclude),
        } as unknown as Excludes.GitSkillExcludes["Service"];
        const worker = {
          observe: () =>
            Effect.sync(() => {
              observeCalls += 1;
              return currentObserveResult;
            }),
          dispatch: (job: { readonly op: string }) => {
            if (job.op === "listLeftovers") {
              return Effect.succeed(currentLeftovers);
            }
            return Effect.die(`unexpected job ${job.op}`);
          },
        } as unknown as Worker.SkillMutationWorker["Service"];

        const observer = makeCopyOperationObserver({ targets, excludes, worker });
        assert.isTrue(Option.isSome(decodeCopyPersistedPlan(plan)));

        // 1. 0-step unchanged matches [pre0, pre1].
        const zeroOp = makeOperation(plan, [
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
        ]);
        const obsZero = yield* observeOperationOutcome(worker, zeroOp, observer);
        assert.strictEqual(obsZero.kind, "proved");
        if (obsZero.kind === "proved") {
          assert.deepStrictEqual(obsZero.images, [images[0]!.preimage, images[1]!.preimage]);
        }
        assert.isFalse(observer.isSafePartialPrefix?.(zeroOp, 0, plan));

        // 2. Unmarked exclude write at pending step 0 -> inconclusive (repair-required).
        currentExclude = {
          status: "ok",
          blockPresent: true,
          blockDigest: BLOCK_DIGEST,
          hasReservedSlotRules: true,
          managedLeaves: [],
        };
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, zeroOp, observer), {
          kind: "inconclusive",
        });

        // 3. Marked exclude-only with absent leaf -> [post0, pre1] and safe partial prefix.
        const partialOp = makeOperation(plan, [
          { state: "done", receipt: excludeReceipt },
          { state: "pending", receipt: null },
        ]);
        const obsPartial = yield* observeOperationOutcome(worker, partialOp, observer);
        assert.strictEqual(obsPartial.kind, "proved");
        if (obsPartial.kind === "proved") {
          assert.deepStrictEqual(obsPartial.images, [images[0]!.postimage, images[1]!.preimage]);
        }
        assert.isTrue(observer.isSafePartialPrefix?.(partialOp, 1, plan));

        // 4. Leftover stage slot for this operation -> inconclusive (repair-required).
        currentLeftovers = [{ operationId: OP_ID, kind: "stage" }];
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, partialOp, observer), {
          kind: "inconclusive",
        });
        currentLeftovers = [];

        // 5. Complete unmarked publish (leaf present while publish-copy is still pending) -> inconclusive with 0 worker.observe calls!
        observeCalls = 0;
        currentProved = makeProved({
          entry: { kind: "present", type: "Directory", identity: { dev: 1n, ino: 99n } },
        });
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, partialOp, observer), {
          kind: "inconclusive",
        });
        assert.strictEqual(observeCalls, 0);

        // 6. R-64 wrong-case leaf spelling on done publish-copy -> inconclusive with 0 worker.observe calls!
        const doneOp = makeOperation(plan, [
          { state: "done", receipt: excludeReceipt },
          { state: "done", receipt: treeReceipt },
        ]);
        observeCalls = 0;
        currentProved = makeProved({
          leaf: "demo-skill",
          entry: { kind: "present", type: "Directory", identity: { dev: 1n, ino: 99n } },
        });
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, doneOp, observer), {
          kind: "inconclusive",
        });
        assert.strictEqual(observeCalls, 0);

        // 7. Exact spelling + matching tree image -> [post0, post1] in 1 worker.observe call.
        observeCalls = 0;
        currentProved = makeProved({
          leaf: "Demo-Skill",
          entry: { kind: "present", type: "Directory", identity: { dev: 1n, ino: 99n } },
        });
        currentObserveResult = sampleTreeSummary;
        const obsDone = yield* observeOperationOutcome(worker, doneOp, observer);
        assert.strictEqual(obsDone.kind, "proved");
        if (obsDone.kind === "proved") {
          assert.deepStrictEqual(obsDone.images, [images[0]!.postimage, images[1]!.postimage]);
        }
        assert.strictEqual(observeCalls, 1);

        // 8. Tampered tree digest inside leaf -> inconclusive (repair-required).
        currentObserveResult = {
          ...sampleTreeSummary,
          digest: `sha256:${"9".repeat(64)}` as LibraryContentDigest,
        };
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, doneOp, observer), {
          kind: "inconclusive",
        });

        // 9. Startup observer classifies a pending op whose final step is marked done as repair-required without reading the tree.
        observeCalls = 0;
        currentObserveResult = sampleTreeSummary;
        const startupObserver = yield* makeCopyStartupObserver.pipe(
          Effect.provideService(Target.SkillMutationTarget, targets),
          Effect.provideService(Excludes.GitSkillExcludes, excludes),
          Effect.provideService(Worker.SkillMutationWorker, worker),
        );
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, doneOp, startupObserver), {
          kind: "inconclusive",
        });
        assert.strictEqual(observeCalls, 0);
      }),
  );

  it.effect(
    "refuses reserved or non-NFC leaf names in previewCopyInstall and delegates applyCopyInstall straight to the executor",
    () =>
      Effect.gen(function* () {
        let executeCalls = 0;
        const deps = {
          platform: "darwin",
          architecture: "arm64",
          executor: {
            execute: () => {
              executeCalls += 1;
              return Effect.fail(new SkillOperationExecutorError({ reason: "review-invalid" }));
            },
          },
        } as unknown as CopyDependencies;
        const session: Target.SkillMutationSession = {
          sessionId: AuthSessionId.make("sess-1"),
          scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
          authority: "ordinary",
        };
        const ref = { packageId: PKG_ID, revisionId: REV_ID, componentId: COMP_ID };

        for (const badLeaf of [
          ".git",
          ".GIT",
          ".t3-skill-stage-abc",
          ".t3-skill-quarantine-abc",
          ".t3-skill-swap-abc",
          "cafe\u0301",
        ]) {
          const res = yield* previewCopyInstall(deps, {
            session,
            environmentId: ENV_ID,
            destination: { kind: "environment" },
            leaf: badLeaf,
            ref,
          });
          assert.deepStrictEqual(res, { status: "refused", reason: "invalid-leaf" });
        }

        const unsupported = yield* previewCopyInstall(
          { ...deps, platform: "win32", architecture: "x64" },
          {
            session,
            environmentId: ENV_ID,
            destination: { kind: "environment" },
            leaf: "valid-leaf",
            ref,
          },
        );
        assert.deepStrictEqual(unsupported, { status: "refused", reason: "unsupported-platform" });

        const err = yield* Effect.flip(
          applyCopyInstall(deps, {
            session,
            environmentId: ENV_ID,
            reviewId: SkillOperationReviewId.make("a".repeat(32)),
            requestId: SkillOperationRequestId.make("req-copy-delegate"),
          }),
        );
        assert.strictEqual(err.reason, "review-invalid");
        assert.strictEqual(executeCalls, 1);
      }),
  );

  it.effect(
    "classifies update-copy across unchanged, safe exclude-only partial, live intermediate quarantine, crash quarantine, mid-discard, unmarked absence after discard, and final applied candidate",
    () =>
      Effect.gen(function* () {
        const placementId = SkillPlacementId.make("c".repeat(32));
        const beforeTreeDigest = `sha256:${"b".repeat(64)}` as LibraryContentDigest;
        const beforeDescDigest = `sha256:${"c".repeat(64)}` as LibraryContentDigest;
        const beforeRawFingerprint = `sha256:${"d".repeat(64)}` as LibraryContentDigest;
        const afterDescDigest = DESC_DIGEST;

        const updatePlan: CopyUpdatePersistedPlan = {
          copyVersion: 1,
          mode: "update-copy",
          placementId,
          witness: makePlan(true).witness,
          leaf: "Demo-Skill",
          beforePlacement: {
            placementId,
            packageId: PKG_ID,
            revisionId: REV_ID,
            componentId: COMP_ID,
            installedFingerprint: beforeRawFingerprint,
            rowVersion: 1,
            realizationCheckoutKey: "registered",
            ownedRootId: "physical:v1:neutral:dev:1:ino:10",
          },
          beforeTree: {
            identity: { dev: "1", ino: "55" },
            digest: beforeTreeDigest,
            descriptorDigest: beforeDescDigest,
            rawFingerprint: beforeRawFingerprint,
            classification: "unchanged",
          },
          afterRowVersion: 2,
          packageId: PKG_ID,
          revisionId: `sha256:${"e".repeat(64)}` as LibraryRevisionId,
          componentId: COMP_ID,
          provenanceKind: "frontmatter",
          portableDigest: "f".repeat(64),
          descriptorDigest: afterDescDigest,
          fileCount: 2,
          totalBytes: 300,
          git: {
            kind: "owned",
            environmentId: ENV_ID,
            initialBlockPresent: false,
            initialBlockDigest: null,
            expectedBlockDigest: BLOCK_DIGEST,
            managedLinkLeaves: [],
          },
          steps: ["ensure-git-exclude", "quarantine-copy", "publish-copy", "discard-quarantine"],
        };
        const images = copyPersistedStepImages(updatePlan);
        assert.lengthOf(images, 4);

        const makeUpdateOp = (
          states: ReadonlyArray<{
            readonly state: "pending" | "done";
            readonly receipt: Journal.SkillStepReceipt | null;
          }>,
        ): SkillJournalOperation => ({
          opId: OP_ID,
          issuerSessionId: "session-1" as never,
          requestId: "req-update-1" as never,
          targetIdentity: TARGET_ID,
          kind: "update",
          schemaVersion: 1,
          status: "pending",
          preconditionDigest: "7".repeat(64),
          planJson: JSON.stringify({
            executorVersion: 1,
            reviewIdDigest: `sha256:${"8".repeat(64)}`,
            direction: "forward",
            operationClass: "filesystem",
            action: "update-copy",
            plan: updatePlan,
          }),
          preimageRef: OP_ID,
          projectId: PROJECT_ID,
          undoOfOpId: null,
          repairsOpId: null,
          undoneByOpId: null,
          finishDetails: null,
          reservedBytes: 128,
          createdAt: 1,
          finishedAt: null,
          steps: updatePlan.steps.map((_, ordinal) => ({
            ordinal,
            preimage: images[ordinal]!.preimage,
            postimage: images[ordinal]!.postimage,
            state: states[ordinal]!.state,
            receipt: states[ordinal]!.receipt,
            undo:
              ordinal === 1
                ? { sha256: "9".repeat(64), size: 128, format: "tree-archive-v1" as const }
                : null,
          })),
        });

        const beforeSummary: SkillTreeSummary = {
          kind: "tree-summary",
          identity: { dev: 1n, ino: 55n },
          digest: beforeTreeDigest,
          descriptorDigest: beforeDescDigest,
          rawFingerprint: beforeRawFingerprint,
          entryCount: 2,
          fileCount: 1,
          directoryCount: 1,
          totalBytes: 100,
        };
        const beforeReceipt: Journal.SkillStepReceipt = {
          version: 1,
          kind: "tree",
          identity: { dev: "1", ino: "55" },
          contentModeDigest: beforeTreeDigest,
          descriptorDigest: beforeDescDigest,
        };
        const absentReceipt: Journal.SkillStepReceipt = { version: 1, kind: "absent" };

        let currentProved = makeProved({
          entry: { kind: "present", type: "Directory", identity: { dev: 1n, ino: 55n } },
        });
        let currentExclude: Excludes.GitSkillExcludeInspection = {
          status: "ok",
          blockPresent: false,
          blockDigest: null,
          hasReservedSlotRules: false,
          managedLeaves: [],
        };
        let currentLeftovers: ReadonlyArray<{
          readonly operationId: SkillOperationId;
          readonly kind: "stage" | "quarantine" | "swap";
        }> = [];
        let leafObserve: { readonly kind: "absent" } | SkillTreeSummary = beforeSummary;
        let quarantineObserve: { readonly kind: "absent" } | SkillTreeSummary = { kind: "absent" };

        const targets = {
          proveDestinationRecovery: () => Effect.succeed(currentProved),
        } as unknown as Target.SkillMutationTarget["Service"];
        const excludes = {
          inspect: () => Effect.succeed(currentExclude),
        } as unknown as Excludes.GitSkillExcludes["Service"];
        const worker = {
          observe: (_proof: unknown, slot?: { readonly kind: string }) =>
            Effect.succeed(slot?.kind === "quarantine" ? quarantineObserve : leafObserve),
          dispatch: (job: { readonly op: string }) =>
            job.op === "listLeftovers"
              ? Effect.succeed(currentLeftovers)
              : Effect.die(`unexpected job ${job.op}`),
        } as unknown as Worker.SkillMutationWorker["Service"];

        const observer = makeCopyOperationObserver({ targets, excludes, worker });

        // 1. 0-step unchanged matches [pre0, pre1, pre2, pre3].
        const op0 = makeUpdateOp([
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
        ]);
        const obs0 = yield* observeOperationOutcome(worker, op0, observer);
        assert.strictEqual(obs0.kind, "proved");

        // 2. Exclude-only done prefix is safe partial when tree is still intact.
        currentExclude = {
          status: "ok",
          blockPresent: true,
          blockDigest: BLOCK_DIGEST,
          hasReservedSlotRules: true,
          managedLeaves: [],
        };
        const op1 = makeUpdateOp([
          { state: "done", receipt: excludeReceipt },
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
        ]);
        const obs1 = yield* observeOperationOutcome(worker, op1, observer);
        assert.strictEqual(obs1.kind, "proved");
        assert.isTrue(observer.isSafePartialPrefix?.(op1, 1, updatePlan));

        // 3. Quarantine done + leaf absent + quarantine slot intact:
        //    - allowed during live forward step verification (allowExpectedLiveSlots: true)
        //    - rejected on settlement/startup (allowExpectedLiveSlots omitted -> inconclusive -> repair-required)
        currentProved = makeProved({ entry: { kind: "absent" } });
        leafObserve = { kind: "absent" };
        quarantineObserve = beforeSummary;
        currentLeftovers = [{ operationId: OP_ID, kind: "quarantine" }];
        const op2 = makeUpdateOp([
          { state: "done", receipt: excludeReceipt },
          { state: "done", receipt: beforeReceipt },
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
        ]);
        const obs2Live = yield* observeOperationOutcome(worker, op2, observer, undefined, {
          allowExpectedLiveSlots: true,
        });
        assert.strictEqual(obs2Live.kind, "proved");
        assert.isFalse(observer.isSafePartialPrefix?.(op2, 2, updatePlan));
        const obs2Settle = yield* observeOperationOutcome(worker, op2, observer);
        assert.deepStrictEqual(obs2Settle, { kind: "inconclusive" });

        // 4. Quarantine done + publish done + quarantine slot intact:
        //    - allowed during live forward step verification
        //    - rejected on settlement/startup
        currentProved = makeProved({
          leaf: "Demo-Skill",
          entry: { kind: "present", type: "Directory", identity: { dev: 1n, ino: 99n } },
        });
        leafObserve = sampleTreeSummary;
        const op3 = makeUpdateOp([
          { state: "done", receipt: excludeReceipt },
          { state: "done", receipt: beforeReceipt },
          { state: "done", receipt: treeReceipt },
          { state: "pending", receipt: null },
        ]);
        const obs3Live = yield* observeOperationOutcome(worker, op3, observer, undefined, {
          allowExpectedLiveSlots: true,
        });
        assert.strictEqual(obs3Live.kind, "proved");
        assert.isFalse(observer.isSafePartialPrefix?.(op3, 3, updatePlan));
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, op3, observer), {
          kind: "inconclusive",
        });

        // 5. Unmarked absence after discard (quarantine slot gone while discard is still pending) -> repair-required!
        currentLeftovers = [];
        quarantineObserve = { kind: "absent" };
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, op3, observer), {
          kind: "inconclusive",
        });

        // 6. All steps done (live final candidate) -> proved; startup rejects pending row with final step done!
        const op4 = makeUpdateOp([
          { state: "done", receipt: excludeReceipt },
          { state: "done", receipt: beforeReceipt },
          { state: "done", receipt: treeReceipt },
          { state: "done", receipt: absentReceipt },
        ]);
        const obs4Live = yield* observeOperationOutcome(worker, op4, observer);
        assert.strictEqual(obs4Live.kind, "proved");
        const startupObserver = makeCopyOperationObserver({
          targets,
          excludes,
          worker,
          isStartup: true,
        });
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, op4, startupObserver), {
          kind: "inconclusive",
        });
      }),
  );

  it.effect(
    "classifies remove-copy across unchanged, safe exclude-only partial, live quarantine, crash quarantine, mid-discard, unmarked absence after discard, and final applied candidate",
    () =>
      Effect.gen(function* () {
        const beforeTreeDigest = `sha256:${"a".repeat(64)}` as LibraryContentDigest;
        const beforeDescDigest = `sha256:${"b".repeat(64)}` as LibraryContentDigest;
        const beforeRawFingerprint = `sha256:${"c".repeat(64)}` as LibraryContentDigest;
        const placementId = SkillPlacementId.make("2".repeat(32));

        const removePlan: CopyRemovePersistedPlan = {
          copyVersion: 1,
          mode: "remove-copy",
          placementId,
          witness: makePlan(true).witness,
          leaf: "Demo-Skill",
          beforePlacement: {
            placementId,
            packageId: PKG_ID,
            revisionId: REV_ID,
            componentId: COMP_ID,
            installedFingerprint: beforeRawFingerprint,
            rowVersion: 1,
            realizationCheckoutKey: "registered",
            ownedRootId: "physical:v1:neutral:dev:1:ino:10",
          },
          beforeTree: {
            identity: { dev: "1", ino: "77" },
            digest: beforeTreeDigest,
            descriptorDigest: beforeDescDigest,
            rawFingerprint: beforeRawFingerprint,
            classification: "unchanged",
          },
          git: makePlan(true).git,
          steps: ["ensure-git-exclude", "quarantine-copy", "discard-quarantine"],
        };
        assert.isTrue(Option.isSome(decodeCopyPersistedPlan(removePlan)));

        const stepImages = copyPersistedStepImages(removePlan);
        // Persisted v1 markers from the device/inode-only plan.
        assert.deepStrictEqual(stepImages[1], {
          preimage: "e9045df8be3ac5d1bb3b828ab32c0520e434cc6971b4f6c58fc4359bba13b81e",
          postimage: "0f9bdb3d70ed059fa3d096f713c445a9ebb74726e58b7a5cbf2671b141b1f133",
        });
        const beforeSummary: SkillTreeSummary = {
          kind: "tree-summary",
          identity: { dev: 1n, ino: 77n, birthtimeNs: 123n },
          digest: beforeTreeDigest,
          descriptorDigest: beforeDescDigest,
          rawFingerprint: beforeRawFingerprint,
          entryCount: 2,
          fileCount: 1,
          directoryCount: 1,
          totalBytes: 64,
        };

        let currentProved = makeProved({
          leaf: "Demo-Skill",
          entry: { kind: "present", type: "Directory", identity: { dev: 1n, ino: 77n } },
        });
        let currentExclude: Effect.Success<
          ReturnType<Excludes.GitSkillExcludes["Service"]["inspect"]>
        > = {
          status: "ok",
          blockPresent: false,
          blockDigest: null,
          hasReservedSlotRules: false,
          managedLeaves: [],
        };
        let currentLeftovers: ReadonlyArray<{
          readonly kind: "stage" | "quarantine" | "swap";
          readonly operationId: SkillOperationId;
        }> = [];
        let leafObserve: SkillTreeSummary | { readonly kind: "absent" } = beforeSummary;
        let quarantineObserve: SkillTreeSummary | { readonly kind: "absent" } = { kind: "absent" };

        const targets = {
          proveDestinationRecovery: () => Effect.succeed(currentProved),
        } as unknown as Target.SkillMutationTarget["Service"];
        const excludes = {
          inspect: () => Effect.succeed(currentExclude),
        } as unknown as Excludes.GitSkillExcludes["Service"];
        const worker = {
          dispatch: (job: { readonly op: string }) =>
            job.op === "listLeftovers"
              ? Effect.succeed(currentLeftovers)
              : Effect.die(`unexpected job ${job.op}`),
          observe: (_target: unknown, slot?: { readonly kind: "stage" | "quarantine" | "swap" }) =>
            Effect.succeed(slot?.kind === "quarantine" ? quarantineObserve : leafObserve),
        } as unknown as Worker.SkillMutationWorker["Service"];

        const observer = makeCopyOperationObserver({ targets, excludes, worker });
        const makeRemoveOp = (
          states: ReadonlyArray<{
            readonly state: "pending" | "done";
            readonly receipt: Journal.SkillStepReceipt | null;
          }>,
        ): SkillJournalOperation => ({
          opId: OP_ID,
          issuerSessionId: AuthSessionId.make("sess-1"),
          requestId: SkillOperationRequestId.make("req-rm"),
          targetIdentity: TARGET_ID,
          kind: "remove-copy",
          preconditionDigest: "e".repeat(64),
          schemaVersion: 1,
          status: "pending",
          planJson: JSON.stringify({
            executorVersion: 1,
            reviewIdDigest: `sha256:${"f".repeat(64)}`,
            direction: "forward",
            operationClass: "filesystem",
            action: "remove-copy",
            plan: removePlan,
          }),
          preimageRef: OP_ID,
          reservedBytes: 256,
          createdAt: 1,
          finishedAt: null,
          projectId: PROJECT_ID,
          undoOfOpId: null,
          repairsOpId: null,
          undoneByOpId: null,
          finishDetails: null,
          steps: stepImages.map((image, ordinal) => ({
            ordinal,
            preimage: image.preimage,
            postimage: image.postimage,
            undo:
              ordinal === 1
                ? { sha256: "9".repeat(64), size: 256, format: "tree-archive-v1" as const }
                : null,
            state: states[ordinal]!.state,
            receipt: states[ordinal]!.receipt,
          })),
        });

        const excludeReceipt: Journal.SkillStepReceipt = {
          version: 1,
          kind: "git-exclude",
          blockPresent: true,
          ruleDigest: BLOCK_DIGEST,
        };
        const beforeReceipt: Journal.SkillStepReceipt = {
          version: 1,
          kind: "tree",
          identity: { dev: "1", ino: "77" },
          contentModeDigest: beforeTreeDigest,
          descriptorDigest: beforeDescDigest,
        };
        const absentReceipt: Journal.SkillStepReceipt = { version: 1, kind: "absent" };

        // 1. Unchanged -> proved with all preimages.
        const op0 = makeRemoveOp([
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
        ]);
        const obs0 = yield* observeOperationOutcome(worker, op0, observer);
        assert.strictEqual(obs0.kind, "proved");

        // 2. Safe exclude-only partial -> proved & safe partial.
        currentExclude = {
          status: "ok",
          blockPresent: true,
          blockDigest: BLOCK_DIGEST,
          hasReservedSlotRules: true,
          managedLeaves: [],
        };
        const op1 = makeRemoveOp([
          { state: "done", receipt: excludeReceipt },
          { state: "pending", receipt: null },
          { state: "pending", receipt: null },
        ]);
        const obs1 = yield* observeOperationOutcome(worker, op1, observer);
        assert.strictEqual(obs1.kind, "proved");
        assert.isTrue(observer.isSafePartialPrefix?.(op1, 1, removePlan));

        // 3. Quarantine done + slot intact: allowed live, rejected on settle/startup.
        currentProved = makeProved({ leaf: "Demo-Skill", entry: { kind: "absent" } });
        leafObserve = { kind: "absent" };
        quarantineObserve = beforeSummary;
        currentLeftovers = [{ kind: "quarantine", operationId: OP_ID }];
        const op2 = makeRemoveOp([
          { state: "done", receipt: excludeReceipt },
          { state: "done", receipt: beforeReceipt },
          { state: "pending", receipt: null },
        ]);
        const obs2Live = yield* observeOperationOutcome(worker, op2, observer, undefined, {
          allowExpectedLiveSlots: true,
        });
        assert.strictEqual(obs2Live.kind, "proved");
        const mixedOp = makeRemoveOp([
          { state: "done", receipt: excludeReceipt },
          {
            state: "done",
            receipt: {
              ...beforeReceipt,
              identity: { ...beforeReceipt.identity, birthtimeNs: "124" },
            },
          },
          { state: "pending", receipt: null },
        ]);
        assert.deepStrictEqual(
          yield* observeOperationOutcome(worker, mixedOp, observer, undefined, {
            allowExpectedLiveSlots: true,
          }),
          { kind: "inconclusive" },
        );
        assert.isFalse(observer.isSafePartialPrefix?.(op2, 2, removePlan));
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, op2, observer), {
          kind: "inconclusive",
        });

        // 4. Unmarked absence after discard (quarantine gone while discard still pending) -> inconclusive!
        currentLeftovers = [];
        quarantineObserve = { kind: "absent" };
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, op2, observer), {
          kind: "inconclusive",
        });

        // 5. All steps done: proved live, rejected on startup!
        const op3 = makeRemoveOp([
          { state: "done", receipt: excludeReceipt },
          { state: "done", receipt: beforeReceipt },
          { state: "done", receipt: absentReceipt },
        ]);
        assert.strictEqual((yield* observeOperationOutcome(worker, op3, observer)).kind, "proved");
        const startupObserver = makeCopyOperationObserver({
          targets,
          excludes,
          worker,
          isStartup: true,
        });
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, op3, startupObserver), {
          kind: "inconclusive",
        });
      }),
  );

  it.effect(
    "classifies undo-install-copy, undo-update-copy, and undo-remove-copy plans including mode-masked publish-archive descriptor checks",
    () =>
      Effect.gen(function* () {
        const sourceOpId = SkillOperationId.make("b".repeat(32));
        const placementId = SkillPlacementId.make("3".repeat(32));
        const beforeDigest = `sha256:${"a".repeat(64)}` as LibraryContentDigest;
        const beforeDesc = `sha256:${"b".repeat(64)}` as LibraryContentDigest;
        const beforeRaw = `sha256:${"c".repeat(64)}` as LibraryContentDigest;
        const archiveSha = `sha256:${"d".repeat(64)}` as LibraryContentDigest;
        const restoredDigest = `sha256:${"e".repeat(64)}` as LibraryContentDigest;
        const restoredDesc = `sha256:${"f".repeat(64)}` as LibraryContentDigest;
        const restoredRawMasked = `sha256:${"1".repeat(64)}` as LibraryContentDigest;
        const witness = makePlan(true).witness;
        const git = makePlan(true).git;
        const beforePlacement = {
          placementId,
          packageId: PKG_ID,
          revisionId: REV_ID,
          componentId: COMP_ID,
          installedFingerprint: beforeRaw,
          rowVersion: 2,
          realizationCheckoutKey: "registered",
          ownedRootId: "physical:v1:neutral:dev:1:ino:10",
        };
        const beforeTree = {
          identity: { dev: "1", ino: "77" },
          digest: beforeDigest,
          descriptorDigest: beforeDesc,
          rawFingerprint: beforeRaw,
          classification: "unchanged" as const,
        };

        const undoInstallPlan: CopyUndoInstallPersistedPlan = {
          copyVersion: 1,
          mode: "undo-install-copy",
          undoOfOpId: sourceOpId,
          placementId,
          witness,
          leaf: "Demo-Skill",
          beforePlacement,
          beforeTree,
          git,
          steps: ["quarantine-copy", "discard-quarantine"],
        };
        const undoUpdatePlan: CopyUndoUpdatePersistedPlan = {
          copyVersion: 1,
          mode: "undo-update-copy",
          undoOfOpId: sourceOpId,
          sourceArchiveStepOrdinal: 0,
          sourceArchiveSha256: archiveSha,
          sourceArchiveByteLength: 512,
          expectedArchiveDescriptorDigest: restoredDesc,
          placementId,
          witness,
          leaf: "Demo-Skill",
          beforePlacement,
          restorePlacement: { ...beforePlacement, rowVersion: 1 },
          afterRowVersion: 3,
          beforeTree,
          git,
          steps: ["quarantine-copy", "publish-archive", "discard-quarantine"],
        };
        const undoRemovePlan: CopyUndoRemovePersistedPlan = {
          copyVersion: 1,
          mode: "undo-remove-copy",
          undoOfOpId: sourceOpId,
          sourceArchiveStepOrdinal: 0,
          sourceArchiveSha256: archiveSha,
          sourceArchiveByteLength: 512,
          expectedArchiveDescriptorDigest: restoredDesc,
          witness,
          leaf: "Demo-Skill",
          restorePlacement: { ...beforePlacement, rowVersion: 1 },
          git,
          steps: ["ensure-git-exclude", "publish-archive"],
        };

        assert.isTrue(Option.isSome(decodeCopyPersistedPlan(undoInstallPlan)));
        assert.isTrue(Option.isSome(decodeCopyPersistedPlan(undoUpdatePlan)));
        assert.isTrue(Option.isSome(decodeCopyPersistedPlan(undoRemovePlan)));

        // Verify undo-update-copy live publish-archive accepts mode-masked rawFingerprint as long as
        // receipt identity + contentModeDigest + expectedArchiveDescriptorDigest match.
        const images = copyPersistedStepImages(undoUpdatePlan);
        const beforeSummary: SkillTreeSummary = {
          kind: "tree-summary",
          identity: { dev: 1n, ino: 77n },
          digest: beforeDigest,
          descriptorDigest: beforeDesc,
          rawFingerprint: beforeRaw,
          entryCount: 2,
          fileCount: 1,
          directoryCount: 1,
          totalBytes: 64,
        };
        const restoredSummary: SkillTreeSummary = {
          kind: "tree-summary",
          identity: { dev: 1n, ino: 88n },
          digest: restoredDigest,
          descriptorDigest: restoredDesc,
          rawFingerprint: restoredRawMasked,
          entryCount: 2,
          fileCount: 1,
          directoryCount: 1,
          totalBytes: 64,
        };
        const targets = {
          proveDestinationRecovery: () =>
            Effect.succeed(
              makeProved({
                leaf: "Demo-Skill",
                entry: { kind: "present", type: "Directory", identity: { dev: 1n, ino: 88n } },
              }),
            ),
        } as unknown as Target.SkillMutationTarget["Service"];
        const excludes = {
          inspect: () =>
            Effect.succeed({
              status: "ok",
              blockPresent: true,
              blockDigest: BLOCK_DIGEST,
              hasReservedSlotRules: true,
              managedLeaves: [],
            }),
        } as unknown as Excludes.GitSkillExcludes["Service"];
        const worker = {
          dispatch: (job: { readonly op: string }) =>
            job.op === "listLeftovers"
              ? Effect.succeed([{ kind: "quarantine" as const, operationId: OP_ID }])
              : Effect.die(`unexpected job ${job.op}`),
          observe: (_target: unknown, slot?: { readonly kind: string }) =>
            Effect.succeed(slot?.kind === "quarantine" ? beforeSummary : restoredSummary),
        } as unknown as Worker.SkillMutationWorker["Service"];

        const observer = makeCopyOperationObserver({ targets, excludes, worker });
        const op: SkillJournalOperation = {
          opId: OP_ID,
          issuerSessionId: AuthSessionId.make("sess-1"),
          requestId: SkillOperationRequestId.make("req-undo-upd"),
          targetIdentity: TARGET_ID,
          kind: "update",
          preconditionDigest: "e".repeat(64),
          schemaVersion: 1,
          status: "pending",
          planJson: JSON.stringify({
            executorVersion: 1,
            reviewIdDigest: `sha256:${"f".repeat(64)}`,
            direction: "undo",
            operationClass: "filesystem",
            action: "undo-update-copy",
            plan: undoUpdatePlan,
          }),
          preimageRef: OP_ID,
          reservedBytes: 256,
          createdAt: 1,
          finishedAt: null,
          projectId: PROJECT_ID,
          undoOfOpId: sourceOpId,
          repairsOpId: null,
          undoneByOpId: null,
          finishDetails: null,
          steps: images.map((image, ordinal) => ({
            ordinal,
            preimage: image.preimage,
            postimage: image.postimage,
            undo:
              ordinal === 0
                ? { sha256: "9".repeat(64), size: 256, format: "tree-archive-v1" as const }
                : null,
            state: ordinal < 2 ? ("done" as const) : ("pending" as const),
            receipt:
              ordinal === 0
                ? {
                    version: 1 as const,
                    kind: "tree" as const,
                    identity: { dev: "1", ino: "77" },
                    contentModeDigest: beforeDigest,
                    descriptorDigest: beforeDesc,
                  }
                : ordinal === 1
                  ? {
                      version: 1 as const,
                      kind: "tree" as const,
                      identity: { dev: "1", ino: "88" },
                      contentModeDigest: restoredDigest,
                      descriptorDigest: restoredDesc,
                    }
                  : null,
          })),
        };
        const liveRes = yield* observeOperationOutcome(worker, op, observer, undefined, {
          allowExpectedLiveSlots: true,
        });
        assert.strictEqual(liveRes.kind, "proved");
        // Settlement without allowExpectedLiveSlots rejects remaining quarantine -> repair-required!
        assert.deepStrictEqual(yield* observeOperationOutcome(worker, op, observer), {
          kind: "inconclusive",
        });
      }),
  );

  it.effect(
    "preserves the original skillCopy span names on planOwnedGitExcludesForPreview and verifyGitStateForSeal",
    () =>
      Effect.gen(function* () {
        const spanNames: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            spanNames.push(options.name);
            return Tracer.nativeTracer.span(options);
          },
        });
        const nonGitProved = makeProved({ git: { kind: "none", reason: "no-repository" } });
        const excludesStub = {} as Excludes.GitSkillExcludes["Service"];

        const planned = yield* planOwnedGitExcludesForPreview(
          { excludes: excludesStub },
          { proved: nonGitProved, environmentId: ENV_ID, verifyPaths: [] },
        ).pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
        assert.isTrue(planned.ok);
        if (!planned.ok) return;

        yield* verifyGitStateForSeal(
          { excludes: excludesStub },
          { proved: nonGitProved, environmentId: ENV_ID, git: planned.gitPlan },
        ).pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));

        assert.isTrue(spanNames.includes("skillCopy.planOwnedGitExcludesForPreview"));
        assert.isTrue(spanNames.includes("skillCopy.verifyGitStateForSeal"));
        assert.isFalse(spanNames.includes("skillCopySteps.planOwnedGitExcludesForPreview"));
        assert.isFalse(spanNames.includes("skillCopySteps.verifyGitStateForSeal"));
      }),
  );
});
