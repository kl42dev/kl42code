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
import { applyCopyInstall, previewCopyInstall, type CopyInstallDependencies } from "./skillCopy.ts";
import {
  copyInstallStepImages,
  makeCopyInstallObserver,
  makeCopyStartupObserver,
  type CopyInstallPersistedPlan,
} from "./skillCopyRecovery.ts";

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

        const observer = makeCopyInstallObserver({ targets, excludes, worker });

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
        } as unknown as CopyInstallDependencies;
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
});
