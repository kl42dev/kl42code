// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous filesystem mutations for startup crash/tamper fixtures.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  SkillOperationId,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { sha256Digest } from "../library/libraryRevision.ts";
import * as Target from "./SkillMutationTarget.ts";
import type * as Tree from "./SkillMutationTree.ts";
import * as Worker from "./SkillMutationWorker.ts";
import type * as Journal from "./SkillOperationJournal.ts";
import type { SkillJournalOperation } from "./SkillOperationObservation.ts";
import {
  applyFreshSetup,
  isSupportedPosixHost,
  makeSetupHarness,
  makeSqlFailure,
  ordinarySession,
  PRIMARY_PROJECT_ID,
  PRIMARY_SESSION_ID,
  TEST_ENVIRONMENT_ID,
} from "./skillSetup.fixture.ts";
import {
  CLAUDE_TARGET_DIGEST,
  createSetupObserver,
  forwardStepImages,
  interpretForwardReceiptPrefix,
  interpretUndoReceiptPrefix,
  observeForwardSetupSteps,
  observeUndoSetupSteps,
  SKILL_SETUP_CLAUDE_ALIAS_TARGET,
  undoStepImages,
  type SerializedIdentity,
  type SetupForwardPlan,
  type SetupForwardStepKind,
  type SetupUndoPlan,
  type SetupUndoStepSpec,
} from "./skillSetupRecovery.ts";

const BOUNDARY_ID: SerializedIdentity = { dev: "1", ino: "100" };
const AGENTS_ID: SerializedIdentity = { dev: "1", ino: "101" };
const AGENTS_SKILLS_ID: SerializedIdentity = { dev: "1", ino: "102" };
const CLAUDE_ID: SerializedIdentity = { dev: "1", ino: "103" };
const CLAUDE_ALIAS_ID: SerializedIdentity = { dev: "1", ino: "104" };
const DRIFT_ID: SerializedIdentity = { dev: "1", ino: "999" };

const ALL_FORWARD_STEPS: ReadonlyArray<SetupForwardStepKind> = [
  "create-agents",
  "create-agents-skills",
  "create-claude",
  "create-claude-skills",
];

const FORWARD_PLAN: SetupForwardPlan = {
  setupVersion: 1,
  mode: "forward",
  destination: { kind: "registered", projectId: PRIMARY_PROJECT_ID },
  boundaryIdentity: BOUNDARY_ID,
  includeClaudeAlias: true,
  initial: {
    agents: null,
    agentsSkills: null,
    claude: null,
    claudeSkills: null,
  },
  steps: ALL_FORWARD_STEPS,
};

const ALL_UNDO_STEPS: ReadonlyArray<SetupUndoStepSpec> = [
  {
    kind: "remove-claude-skills",
    claudeParent: CLAUDE_ID,
    identity: CLAUDE_ALIAS_ID,
    targetDigest: CLAUDE_TARGET_DIGEST,
  },
  { kind: "remove-claude", identity: CLAUDE_ID },
  { kind: "remove-agents-skills", agentsParent: AGENTS_ID, identity: AGENTS_SKILLS_ID },
  { kind: "remove-agents", identity: AGENTS_ID },
];

const UNDO_PLAN: SetupUndoPlan = {
  setupVersion: 1,
  mode: "undo",
  undoOfOpId: SkillOperationId.make("a".repeat(32)),
  destination: { kind: "registered", projectId: PRIMARY_PROJECT_ID },
  boundaryIdentity: BOUNDARY_ID,
  includeClaude: true,
  expectedParents: { agents: AGENTS_ID, claude: CLAUDE_ID },
  steps: ALL_UNDO_STEPS,
};

function makeForwardReceipts(): ReadonlyArray<Journal.SkillStepReceipt> {
  return [
    { version: 1, kind: "setup", parents: [AGENTS_ID, null], alias: null },
    { version: 1, kind: "setup", parents: [AGENTS_ID, AGENTS_SKILLS_ID], alias: null },
    { version: 1, kind: "setup", parents: [AGENTS_ID, AGENTS_SKILLS_ID, CLAUDE_ID], alias: null },
    {
      version: 1,
      kind: "setup",
      parents: [AGENTS_ID, AGENTS_SKILLS_ID, CLAUDE_ID],
      alias: { identity: CLAUDE_ALIAS_ID, targetDigest: CLAUDE_TARGET_DIGEST },
    },
  ];
}

