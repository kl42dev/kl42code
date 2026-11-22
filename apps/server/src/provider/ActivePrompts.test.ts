import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ActivePrompts from "./ActivePrompts.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const threadId = ThreadId.make("thread:active-prompts");

const makeProvider = (input: {
  readonly skills?: ReadonlyArray<ServerProviderSkill>;
  readonly workspace?: {
    readonly cwd: string;
    readonly skills: ReadonlyArray<ServerProviderSkill>;
  };
}): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-17T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [...(input.skills ?? [])],
  ...(input.workspace === undefined
    ? {}
    : {
        workspaceSnapshots: [
          {
            cwd: input.workspace.cwd,
            checkedAt: "2026-11-17T00:00:00.000Z",
            slashCommands: [],
            skills: [...input.workspace.skills],
          },
        ],
      }),
});

const writeSkill = Effect.fn(function* (root: string, name: string, contents: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, name);
  yield* fs.makeDirectory(directory, { recursive: true });
  const file = path.join(directory, "SKILL.md");
  yield* fs.writeFileString(file, contents);
  return { directory, file };
});

// Turn resolution receives its thread and cwd; only pulls read the stores.
const layerUnusedStores = Layer.mergeAll(
  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
);

const forTurn = (input: {
  readonly enabled: boolean;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly refreshed?: ReadonlyArray<ServerProvider>;
  readonly onRefresh?: (cwd: string) => void;
  readonly pins: ReadonlyArray<string> | undefined;
  readonly cwd: string | null;
}) =>
  Effect.gen(function* () {
    const service = yield* ActivePrompts.ActivePrompts;
    return yield* service.forTurn({
      appThread: {
        id: threadId,
        ...(input.pins === undefined ? {} : { activePromptSkills: input.pins }),
      },
      instanceId,
      cwd: input.cwd,
    });
  }).pipe(
    Effect.provide(
      ActivePrompts.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ activePromptsEnabled: input.enabled }),
            Layer.mock(ProviderRegistry)({
              getProviders: Effect.succeed(input.providers),
              refreshWorkspaceSnapshot: ({ cwd }) =>
                Effect.sync(() => {
                  input.onRefresh?.(cwd);
                  return input.refreshed ?? input.providers;
                }),
            }),
            layerUnusedStores,
          ),
        ),
      ),
    ),
  );

