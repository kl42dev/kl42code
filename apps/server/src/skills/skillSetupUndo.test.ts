// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous filesystem mutations for Undo ownership and race fixtures.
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
import * as TestClock from "effect/testing/TestClock";

import * as Worker from "./SkillMutationWorker.ts";
import type { SkillJournalOperation } from "./SkillOperationObservation.ts";
import {
  applyFreshSetup,
  isSupportedPosixHost,
  makeSetupHarness,
  makeSqlFailure,
  ordinarySession,
  PRIMARY_PROJECT_ID,
  PRIMARY_SESSION_ID,
  runFixtureGit,
  TEST_ENVIRONMENT_ID,
} from "./skillSetup.fixture.ts";
import { forwardStepImages, type SetupForwardPlan } from "./skillSetupRecovery.ts";
import { extractOwnedComponents, type SkillSetupUndoRefusalReason } from "./skillSetupUndo.ts";

describe("skillSetupUndo", () => {
  it("extractOwnedComponents shares the strict receipt-prefix interpreter and rejects malformed first receipts", () => {
    const boundaryIdentity = { dev: "1", ino: "100" };
    const agentsIdentity = { dev: "1", ino: "101" };
    const skillsIdentity = { dev: "1", ino: "102" };
    const forwardPlan: SetupForwardPlan = {
      setupVersion: 1,
      mode: "forward",
      destination: { kind: "registered", projectId: PRIMARY_PROJECT_ID },
      boundaryIdentity,
      includeClaudeAlias: false,
      initial: { agents: null, agentsSkills: null, claude: null, claudeSkills: null },
      steps: ["create-agents", "create-agents-skills"],
    };
    const step0Images = forwardStepImages(boundaryIdentity, forwardPlan.initial, "create-agents");
    const step1Images = forwardStepImages(
      boundaryIdentity,
      forwardPlan.initial,
      "create-agents-skills",
    );

    const baseOperation: SkillJournalOperation = {
      opId: SkillOperationId.make("c".repeat(32)),
      issuerSessionId: PRIMARY_SESSION_ID,
      requestId: SkillOperationRequestId.make("req-owned-check"),
      targetIdentity: SkillOperationTargetIdentity.make("skill:v1:owned-check"),
      kind: "setup",
      preconditionDigest: "1".repeat(64),
      schemaVersion: 1,
      status: "partial",
      planJson: JSON.stringify({
        executorVersion: 1,
        reviewIdDigest: `sha256:${"2".repeat(64)}`,
        direction: "forward",
        operationClass: "filesystem",
        action: "setup",
        plan: forwardPlan,
      }),
      preimageRef: null,
      reservedBytes: 0,
      createdAt: 1000,
      finishedAt: 2000,
      projectId: PRIMARY_PROJECT_ID,
      undoOfOpId: null,
      repairsOpId: null,
      undoneByOpId: null,
      finishDetails: null,
      steps: [
        {
          ordinal: 0,
          preimage: step0Images.preimage,
          postimage: step0Images.postimage,
          undo: null,
          state: "done",
          receipt: { version: 1, kind: "setup", parents: [agentsIdentity, null], alias: null },
        },
        {
          ordinal: 1,
          preimage: step1Images.preimage,
          postimage: step1Images.postimage,
          undo: null,
          state: "pending",
          receipt: null,
        },
      ],
    };

    const validOwned = extractOwnedComponents(baseOperation);
    assert.isNotNull(validOwned);
    assert.deepStrictEqual(validOwned?.ownedAgents, agentsIdentity);
    assert.isNull(validOwned?.ownedAgentsSkills);

    // Malformed first receipt with non-null second parent must fail closed, matching recovery.
    const malformedOperation: SkillJournalOperation = {
      ...baseOperation,
      steps: [
        {
          ...baseOperation.steps[0]!,
          receipt: {
            version: 1,
            kind: "setup",
            parents: [agentsIdentity, skillsIdentity],
            alias: null,
          },
        },
        baseOperation.steps[1]!,
      ],
    };
    assert.isNull(extractOwnedComponents(malformedOperation));
  });

  it.effect(
    "table-tests Undo refusals for used directories, Git-tracked alias, changed parents, and removed ownership",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        type UndoRefusalCase = {
          readonly name: string;
          readonly mutateAfterSetup: (repository: string) => void;
          readonly expectedReason: SkillSetupUndoRefusalReason;
          readonly verifyPreserved?: (repository: string) => void;
        };

        const refusalTable: ReadonlyArray<UndoRefusalCase> = [
          {
            name: "used-agents-skills",
            mutateAfterSetup: (repository) => {
              NodeFS.writeFileSync(`${repository}/.agents/skills/my-skill.md`, "important");
            },
            expectedReason: "directory-not-empty",
            verifyPreserved: (repository) => {
              assert.strictEqual(
                NodeFS.readFileSync(`${repository}/.agents/skills/my-skill.md`, "utf8"),
                "important",
              );
            },
          },
          {
            name: "used-agents-sibling",
            mutateAfterSetup: (repository) => {
              NodeFS.writeFileSync(`${repository}/.agents/notes.txt`, "keep");
            },
            expectedReason: "directory-not-empty",
            verifyPreserved: (repository) => {
              assert.strictEqual(
                NodeFS.readFileSync(`${repository}/.agents/notes.txt`, "utf8"),
                "keep",
              );
            },
          },
          {
            name: "used-claude-sibling",
            mutateAfterSetup: (repository) => {
              NodeFS.writeFileSync(`${repository}/.claude/settings.json`, "{}");
            },
            expectedReason: "directory-not-empty",
            verifyPreserved: (repository) => {
              assert.strictEqual(
                NodeFS.readFileSync(`${repository}/.claude/settings.json`, "utf8"),
                "{}",
              );
            },
          },
          {
            name: "staged-claude-alias",
            mutateAfterSetup: (repository) => {
              runFixtureGit(repository, "add", "--", ".claude/skills");
            },
            expectedReason: "alias-tracked-in-git",
            verifyPreserved: (repository) => {
              assert.strictEqual(
                NodeFS.readlinkSync(`${repository}/.claude/skills`),
                "../.agents/skills",
              );
            },
          },
          {
            name: "committed-claude-alias",
            mutateAfterSetup: (repository) => {
              runFixtureGit(repository, "add", "--", ".claude/skills");
              runFixtureGit(repository, "commit", "-qm", "Commit alias");
            },
            expectedReason: "alias-tracked-in-git",
            verifyPreserved: (repository) => {
              assert.strictEqual(
                NodeFS.readlinkSync(`${repository}/.claude/skills`),
                "../.agents/skills",
              );
            },
          },
          {
            name: "deleted-owned-alias",
            mutateAfterSetup: (repository) => {
              NodeFS.unlinkSync(`${repository}/.claude/skills`);
            },
            expectedReason: "ownership-removed",
          },
          {
            name: "replaced-owned-alias-new-inode",
            mutateAfterSetup: (repository) => {
              // The replacement exists before the original goes, so no file system can reuse its inode.
              NodeFS.symlinkSync("../.agents/skills", `${repository}/.claude/skills-replacement`);
              NodeFS.renameSync(
                `${repository}/.claude/skills-replacement`,
                `${repository}/.claude/skills`,
              );
            },
            expectedReason: "ownership-removed",
          },
        ];

        for (const row of refusalTable) {
          const fixture = yield* makeSetupHarness({ initGit: true });
          const { applied } = yield* applyFreshSetup(fixture, {
            session,
            destination: registeredDestination,
            includeClaudeAlias: true,
            requestId: `req-undo-table-${row.name}`,
          });
          row.mutateAfterSetup(fixture.repository);
          const preview = yield* fixture.setup.previewUndoSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            opId: applied.operation.opId,
          });
          assert.deepStrictEqual(
            preview,
            { status: "refused", reason: row.expectedReason },
            row.name,
          );
          row.verifyPreserved?.(fixture.repository);
        }

        // Changed pre-existing parent (.agents pre-existed, Setup created .agents/skills, then .agents was replaced).
        const parentChangedFixture = yield* makeSetupHarness({ initGit: true });
        NodeFS.mkdirSync(
          parentChangedFixture.path.join(parentChangedFixture.repository, ".agents"),
        );
        const { preview: neutralOnlyPreview, applied: neutralOnlyApplied } = yield* applyFreshSetup(
          parentChangedFixture,
          {
            session,
            destination: registeredDestination,
            includeClaudeAlias: false,
            requestId: "req-preexisting-agents",
          },
        );
        assert.deepStrictEqual(neutralOnlyPreview.steps, ["create-agents-skills"]);

        const movedAgentsPath = parentChangedFixture.path.join(
          parentChangedFixture.repository,
          ".agents-old",
        );
        NodeFS.renameSync(
          parentChangedFixture.path.join(parentChangedFixture.repository, ".agents"),
          movedAgentsPath,
        );
        NodeFS.mkdirSync(
          parentChangedFixture.path.join(parentChangedFixture.repository, ".agents"),
        );
        NodeFS.renameSync(
          parentChangedFixture.path.join(movedAgentsPath, "skills"),
          parentChangedFixture.path.join(parentChangedFixture.repository, ".agents", "skills"),
        );
        NodeFS.rmdirSync(movedAgentsPath);

        assert.deepStrictEqual(
          yield* parentChangedFixture.setup.previewUndoSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            opId: neutralOnlyApplied.operation.opId,
          }),
          { status: "refused", reason: "parent-changed" },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves pre-existing populated .agents/skills on Claude-only Undo and settles partial on a late used-dir race",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        // 1. Claude-only Setup and Undo preserve pre-existing populated .agents/skills.
        const claudeOnlyFixture = yield* makeSetupHarness({ initGit: true });
        const skillsDirectory = claudeOnlyFixture.path.join(
          claudeOnlyFixture.repository,
          ".agents",
          "skills",
        );
        NodeFS.mkdirSync(skillsDirectory, { recursive: true });
        NodeFS.writeFileSync(
          claudeOnlyFixture.path.join(skillsDirectory, "existing.md"),
          "existing-skill",
        );

        const { preview: claudeOnlyPreview, applied: claudeOnlyApplied } = yield* applyFreshSetup(
          claudeOnlyFixture,
          {
            session,
            destination: registeredDestination,
            includeClaudeAlias: true,
            requestId: "req-claude-only-setup",
          },
        );
        assert.deepStrictEqual(claudeOnlyPreview.steps, ["create-claude", "create-claude-skills"]);

        const claudeOnlyUndoPreview = yield* claudeOnlyFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: claudeOnlyApplied.operation.opId,
        });
        assert.strictEqual(claudeOnlyUndoPreview.status, "ready");
        if (claudeOnlyUndoPreview.status !== "ready") return;
        assert.deepStrictEqual(claudeOnlyUndoPreview.steps, [
          "remove-claude-skills",
          "remove-claude",
        ]);

        const claudeOnlyUndone = yield* claudeOnlyFixture.setup.applyUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: claudeOnlyUndoPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-claude-only-undo"),
        });
        assert.strictEqual(claudeOnlyUndone.operation.status, "applied");
        assert.isFalse(
          NodeFS.existsSync(claudeOnlyFixture.path.join(claudeOnlyFixture.repository, ".claude")),
        );
        assert.strictEqual(
          NodeFS.readFileSync(claudeOnlyFixture.path.join(skillsDirectory, "existing.md"), "utf8"),
          "existing-skill",
        );

        // 2. Late used-dir race during Undo closes partial, preserves the raced file, and leaves undoneByOpId null.
        let injectRacedFile = false;
        let racedRepositoryPath = "";
        const raceFixture = yield* makeSetupHarness({
          initGit: true,
          wrapWorker: (base) => ({
            ...base,
            removeSetupDirectory: (proof, target, expected) => {
              if (injectRacedFile && target === "agents-skills") {
                NodeFS.writeFileSync(
                  `${racedRepositoryPath}/.agents/skills/raced.txt`,
                  "keep-raced",
                );
              }
              return base.removeSetupDirectory(proof, target, expected);
            },
          }),
        });
        racedRepositoryPath = raceFixture.repository;

        const { applied: raceApplied } = yield* applyFreshSetup(raceFixture, {
          session,
          destination: registeredDestination,
          includeClaudeAlias: true,
          requestId: "req-setup-late-race",
        });
        const raceUndoPreview = yield* raceFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: raceApplied.operation.opId,
        });
        assert.strictEqual(raceUndoPreview.status, "ready");
        if (raceUndoPreview.status !== "ready") return;

        injectRacedFile = true;
        const raceUndoResult = yield* raceFixture.setup.applyUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: raceUndoPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-undo-late-race"),
        });
        assert.strictEqual(raceUndoResult.operation.status, "partial");
        assert.strictEqual(
          raceUndoResult.operation.steps.filter((step) => step.state === "done").length,
          2,
        );
        assert.isFalse(NodeFS.existsSync(raceFixture.path.join(raceFixture.repository, ".claude")));
        assert.strictEqual(
          NodeFS.readFileSync(
            raceFixture.path.join(raceFixture.repository, ".agents", "skills", "raced.txt"),
            "utf8",
          ),
          "keep-raced",
        );
        const originalAfterRace = yield* raceFixture.journal.findById(raceApplied.operation.opId, {
          includePaths: true,
        });
        assert.isNull(originalAfterRace?.undoneByOpId);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "completes a partial Undo by subtracting proved durable absence prefixes while refusing ambiguous disappearance and repair-required inverses (R-57)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        // 1. Late obstruction causes partial Undo (2/4 done); clearing the obstruction allows finishing the remaining 2 steps.
        let injectObstruction = false;
        let obstructedRepository = "";
        const partialRaceFixture = yield* makeSetupHarness({
          initGit: true,
          wrapWorker: (base) => ({
            ...base,
            removeSetupDirectory: (proof, target, expected) => {
              if (injectObstruction && target === "agents-skills") {
                injectObstruction = false;
                NodeFS.writeFileSync(`${obstructedRepository}/.agents/skills/blocker.txt`, "block");
              }
              return base.removeSetupDirectory(proof, target, expected);
            },
          }),
        });
        obstructedRepository = partialRaceFixture.repository;

        const { applied: originalSetup } = yield* applyFreshSetup(partialRaceFixture, {
          session,
          destination: registeredDestination,
          includeClaudeAlias: true,
          requestId: "req-r57-setup-1",
        });
        const firstUndoPreview = yield* partialRaceFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: originalSetup.operation.opId,
        });
        assert.strictEqual(firstUndoPreview.status, "ready");
        if (firstUndoPreview.status !== "ready") return;

        injectObstruction = true;
        const firstUndoResult = yield* partialRaceFixture.setup.applyUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: firstUndoPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r57-undo-1"),
        });
        assert.strictEqual(firstUndoResult.operation.status, "partial");

        // While the obstruction remains, re-previewing the original refuses directory-not-empty (not ownership-removed).
        assert.deepStrictEqual(
          yield* partialRaceFixture.setup.previewUndoSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            opId: originalSetup.operation.opId,
          }),
          { status: "refused", reason: "directory-not-empty" },
        );

        // Clearing the obstruction makes the remainder reviewable and completable.
        NodeFS.unlinkSync(
          partialRaceFixture.path.join(
            partialRaceFixture.repository,
            ".agents",
            "skills",
            "blocker.txt",
          ),
        );
        const remainderPreview = yield* partialRaceFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: originalSetup.operation.opId,
        });
        assert.strictEqual(remainderPreview.status, "ready");
        if (remainderPreview.status !== "ready") return;
        assert.deepStrictEqual(remainderPreview.steps, ["remove-agents-skills", "remove-agents"]);

        const remainderResult = yield* partialRaceFixture.setup.applyUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: remainderPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r57-undo-2"),
        });
        assert.strictEqual(remainderResult.operation.status, "applied");
        assert.isFalse(
          NodeFS.existsSync(partialRaceFixture.path.join(partialRaceFixture.repository, ".agents")),
        );
        const originalAfterCompletion = yield* partialRaceFixture.journal.findById(
          originalSetup.operation.opId,
          { includePaths: true },
        );
        assert.strictEqual(originalAfterCompletion?.undoneByOpId, remainderResult.operation.opId);
        assert.deepStrictEqual(
          yield* partialRaceFixture.setup.previewUndoSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            opId: originalSetup.operation.opId,
          }),
          { status: "refused", reason: "already-undone" },
        );

        // 2. Startup-settled partial inverse after crash (1/4 done) -> remaining 3 steps reviewable and completable.
        const restartBaseFixture = yield* makeSetupHarness({ initGit: true });
        const { applied: restartOriginal } = yield* applyFreshSetup(restartBaseFixture, {
          session,
          destination: registeredDestination,
          includeClaudeAlias: true,
          requestId: "req-r57-restart-setup",
        });

        const undoCrashFixture = yield* makeSetupHarness({
          root: restartBaseFixture.root,
          home: restartBaseFixture.home,
          repository: restartBaseFixture.repository,
          baseDir: restartBaseFixture.baseDir,
          dbPath: restartBaseFixture.dbPath,
          wrapJournal: (base) => ({
            ...base,
            finish: () => Effect.fail(makeSqlFailure("crash before undo finish")),
          }),
          wrapWorker: (base) => {
            let removedCount = 0;
            return {
              ...base,
              removeSetupClaudeAlias: (proof, claudeParent, expected) => {
                removedCount += 1;
                return base.removeSetupClaudeAlias(proof, claudeParent, expected);
              },
              removeSetupDirectory: (proof, target, expected) =>
                removedCount >= 1
                  ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                  : base.removeSetupDirectory(proof, target, expected),
            };
          },
        });
        const crashUndoPreview = yield* undoCrashFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: restartOriginal.operation.opId,
        });
        assert.strictEqual(crashUndoPreview.status, "ready");
        if (crashUndoPreview.status !== "ready") return;
        const crashExit = yield* Effect.exit(
          undoCrashFixture.setup.applyUndoSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: crashUndoPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-r57-restart-undo-1"),
          }),
        );
        assert.isTrue(Exit.isFailure(crashExit));

        const restartedFixture = yield* makeSetupHarness({
          root: restartBaseFixture.root,
          home: restartBaseFixture.home,
          repository: restartBaseFixture.repository,
          baseDir: restartBaseFixture.baseDir,
          dbPath: restartBaseFixture.dbPath,
          skipStart: true,
        });
        const startReport = yield* restartedFixture.startup.classifyOnStart();
        assert.strictEqual(startReport.readiness, "ready");
        assert.strictEqual(startReport.outcomes[0]?.status, "partial");

        // If a previously removed component reappears on disk (drift), refuse as changed instead of silently continuing.
        NodeFS.symlinkSync(
          "../.agents/skills",
          restartedFixture.path.join(restartedFixture.repository, ".claude", "skills"),
        );
        assert.deepStrictEqual(
          yield* restartedFixture.setup.previewUndoSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            opId: restartOriginal.operation.opId,
          }),
          { status: "refused", reason: "changed" },
        );
        NodeFS.unlinkSync(
          restartedFixture.path.join(restartedFixture.repository, ".claude", "skills"),
        );

        const afterRestartPreview = yield* restartedFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: restartOriginal.operation.opId,
        });
        assert.strictEqual(afterRestartPreview.status, "ready");
        if (afterRestartPreview.status !== "ready") return;
        assert.deepStrictEqual(afterRestartPreview.steps, [
          "remove-claude",
          "remove-agents-skills",
          "remove-agents",
        ]);

        const afterRestartUndo = yield* restartedFixture.setup.applyUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: afterRestartPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r57-restart-undo-2"),
        });
        assert.strictEqual(afterRestartUndo.operation.status, "applied");
        assert.isFalse(
          NodeFS.existsSync(restartedFixture.path.join(restartedFixture.repository, ".claude")),
        );
        assert.isFalse(
          NodeFS.existsSync(restartedFixture.path.join(restartedFixture.repository, ".agents")),
        );

        // 3. Prior inverse in repair-required blocks new Undo (never subtracts unproved/ambiguous disappearance).
        const repairFixture = yield* makeSetupHarness({ initGit: true });
        const { applied: repairOriginal } = yield* applyFreshSetup(repairFixture, {
          session,
          destination: registeredDestination,
          includeClaudeAlias: true,
          requestId: "req-r57-repair-setup",
        });
        const repairUndoFixture = yield* makeSetupHarness({
          root: repairFixture.root,
          home: repairFixture.home,
          repository: repairFixture.repository,
          baseDir: repairFixture.baseDir,
          dbPath: repairFixture.dbPath,
          wrapWorker: (base) => ({
            ...base,
            removeSetupClaudeAlias: (proof, claudeParent, expected) =>
              Effect.andThen(
                base.removeSetupClaudeAlias(proof, claudeParent, expected),
                Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" })),
              ),
          }),
        });
        const repairUndoPreview = yield* repairUndoFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: repairOriginal.operation.opId,
        });
        assert.strictEqual(repairUndoPreview.status, "ready");
        if (repairUndoPreview.status !== "ready") return;
        const undoTarget = repairUndoPreview.wirePreview.targets[0]!;
        assert.strictEqual(
          undoTarget.path,
          repairUndoFixture.path.join(repairUndoFixture.repository, ".claude/skills"),
        );
        assert.deepStrictEqual(undoTarget.before, { entryKind: "link", treeFingerprint: null });
        assert.deepStrictEqual(undoTarget.after, { entryKind: "absent", treeFingerprint: null });
        assert.deepStrictEqual(undoTarget.inverse, {
          available: false,
          reason: "undo-unavailable",
        });
        const repairUndoResult = yield* repairUndoFixture.setup.applyUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: repairUndoPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r57-repair-undo"),
        });
        assert.strictEqual(repairUndoResult.operation.status, "repair-required");

        assert.deepStrictEqual(
          yield* repairUndoFixture.setup.previewUndoSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            opId: repairOriginal.operation.opId,
          }),
          { status: "refused", reason: "undo-unavailable" },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses Undo when the owned alias is staged under a case variant in preview and at the last proof before mutation",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        // 1. Preview refusal: pre-existing .claude, Setup creates .claude/skills, then case-only rename + stage .claude/Skills (on case-insensitive volume) or sibling staged .claude/Skills (on case-sensitive volume).
        const previewFixture = yield* makeSetupHarness({ initGit: true });
        NodeFS.mkdirSync(previewFixture.path.join(previewFixture.repository, ".claude"));
        const { applied: previewSetup } = yield* applyFreshSetup(previewFixture, {
          session,
          destination: registeredDestination,
          includeClaudeAlias: true,
          requestId: "req-case-variant-undo-setup",
        });

        const lowerAlias = previewFixture.path.join(previewFixture.repository, ".claude", "skills");
        const upperAlias = previewFixture.path.join(previewFixture.repository, ".claude", "Skills");
        const lowerStat = NodeFS.lstatSync(lowerAlias, { bigint: true });
        const upperStat = NodeFS.lstatSync(upperAlias, { bigint: true, throwIfNoEntry: false });
        const caseInsensitive =
          upperStat !== undefined &&
          upperStat.dev === lowerStat.dev &&
          upperStat.ino === lowerStat.ino;

        if (caseInsensitive) {
          NodeFS.renameSync(lowerAlias, upperAlias);
        } else {
          NodeFS.symlinkSync("../.agents/skills", upperAlias);
        }
        runFixtureGit(previewFixture.repository, "add", "--", ".claude/Skills");

        assert.deepStrictEqual(
          yield* previewFixture.setup.previewUndoSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            opId: previewSetup.operation.opId,
          }),
          { status: "refused", reason: "alias-tracked-in-git" },
        );

        // 2. Last-proof-before-mutation refusal: stage .claude/Skills after Undo reservation before remove-claude-skills runs.
        let lateRepoPath = "";
        let stagedLateVariant = false;
        const lateUndoFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            reserve: (input, admission) =>
              Effect.tap(base.reserve(input, admission), () =>
                Effect.sync(() => {
                  if (admission?.related?.purpose === "undo" && !stagedLateVariant) {
                    stagedLateVariant = true;
                    const lateLower = `${lateRepoPath}/.claude/skills`;
                    const lateUpper = `${lateRepoPath}/.claude/Skills`;
                    if (caseInsensitive) {
                      NodeFS.renameSync(lateLower, lateUpper);
                    } else {
                      NodeFS.symlinkSync("../.agents/skills", lateUpper);
                    }
                    runFixtureGit(lateRepoPath, "add", "--", ".claude/Skills");
                  }
                }),
              ),
          }),
        });
        lateRepoPath = lateUndoFixture.repository;
        NodeFS.mkdirSync(lateUndoFixture.path.join(lateUndoFixture.repository, ".claude"));
        const { applied: lateSetup } = yield* applyFreshSetup(lateUndoFixture, {
          session,
          destination: registeredDestination,
          includeClaudeAlias: true,
          requestId: "req-case-variant-late-undo-setup",
        });

        const lateUndoPreview = yield* lateUndoFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: lateSetup.operation.opId,
        });
        assert.strictEqual(lateUndoPreview.status, "ready");
        if (lateUndoPreview.status !== "ready") return;

        const lateUndoResult = yield* lateUndoFixture.setup.applyUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: lateUndoPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-case-variant-late-undo"),
        });
        // Under R-63 + R-64, renaming .claude/skills -> .claude/Skills on a case-insensitive host drifts the reviewed exact-spelling preimage into repair-required; on a case-sensitive host exact .claude/skills stays intact and settles conflict.
        assert.strictEqual(
          lateUndoResult.operation.status,
          caseInsensitive ? "repair-required" : "conflict",
        );
        assert.strictEqual(lateUndoResult.operation.finishDetails?.reason, "alias-tracked-in-git");
        assert.strictEqual(
          NodeFS.readlinkSync(
            lateUndoFixture.path.join(lateUndoFixture.repository, ".claude", "Skills"),
          ),
          "../.agents/skills",
        );

        // 3. Staging .claude/Skills in the index only while leaving exact lowercase .claude/skills intact on disk settles conflict on both case-insensitive and case-sensitive hosts.
        let indexOnlyRepoPath = "";
        let stagedIndexOnly = false;
        const indexOnlyFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            reserve: (input, admission) =>
              Effect.tap(base.reserve(input, admission), () =>
                Effect.sync(() => {
                  if (admission?.related?.purpose === "undo" && !stagedIndexOnly) {
                    stagedIndexOnly = true;
                    runFixtureGit(indexOnlyRepoPath, "add", "--", ".claude/skills");
                    const stagedLine = runFixtureGit(
                      indexOnlyRepoPath,
                      "ls-files",
                      "-s",
                      "--",
                      ".claude/skills",
                    );
                    const blobSha = stagedLine.split(/\s+/u)[1]!;
                    runFixtureGit(
                      indexOnlyRepoPath,
                      "rm",
                      "--cached",
                      "-q",
                      "--",
                      ".claude/skills",
                    );
                    runFixtureGit(
                      indexOnlyRepoPath,
                      "update-index",
                      "--add",
                      "--cacheinfo",
                      `120000,${blobSha},.claude/Skills`,
                    );
                  }
                }),
              ),
          }),
        });
        indexOnlyRepoPath = indexOnlyFixture.repository;
        NodeFS.mkdirSync(indexOnlyFixture.path.join(indexOnlyFixture.repository, ".claude"));
        const { applied: indexOnlySetup } = yield* applyFreshSetup(indexOnlyFixture, {
          session,
          destination: registeredDestination,
          includeClaudeAlias: true,
          requestId: "req-case-variant-index-only-setup",
        });

        const indexOnlyPreview = yield* indexOnlyFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: indexOnlySetup.operation.opId,
        });
        assert.strictEqual(indexOnlyPreview.status, "ready");
        if (indexOnlyPreview.status !== "ready") return;

        const indexOnlyUndo = yield* indexOnlyFixture.setup.applyUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: indexOnlyPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-case-variant-index-only-undo"),
        });
        assert.strictEqual(indexOnlyUndo.operation.status, "conflict");
        assert.strictEqual(indexOnlyUndo.operation.finishDetails?.reason, "alias-tracked-in-git");
        assert.strictEqual(
          NodeFS.readlinkSync(
            indexOnlyFixture.path.join(indexOnlyFixture.repository, ".claude", "skills"),
          ),
          "../.agents/skills",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses ambiguous disappearance of a still-owned component after an accepted partial inverse as changed (R-65)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();

        let ambiguousRepository = "";
        const ambiguousFixture = yield* makeSetupHarness({
          wrapWorker: (base) => ({
            ...base,
            removeSetupDirectory: (proof, target, expected) => {
              if (target === "agents") {
                NodeFS.writeFileSync(`${ambiguousRepository}/.agents/blocker`, "keep directory");
              }
              return base.removeSetupDirectory(proof, target, expected);
            },
          }),
        });
        ambiguousRepository = ambiguousFixture.repository;
        const { applied: ambiguousOriginal } = yield* applyFreshSetup(ambiguousFixture, {
          includeClaudeAlias: false,
          requestId: "req-r65-ambiguous-setup",
        });
        const ambiguousInput = {
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: ambiguousOriginal.operation.opId,
        };
        const ambiguousPreview = yield* ambiguousFixture.setup.previewUndoSetup(ambiguousInput);
        assert.strictEqual(ambiguousPreview.status, "ready");
        if (ambiguousPreview.status !== "ready") return;
        const ambiguousPartial = yield* ambiguousFixture.setup.applyUndoSetup({
          ...ambiguousInput,
          reviewId: ambiguousPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r65-ambiguous-undo"),
        });
        assert.strictEqual(ambiguousPartial.operation.status, "partial");
        assert.deepStrictEqual(
          ambiguousPartial.operation.steps.map((step) => step.state),
          ["done", "pending"],
        );
        NodeFS.unlinkSync(`${ambiguousRepository}/.agents/blocker`);
        NodeFS.rmdirSync(`${ambiguousRepository}/.agents`);

        const ambiguousRemainder = yield* ambiguousFixture.setup.previewUndoSetup(ambiguousInput);
        assert.deepStrictEqual(ambiguousRemainder, { status: "refused", reason: "changed" });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "computes Undo remainder in fixed reverse dependency order without wall-clock ordering (R-65)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();

        let clockRepository = "";
        let obstruction: "claude" | "agents-skills" | null = null;
        const clockFixture = yield* makeSetupHarness({
          initGit: true,
          wrapWorker: (base) => ({
            ...base,
            removeSetupDirectory: (proof, target, expected) => {
              if (target === obstruction) {
                const parent = target === "claude" ? ".claude" : ".agents/skills";
                NodeFS.writeFileSync(`${clockRepository}/${parent}/blocker`, "keep directory");
              }
              return base.removeSetupDirectory(proof, target, expected);
            },
          }),
        });
        clockRepository = clockFixture.repository;
        const { applied: clockOriginal } = yield* applyFreshSetup(clockFixture, {
          includeClaudeAlias: true,
          requestId: "req-r65-clock-setup",
        });
        const clockInput = {
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: clockOriginal.operation.opId,
        };

        yield* TestClock.setTime(10_000);
        const firstPreview = yield* clockFixture.setup.previewUndoSetup(clockInput);
        assert.strictEqual(firstPreview.status, "ready");
        if (firstPreview.status !== "ready") return;
        obstruction = "claude";
        const firstPartial = yield* clockFixture.setup.applyUndoSetup({
          ...clockInput,
          reviewId: firstPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r65-clock-undo-1"),
        });
        assert.strictEqual(firstPartial.operation.status, "partial");
        assert.deepStrictEqual(
          firstPartial.operation.steps.map((step) => step.state),
          ["done", "pending", "pending", "pending"],
        );
        NodeFS.unlinkSync(`${clockRepository}/.claude/blocker`);

        yield* TestClock.setTime(5_000);
        const secondPreview = yield* clockFixture.setup.previewUndoSetup(clockInput);
        assert.strictEqual(secondPreview.status, "ready");
        if (secondPreview.status !== "ready") return;
        assert.deepStrictEqual(secondPreview.steps, [
          "remove-claude",
          "remove-agents-skills",
          "remove-agents",
        ]);
        obstruction = "agents-skills";
        const secondPartial = yield* clockFixture.setup.applyUndoSetup({
          ...clockInput,
          reviewId: secondPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r65-clock-undo-2"),
        });
        assert.strictEqual(secondPartial.operation.status, "partial");
        assert.deepStrictEqual(
          secondPartial.operation.steps.map((step) => step.state),
          ["done", "pending", "pending"],
        );
        assert.isBelow(secondPartial.operation.createdAt, firstPartial.operation.createdAt);
        NodeFS.unlinkSync(`${clockRepository}/.agents/skills/blocker`);

        obstruction = null;
        const finalPreview = yield* clockFixture.setup.previewUndoSetup(clockInput);
        assert.strictEqual(finalPreview.status, "ready");
        if (finalPreview.status !== "ready") return;
        assert.deepStrictEqual(finalPreview.steps, ["remove-agents-skills", "remove-agents"]);
        const completed = yield* clockFixture.setup.applyUndoSetup({
          ...clockInput,
          reviewId: finalPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-r65-clock-undo-3"),
        });
        assert.strictEqual(completed.operation.status, "applied");
        assert.isFalse(NodeFS.existsSync(`${clockRepository}/.agents`));
        assert.isFalse(NodeFS.existsSync(`${clockRepository}/.claude`));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