function makeSyntheticForwardOperation(
  doneCount: number,
  receiptOverride?: { readonly ordinal: number; readonly receipt: Journal.SkillStepReceipt | null },
  stateOverride?: { readonly ordinal: number; readonly state: "pending" | "done" },
): SkillJournalOperation {
  const receipts = makeForwardReceipts();
  return {
    opId: SkillOperationId.make("a".repeat(32)),
    issuerSessionId: PRIMARY_SESSION_ID,
    requestId: SkillOperationRequestId.make("req-synthetic-fwd"),
    targetIdentity: SkillOperationTargetIdentity.make("skill:v1:synthetic"),
    kind: "setup",
    preconditionDigest: "1".repeat(64),
    schemaVersion: 1,
    status: "pending",
    planJson: JSON.stringify({
      executorVersion: 1,
      reviewIdDigest: `sha256:${"2".repeat(64)}`,
      direction: "forward",
      operationClass: "filesystem",
      action: "setup",
      plan: FORWARD_PLAN,
    }),
    preimageRef: null,
    reservedBytes: 0,
    createdAt: 1000,
    finishedAt: null,
    projectId: PRIMARY_PROJECT_ID,
    undoOfOpId: null,
    repairsOpId: null,
    undoneByOpId: null,
    finishDetails: null,
    steps: ALL_FORWARD_STEPS.map((stepKind, ordinal) => {
      const { preimage, postimage } = forwardStepImages(
        BOUNDARY_ID,
        FORWARD_PLAN.initial,
        stepKind,
      );
      const state =
        stateOverride?.ordinal === ordinal
          ? stateOverride.state
          : ordinal < doneCount
            ? "done"
            : "pending";
      const receipt =
        receiptOverride?.ordinal === ordinal
          ? receiptOverride.receipt
          : state === "done"
            ? receipts[ordinal]!
            : null;
      return { ordinal, preimage, postimage, undo: null, state, receipt };
    }),
  };
}

function makeSyntheticUndoOperation(
  doneCount: number,
  receiptOverride?: { readonly ordinal: number; readonly receipt: Journal.SkillStepReceipt | null },
  stateOverride?: { readonly ordinal: number; readonly state: "pending" | "done" },
): SkillJournalOperation {
  return {
    opId: SkillOperationId.make("b".repeat(32)),
    issuerSessionId: PRIMARY_SESSION_ID,
    requestId: SkillOperationRequestId.make("req-synthetic-undo"),
    targetIdentity: SkillOperationTargetIdentity.make("skill:v1:synthetic"),
    kind: "setup",
    preconditionDigest: "3".repeat(64),
    schemaVersion: 1,
    status: "pending",
    planJson: JSON.stringify({
      executorVersion: 1,
      reviewIdDigest: `sha256:${"4".repeat(64)}`,
      direction: "undo",
      operationClass: "filesystem",
      action: "undo-setup",
      plan: UNDO_PLAN,
    }),
    preimageRef: null,
    reservedBytes: 0,
    createdAt: 2000,
    finishedAt: null,
    projectId: PRIMARY_PROJECT_ID,
    undoOfOpId: UNDO_PLAN.undoOfOpId,
    repairsOpId: null,
    undoneByOpId: null,
    finishDetails: null,
    steps: ALL_UNDO_STEPS.map((spec, ordinal) => {
      const { preimage, postimage } = undoStepImages(BOUNDARY_ID, spec);
      const state =
        stateOverride?.ordinal === ordinal
          ? stateOverride.state
          : ordinal < doneCount
            ? "done"
            : "pending";
      const receipt =
        receiptOverride?.ordinal === ordinal
          ? receiptOverride.receipt
          : state === "done"
            ? ({ version: 1, kind: "absent" } satisfies Journal.SkillStepReceipt)
            : null;
      return { ordinal, preimage, postimage, undo: null, state, receipt };
    }),
  };
}

function dirObservation(
  id: SerializedIdentity,
  empty = true,
  hasOtherEntries = false,
): Tree.SetupDirectoryObservation {
  return {
    kind: "directory",
    identity: { dev: BigInt(id.dev), ino: BigInt(id.ino) },
    mode: 0o750,
    empty,
    hasOtherEntries,
  };
}

