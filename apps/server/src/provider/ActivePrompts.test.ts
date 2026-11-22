import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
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
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { renderActivePromptsBlock } from "@t3tools/provider-core/server/activePrompts";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ActivePrompts from "./ActivePrompts.ts";
import { KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import {
  cursorPersonalSkillRoots,
  discoverCursorSkills,
} from "@t3tools/provider-cursor/server/skills";
import { discoverClaudeSkills } from "./Drivers/ClaudeSkills.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import { layer as layerProviderRegistry, ProviderRegistry } from "./ProviderRegistry.ts";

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
  readonly conversationHasEarlierTurns?: boolean;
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
      conversationHasEarlierTurns: input.conversationHasEarlierTurns ?? false,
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
      // Where active prompts never applied, a resumed conversation gets nothing, Labs on or off.
      for (const enabled of [true, false]) {
        assert.isUndefined(
          yield* forTurn({
            enabled,
            providers,
            pins: undefined,
            cwd: "/repo",
            conversationHasEarlierTurns: true,
          }),
        );
      }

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
          conversationHasEarlierTurns: true,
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
              getProviders: Effect.succeed([makeProvider({})]),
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
          conversationHasEarlierTurns: true,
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
    "inherits environment and project defaults, and revokes them after a reset, a clear or Labs off, across restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-defaults-" });
        // The environment's T3 home survives restarts; a second one never used active prompts.
        const t3Home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-home-" });
        const unusedT3Home = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-active-prompts-unused-",
        });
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
        const otherThread = ThreadId.make("thread:other-project-defaults");
        // Each provide builds a fresh service, as a server restart does: nothing kept in memory.
        const layer = (home: string) =>
          ActivePrompts.layer.pipe(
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
                ServerConfig.layerTest(root, home),
              ),
            ),
          );
        const turn = (
          appThread: { readonly id: ThreadId; readonly projectId: ProjectId } & {
            readonly activePromptSkills?: ReadonlyArray<string>;
          },
          conversationHasEarlierTurns: boolean,
          home = t3Home,
        ) =>
          Effect.gen(function* () {
            const service = yield* ActivePrompts.ActivePrompts;
            return yield* service.forTurn({
              appThread,
              instanceId,
              cwd: "/repo",
              conversationHasEarlierTurns,
            });
          }).pipe(Effect.provide(layer(home)));

        // Project override wins over environment default when thread has no explicit override.
        const projectBlock = yield* turn({ id: threadId, projectId }, false);
        assert.include(projectBlock!, "Project rule.");
        assert.notInclude(projectBlock!, "Environment rule.");
        // Thread in another project inherits environment default.
        const envBlock = yield* turn({ id: otherThread, projectId: otherProject }, true);
        assert.include(envBlock!, "Environment rule.");
        // Explicit empty override on the thread turns off inherited defaults.
        const disabledBlock = yield* turn(
          { id: threadId, projectId, activePromptSkills: [] },
          true,
        );
        assert.include(disabledBlock!, "Earlier active prompts no longer apply.");

        // After restart, a thread pinned before and reset to inherit nothing still revokes.
        currentSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          defaultActivePromptSkills: [],
          projectSettingsOverrides: {},
        };
        const reset = yield* turn({ id: threadId, projectId }, true);
        assert.include(reset!, "Earlier active prompts no longer apply.");
        // Cleared defaults after a restart: the resumed conversation is told, at every turn, so
        // a retried or resumed delivery cannot be lost; providers skip an unchanged block.
        for (let attempt = 0; attempt < 2; attempt++) {
          const cleared = yield* turn({ id: otherThread, projectId: otherProject }, true);
          assert.include(cleared!, "Earlier active prompts no longer apply.");
        }
        // A conversation with no earlier turns has nothing to revoke.
        assert.isUndefined(yield* turn({ id: otherThread, projectId: otherProject }, false));

        // Labs turned off after the reset or clear, then a restart and a retried delivery: still revoked.
        currentSettings = { ...currentSettings, activePromptsEnabled: false };
        for (let attempt = 0; attempt < 2; attempt++) {
          for (const appThread of [
            { id: threadId, projectId },
            { id: otherThread, projectId: otherProject },
          ]) {
            const revoked = yield* turn(appThread, true);
            assert.equal(
              revoked,
              "<t3_active_prompts>\nNo active prompts apply to this thread now. Earlier active prompts no longer apply.\n</t3_active_prompts>",
            );
          }
        }
        // An environment where active prompts never applied keeps its turns free of the block.
        assert.isUndefined(yield* turn({ id: threadId, projectId }, true, unusedT3Home));
      }),
  );

  it.effect(
    "revokes pins delivered before an upgrade when the first action after it is a reset",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // A T3 home as 900009.3 leaves it: pins delivered, no record that active prompts applied.
        const upgradedHome = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-active-prompts-upgraded-",
        });
        let labsOn = true;
        const turn = (appThread: { readonly activePromptsReset?: boolean }) =>
          Effect.gen(function* () {
            const service = yield* ActivePrompts.ActivePrompts;
            return yield* service.forTurn({
              appThread: { id: threadId, projectId, ...appThread },
              instanceId,
              cwd: "/repo",
              conversationHasEarlierTurns: true,
            });
          }).pipe(
            Effect.provide(
              ActivePrompts.layer.pipe(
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
                        Effect.succeed([makeProvider({ workspace: { cwd, skills: [] } })]),
                    }),
                    layerUnusedStores,
                    ServerConfig.layerTest(upgradedHome, upgradedHome),
                  ),
                ),
              ),
            ),
          );
        for (const enabled of [true, false]) {
          labsOn = enabled;
          // The reset left no override; the thread itself records that it had one.
          assert.include(
            yield* turn({ activePromptsReset: true }),
            "Earlier active prompts no longer apply.",
          );
          // A thread that never pinned on that install keeps its turns free of the block.
          assert.isUndefined(yield* turn({}));
        }
      }),
  );

  it.effect("reads, edits, creates, and deletes skill files inside trusted folders", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-ws-" });
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-home-" });
      const review = yield* writeSkill(
        path.join(workspace, ".claude", "skills"),
        "review",
        "---\nname: review\ndescription: Review code\n---\n\nCheck edge cases.\n",
      );
      const systemSkill = yield* writeSkill(workspace, "sys", "System prompt.");
      // A genuine personal skill shared into the project through a folder link.
      const shared = yield* writeSkill(path.join(home, "shared-skills"), "shared", "Shared rule.");
      yield* fs.symlink(shared.directory, path.join(workspace, ".claude", "skills", "shared"));

      const skills: ReadonlyArray<ServerProviderSkill> = [
        { name: "review", path: review.file, scope: "project", enabled: true },
        { name: "sys", path: systemSkill.file, scope: "system", enabled: true },
        { name: "virtual", path: "omp:skill:virtual", scope: "app", enabled: true },
        {
          name: "shared",
          path: path.join(workspace, ".claude", "skills", "shared"),
          scope: "project",
          enabled: true,
        },
      ];
      // Discovery names a skill after its folder, as Cursor and Codex do, not its frontmatter.
      const createdFile = path.join(workspace, ".claude", "skills", "strict-review", "SKILL.md");
      const discovered = fs.exists(createdFile).pipe(
        Effect.orElseSucceed(() => false),
        Effect.map((exists) =>
          exists
            ? [
                ...skills,
                { name: "strict-review", path: createdFile, scope: "project", enabled: true },
              ]
            : skills,
        ),
      );
      let refreshedCount = 0;

      const layer = ActivePrompts.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ activePromptsEnabled: true }),
            Layer.succeed(HostProcess.HomeDirectory, home),
            Layer.succeed(HostProcess.Environment, { HOME: home }),
            Layer.mock(KnownWorkspaces)({
              contains: (realPath) =>
                fs.realPath(workspace).pipe(
                  Effect.map((root) => realPath === root),
                  Effect.orElseSucceed(() => false),
                ),
            }),
            Layer.mock(ProviderRegistry)({
              getProviders: discovered.pipe(Effect.map((all) => [makeProvider({ skills: all })])),
              refreshInstance: () =>
                discovered.pipe(
                  Effect.map((all) => {
                    refreshedCount += 1;
                    return [makeProvider({ skills: all })];
                  }),
                ),
              refreshWorkspaceSnapshot: ({ cwd }) =>
                discovered.pipe(
                  Effect.map((all) => {
                    refreshedCount += 1;
                    return [makeProvider({ workspace: { cwd, skills: all } })];
                  }),
                ),
            }),
            layerUnusedStores,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const at = { instanceId, cwd: workspace };

        const read = yield* service.readSkill({ ...at, skillName: "review" });
        assert.isTrue(read.found);
        assert.isTrue(read.editable);
        assert.isTrue(read.deletable);
        assert.equal(read.body, "Check edge cases.");
        assert.include(read.rawContent!, "description: Review code");
        assert.isString(read.revision);

        const readVirtual = yield* service.readSkill({ ...at, skillName: "virtual" });
        assert.isFalse(readVirtual.editable);
        assert.equal(readVirtual.unavailableReason, "virtual");

        const readSystem = yield* service.readSkill({ ...at, skillName: "sys" });
        assert.isFalse(readSystem.editable);
        assert.isFalse(readSystem.deletable);

        // A shared personal skill stays editable through its link, but deleting would hit its source.
        const readShared = yield* service.readSkill({ ...at, skillName: "shared" });
        assert.isTrue(readShared.editable);
        assert.isFalse(readShared.deletable);
        yield* service.writeSkill({
          ...at,
          skillName: "shared",
          expectedRevision: readShared.revision!,
          content: "Shared rule, edited.",
        });
        assert.equal(yield* fs.readFileString(shared.file), "Shared rule, edited.");
        assert.equal(
          (yield* service.deleteSkill({ ...at, skillName: "shared" }).pipe(Effect.flip)).code,
          "not_editable",
        );

        // Editing updates disk and refreshes provider snapshot.
        const saved = yield* service.writeSkill({
          ...at,
          skillName: "review",
          expectedRevision: read.revision!,
          content: "---\nname: review\n---\n\nAlways verify types.\n",
        });
        assert.equal(saved.body, "Always verify types.");
        assert.include(yield* fs.readFileString(review.file), "Always verify types.");
        assert.isAbove(refreshedCount, 0);
        // A save from the earlier read would overwrite that edit.
        const stale = yield* service
          .writeSkill({
            ...at,
            skillName: "review",
            expectedRevision: read.revision!,
            content: "x",
          })
          .pipe(Effect.flip);
        assert.equal(stale.code, "conflict");
        assert.include(yield* fs.readFileString(review.file), "Always verify types.");

        const editSys = yield* service
          .writeSkill({
            ...at,
            skillName: "sys",
            expectedRevision: readSystem.revision ?? "",
            content: "hijack",
          })
          .pipe(Effect.flip);
        assert.equal(editSys.code, "not_editable");

        // Creating uses one provider name for folder, frontmatter, result and pin.
        const created = yield* service.createSkill({
          ...at,
          scope: "project",
          name: "Strict Review",
          description: "Rule: check everything",
          body: "Be thorough.",
        });
        assert.equal(created.name, "strict-review");
        assert.isTrue(created.discovered);
        assert.equal(
          created.filePath,
          path.join(workspace, ".claude", "skills", "strict-review", "SKILL.md"),
        );
        const createdContents = yield* fs.readFileString(created.filePath);
        assert.include(createdContents, "name: strict-review\n");
        assert.include(createdContents, 'description: "Rule: check everything"');
        assert.include(createdContents, "Be thorough.");

        const duplicate = yield* service
          .createSkill({ ...at, scope: "project", name: "Strict Review", body: "Again." })
          .pipe(Effect.flip);
        assert.equal(duplicate.code, "already_exists");

        // A folder no project registers cannot receive files.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-out-" });
        const unregistered = yield* service
          .createSkill({ instanceId, cwd: outside, scope: "project", name: "x", body: "" })
          .pipe(Effect.flip);
        assert.equal(unregistered.code, "missing_workspace");
        assert.isFalse(yield* fs.exists(path.join(outside, ".claude")));

        // Deleting removes SKILL.md and its empty directory.
        const removed = yield* service.deleteSkill({ ...at, skillName: "strict-review" });
        assert.isTrue(removed.deleted);
        assert.isFalse(yield* fs.exists(created.filePath));
        assert.isFalse(yield* fs.exists(path.dirname(created.filePath)));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["claudeAgent", "omlx"])(
    "creates and edits personal %s skills in its configured Claude folder",
    (driver) =>
      Effect.gen(function* () {
        const providerInstance = ProviderInstanceId.make(driver);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-home-" });
        const claudeHome = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-active-prompts-claude-",
        });
        const existing = yield* writeSkill(path.join(claudeHome, "skills"), "mine", "Mine.");
        // In the same root: a link to a skill elsewhere, and a system skill.
        const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-other-" });
        const shared = yield* writeSkill(elsewhere, "shared", "Shared.");
        yield* fs.symlink(shared.directory, path.join(claudeHome, "skills", "linked"));
        yield* writeSkill(path.join(claudeHome, "skills"), "builtin", "Built in.");
        // Discovery reads `<Claude home>/skills/<folder>/SKILL.md`.
        const discovered = fs.readDirectory(path.join(claudeHome, "skills")).pipe(
          Effect.orElseSucceed(() => []),
          Effect.map((names) =>
            names.map((name): ServerProviderSkill => ({
              name,
              path: path.join(claudeHome, "skills", name, "SKILL.md"),
              scope: name === "builtin" ? "system" : "user",
              enabled: true,
            })),
          ),
        );
        const providers = discovered.pipe(
          Effect.map((skills) => [
            {
              ...makeProvider({ skills }),
              instanceId: providerInstance,
              driver: ProviderDriverKind.make(driver),
            },
          ]),
        );
        const layer = ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                activePromptsEnabled: true,
                providerInstances: {
                  [providerInstance]: {
                    driver: ProviderDriverKind.make(driver),
                    ...(driver === "claudeAgent"
                      ? { config: { homePath: claudeHome } }
                      : {
                          environment: [
                            { name: "CLAUDE_CONFIG_DIR", value: claudeHome, sensitive: false },
                          ],
                        }),
                  },
                },
              }),
              Layer.succeed(HostProcess.HomeDirectory, home),
              Layer.succeed(HostProcess.Environment, { HOME: home }),
              Layer.mock(ProviderRegistry)({
                getProviders: providers,
                refreshInstance: () => providers,
              }),
              layerUnusedStores,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const read = yield* service.readSkill({
            instanceId: providerInstance,
            cwd: null,
            skillName: "mine",
          });
          assert.isTrue(read.editable);
          yield* service.writeSkill({
            instanceId: providerInstance,
            cwd: null,
            skillName: "mine",
            expectedRevision: read.revision!,
            content: "Mine, edited.",
          });
          assert.equal(yield* fs.readFileString(existing.file), "Mine, edited.");
          const created = yield* service.createSkill({
            instanceId: providerInstance,
            cwd: null,
            scope: "user",
            name: "Personal Rule",
            body: "Be brief.",
          });
          assert.equal(
            created.filePath,
            path.join(claudeHome, "skills", "personal-rule", "SKILL.md"),
          );
          assert.isTrue(created.discovered);
          assert.isFalse(yield* fs.exists(path.join(home, ".claude")));

          // Link-free skills in the configured root can be deleted, folder and all.
          const deletable = yield* service.readSkill({
            instanceId: providerInstance,
            cwd: null,
            skillName: "personal-rule",
          });
          assert.isTrue(deletable.deletable);
          for (const skillName of ["personal-rule", "mine"]) {
            yield* service.deleteSkill({ instanceId: providerInstance, cwd: null, skillName });
            assert.isFalse(yield* fs.exists(path.join(claudeHome, "skills", skillName)));
          }
          // A linked skill and a system skill in the same root stay.
          for (const skillName of ["linked", "builtin"]) {
            const refused = yield* service
              .deleteSkill({ instanceId: providerInstance, cwd: null, skillName })
              .pipe(Effect.flip);
            assert.equal(refused.code, "not_editable");
          }
          assert.equal(yield* fs.readFileString(shared.file), "Shared.");
          assert.isTrue(yield* fs.exists(path.join(claudeHome, "skills", "builtin", "SKILL.md")));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["claudeAgent", "omlx"])(
    "creates the first personal %s skill in a home that has no Claude folder yet",
    (driver) =>
      Effect.gen(function* () {
        const providerInstance = ProviderInstanceId.make(driver);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-home-" });
        const skillsRoot = path.join(home, ".claude", "skills");
        const providers = fs.readDirectory(skillsRoot).pipe(
          Effect.orElseSucceed(() => []),
          Effect.map((names) => [
            {
              ...makeProvider({
                skills: names.map((name) => ({
                  name,
                  path: path.join(skillsRoot, name, "SKILL.md"),
                  scope: "user",
                  enabled: true,
                })),
              }),
              instanceId: providerInstance,
              driver: ProviderDriverKind.make(driver),
            },
          ]),
        );
        const layer = ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                activePromptsEnabled: true,
                providerInstances: {
                  [providerInstance]: { driver: ProviderDriverKind.make(driver) },
                },
              }),
              Layer.succeed(HostProcess.HomeDirectory, home),
              Layer.succeed(HostProcess.Environment, { HOME: home }),
              Layer.mock(ProviderRegistry)({
                getProviders: providers,
                refreshInstance: () => providers,
              }),
              layerUnusedStores,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const created = yield* service.createSkill({
            instanceId: providerInstance,
            cwd: null,
            scope: "user",
            name: "First Rule",
            body: "Be brief.",
          });
          assert.equal(created.filePath, path.join(skillsRoot, "first-rule", "SKILL.md"));
          assert.isTrue(created.discovered);
          yield* service.deleteSkill({
            instanceId: providerInstance,
            cwd: null,
            skillName: "first-rule",
          });
          assert.isFalse(yield* fs.exists(path.join(skillsRoot, "first-rule")));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("never changes an unrelated file a project skill links to", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-ws-" });
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-other-" });
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-home-" });
      const ordinary = path.join(elsewhere, "ordinary.txt");
      yield* fs.writeFileString(ordinary, "HARMLESS FIXTURE TEXT");
      const linkedDirectory = path.join(workspace, ".agents", "skills", "linked");
      yield* fs.makeDirectory(linkedDirectory, { recursive: true });
      yield* fs.symlink(ordinary, path.join(linkedDirectory, "SKILL.md"));
      // The same file named SKILL.md, but outside this project and the personal folders.
      const outsideSkill = yield* writeSkill(elsewhere, "foreign", "Foreign rule.");
      const foreignLink = path.join(workspace, ".agents", "skills", "foreign");
      yield* fs.symlink(outsideSkill.directory, foreignLink);
      // A Library revision under T3's state folder, which itself sits inside the home folder.
      const t3Home = path.join(home, ".t3");
      const library = yield* writeSkill(
        path.join(t3Home, "userdata", "library", "projections", "fixture", "skills"),
        "library-rule",
        "Library rule.",
      );

      const skills: ReadonlyArray<ServerProviderSkill> = [
        { name: "linked", path: path.join(linkedDirectory, "SKILL.md"), enabled: true },
        { name: "foreign", path: foreignLink, enabled: true },
        { name: "library-rule", path: library.file, scope: "user", enabled: true },
      ];
      const layer = ActivePrompts.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ activePromptsEnabled: true }),
            Layer.succeed(HostProcess.HomeDirectory, home),
            Layer.succeed(HostProcess.Environment, { HOME: home }),
            Layer.mock(KnownWorkspaces)({ contains: () => Effect.succeed(true) }),
            Layer.mock(ProviderRegistry)({
              refreshWorkspaceSnapshot: ({ cwd }) =>
                Effect.succeed([makeProvider({ workspace: { cwd, skills } })]),
            }),
            layerUnusedStores,
            ServerConfig.layerTest(workspace, t3Home),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        for (const skillName of ["linked", "foreign", "library-rule"]) {
          // What a turn would deliver stays visible, read-only.
          const read = yield* service.readSkill({ instanceId, cwd: workspace, skillName });
          assert.isFalse(read.editable);
          assert.isFalse(read.deletable);
          const write = yield* service
            .writeSkill({
              instanceId,
              cwd: workspace,
              skillName,
              expectedRevision: read.revision ?? "",
              content: "HARMLESS FIXTURE EDIT",
            })
            .pipe(Effect.flip);
          assert.equal(write.code, "not_editable");
          const remove = yield* service
            .deleteSkill({ instanceId, cwd: workspace, skillName })
            .pipe(Effect.flip);
          assert.equal(remove.code, "not_editable");
        }
        assert.equal(yield* fs.readFileString(ordinary), "HARMLESS FIXTURE TEXT");
        assert.equal(yield* fs.readFileString(outsideSkill.file), "Foreign rule.");
        assert.equal(yield* fs.readFileString(library.file), "Library rule.");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("bounds previews by bytes and keeps a cut multibyte file read-only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-ws-" });
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-home-" });
      // 70,000 two-byte characters: 140,000 bytes, past the cap at well under its length in characters.
      const large = yield* writeSkill(workspace, "large", "é".repeat(70_000));
      const skills: ReadonlyArray<ServerProviderSkill> = [
        { name: "large", path: large.file, scope: "project", enabled: true },
      ];
      const layer = ActivePrompts.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ activePromptsEnabled: true }),
            Layer.succeed(HostProcess.HomeDirectory, home),
            Layer.succeed(HostProcess.Environment, { HOME: home }),
            Layer.mock(KnownWorkspaces)({ contains: () => Effect.succeed(true) }),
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
        const read = yield* service.readSkill({ instanceId, cwd: workspace, skillName: "large" });
        assert.isTrue(read.truncated);
        assert.isFalse(read.editable);
        assert.isUndefined(read.revision);
        assert.equal(read.rawContent, "é".repeat(65_536));
        const save = yield* service
          .writeSkill({
            instanceId,
            cwd: workspace,
            skillName: "large",
            expectedRevision: "",
            content: "A short edit that would drop the unread tail.",
          })
          .pipe(Effect.flip);
        assert.equal(save.code, "too_large");
        assert.equal((yield* fs.readFileString(large.file)).length, 70_000);
      }).pipe(Effect.provide(layer));
    }),
  );
});