it.layer(NodeServices.layer)("ActivePrompts.forTurn", (it) => {
  it.effect("renders pinned skills, skips missing or disabled ones, and is off by default", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-" });
      const review = yield* writeSkill(
        root,
        "review",
        "---\nname: review\ndescription: Review code\n---\n\nAlways check the tests.\n",
      );
      const style = yield* writeSkill(root, "style", "Use plain words.");
      const off = yield* writeSkill(root, "off", "Never shown.");
      const shared = yield* writeSkill(root, "shared", "Enabled duplicate wins.");
      const skills: ReadonlyArray<ServerProviderSkill> = [
        // A directory path resolves to its SKILL.md, as some providers report folders.
        { name: "Review", path: review.directory, enabled: true },
        { name: "style", path: style.file, enabled: true },
        { name: "off", path: off.file, enabled: false },
        // Same rule as the client: disabled skills drop out before names are deduplicated.
        { name: "shared", path: off.file, enabled: false },
        { name: "Shared", path: shared.file, enabled: true },
      ];
      const providers = [makeProvider({ workspace: { cwd: "/repo", skills } })];
      const pins = ["review", "missing", "off", "style", "shared"];

      // Off keeps the pins but revokes what earlier turns may have delivered, without bodies.
      const disabled = yield* forTurn({ enabled: false, providers, pins, cwd: "/repo" });
      assert.include(disabled!, "Earlier active prompts no longer apply.");
      assert.notInclude(disabled!, "<active_prompt ");
      assert.isUndefined(
        yield* forTurn({ enabled: true, providers, pins: undefined, cwd: "/repo" }),
      );
      assert.isUndefined(
        yield* forTurn({ enabled: false, providers, pins: undefined, cwd: "/repo" }),
      );

      const block = yield* forTurn({ enabled: true, providers, pins, cwd: "/repo" });
      assert.isDefined(block);
      assert.isTrue(block!.startsWith("<t3_active_prompts>"));
      assert.isTrue(block!.endsWith("</t3_active_prompts>"));
      assert.include(
        block!,
        `<active_prompt skill="Review" path="${review.file}">\nAlways check the tests.\n</active_prompt>`,
      );
      assert.notInclude(block!, "description: Review code");
      assert.include(block!, `<active_prompt skill="style" path="${style.file}">`);
      assert.isBelow(block!.indexOf('skill="Review"'), block!.indexOf('skill="style"'));
      assert.notInclude(block!, "Never shown.");
      assert.notInclude(block!, "missing");
      assert.include(block!, "Enabled duplicate wins.");
    }),
  );

  it.effect("reads the current pins and skill text at each turn", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-" });
      const review = yield* writeSkill(root, "review", "First version.");
      const style = yield* writeSkill(root, "style", "Use plain words.");
      const providers = [
        makeProvider({
          skills: [
            { name: "review", path: review.file, enabled: true },
            { name: "style", path: style.file, enabled: true },
          ],
        }),
      ];

      const first = yield* forTurn({ enabled: true, providers, pins: ["review"], cwd: null });
      assert.include(first!, "First version.");

      yield* fs.writeFileString(review.file, "Second version.");
      const swapped = yield* forTurn({ enabled: true, providers, pins: ["style"], cwd: null });
      assert.include(swapped!, "Use plain words.");
      assert.notInclude(swapped!, "version.");
      const edited = yield* forTurn({ enabled: true, providers, pins: ["review"], cwd: null });
      assert.include(edited!, "Second version.");

      // Unpinning everything still sends a block, so earlier prompts stop applying.
      const cleared = yield* forTurn({ enabled: true, providers, pins: [], cwd: null });
      assert.include(cleared!, "Earlier active prompts no longer apply.");
      assert.notInclude(cleared!, "<active_prompt ");
    }),
  );

  it.effect.each([
    { case: "no snapshot", snapshot: undefined },
    { case: "expired snapshot", snapshot: { checkedAt: "2000-01-01T00:00:00.000Z" } },
    {
      case: "pending snapshot",
      snapshot: { checkedAt: "2026-11-17T00:00:00.000Z", slashCommandsPending: true },
    },
  ])("asks the registry for the cwd's current skills: $case", ({ snapshot }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-" });
      const repo = yield* writeSkill(root, "repo-only", "Project rule.");
      const fresh = yield* writeSkill(root, "fresh", "Newly installed rule.");
      const cached = makeProvider({
        workspace: {
          cwd: "/repo",
          skills: [{ name: "repo-only", path: repo.file, enabled: true }],
        },
      });
      const refreshCwds: Array<string> = [];
      const block = yield* forTurn({
        enabled: true,
        providers: [
          snapshot === undefined
            ? makeProvider({})
            : {
                ...cached,
                workspaceSnapshots: cached.workspaceSnapshots!.map((entry) => ({
                  ...entry,
                  ...snapshot,
                })),
              },
        ],
        // The registry owns freshness; what it returns is current, so a skill disabled since the
        // cached scan is skipped and one installed since is found.
        refreshed: [
          makeProvider({
            workspace: {
              cwd: "/repo",
              skills: [
                { name: "repo-only", path: repo.file, enabled: false },
                { name: "fresh", path: fresh.file, enabled: true },
              ],
            },
          }),
        ],
        onRefresh: (cwd) => refreshCwds.push(cwd),
        pins: ["repo-only", "fresh"],
        cwd: "/repo",
      });
      assert.deepEqual(refreshCwds, ["/repo"]);
      assert.include(block!, "Newly installed rule.");
      assert.notInclude(block!, "Project rule.");
    }),
  );

  it.effect("logs unavailable pins once per change, not every turn", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    return Effect.gen(function* () {
      const service = yield* ActivePrompts.ActivePrompts;
      const turn = (pins: ReadonlyArray<string>) =>
        service.forTurn({
          appThread: { id: threadId, activePromptSkills: pins },
          instanceId,
          cwd: null,
        });
      yield* turn(["missing"]);
      yield* turn(["missing"]);
      assert.lengthOf(warnings, 1);
      yield* turn(["missing", "gone"]);
      assert.lengthOf(warnings, 2);
      yield* turn(["missing"]);
      assert.lengthOf(warnings, 3);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ActivePrompts.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest({ activePromptsEnabled: true }),
                Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([makeProvider({})]) }),
                layerUnusedStores,
              ),
            ),
          ),
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });
});

