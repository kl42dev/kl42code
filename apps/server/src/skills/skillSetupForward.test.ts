// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous filesystem mutations for Forward Setup compatibility fixtures.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2AppThread } from "@t3tools/contracts";
import { SkillOperationRequestId } from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";

import type * as GitProcess from "../vcs/GitProcess.ts";
import {
  isSupportedPosixHost,
  makeSetupHarness,
  ordinarySession,
  PRIMARY_PROJECT_ID,
  PRIMARY_THREAD_ID,
  runFixtureGit,
  SECONDARY_PROJECT_ID,
  TEST_ENVIRONMENT_ID,
} from "./skillSetup.fixture.ts";
import {
  WORKTREE_PARENT_MISSING_GUIDANCE,
  WORKTREE_SETUP_UNSUPPORTED_GUIDANCE,
  type SetupRefusalReason,
} from "./skillSetupForward.ts";

describe("skillSetupForward", () => {
  it.effect(
    "enforces parent-missing, worktree exclusion, no personal Claude alias, subdirectory neutral-only Setup, and unsupported platform refusal",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const gitCalls: GitProcess.GitProcessRunInput[] = [];
        const fixture = yield* makeSetupHarness({
          initGit: true,
          inspectGit: (input) => gitCalls.push(input),
        });
        const session = ordinarySession();

        const worktreePath = fixture.path.join(fixture.root, "wt-missing");
        runFixtureGit(
          fixture.repository,
          "worktree",
          "add",
          "-q",
          "-b",
          "wt-missing-branch",
          worktreePath,
        );
        fixture.threads.set(PRIMARY_THREAD_ID, {
          id: PRIMARY_THREAD_ID,
          projectId: PRIMARY_PROJECT_ID,
          worktreePath,
          deletedAt: null,
        } as OrchestrationV2AppThread);

        for (const destination of [
          { kind: "environment" } as const,
          { kind: "registered", projectId: PRIMARY_PROJECT_ID } as const,
          { kind: "checkout", projectId: PRIMARY_PROJECT_ID, threadId: PRIMARY_THREAD_ID } as const,
        ]) {
          const destinationError = yield* Effect.flip(
            fixture.target.proveDestination(session, destination, "demo"),
          );
          assert.strictEqual(destinationError.reason, "parent-missing");
        }

        // Worktree eligibility must be decided on neutral proof before optional Claude qualification (zero Git calls).
        NodeFS.writeFileSync(fixture.path.join(worktreePath, ".claude"), "not a directory");
        const gitCallsBeforeWorktree = gitCalls.length;
        for (const includeClaudeAlias of [false, true]) {
          const worktreeMissingPreview = yield* fixture.setup.previewSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination: {
              kind: "checkout",
              projectId: PRIMARY_PROJECT_ID,
              threadId: PRIMARY_THREAD_ID,
            },
            includeClaudeAlias,
          });
          assert.deepStrictEqual(worktreeMissingPreview, {
            status: "refused",
            reason: "parent-missing",
            guidance: WORKTREE_PARENT_MISSING_GUIDANCE,
          });
          assert.strictEqual(gitCalls.length, gitCallsBeforeWorktree);
        }

        NodeFS.mkdirSync(fixture.path.join(worktreePath, ".agents", "skills"), { recursive: true });
        for (const includeClaudeAlias of [false, true]) {
          const worktreePresentPreview = yield* fixture.setup.previewSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination: {
              kind: "checkout",
              projectId: PRIMARY_PROJECT_ID,
              threadId: PRIMARY_THREAD_ID,
            },
            includeClaudeAlias,
          });
          assert.deepStrictEqual(worktreePresentPreview, {
            status: "refused",
            reason: "worktree-setup-unsupported",
            guidance: WORKTREE_SETUP_UNSUPPORTED_GUIDANCE,
          });
          assert.strictEqual(gitCalls.length, gitCallsBeforeWorktree);
        }

        NodeFS.writeFileSync(fixture.path.join(fixture.home, ".claude"), "not a directory");
        const personalClaudePreview = yield* fixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: { kind: "environment" },
          includeClaudeAlias: true,
        });
        assert.deepStrictEqual(personalClaudePreview, {
          status: "refused",
          reason: "claude-alias-unsupported",
        });

        const subdirectoryPath = fixture.path.join(fixture.repository, "packages", "sub-project");
        NodeFS.mkdirSync(subdirectoryPath, { recursive: true });
        NodeFS.writeFileSync(fixture.path.join(subdirectoryPath, ".claude"), "not a directory");
        yield* fixture.upsertProject(SECONDARY_PROJECT_ID, subdirectoryPath);
        const gitCallsBefore = gitCalls.length;
        const subdirectoryClaudePreview = yield* fixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: { kind: "registered", projectId: SECONDARY_PROJECT_ID },
          includeClaudeAlias: true,
        });
        assert.deepStrictEqual(subdirectoryClaudePreview, {
          status: "refused",
          reason: "claude-alias-requires-owned-git",
        });
        assert.strictEqual(gitCalls.length, gitCallsBefore);

        const subdirectoryNeutralPreview = yield* fixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: { kind: "registered", projectId: SECONDARY_PROJECT_ID },
          includeClaudeAlias: false,
        });
        assert.strictEqual(subdirectoryNeutralPreview.status, "ready");
        if (subdirectoryNeutralPreview.status !== "ready") return;
        assert.deepStrictEqual(subdirectoryNeutralPreview.steps, [
          "create-agents",
          "create-agents-skills",
        ]);
        const applied = yield* fixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: subdirectoryNeutralPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-subdirectory-setup"),
        });
        assert.strictEqual(applied.operation.status, "applied");
        assert.strictEqual(gitCalls.length, gitCallsBefore);
        assert.isTrue(
          NodeFS.lstatSync(fixture.path.join(subdirectoryPath, ".agents", "skills")).isDirectory(),
        );

        const windowsFixture = yield* makeSetupHarness({ platformOverride: "win32" });
        const windowsPreview = yield* windowsFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: { kind: "environment" },
          includeClaudeAlias: false,
        });
        assert.deepStrictEqual(windowsPreview, {
          status: "refused",
          reason: "unsupported-platform",
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "table-tests Claude compatibility refusals and accepts an existing tracked alias without ownership",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        type CompatibilityRefusalCase = {
          readonly name: string;
          readonly setupState: (repository: string, root: string) => void;
          readonly expectedReason: SetupRefusalReason;
        };

        const refusalTable: ReadonlyArray<CompatibilityRefusalCase> = [
          {
            name: "core-symlinks-false",
            setupState: (repository) => {
              runFixtureGit(repository, "config", "core.symlinks", "false");
            },
            expectedReason: "core-symlinks-disabled",
          },
          {
            name: "claude-parent-symlink",
            setupState: (repository, root) => {
              const outsideDirectory = `${root}/outside-claude`;
              NodeFS.mkdirSync(outsideDirectory);
              NodeFS.symlinkSync(outsideDirectory, `${repository}/.claude`);
            },
            expectedReason: "symlink",
          },
          {
            name: "claude-skills-real-directory",
            setupState: (repository) => {
              NodeFS.mkdirSync(`${repository}/.claude/skills`, { recursive: true });
            },
            expectedReason: "claude-directory-conflict",
          },
          {
            name: "claude-skills-foreign-symlink",
            setupState: (repository) => {
              NodeFS.mkdirSync(`${repository}/.claude`, { recursive: true });
              NodeFS.symlinkSync("../other/skills", `${repository}/.claude/skills`);
            },
            expectedReason: "claude-foreign-alias",
          },
          {
            name: "claude-skills-staged-foreign-symlink",
            setupState: (repository) => {
              NodeFS.mkdirSync(`${repository}/.claude`, { recursive: true });
              NodeFS.symlinkSync("../other/skills", `${repository}/.claude/skills`);
              runFixtureGit(repository, "add", "--", ".claude/skills");
            },
            expectedReason: "claude-foreign-alias",
          },
          {
            name: "claude-skills-staged-only-absent-on-disk",
            setupState: (repository) => {
              NodeFS.mkdirSync(`${repository}/.claude`, { recursive: true });
              NodeFS.symlinkSync("../other/skills", `${repository}/.claude/skills`);
              runFixtureGit(repository, "add", "--", ".claude/skills");
              NodeFS.unlinkSync(`${repository}/.claude/skills`);
            },
            expectedReason: "claude-staged-conflict",
          },
          {
            name: "claude-skills-untracked-matching-symlink",
            setupState: (repository) => {
              NodeFS.mkdirSync(`${repository}/.claude`, { recursive: true });
              NodeFS.symlinkSync("../.agents/skills", `${repository}/.claude/skills`);
            },
            expectedReason: "claude-foreign-alias",
          },
        ];

        for (const row of refusalTable) {
          const fixture = yield* makeSetupHarness({ initGit: true });
          row.setupState(fixture.repository, fixture.root);
          const preview = yield* fixture.setup.previewSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination: registeredDestination,
            includeClaudeAlias: true,
          });
          assert.deepStrictEqual(
            preview,
            { status: "refused", reason: row.expectedReason },
            row.name,
          );
        }

        // Tracked matching alias satisfies Setup without ownership (even while dangling) and Undo preserves it.
        const trackedFixture = yield* makeSetupHarness({ initGit: true });
        const claudeSkillsPath = trackedFixture.path.join(
          trackedFixture.repository,
          ".claude",
          "skills",
        );
        NodeFS.mkdirSync(trackedFixture.path.join(trackedFixture.repository, ".claude"), {
          recursive: true,
        });
        NodeFS.symlinkSync("../.agents/skills", claudeSkillsPath);
        runFixtureGit(trackedFixture.repository, "add", "--", ".claude/skills");
        runFixtureGit(trackedFixture.repository, "commit", "-qm", "Track matching claude alias");

        const preview = yield* trackedFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: true,
        });
        assert.strictEqual(preview.status, "ready");
        if (preview.status !== "ready") return;
        assert.isTrue(preview.claudeAliasSatisfiedByTracked);
        assert.deepStrictEqual(preview.steps, ["create-agents", "create-agents-skills"]);

        const applied = yield* trackedFixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: preview.reviewId,
          requestId: SkillOperationRequestId.make("req-tracked-alias"),
        });
        assert.strictEqual(applied.operation.status, "applied");
        assert.lengthOf(applied.operation.steps, 2);

        const secondPreview = yield* trackedFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: true,
        });
        assert.deepStrictEqual(secondPreview, {
          status: "already-satisfied",
          targetIdentity: preview.targetIdentity,
          projectId: PRIMARY_PROJECT_ID,
          includeClaudeAlias: true,
          claudeAliasSatisfiedByTracked: true,
        });

        const undoPreview = yield* trackedFixture.setup.previewUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          opId: applied.operation.opId,
        });
        assert.strictEqual(undoPreview.status, "ready");
        if (undoPreview.status !== "ready") return;
        assert.deepStrictEqual(undoPreview.steps, ["remove-agents-skills", "remove-agents"]);
        const undone = yield* trackedFixture.setup.applyUndoSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: undoPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-undo-tracked-alias"),
        });
        assert.strictEqual(undone.operation.status, "applied");
        assert.isFalse(
          NodeFS.existsSync(trackedFixture.path.join(trackedFixture.repository, ".agents")),
        );
        assert.strictEqual(NodeFS.readlinkSync(claudeSkillsPath), "../.agents/skills");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses applySetup with changed when disk drifts between preview and apply", () =>
    Effect.gen(function* () {
      if (!(yield* isSupportedPosixHost)) return;
      const fixture = yield* makeSetupHarness({ initGit: true });
      const session = ordinarySession();
      const registeredDestination = {
        kind: "registered",
        projectId: PRIMARY_PROJECT_ID,
      } as const;

      const preview = yield* fixture.setup.previewSetup({
        session,
        environmentId: TEST_ENVIRONMENT_ID,
        destination: registeredDestination,
        includeClaudeAlias: false,
      });
      assert.strictEqual(preview.status, "ready");
      if (preview.status !== "ready") return;

      NodeFS.mkdirSync(fixture.path.join(fixture.repository, ".agents"));
      const driftError = yield* Effect.flip(
        fixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: preview.reviewId,
          requestId: SkillOperationRequestId.make("req-forward-drift"),
        }),
      );
      assert.strictEqual(driftError.reason, "changed");
      assert.isFalse(NodeFS.existsSync(fixture.path.join(fixture.repository, ".agents", "skills")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "re-proves the reviewed Claude precondition before every step including when a tracked alias satisfies with no Claude step (R-56)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        type MidOperationClaudeDriftCase = {
          readonly name: string;
          readonly setupCommittedAlias: boolean;
          readonly triggerPoint: "after-reserve" | "after-step-0";
          readonly drift: (repository: string) => void;
          readonly expectedStatus: "conflict" | "partial" | "repair-required";
          readonly expectAgentsCreated: boolean;
        };

        const driftTable: ReadonlyArray<MidOperationClaudeDriftCase> = [
          {
            name: "tracked-alias-staged-deleted-after-reserve",
            setupCommittedAlias: true,
            triggerPoint: "after-reserve",
            drift: (repository) => {
              runFixtureGit(repository, "rm", "-q", "--cached", "--", ".claude/skills");
            },
            expectedStatus: "conflict",
            expectAgentsCreated: false,
          },
          {
            name: "tracked-alias-core-symlinks-disabled-after-step-0",
            setupCommittedAlias: true,
            triggerPoint: "after-step-0",
            drift: (repository) => {
              runFixtureGit(repository, "config", "core.symlinks", "false");
            },
            expectedStatus: "partial",
            expectAgentsCreated: true,
          },
          {
            name: "tracked-alias-replaced-inode-after-step-0",
            setupCommittedAlias: true,
            triggerPoint: "after-step-0",
            drift: (repository) => {
              // The replacement exists before the original goes, so no file system can reuse its inode.
              NodeFS.symlinkSync("../.agents/skills", `${repository}/.claude/skills-replacement`);
              NodeFS.renameSync(
                `${repository}/.claude/skills-replacement`,
                `${repository}/.claude/skills`,
              );
            },
            // Disk identity of the reviewed tracked alias drifted, so R-55 keeps claims in repair-required.
            expectedStatus: "repair-required",
            expectAgentsCreated: true,
          },
          {
            name: "planned-claude-core-symlinks-disabled-after-reserve",
            setupCommittedAlias: false,
            triggerPoint: "after-reserve",
            drift: (repository) => {
              runFixtureGit(repository, "config", "core.symlinks", "false");
            },
            expectedStatus: "conflict",
            expectAgentsCreated: false,
          },
        ];

        for (const row of driftTable) {
          let repositoryPath = "";
          let drifted = false;
          const fixture = yield* makeSetupHarness({
            initGit: true,
            wrapJournal: (base) => ({
              ...base,
              reserve: (input, admission) =>
                Effect.tap(base.reserve(input, admission), () =>
                  Effect.sync(() => {
                    if (row.triggerPoint === "after-reserve" && !drifted) {
                      drifted = true;
                      row.drift(repositoryPath);
                    }
                  }),
                ),
              markStepDone: (opId, ordinal, receipt) =>
                Effect.tap(base.markStepDone(opId, ordinal, receipt), () =>
                  Effect.sync(() => {
                    if (row.triggerPoint === "after-step-0" && ordinal === 0 && !drifted) {
                      drifted = true;
                      row.drift(repositoryPath);
                    }
                  }),
                ),
            }),
          });
          repositoryPath = fixture.repository;

          if (row.setupCommittedAlias) {
            NodeFS.mkdirSync(fixture.path.join(fixture.repository, ".claude"), { recursive: true });
            NodeFS.symlinkSync(
              "../.agents/skills",
              fixture.path.join(fixture.repository, ".claude", "skills"),
            );
            runFixtureGit(fixture.repository, "add", "--", ".claude/skills");
            runFixtureGit(fixture.repository, "commit", "-qm", "Track matching alias");
          }

          const preview = yield* fixture.setup.previewSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination: registeredDestination,
            includeClaudeAlias: true,
          });
          assert.strictEqual(preview.status, "ready", row.name);
          if (preview.status !== "ready") return;

          const result = yield* fixture.setup.applySetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make(`req-r56-${row.name}`),
          });
          assert.strictEqual(result.operation.status, row.expectedStatus, row.name);
          assert.strictEqual(
            NodeFS.existsSync(fixture.path.join(fixture.repository, ".agents")),
            row.expectAgentsCreated,
            row.name,
          );
          assert.isFalse(
            NodeFS.existsSync(fixture.path.join(fixture.repository, ".agents", "skills")),
            row.name,
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses staged or committed ancestor conflicts and case-variant aliases while allowing unrelated tracked siblings under .claude",
    () =>
      Effect.gen(function* () {
        if (!(yield* isSupportedPosixHost)) return;
        const session = ordinarySession();
        const registeredDestination = {
          kind: "registered",
          projectId: PRIMARY_PROJECT_ID,
        } as const;

        type GitSlotConflictCase = {
          readonly name: string;
          readonly setupState: (repository: string) => void;
          readonly expectedReason: SetupRefusalReason;
        };

        const conflictTable: ReadonlyArray<GitSlotConflictCase> = [
          {
            name: "staged-file-at-claude-parent-removed-from-worktree",
            setupState: (repository) => {
              NodeFS.writeFileSync(`${repository}/.claude`, "ancestor file");
              runFixtureGit(repository, "add", "--", ".claude");
              NodeFS.unlinkSync(`${repository}/.claude`);
            },
            expectedReason: "claude-staged-conflict",
          },
          {
            name: "committed-file-at-claude-parent-staged-deleted",
            setupState: (repository) => {
              NodeFS.writeFileSync(`${repository}/.claude`, "ancestor file");
              runFixtureGit(repository, "add", "--", ".claude");
              runFixtureGit(repository, "commit", "-qm", "Commit file at .claude");
              runFixtureGit(repository, "rm", "-q", "--", ".claude");
            },
            expectedReason: "claude-staged-conflict",
          },
          {
            name: "staged-case-variant-alias-requires-exact-portable-spelling",
            setupState: (repository) => {
              NodeFS.mkdirSync(`${repository}/.claude`, { recursive: true });
              NodeFS.symlinkSync("../.agents/skills", `${repository}/.claude/Skills`);
              runFixtureGit(repository, "add", "--", ".claude/Skills");
            },
            expectedReason: "claude-staged-conflict",
          },
        ];

        for (const row of conflictTable) {
          const fixture = yield* makeSetupHarness({ initGit: true });
          row.setupState(fixture.repository);
          const preview = yield* fixture.setup.previewSetup({
            session,
            environmentId: TEST_ENVIRONMENT_ID,
            destination: registeredDestination,
            includeClaudeAlias: true,
          });
          assert.deepStrictEqual(
            preview,
            { status: "refused", reason: row.expectedReason },
            row.name,
          );
        }

        // Unrelated tracked sibling .claude/settings.json must NOT block Setup.
        const siblingFixture = yield* makeSetupHarness({ initGit: true });
        NodeFS.mkdirSync(siblingFixture.path.join(siblingFixture.repository, ".claude"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          siblingFixture.path.join(siblingFixture.repository, ".claude", "settings.json"),
          "{}\n",
        );
        runFixtureGit(siblingFixture.repository, "add", "--", ".claude/settings.json");
        runFixtureGit(siblingFixture.repository, "commit", "-qm", "Track claude settings");

        const siblingPreview = yield* siblingFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: true,
        });
        assert.strictEqual(siblingPreview.status, "ready");
        if (siblingPreview.status !== "ready") return;
        assert.deepStrictEqual(siblingPreview.steps, [
          "create-agents",
          "create-agents-skills",
          "create-claude-skills",
        ]);

        // Same ancestor conflict introduced after reservation must fail the last proof before mutation.
        let lateConflictRepo = "";
        let stagedLateAncestor = false;
        const lateConflictFixture = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            reserve: (input, admission) =>
              Effect.tap(base.reserve(input, admission), () =>
                Effect.sync(() => {
                  if (!stagedLateAncestor) {
                    stagedLateAncestor = true;
                    NodeFS.writeFileSync(`${lateConflictRepo}/.claude`, "late ancestor");
                    runFixtureGit(lateConflictRepo, "add", "--", ".claude");
                    NodeFS.unlinkSync(`${lateConflictRepo}/.claude`);
                  }
                }),
              ),
          }),
        });
        lateConflictRepo = lateConflictFixture.repository;
        const latePreview = yield* lateConflictFixture.setup.previewSetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          destination: registeredDestination,
          includeClaudeAlias: true,
        });
        assert.strictEqual(latePreview.status, "ready");
        if (latePreview.status !== "ready") return;
        const lateResult = yield* lateConflictFixture.setup.applySetup({
          session,
          environmentId: TEST_ENVIRONMENT_ID,
          reviewId: latePreview.reviewId,
          requestId: SkillOperationRequestId.make("req-late-ancestor-conflict"),
        });
        assert.strictEqual(lateResult.operation.status, "conflict");
        assert.isFalse(
          NodeFS.existsSync(
            lateConflictFixture.path.join(lateConflictFixture.repository, ".agents"),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