it.layer(NodeServices.layer)("ActivePrompts shared personal folders", (it) => {
  // Real registry and discovery: instances that read the same personal folder from other projects.
  it.effect(
    "refreshes every instance that reads a shared personal folder after a personal change",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scratch = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-personal-" }),
        );
        const under = (...parts: ReadonlyArray<string>) => {
          const target = path.join(scratch, ...parts);
          // Every fixture path, including each one a mutation can write, stays in this scratch folder.
          assert.isTrue(target.startsWith(`${scratch}${path.sep}`));
          return target;
        };
        const home = under("home");
        const shared = under("shared-claude");
        const separate = under("separate-claude");
        const [projectA, projectB, projectC] = ["project-a", "project-b", "project-c"].map((name) =>
          under(name),
        );
        for (const folder of [home, separate, projectA!, projectB!, projectC!]) {
          yield* fs.makeDirectory(folder, { recursive: true });
        }
        const environment = { HOME: home };
        type Fixture = {
          readonly id: string;
          readonly driver: string;
          readonly claudeHome: string;
        };
        const fixtures: ReadonlyArray<Fixture> = [
          { id: "omlx", driver: "omlx", claudeHome: shared },
          { id: "claude", driver: "claudeAgent", claudeHome: shared },
          // Same driver, its own home: its catalogs stay valid.
          { id: "claude-separate", driver: "claudeAgent", claudeHome: separate },
        ];
        const snapshotOf = (fixture: Fixture, cwd?: string) =>
          discoverClaudeSkills({ homePath: fixture.claudeHome }, cwd, environment).pipe(
            Effect.map((skills): ServerProvider => ({
              ...makeProvider({ skills }),
              instanceId: ProviderInstanceId.make(fixture.id),
              driver: ProviderDriverKind.make(fixture.driver),
            })),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );
        const instances = fixtures.map((fixture): ProviderInstance => ({
          instanceId: ProviderInstanceId.make(fixture.id),
          driverKind: ProviderDriverKind.make(fixture.driver),
          continuationIdentity: {
            driverKind: ProviderDriverKind.make(fixture.driver),
            continuationKey: fixture.id,
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: ProviderDriverKind.make(fixture.driver),
                  packageName: null,
                }),
              ),
            getSnapshot: snapshotOf(fixture),
            refresh: snapshotOf(fixture),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          snapshotForCwd: (cwd) => snapshotOf(fixture, cwd),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        }));
        const changes = yield* PubSub.unbounded<void>();
        const registryLayer = layerProviderRegistry.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: (id) => Effect.succeed(instances.find((i) => i.instanceId === id)),
                listInstances: Effect.succeed(instances),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.fromPubSub(changes),
                subscribeChanges: PubSub.subscribe(changes),
              }),
              Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
              ServerConfig.layerTest(scratch, under("t3-home")),
              ModelManifest.layerTest,
              ProviderLatestVersions.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        const settings = {
          activePromptsEnabled: true,
          providerInstances: Object.fromEntries(
            fixtures.map((fixture) => [
              fixture.id,
              {
                driver: ProviderDriverKind.make(fixture.driver),
                config: { homePath: fixture.claudeHome },
              },
            ]),
          ),
        };
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry;
          const service = yield* ActivePrompts.ActivePrompts;
          const omlx = ProviderInstanceId.make("omlx");
          const claude = ProviderInstanceId.make("claude");
          const separateClaude = ProviderInstanceId.make("claude-separate");
          const providerOf = (id: ProviderInstanceId) =>
            Effect.map(registry.getProviders, (all) => all.find((p) => p.instanceId === id)!);
          // What a client sees for a folder: the server's held list, or the one a request scans now.
          const listed = (id: ProviderInstanceId, cwd: string) =>
            registry.refreshWorkspaceSnapshot({ instanceId: id, cwd }).pipe(
              Effect.map((all) =>
                all
                  .find((p) => p.instanceId === id)
                  ?.workspaceSnapshots?.find((s) => s.cwd === cwd)
                  ?.skills.map((s) => `${s.name}:${s.description ?? ""}`),
              ),
            );
          const machine = (id: ProviderInstanceId) =>
            Effect.map(providerOf(id), (p) =>
              p.skills.map((s) => `${s.name}:${s.description ?? ""}`),
            );

          // Warm: Claude holds two other projects, the separate home holds B, oMLX holds A.
          yield* listed(claude, projectB!);
          yield* listed(claude, projectC!);
          yield* listed(separateClaude, projectB!);
          yield* listed(omlx, projectA!);
          const separateBefore = yield* providerOf(separateClaude);
          const stampBefore = (yield* providerOf(claude)).workspaceRescannedAt;

          // Create a personal skill through oMLX in project A.
          const created = yield* service.createSkill({
            instanceId: omlx,
            cwd: projectA!,
            scope: "user",
            name: "Shared Rule",
            description: "First",
            body: "Use short sentences.",
          });
          assert.equal(
            created.filePath,
            under("shared-claude", "skills", "shared-rule", "SKILL.md"),
          );
          const stampAfterCreate = (yield* providerOf(claude)).workspaceRescannedAt;
          assert.notEqual(stampAfterCreate, stampBefore);
          for (const cwd of [projectB!, projectC!]) {
            assert.include((yield* listed(claude, cwd)) ?? [], "shared-rule:First");
          }
          assert.include(yield* machine(claude), "shared-rule:First");

          // Edit its description; then the same change through Settings, with no project.
          const read = yield* service.readSkill({
            instanceId: omlx,
            cwd: projectA!,
            skillName: "shared-rule",
          });
          yield* service.writeSkill({
            instanceId: omlx,
            cwd: null,
            skillName: "shared-rule",
            expectedRevision: read.revision!,
            content: "---\nname: shared-rule\ndescription: Second\n---\n\nUse short sentences.\n",
          });
          const stampAfterEdit = (yield* providerOf(claude)).workspaceRescannedAt;
          // A later change in the same clock millisecond still reads as a change.
          assert.isTrue(Date.parse(stampAfterEdit!) > Date.parse(stampAfterCreate!));
          assert.include((yield* listed(claude, projectB!)) ?? [], "shared-rule:Second");
          assert.include(yield* machine(claude), "shared-rule:Second");

          // Delete it; a pin on it is then genuinely missing everywhere.
          yield* service.deleteSkill({
            instanceId: omlx,
            cwd: projectA!,
            skillName: "shared-rule",
          });
          for (const cwd of [projectB!, projectC!]) {
            assert.notInclude((yield* listed(claude, cwd)) ?? [], "shared-rule:Second");
          }
          assert.notInclude(yield* machine(claude), "shared-rule:Second");

          // The separate home never saw any of it: same snapshots, no stamp.
          const separateAfter = yield* providerOf(separateClaude);
          assert.deepEqual(separateAfter.workspaceSnapshots, separateBefore.workspaceSnapshots);
          assert.equal(separateAfter.workspaceRescannedAt, separateBefore.workspaceRescannedAt);

          // A project skill stays scoped to its checkout: Claude's other projects keep their lists.
          const claudeBefore = yield* providerOf(claude);
          yield* service.createSkill({
            instanceId: omlx,
            cwd: projectA!,
            scope: "project",
            name: "Project Rule",
            body: "Only here.",
          });
          const claudeAfter = yield* providerOf(claude);
          assert.deepEqual(
            claudeAfter.workspaceSnapshots?.filter((s) => s.cwd !== projectA),
            claudeBefore.workspaceSnapshots?.filter((s) => s.cwd !== projectA),
          );
        }).pipe(
          Effect.provide(
            ActivePrompts.layer.pipe(
              Layer.provideMerge(registryLayer),
              Layer.provide(
                Layer.mergeAll(
                  ServerSettings.layerTest(settings),
                  Layer.mock(KnownWorkspaces)({
                    contains: (real) =>
                      Effect.succeed([projectA, projectB, projectC].includes(real)),
                  }),
                  layerUnusedStores,
                ),
              ),
            ),
          ),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, environment),
        );
      }),
  );

  // A shipped reader whose personal roots differ from its creation roots: Cursor reads
  // `~/.claude/skills`, empty until another instance creates its first skill there.
  it.effect(
    "invalidates Cursor folder catalogs for a first personal skill in a root it reads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scratch = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-cursor-" }),
        );
        const under = (...parts: ReadonlyArray<string>) => {
          const target = path.join(scratch, ...parts);
          assert.isTrue(target.startsWith(`${scratch}${path.sep}`));
          return target;
        };
        const home = under("home");
        const separate = under("separate-claude");
        const projectA = under("project-a");
        const projectB = under("project-b");
        for (const folder of [home, separate, projectA, projectB]) {
          yield* fs.makeDirectory(folder, { recursive: true });
        }
        const environment = { HOME: home };
        const asProvider = (id: string, driver: string) =>
          Effect.map((skills: ReadonlyArray<ServerProviderSkill>): ServerProvider => ({
            ...makeProvider({ skills }),
            instanceId: ProviderInstanceId.make(id),
            driver: ProviderDriverKind.make(driver),
          }));
        const withFiles = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
          effect.pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );
        // Cursor lists no machine skills; folders carry its personal ones, as the shipped driver does.
        const cursorSnapshot = (cwd?: string) =>
          withFiles(
            cwd === undefined
              ? Effect.succeed([] as ReadonlyArray<ServerProviderSkill>)
              : discoverCursorSkills(cwd, environment),
          ).pipe(asProvider("cursor", "cursor"));
        const claudeSnapshot = (id: string, claudeHome: string | undefined, cwd?: string) =>
          withFiles(discoverClaudeSkills({ homePath: claudeHome ?? "" }, cwd, environment)).pipe(
            asProvider(id, id === "omlx" ? "omlx" : "claudeAgent"),
          );
        const instance = (
          id: string,
          driver: string,
          machine: Effect.Effect<ServerProvider>,
          forCwd: (cwd: string) => Effect.Effect<ServerProvider>,
          personalSkillRoots?: Effect.Effect<ReadonlyArray<string>>,
        ): ProviderInstance => ({
          instanceId: ProviderInstanceId.make(id),
          driverKind: ProviderDriverKind.make(driver),
          continuationIdentity: {
            driverKind: ProviderDriverKind.make(driver),
            continuationKey: id,
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: ProviderDriverKind.make(driver),
                  packageName: null,
                }),
              ),
            getSnapshot: machine,
            refresh: machine,
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          snapshotForCwd: forCwd,
          ...(personalSkillRoots === undefined ? {} : { personalSkillRoots }),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        });
        const instances = [
          // oMLX writes to its default Claude folder, `~/.claude/skills`.
          instance("omlx", "omlx", claudeSnapshot("omlx", undefined), (cwd) =>
            claudeSnapshot("omlx", undefined, cwd),
          ),
          instance(
            "cursor",
            "cursor",
            cursorSnapshot(),
            (cwd) => cursorSnapshot(cwd),
            withFiles(cursorPersonalSkillRoots(environment)),
          ),
          // A separate Claude home never reads that folder.
          instance(
            "claude-separate",
            "claudeAgent",
            claudeSnapshot("claude-separate", separate),
            (cwd) => claudeSnapshot("claude-separate", separate, cwd),
          ),
        ];
        const changes = yield* PubSub.unbounded<void>();
        const registryLayer = layerProviderRegistry.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: (id) => Effect.succeed(instances.find((i) => i.instanceId === id)),
                listInstances: Effect.succeed(instances),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.fromPubSub(changes),
                subscribeChanges: PubSub.subscribe(changes),
              }),
              Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
              ServerConfig.layerTest(scratch, under("t3-home")),
              ModelManifest.layerTest,
              ProviderLatestVersions.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        const settings = {
          activePromptsEnabled: true,
          providerInstances: {
            omlx: { driver: ProviderDriverKind.make("omlx") },
            cursor: { driver: ProviderDriverKind.make("cursor") },
            "claude-separate": {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { homePath: separate },
            },
          },
        };
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry;
          const service = yield* ActivePrompts.ActivePrompts;
          const omlx = ProviderInstanceId.make("omlx");
          const cursor = ProviderInstanceId.make("cursor");
          const separateClaude = ProviderInstanceId.make("claude-separate");
          const providerOf = (id: ProviderInstanceId) =>
            Effect.map(registry.getProviders, (all) => all.find((p) => p.instanceId === id)!);
          const listed = (id: ProviderInstanceId, cwd: string, fresh = false) =>
            registry.refreshWorkspaceSnapshot({ instanceId: id, cwd, fresh }).pipe(
              Effect.map(
                (all) =>
                  all
                    .find((p) => p.instanceId === id)
                    ?.workspaceSnapshots?.find((s) => s.cwd === cwd)
                    ?.skills.map((s) => `${s.name}:${s.description ?? ""}`) ?? [],
              ),
            );

          // Warm: Cursor holds project B, with no `~/.claude` folder yet.
          assert.isFalse(yield* fs.exists(under("home", ".claude")));
          assert.deepEqual(yield* listed(cursor, projectB), []);
          yield* listed(separateClaude, projectB);
          yield* listed(omlx, projectA);
          const separateBefore = yield* providerOf(separateClaude);
          const cursorStamp = (yield* providerOf(cursor)).workspaceRescannedAt;

          yield* service.createSkill({
            instanceId: omlx,
            cwd: projectA,
            scope: "user",
            name: "First Cursor",
            description: "One",
            body: "Shared by every reader of the folder.",
          });
          assert.isTrue(
            yield* fs.exists(under("home", ".claude", "skills", "first-cursor", "SKILL.md")),
          );
          assert.notEqual((yield* providerOf(cursor)).workspaceRescannedAt, cursorStamp);
          assert.include(yield* listed(cursor, projectB), "first-cursor:One");

          // Edit, then delete: Cursor follows, and a pin on it is then genuinely missing.
          const read = yield* service.readSkill({
            instanceId: omlx,
            cwd: projectA,
            skillName: "first-cursor",
          });
          yield* service.writeSkill({
            instanceId: omlx,
            cwd: projectA,
            skillName: "first-cursor",
            expectedRevision: read.revision!,
            content: "---\nname: first-cursor\ndescription: Two\n---\n\nShared.\n",
          });
          assert.include(yield* listed(cursor, projectB), "first-cursor:Two");
          yield* service.deleteSkill({
            instanceId: omlx,
            cwd: projectA,
            skillName: "first-cursor",
          });
          assert.notInclude(yield* listed(cursor, projectB), "first-cursor:Two");

          // A project registered at the home folder: its `.claude/skills` is also a personal root.
          yield* service.createSkill({
            instanceId: omlx,
            cwd: home,
            scope: "project",
            name: "Home Project",
            body: "Lives in the home folder's project skills.",
          });
          assert.include(yield* listed(cursor, projectB), "home-project:");

          const separateAfter = yield* providerOf(separateClaude);
          assert.deepEqual(separateAfter.workspaceSnapshots, separateBefore.workspaceSnapshots);
          assert.equal(separateAfter.workspaceRescannedAt, separateBefore.workspaceRescannedAt);
        }).pipe(
          Effect.provide(
            ActivePrompts.layer.pipe(
              Layer.provideMerge(registryLayer),
              Layer.provide(
                Layer.mergeAll(
                  ServerSettings.layerTest(settings),
                  Layer.mock(KnownWorkspaces)({
                    contains: (real) => Effect.succeed([projectA, projectB, home].includes(real)),
                  }),
                  layerUnusedStores,
                ),
              ),
            ),
          ),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, environment),
        );
      }),
  );
});