const projectId = ProjectId.make("project:active-prompts");

// What an OMP or Pi agent start pulls: the stored thread at that moment, nothing kept between pulls.
it.layer(NodeServices.layer)("ActivePrompts.forThread", (it) => {
  it.effect("answers each pull from the current pins, Labs setting and thread cwd", () =>
    Effect.gen(function* () {
      const skills = [{ name: "review", path: "omp:skill:review", enabled: true }];
      let stored: Pick<
        OrchestrationV2AppThread,
        "id" | "projectId" | "worktreePath" | "activePromptSkills"
      > = { id: threadId, projectId, worktreePath: null, activePromptSkills: ["review"] };
      let labsOn = true;
      const refreshCwds: Array<string> = [];
      let projectLookups = 0;
      // Held only for the first pull, as a slow provider scan would hold it.
      const scanStarted = yield* Deferred.make<void>();
      const releaseScan = yield* Deferred.make<void>();
      let held = true;
      const layer = ActivePrompts.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.sync(() => ({
                ...DEFAULT_SERVER_SETTINGS,
                activePromptsEnabled: labsOn,
              })),
            }),
            Layer.mock(ProviderRegistry)({
              refreshWorkspaceSnapshot: ({ cwd }) =>
                Effect.gen(function* () {
                  refreshCwds.push(cwd);
                  if (held) {
                    held = false;
                    yield* Deferred.succeed(scanStarted, undefined);
                    yield* Deferred.await(releaseScan);
                  }
                  return [makeProvider({ workspace: { cwd, skills } })];
                }),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.sync(() => stored as OrchestrationV2AppThread),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () =>
                Effect.sync(() => {
                  projectLookups++;
                  return Option.some({ workspaceRoot: "/repo" } as ProjectStore.ProjectRow);
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const pull = service.forThread({ threadId, instanceId });

        // A pull started before a change, still waiting on its scan.
        const stale = yield* Effect.forkChild(pull);
        yield* Deferred.await(scanStarted);
        labsOn = false;
        assert.deepEqual(yield* pull, []);
        yield* Deferred.succeed(releaseScan, undefined);
        // The older answer serves only the start that asked; it is not kept for later starts.
        assert.deepEqual(yield* Fiber.join(stale), ["review"]);
        assert.deepEqual(yield* pull, []);

        labsOn = true;
        assert.deepEqual(yield* pull, ["review"]);
        stored = { ...stored, activePromptSkills: [] };
        assert.deepEqual(yield* pull, []);
        stored = { ...stored, activePromptSkills: undefined };
        assert.isUndefined(yield* pull);
        // Revocations and never-pinned threads answer from the thread alone.
        assert.equal(projectLookups, 2);

        // The turn's cwd: the worktree when there is one, else the project root.
        stored = { ...stored, worktreePath: "/repo/.wt/feature", activePromptSkills: ["review"] };
        assert.deepEqual(yield* pull, ["review"]);
        assert.deepEqual(refreshCwds, ["/repo", "/repo", "/repo/.wt/feature"]);
        assert.equal(projectLookups, 2);
      }).pipe(Effect.provide(layer));
    }),
  );

  // OMP and Pi RPC discovery names skills without their files; the agent reads them itself.
  it.effect("names the pinned skills T3 discovered, without opening any file", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    return Effect.gen(function* () {
      const skills = [
        { name: "canary-signoff", path: "omp:skill:canary-signoff", enabled: true },
        // Never read: a pull answers names, so even a real path stays closed.
        { name: "review", path: "/nowhere/review/SKILL.md", enabled: true },
        { name: "off", path: "omp:skill:off", enabled: false },
      ];
      const stored: Pick<
        OrchestrationV2AppThread,
        "id" | "projectId" | "worktreePath" | "activePromptSkills"
      > = {
        id: threadId,
        projectId,
        worktreePath: null,
        activePromptSkills: ["Canary-Signoff", "review", "off", "unknown"],
      };
      const layer = ActivePrompts.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ activePromptsEnabled: true }),
            Layer.mock(ProviderRegistry)({
              refreshWorkspaceSnapshot: ({ cwd }) =>
                Effect.succeed([makeProvider({ workspace: { cwd, skills } })]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.succeed(stored as OrchestrationV2AppThread),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ workspaceRoot: "/repo" } as ProjectStore.ProjectRow),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        // The turn start cannot read the agent-only skill and the agent's pull will, so it stays quiet.
        yield* service.forTurn({
          appThread: { ...stored, activePromptSkills: ["canary-signoff"] },
          instanceId,
          cwd: "/repo",
        });
        assert.deepEqual(warnings, []);

        // Discovered names, in pin order; a disabled or unknown pin is left out and logged once.
        assert.deepEqual(yield* service.forThread({ threadId, instanceId }), [
          "canary-signoff",
          "review",
        ]);
        yield* service.forThread({ threadId, instanceId });
        assert.lengthOf(warnings, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });

  it.effect(
    "inherits environment and project default active prompts and revokes when defaults clear",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-defaults-" });
        const envSkill = yield* writeSkill(root, "env-rule", "Environment rule.");
        const projSkill = yield* writeSkill(root, "proj-rule", "Project rule.");
        const skills: ReadonlyArray<ServerProviderSkill> = [
          { name: "env-rule", path: envSkill.file, enabled: true },
          { name: "proj-rule", path: projSkill.file, enabled: true },
        ];
        let currentSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          defaultActivePromptSkills: ["env-rule"],
          projectSettingsOverrides: {
            [projectId]: { defaultActivePromptSkills: ["proj-rule"] },
          },
        };
        const otherProject = ProjectId.make("project:other-defaults");
        const layer = ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.sync(() => currentSettings),
              }),
              Layer.mock(ProviderRegistry)({
                refreshWorkspaceSnapshot: ({ cwd }) =>
                  Effect.succeed([makeProvider({ workspace: { cwd, skills } })]),
              }),
              layerUnusedStores,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          // Project override wins over environment default when thread has no explicit override.
          const projectBlock = yield* service.forTurn({
            appThread: { id: threadId, projectId },
            instanceId,
            cwd: "/repo",
          });
          assert.include(projectBlock!, "Project rule.");
          assert.notInclude(projectBlock!, "Environment rule.");

          // Thread in another project inherits environment default.
          const otherThread = ThreadId.make("thread:other-project-defaults");
          const envBlock = yield* service.forTurn({
            appThread: { id: otherThread, projectId: otherProject },
            instanceId,
            cwd: "/repo",
          });
          assert.include(envBlock!, "Environment rule.");

          // Explicit empty override on the thread turns off inherited defaults.
          const disabledBlock = yield* service.forTurn({
            appThread: { id: threadId, projectId, activePromptSkills: [] },
            instanceId,
            cwd: "/repo",
          });
          assert.include(disabledBlock!, "Earlier active prompts no longer apply.");

          // Clearing defaults revokes previously-delivered defaults once, then returns undefined.
          currentSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            activePromptsEnabled: true,
            defaultActivePromptSkills: [],
            projectSettingsOverrides: {},
          };
          const revoked = yield* service.forTurn({
            appThread: { id: otherThread, projectId: otherProject },
            instanceId,
            cwd: "/repo",
          });
          assert.include(revoked!, "Earlier active prompts no longer apply.");
          assert.isUndefined(
            yield* service.forTurn({
              appThread: { id: otherThread, projectId: otherProject },
              instanceId,
              cwd: "/repo",
            }),
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("reads, edits, creates, and deletes active prompt skill files safely", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-ws-" });
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-home-" });
      const review = yield* writeSkill(
        workspace,
        "review",
        "---\nname: review\ndescription: Review code\n---\n\nCheck edge cases.\n",
      );
      const systemSkill = yield* writeSkill(workspace, "sys", "System prompt.");

      let skills: ReadonlyArray<ServerProviderSkill> = [
        { name: "review", path: review.file, scope: "project", enabled: true },
        { name: "sys", path: systemSkill.file, scope: "system", enabled: true },
        { name: "virtual", path: "omp:skill:virtual", scope: "app", enabled: true },
      ];
      let refreshedCount = 0;

      const makeLayer = (driver: ProviderDriverKind) =>
        ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({ activePromptsEnabled: true }),
              Layer.succeed(HostProcess.HomeDirectory, home),
              Layer.mock(ProviderRegistry)({
                getProviders: Effect.sync(() => [{ ...makeProvider({ skills }), driver }]),
                refreshInstance: () =>
                  Effect.sync(() => {
                    refreshedCount += 1;
                    return [{ ...makeProvider({ skills }), driver }];
                  }),
                refreshWorkspaceSnapshot: ({ cwd }) =>
                  Effect.sync(() => {
                    refreshedCount += 1;
                    return [{ ...makeProvider({ workspace: { cwd, skills } }), driver }];
                  }),
              }),
              layerUnusedStores,
            ),
          ),
        );

      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;

        const read = yield* service.readSkill({
          instanceId,
          cwd: workspace,
          skillName: "review",
        });
        assert.isTrue(read.found);
        assert.isTrue(read.editable);
        assert.isTrue(read.deletable);
        assert.equal(read.body, "Check edge cases.");
        assert.include(read.rawContent!, "description: Review code");

        const readVirtual = yield* service.readSkill({
          instanceId,
          cwd: workspace,
          skillName: "virtual",
        });
        assert.isTrue(readVirtual.found);
        assert.isFalse(readVirtual.editable);
        assert.equal(readVirtual.unavailableReason, "virtual");

        const readSystem = yield* service.readSkill({
          instanceId,
          cwd: workspace,
          skillName: "sys",
        });
        assert.isTrue(readSystem.found);
        assert.isFalse(readSystem.editable);
        assert.isFalse(readSystem.deletable);

        // Editing updates disk and refreshes provider snapshot.
        const saved = yield* service.writeSkill({
          instanceId,
          cwd: workspace,
          skillName: "review",
          content: "---\nname: review\n---\n\nAlways verify types.\n",
        });
        assert.equal(saved.body, "Always verify types.");
        assert.include(yield* fs.readFileString(review.file), "Always verify types.");
        assert.isAbove(refreshedCount, 0);

        // System skill cannot be edited or deleted.
        const editSys = yield* service
          .writeSkill({
            instanceId,
            cwd: workspace,
            skillName: "sys",
            content: "hijack",
          })
          .pipe(Effect.flip);
        assert.equal(editSys.code, "not_editable");

        // Creating a project skill for claudeAgent writes to .claude/skills/<slug>/SKILL.md.
        const created = yield* service.createSkill({
          instanceId,
          cwd: workspace,
          scope: "project",
          name: "Strict Review",
          description: "Rule: check everything",
          body: "Be thorough.",
        });
        assert.equal(
          created.filePath,
          path.join(workspace, ".claude", "skills", "strict-review", "SKILL.md"),
        );
        const createdContents = yield* fs.readFileString(created.filePath);
        assert.include(createdContents, 'description: "Rule: check everything"');
        assert.include(createdContents, "Be thorough.");

        // Duplicate creation fails cleanly.
        const duplicate = yield* service
          .createSkill({
            instanceId,
            cwd: workspace,
            scope: "project",
            name: "Strict Review",
            body: "Again.",
          })
          .pipe(Effect.flip);
        assert.equal(duplicate.code, "already_exists");

        // Deleting removes SKILL.md and its empty directory.
        skills = [
          ...skills,
          { name: "Strict Review", path: created.filePath, scope: "project", enabled: true },
        ];
        const removed = yield* service.deleteSkill({
          instanceId,
          cwd: workspace,
          skillName: "Strict Review",
        });
        assert.isTrue(removed.deleted);
        assert.isFalse(yield* fs.exists(created.filePath));
        assert.isFalse(yield* fs.exists(path.dirname(created.filePath)));
      }).pipe(Effect.provide(makeLayer(ProviderDriverKind.make("claudeAgent"))));
    }),
  );
});