function aliasObservation(
  id: SerializedIdentity,
  target = SKILL_SETUP_CLAUDE_ALIAS_TARGET,
): Tree.SetupAliasObservation {
  return {
    kind: "link",
    identity: { dev: BigInt(id.dev), ino: BigInt(id.ino) },
    target,
  };
}

function makeObservation(overrides: Partial<Tree.SetupObservation> = {}): Tree.SetupObservation {
  return {
    boundary: { dev: BigInt(BOUNDARY_ID.dev), ino: BigInt(BOUNDARY_ID.ino) },
    agents: { kind: "absent" },
    agentsSkills: { kind: "absent" },
    claude: { kind: "absent" },
    claudeSkills: { kind: "absent" },
    ...overrides,
  };
}

describe("skillSetupRecovery", () => {
  it("interprets forward and undo receipt prefixes strictly and rejects malformed receipts", () => {
    const forwardCases: ReadonlyArray<{
      readonly name: string;
      readonly operation: SkillJournalOperation;
      readonly expectedDone: number | null;
      readonly expectedOwned: ReadonlyArray<SerializedIdentity | null> | null;
    }> = [
      {
        name: "valid-prefix-0",
        operation: makeSyntheticForwardOperation(0),
        expectedDone: 0,
        expectedOwned: [null, null, null, null],
      },
      {
        name: "valid-prefix-1",
        operation: makeSyntheticForwardOperation(1),
        expectedDone: 1,
        expectedOwned: [AGENTS_ID, null, null, null],
      },
      {
        name: "valid-prefix-4",
        operation: makeSyntheticForwardOperation(4),
        expectedDone: 4,
        expectedOwned: [AGENTS_ID, AGENTS_SKILLS_ID, CLAUDE_ID, CLAUDE_ALIAS_ID],
      },
      {
        name: "malformed-first-receipt-non-null-second-parent",
        operation: makeSyntheticForwardOperation(1, {
          ordinal: 0,
          receipt: {
            version: 1,
            kind: "setup",
            parents: [AGENTS_ID, AGENTS_SKILLS_ID],
            alias: null,
          },
        }),
        expectedDone: null,
        expectedOwned: null,
      },
      {
        name: "non-contiguous-done-after-pending",
        operation: makeSyntheticForwardOperation(1, undefined, { ordinal: 2, state: "done" }),
        expectedDone: null,
        expectedOwned: null,
      },
      {
        name: "parent-chain-mismatch-at-step-1",
        operation: makeSyntheticForwardOperation(2, {
          ordinal: 1,
          receipt: {
            version: 1,
            kind: "setup",
            parents: [DRIFT_ID, AGENTS_SKILLS_ID],
            alias: null,
          },
        }),
        expectedDone: null,
        expectedOwned: null,
      },
      {
        name: "wrong-alias-digest-at-step-3",
        operation: makeSyntheticForwardOperation(4, {
          ordinal: 3,
          receipt: {
            version: 1,
            kind: "setup",
            parents: [AGENTS_ID, AGENTS_SKILLS_ID, CLAUDE_ID],
            alias: { identity: CLAUDE_ALIAS_ID, targetDigest: sha256Digest("../wrong/skills") },
          },
        }),
        expectedDone: null,
        expectedOwned: null,
      },
    ];

    for (const testCase of forwardCases) {
      const result = interpretForwardReceiptPrefix(testCase.operation, FORWARD_PLAN);
      if (testCase.expectedDone === null) {
        assert.isNull(result, testCase.name);
      } else {
        assert.isNotNull(result, testCase.name);
        assert.strictEqual(result!.doneCount, testCase.expectedDone, testCase.name);
        assert.deepStrictEqual(
          [
            result!.ownedAgents,
            result!.ownedAgentsSkills,
            result!.ownedClaude,
            result!.ownedClaudeAlias?.identity ?? null,
          ],
          testCase.expectedOwned,
          testCase.name,
        );
      }
    }

    const undoCases = [
      { name: "undo-prefix-0", operation: makeSyntheticUndoOperation(0), expectedDone: 0 },
      { name: "undo-prefix-2", operation: makeSyntheticUndoOperation(2), expectedDone: 2 },
      { name: "undo-prefix-4", operation: makeSyntheticUndoOperation(4), expectedDone: 4 },
      {
        name: "undo-wrong-receipt-kind",
        operation: makeSyntheticUndoOperation(1, {
          ordinal: 0,
          receipt: { version: 1, kind: "setup", parents: [AGENTS_ID, null], alias: null },
        }),
        expectedDone: null,
      },
      {
        name: "undo-non-contiguous-done-after-pending",
        operation: makeSyntheticUndoOperation(1, undefined, { ordinal: 2, state: "done" }),
        expectedDone: null,
      },
    ] as const;

    for (const testCase of undoCases) {
      const result = interpretUndoReceiptPrefix(testCase.operation, UNDO_PLAN);
      if (testCase.expectedDone === null) {
        assert.isNull(result, testCase.name);
      } else {
        assert.isNotNull(result, testCase.name);
        assert.strictEqual(result!.doneCount, testCase.expectedDone, testCase.name);
        assert.lengthOf(result!.removedSteps, testCase.expectedDone, testCase.name);
        assert.lengthOf(result!.remainingSteps, 4 - testCase.expectedDone, testCase.name);
      }
    }

    // isSafePartialPrefix rejects stale reservation rows and malformed receipts through the same interpreter.
    const observer = createSetupObserver(
      {} as Target.SkillMutationTarget["Service"],
      {} as Worker.SkillMutationWorker["Service"],
    );
    assert.isTrue(
      observer.isSafePartialPrefix?.(makeSyntheticForwardOperation(1), 1, FORWARD_PLAN),
    );
    assert.isFalse(
      observer.isSafePartialPrefix?.(makeSyntheticForwardOperation(0), 1, FORWARD_PLAN),
    );
    assert.isFalse(
      observer.isSafePartialPrefix?.(
        makeSyntheticForwardOperation(1, {
          ordinal: 0,
          receipt: {
            version: 1,
            kind: "setup",
            parents: [AGENTS_ID, AGENTS_SKILLS_ID],
            alias: null,
          },
        }),
        1,
        FORWARD_PLAN,
      ),
    );
    assert.isTrue(observer.isSafePartialPrefix?.(makeSyntheticUndoOperation(2), 2, UNDO_PLAN));
    assert.isFalse(observer.isSafePartialPrefix?.(makeSyntheticUndoOperation(0), 2, UNDO_PLAN));
  });

  it("table-tests exact step-image observation for forward and undo prefixes without facade fixtures", () => {
    const forwardTable: ReadonlyArray<{
      readonly name: string;
      readonly doneCount: number;
      readonly observation: Tree.SetupObservation;
      readonly expectMatch: boolean;
    }> = [
      { name: "fwd-0-clean", doneCount: 0, observation: makeObservation(), expectMatch: true },
      {
        name: "fwd-0-unmarked-agents",
        doneCount: 0,
        observation: makeObservation({ agents: dirObservation(AGENTS_ID) }),
        expectMatch: false,
      },
      {
        name: "fwd-1-clean",
        doneCount: 1,
        observation: makeObservation({ agents: dirObservation(AGENTS_ID) }),
        expectMatch: true,
      },
      {
        name: "fwd-1-inode-drift",
        doneCount: 1,
        observation: makeObservation({ agents: dirObservation(DRIFT_ID) }),
        expectMatch: false,
      },
      {
        name: "fwd-1-unmarked-skills",
        doneCount: 1,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
        }),
        expectMatch: false,
      },
      {
        name: "fwd-2-clean",
        doneCount: 2,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
        }),
        expectMatch: true,
      },
      {
        name: "fwd-3-clean",
        doneCount: 3,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
          claude: dirObservation(CLAUDE_ID),
        }),
        expectMatch: true,
      },
      {
        name: "fwd-3-unmarked-alias",
        doneCount: 3,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
          claude: dirObservation(CLAUDE_ID, false),
          claudeSkills: aliasObservation(CLAUDE_ALIAS_ID),
        }),
        expectMatch: false,
      },
      {
        name: "fwd-4-clean",
        doneCount: 4,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
          claude: dirObservation(CLAUDE_ID, false),
          claudeSkills: aliasObservation(CLAUDE_ALIAS_ID),
        }),
        expectMatch: true,
      },
      {
        name: "fwd-unexpected-claude-symlink",
        doneCount: 1,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID),
          claude: { kind: "unexpected", entryKind: "link" },
        }),
        expectMatch: false,
      },
    ];

    for (const row of forwardTable) {
      const operation = makeSyntheticForwardOperation(row.doneCount);
      const observed = observeForwardSetupSteps(operation, FORWARD_PLAN, row.observation);
      if (!row.expectMatch) {
        assert.isNull(observed, row.name);
      } else {
        assert.deepStrictEqual(
          observed,
          operation.steps.map((step, ordinal) =>
            ordinal < row.doneCount ? step.postimage : step.preimage,
          ),
          row.name,
        );
      }
    }

    const undoTable: ReadonlyArray<{
      readonly name: string;
      readonly doneCount: number;
      readonly observation: Tree.SetupObservation;
      readonly expectMatch: boolean;
    }> = [
      {
        name: "undo-0-clean",
        doneCount: 0,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
          claude: dirObservation(CLAUDE_ID, false),
          claudeSkills: aliasObservation(CLAUDE_ALIAS_ID),
        }),
        expectMatch: true,
      },
      {
        name: "undo-0-unmarked-unlink",
        doneCount: 0,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
          claude: dirObservation(CLAUDE_ID),
        }),
        expectMatch: false,
      },
      {
        name: "undo-1-clean",
        doneCount: 1,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
          claude: dirObservation(CLAUDE_ID),
        }),
        expectMatch: true,
      },
      {
        name: "undo-2-clean",
        doneCount: 2,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
        }),
        expectMatch: true,
      },
      {
        name: "undo-3-clean",
        doneCount: 3,
        observation: makeObservation({
          agents: dirObservation(AGENTS_ID),
        }),
        expectMatch: true,
      },
      {
        name: "undo-4-clean",
        doneCount: 4,
        observation: makeObservation(),
        expectMatch: true,
      },
      {
        name: "undo-2-agents-inode-drift",
        doneCount: 2,
        observation: makeObservation({
          agents: dirObservation(DRIFT_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
        }),
        expectMatch: false,
      },
    ];

    for (const row of undoTable) {
      const operation = makeSyntheticUndoOperation(row.doneCount);
      const observed = observeUndoSetupSteps(operation, UNDO_PLAN, row.observation);
      if (!row.expectMatch) {
        assert.isNull(observed, row.name);
      } else {
        assert.deepStrictEqual(
          observed,
          operation.steps.map((step, ordinal) =>
            ordinal < row.doneCount ? step.postimage : step.preimage,
          ),
          row.name,
        );
      }
    }
  });

  it.effect(
    "start-up inspector classifies every Forward Setup prefix, unmarked effect, receipt drift, leftover slot, and unsupported native host",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        type ForwardPrefixCase = {
          readonly name: string;
          readonly doneSteps: number;
          readonly tamper?: (repository: string, opId: SkillOperationId) => void;
          readonly platformOverride?: NodeJS.Platform;
          readonly expectedStatus: "conflict" | "partial" | "applied" | "repair-required";
        };

        const cases: ReadonlyArray<ForwardPrefixCase> = [
          { name: "prefix-0-clean", doneSteps: 0, expectedStatus: "conflict" },
          {
            name: "prefix-0-unmarked-agents",
            doneSteps: 0,
            tamper: (repository) => NodeFS.mkdirSync(`${repository}/.agents`),
            expectedStatus: "repair-required",
          },
          { name: "prefix-1-clean", doneSteps: 1, expectedStatus: "partial" },
          {
            name: "prefix-1-unmarked-skills",
            doneSteps: 1,
            tamper: (repository) => NodeFS.mkdirSync(`${repository}/.agents/skills`),
            expectedStatus: "repair-required",
          },
          {
            name: "prefix-1-replaced-agents-inode",
            doneSteps: 1,
            tamper: (repository) => {
              // The replacement exists before the original goes, so no file system can reuse its inode.
              NodeFS.mkdirSync(`${repository}/.agents-replacement`);
              NodeFS.rmdirSync(`${repository}/.agents`);
              NodeFS.renameSync(`${repository}/.agents-replacement`, `${repository}/.agents`);
            },
            expectedStatus: "repair-required",
          },
          { name: "prefix-2-clean", doneSteps: 2, expectedStatus: "partial" },
          { name: "prefix-3-clean", doneSteps: 3, expectedStatus: "partial" },
          {
            name: "prefix-3-unmarked-alias",
            doneSteps: 3,
            tamper: (repository) =>
              NodeFS.symlinkSync("../.agents/skills", `${repository}/.claude/skills`),
            expectedStatus: "repair-required",
          },
          { name: "prefix-4-all-done-pending", doneSteps: 4, expectedStatus: "applied" },
          {
            name: "prefix-2-with-leftover-slot",
            doneSteps: 2,
            tamper: (repository, opId) => NodeFS.mkdirSync(`${repository}/.t3-skill-stage-${opId}`),
            expectedStatus: "repair-required",
          },
          {
            name: "prefix-1-claude-replaced-by-symlink",
            doneSteps: 1,
            tamper: (repository) =>
              NodeFS.symlinkSync(`${repository}/.agents`, `${repository}/.claude`),
            expectedStatus: "repair-required",
          },
          {
            name: "prefix-0-unsupported-host",
            doneSteps: 0,
            platformOverride: "win32",
            expectedStatus: "repair-required",
          },
        ];

        for (const testCase of cases) {
          const requestId = SkillOperationRequestId.make(`req-start-${testCase.name}`);
          const crashFixture = yield* makeSetupHarness({
            initGit: true,
            wrapJournal: (base) => ({
              ...base,
              finish: () => Effect.fail(makeSqlFailure("crash before finish")),
            }),
            wrapWorker: (base) => {
              let completed = 0;
              const gate = <A, E>(run: Effect.Effect<A, E>) => {
                if (completed >= testCase.doneSteps) {
                  return Effect.fail(
                    new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                  );
                }
                completed += 1;
                return run;
              };
              return {
                ...base,
                createSetupParent: (proof, expected) =>
                  gate(base.createSetupParent(proof, expected)),
                createSetupClaudeParent: (proof, expected) =>
                  gate(base.createSetupClaudeParent(proof, expected)),
                createSetupClaudeAlias: (proof, expected, claudeParent) =>
                  gate(base.createSetupClaudeAlias(proof, expected, claudeParent)),
              };
            },
          });

          const preview = yield* crashFixture.setup.previewSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination: registeredDestination,
            includeClaudeAlias: true,
          });
          assert.strictEqual(preview.status, "ready", testCase.name);
          if (preview.status !== "ready") return;

          const crashExit = yield* Effect.exit(
            crashFixture.setup.applySetup({
              session,
              environmentId: TEST_ENVIRONMENT_ID,
              reviewId: preview.reviewId,
              requestId,
            }),
          );
          assert.isTrue(Exit.isFailure(crashExit), testCase.name);
          const pendingOperation = yield* crashFixture.journal.findByRequest(
            PRIMARY_SESSION_ID,
            requestId,
          );
          assert.isDefined(pendingOperation, testCase.name);
          assert.strictEqual(pendingOperation?.status, "pending", testCase.name);
          const doneCount = pendingOperation?.steps.filter((step) => step.state === "done").length;

          if (testCase.doneSteps === 4) {
            const aliasStat = NodeFS.lstatSync(
              crashFixture.path.join(crashFixture.repository, ".claude", "skills"),
              { bigint: true },
            );
            const step2Receipt = pendingOperation!.steps[2]!.receipt;
            assert.strictEqual(step2Receipt?.kind, "setup");
            if (step2Receipt?.kind === "setup") {
              yield* crashFixture.journal.markStepDone(pendingOperation!.opId, 3, {
                version: 1,
                kind: "setup",
                parents: step2Receipt.parents,
                alias: {
                  identity: { dev: aliasStat.dev.toString(), ino: aliasStat.ino.toString() },
                  targetDigest: sha256Digest(SKILL_SETUP_CLAUDE_ALIAS_TARGET),
                },
              });
            }
          } else {
            assert.strictEqual(doneCount, testCase.doneSteps, testCase.name);
          }

          testCase.tamper?.(crashFixture.repository, pendingOperation!.opId);

          const restartFixture = yield* makeSetupHarness({
            root: crashFixture.root,
            home: crashFixture.home,
            repository: crashFixture.repository,
            baseDir: crashFixture.baseDir,
            dbPath: crashFixture.dbPath,
            ...(testCase.platformOverride !== undefined
              ? { platformOverride: testCase.platformOverride }
              : {}),
            skipStart: true,
          });
          const report = yield* restartFixture.startup.classifyOnStart();
          assert.strictEqual(report.readiness, "ready", testCase.name);
          assert.deepStrictEqual(
            report.outcomes,
            [{ opId: pendingOperation!.opId, status: testCase.expectedStatus }],
            testCase.name,
          );

          if (testCase.name === "prefix-1-clean") {
            const partialUndo = yield* restartFixture.setup.previewUndoSetup({
              session,
              environmentId: TEST_ENVIRONMENT_ID,
              opId: pendingOperation!.opId,
            });
            assert.strictEqual(partialUndo.status, "ready");
            if (partialUndo.status === "ready") {
              assert.deepStrictEqual(partialUndo.steps, ["remove-agents"]);
              const undone = yield* restartFixture.setup.applyUndoSetup({
                session,
                environmentId: TEST_ENVIRONMENT_ID,
                reviewId: partialUndo.reviewId,
                requestId: SkillOperationRequestId.make("req-undo-partial-prefix-1"),
              });
              assert.strictEqual(undone.operation.status, "applied");
              assert.isFalse(
                NodeFS.existsSync(restartFixture.path.join(restartFixture.repository, ".agents")),
              );
            }
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "start-up inspector classifies every Undo Setup prefix including full marked Undo recording undoneByOpId atomically",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();

        type UndoPrefixCase = {
          readonly name: string;
          readonly doneSteps: number;
          readonly tamper?: (repository: string) => void;
          readonly expectedStatus: "conflict" | "partial" | "applied" | "repair-required";
        };

        const cases: ReadonlyArray<UndoPrefixCase> = [
          { name: "undo-prefix-0-clean", doneSteps: 0, expectedStatus: "conflict" },
          {
            name: "undo-prefix-0-unmarked-unlink",
            doneSteps: 0,
            tamper: (repository) => NodeFS.unlinkSync(`${repository}/.claude/skills`),
            expectedStatus: "repair-required",
          },
          { name: "undo-prefix-1-clean", doneSteps: 1, expectedStatus: "partial" },
          {
            name: "undo-prefix-1-unmarked-rmdir-claude",
            doneSteps: 1,
            tamper: (repository) => NodeFS.rmdirSync(`${repository}/.claude`),
            expectedStatus: "repair-required",
          },
          { name: "undo-prefix-2-clean", doneSteps: 2, expectedStatus: "partial" },
          { name: "undo-prefix-3-clean", doneSteps: 3, expectedStatus: "partial" },
          { name: "undo-prefix-4-all-done-pending", doneSteps: 4, expectedStatus: "applied" },
        ];

        for (const testCase of cases) {
          const baseFixture = yield* makeSetupHarness({ initGit: true });
          const { applied: forwardApplied } = yield* applyFreshSetup(baseFixture, {
            session,
            includeClaudeAlias: true,
            requestId: `req-fwd-${testCase.name}`,
          });

          const undoCrashFixture = yield* makeSetupHarness({
            root: baseFixture.root,
            home: baseFixture.home,
            repository: baseFixture.repository,
            baseDir: baseFixture.baseDir,
            dbPath: baseFixture.dbPath,
            wrapJournal: (base) => ({
              ...base,
              finish: () => Effect.fail(makeSqlFailure("crash before undo finish")),
            }),
            wrapWorker: (base) => {
              let completed = 0;
              const gate = <A, E>(run: Effect.Effect<A, E>) => {
                if (completed >= testCase.doneSteps) {
                  return Effect.fail(
                    new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                  );
                }
                completed += 1;
                return run;
              };
              return {
                ...base,
                removeSetupClaudeAlias: (proof, claudeParent, expected) =>
                  gate(base.removeSetupClaudeAlias(proof, claudeParent, expected)),
                removeSetupDirectory: (proof, target, expected) =>
                  gate(base.removeSetupDirectory(proof, target, expected)),
              };
            },
          });

          const undoPreview = yield* undoCrashFixture.setup.previewUndoSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            opId: forwardApplied.operation.opId,
          });
          assert.strictEqual(undoPreview.status, "ready", testCase.name);
          if (undoPreview.status !== "ready") return;

          const undoRequestId = SkillOperationRequestId.make(`req-undo-${testCase.name}`);
          const exit = yield* Effect.exit(
            undoCrashFixture.setup.applyUndoSetup({
              session,
              environmentId: TEST_ENVIRONMENT_ID,
              reviewId: undoPreview.reviewId,
              requestId: undoRequestId,
            }),
          );
          assert.isTrue(Exit.isFailure(exit), testCase.name);
          const pendingUndo = yield* undoCrashFixture.journal.findByRequest(
            PRIMARY_SESSION_ID,
            undoRequestId,
          );
          assert.strictEqual(pendingUndo?.status, "pending", testCase.name);

          if (testCase.doneSteps === 4) {
            yield* baseFixture.journal.markStepDone(pendingUndo!.opId, 3, {
              version: 1,
              kind: "absent",
            });
          }

          testCase.tamper?.(baseFixture.repository);

          const restartFixture = yield* makeSetupHarness({
            root: baseFixture.root,
            home: baseFixture.home,
            repository: baseFixture.repository,
            baseDir: baseFixture.baseDir,
            dbPath: baseFixture.dbPath,
            skipStart: true,
          });
          const report = yield* restartFixture.startup.classifyOnStart();
          assert.strictEqual(report.readiness, "ready", testCase.name);
          assert.deepStrictEqual(
            report.outcomes,
            [{ opId: pendingUndo!.opId, status: testCase.expectedStatus }],
            testCase.name,
          );

          const originalAfter = yield* restartFixture.journal.findById(
            forwardApplied.operation.opId,
            { includePaths: true },
          );
          assert.strictEqual(
            originalAfter?.undoneByOpId,
            testCase.expectedStatus === "applied" ? pendingUndo!.opId : null,
            testCase.name,
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "leaves an inconclusive Claude spelling check in repair and skips alias spelling when the child is absent (R-64)",
    () =>
      Effect.gen(function* () {
        const spellingCalls: Array<Target.SetupClaudeSpellingCheck> = [];
        let failSpelling = false;
        const fakeProof: Target.ProvedSetupParents = {
          boundary: { path: "/fake-repo", identity: { dev: 1n, ino: 100n } },
          parents: [null, null],
          targetIdentity: SkillOperationTargetIdentity.make("skill:v1:synthetic-target"),
        };
        const fakeTarget = {
          proveSetupClaudeSpelling: (input: Target.SetupClaudeSpellingCheck) => {
            spellingCalls.push(input);
            return failSpelling
              ? Effect.fail(new Target.SkillMutationTargetError({ reason: "unreadable" }))
              : Effect.void;
          },
        } as unknown as Target.SkillMutationTarget["Service"];

        let observation = makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
          claude: dirObservation(CLAUDE_ID),
        });
        const fakeWorker = {
          observeSetup: () => Effect.succeed(observation),
        } as unknown as Worker.SkillMutationWorker["Service"];

        const observer = createSetupObserver(fakeTarget, fakeWorker);

        // 1. Present .claude with absent skills -> passes claudeAliasIdentity: null (no directory scan) and succeeds.
        const absentChildObserved = yield* observer.observeSteps(
          makeSyntheticForwardOperation(3),
          [fakeProof],
          FORWARD_PLAN,
        );
        assert.isNotNull(absentChildObserved);
        assert.lengthOf(spellingCalls, 1);
        assert.deepStrictEqual(spellingCalls[0], {
          boundary: fakeProof.boundary,
          claudeParentIdentity: { dev: 1n, ino: 103n },
          claudeAliasIdentity: null,
        });

        // 2. Present .claude with present skills -> passes both parent and alias identities.
        observation = makeObservation({
          agents: dirObservation(AGENTS_ID, false),
          agentsSkills: dirObservation(AGENTS_SKILLS_ID),
          claude: dirObservation(CLAUDE_ID, false),
          claudeSkills: {
            kind: "link",
            identity: { dev: 1n, ino: 104n },
            target: SKILL_SETUP_CLAUDE_ALIAS_TARGET,
          },
        });
        const presentAliasObserved = yield* observer.observeSteps(
          makeSyntheticForwardOperation(4),
          [fakeProof],
          FORWARD_PLAN,
        );
        assert.isNotNull(presentAliasObserved);
        assert.lengthOf(spellingCalls, 2);
        assert.deepStrictEqual(spellingCalls[1]?.claudeAliasIdentity, { dev: 1n, ino: 104n });

        // 3. Inconclusive spelling check -> observer returns null (leaves operation in repair-required).
        failSpelling = true;
        const inconclusiveObserved = yield* observer.observeSteps(
          makeSyntheticForwardOperation(4),
          [fakeProof],
          FORWARD_PLAN,
        );
        assert.isNull(inconclusiveObserved);
      }),
  );
});