const providerOf = (
  id: string,
  input: {
    readonly enabled?: boolean;
    readonly skills?: ReadonlyArray<ServerProviderSkill>;
    readonly workspace?: {
      readonly cwd: string;
      readonly skills: ReadonlyArray<ServerProviderSkill>;
    };
  },
): ServerProvider => ({
  ...makeProvider(input),
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(id),
  enabled: input.enabled ?? true,
});

// Instances whose driver scans folders; the rest discover no skills.
const layerInstances = (discovering: ReadonlyArray<string>) =>
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    listInstances: Effect.succeed(
      discovering.map(
        (id) =>
          ({
            instanceId: ProviderInstanceId.make(id),
            snapshotForCwd: () => Effect.die("not scanned in tests"),
          }) as unknown as ProviderInstance,
      ),
    ),
  });

it.layer(NodeServices.layer)("ActivePrompts environment catalog", (it) => {
  it.effect("merges every enabled instance by name and says which lists were read", () =>
    Effect.gen(function* () {
      const cwd = "/repo";
      const shared = {
        name: "style",
        path: "/home/me/.agents/skills/style/SKILL.md",
        enabled: true,
      };
      const providers = [
        providerOf("claudeAgent", {
          workspace: {
            cwd,
            skills: [
              { name: "Review", path: "/repo/.claude/skills/review/SKILL.md", enabled: true },
              { ...shared, path: "/home/me/.claude/skills/style/SKILL.md", scope: "user" },
            ],
          },
        }),
        providerOf("cursor", {
          workspace: {
            cwd,
            skills: [
              shared,
              { name: "review", path: "/repo/.agents/skills/review", enabled: true },
            ],
          },
        }),
        providerOf("fx", { workspace: { cwd, skills: [shared] } }),
        // Discovery failed: the registry kept its machine list and no folder snapshot.
        providerOf("codex", {
          skills: [
            { name: "system-only", path: "/codex/skills/sys", scope: "system", enabled: true },
          ],
        }),
        // Still scanning: its earlier folder list stands in, marked pending.
        providerOf("opencode", {
          workspace: {
            cwd,
            skills: [{ name: "late", path: "/repo/.opencode/skills/late", enabled: false }],
          },
        }),
        providerOf("kiro", {}),
        providerOf("acpRegistry", {
          skills: [{ name: "Review", path: "acp://skill/review", enabled: true }],
        }),
        providerOf("grok", { enabled: false, skills: [shared] }),
      ];
      const scanned: Array<string> = [];
      const layer = ActivePrompts.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ activePromptsEnabled: true }),
            Layer.mock(ProviderRegistry)({
              getProviders: Effect.succeed(providers),
              refreshWorkspaceSnapshot: ({ instanceId: id }) =>
                Effect.gen(function* () {
                  scanned.push(id);
                  if (id === "opencode") return yield* Effect.never;
                  return providers;
                }),
            }),
            layerInstances(["claudeAgent", "cursor", "fx", "codex", "opencode"]),
            layerUnusedStores,
          ),
        ),
      );
      const catalog = yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const fiber = yield* Effect.forkChild(service.listSkills({ cwd }));
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(layer));

      assert.deepEqual(scanned.toSorted(), ["claudeAgent", "codex", "cursor", "fx", "opencode"]);
      assert.deepEqual(
        catalog.instances.map(({ instanceId: id, status }) => `${id}:${status}`),
        [
          "claudeAgent:ready",
          "cursor:ready",
          "fx:ready",
          "codex:failed",
          "opencode:pending",
          "kiro:unsupported",
          "acpRegistry:ready",
        ],
      );
      assert.deepEqual(
        catalog.skills.map((skill) => skill.name),
        ["late", "Review", "style", "system-only"],
      );
      const byName = new Map(catalog.skills.map((skill) => [skill.name, skill.copies] as const));
      // Project copies first, then personal, then synthetic ones no file backs.
      assert.deepEqual(byName.get("Review"), [
        {
          origin: "provider",
          path: "/repo/.claude/skills/review/SKILL.md",
          scope: "project",
          enabled: true,
          instanceIds: [ProviderInstanceId.make("claudeAgent")],
        },
        {
          origin: "provider",
          path: "/repo/.agents/skills/review",
          scope: "project",
          enabled: true,
          instanceIds: [ProviderInstanceId.make("cursor")],
        },
        {
          origin: "provider",
          path: "acp://skill/review",
          scope: "other",
          enabled: true,
          instanceIds: [ProviderInstanceId.make("acpRegistry")],
        },
      ]);
      // One file listed by several instances is one copy; a disabled instance adds nothing.
      assert.deepEqual(
        byName.get("style")?.map((copy) => [copy.path, copy.scope, copy.instanceIds.join(",")]),
        [
          ["/home/me/.claude/skills/style/SKILL.md", "personal", "claudeAgent"],
          [shared.path, "personal", "cursor,fx"],
        ],
      );
      assert.deepEqual(
        byName.get("system-only")?.map((copy) => copy.scope),
        ["system"],
      );
      assert.deepEqual(
        byName.get("late")?.map((copy) => copy.enabled),
        [false],
      );
    }),
  );

  it.effect(
    "delivers a pin the turn provider lacks from another provider's file, in a stable order",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-catalog-" });
        const cwd = path.join(root, "repo");
        const home = path.join(root, "home");
        const own = yield* writeSkill(path.join(cwd, ".claude/skills"), "own", "Own rule.");
        const offElsewhere = yield* writeSkill(
          path.join(home, ".agents/skills"),
          "off-here",
          "Off.",
        );
        const shared = yield* writeSkill(
          path.join(home, ".agents/skills"),
          "shared",
          "Shared rule.",
        );
        const personal = yield* writeSkill(
          path.join(home, ".agents/skills"),
          "ordered",
          "Personal.",
        );
        const project = yield* writeSkill(path.join(cwd, ".agents/skills"), "ordered", "Project.");
        const fallback = yield* writeSkill(
          path.join(home, ".agents/skills"),
          "broken",
          "Fallback.",
        );
        const providers = [
          providerOf("claudeAgent", {
            workspace: {
              cwd,
              skills: [
                { name: "own", path: own.file, enabled: true },
                {
                  name: "off-here",
                  path: path.join(home, ".claude/skills/off-here"),
                  enabled: false,
                },
              ],
            },
          }),
          providerOf("cursor", {
            workspace: {
              cwd,
              skills: [
                { name: "shared", path: shared.file, enabled: true },
                { name: "off-here", path: offElsewhere.file, enabled: true },
                { name: "ordered", path: personal.file, enabled: true },
                { name: "broken", path: fallback.file, enabled: true },
              ],
            },
          }),
          providerOf("codex", {
            workspace: {
              cwd,
              skills: [
                { name: "Ordered", path: project.file, enabled: true },
                // Listed first by scope, but its file is gone, so the next copy delivers.
                { name: "broken", path: path.join(cwd, ".agents/skills/broken"), enabled: true },
              ],
            },
          }),
          providerOf("omp", {
            workspace: {
              cwd,
              skills: [{ name: "agent-only", path: "omp:skill:agent-only", enabled: true }],
            },
          }),
        ];
        let catalogReads = 0;
        const scanned: Array<string> = [];
        const warnings: Array<unknown> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        const stored: Pick<
          OrchestrationV2AppThread,
          "id" | "projectId" | "worktreePath" | "activePromptSkills"
        > = {
          id: threadId,
          projectId,
          worktreePath: cwd,
          activePromptSkills: ["agent-only", "shared"],
        };
        const layer = ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({ activePromptsEnabled: true }),
              Layer.mock(ProviderRegistry)({
                getProviders: Effect.sync(() => {
                  catalogReads++;
                  return providers;
                }),
                refreshWorkspaceSnapshot: ({ instanceId: id }) =>
                  Effect.sync(() => {
                    scanned.push(id);
                    return providers;
                  }),
              }),
              layerInstances(["claudeAgent", "cursor", "codex", "omp"]),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: () => Effect.succeed(stored as OrchestrationV2AppThread),
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const turn = (pins: ReadonlyArray<string>) =>
            service.forTurn({
              appThread: { id: threadId, activePromptSkills: pins },
              instanceId,
              cwd,
              conversationHasEarlierTurns: false,
            });

          // Pins the turn provider lists itself never read the other providers.
          assert.include(yield* turn(["own"]), "Own rule.");
          assert.equal(catalogReads, 0);
          assert.deepEqual(scanned, ["claudeAgent"]);

          const block = yield* turn([
            "own",
            "ordered",
            "shared",
            "broken",
            "agent-only",
            "off-here",
            "nowhere",
          ]);
          // The same block a provider listing them all would get, in pin order.
          assert.equal(
            block,
            renderActivePromptsBlock([
              { name: "own", path: own.file, body: "Own rule." },
              { name: "ordered", path: project.file, body: "Project." },
              { name: "shared", path: shared.file, body: "Shared rule." },
              { name: "broken", path: fallback.file, body: "Fallback." },
            ]),
          );
          assert.equal(catalogReads, 1);
          // Synthetic locators are never opened, and a copy the turn provider turned off stays off.
          assert.lengthOf(warnings, 1);
          assert.deepEqual((warnings[0] as ReadonlyArray<unknown>)[1], {
            threadId,
            instanceId,
            unavailable: [
              { skill: "agent-only", reason: "missing or disabled" },
              { skill: "off-here", reason: "missing or disabled" },
              { skill: "nowhere", reason: "missing or disabled" },
            ],
          });

          // OMP reads its own skills; one it lacks arrives as the text T3 read.
          assert.deepEqual(
            yield* service.forThread({ threadId, instanceId: ProviderInstanceId.make("omp") }),
            ["agent-only", { name: "shared", path: shared.file, body: "Shared rule." }],
          );
        }).pipe(
          Effect.provide(Layer.merge(layer, Logger.layer([logger], { mergeWithExisting: false }))),
        );
      }),
  );
});
