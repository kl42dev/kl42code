// @effect-diagnostics-next-line nodeBuiltinImport:off - Tests simulate native case-distinct paths.
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  activePromptCopyListing,
  type ActivePromptListSkillsResult,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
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
import { vi } from "vite-plus/test";
import { renderActivePromptsBlock } from "@t3tools/provider-core/server/activePrompts";

import * as LibraryCheckoutSelection from "../library/LibraryCheckoutSelection.ts";
import * as LibraryMaterializer from "../library/LibraryMaterializer.ts";
import * as PackageLibrary from "../library/PackageLibrary.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ActivePrompts from "./ActivePrompts.ts";
import { KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import {
  cursorManagedSkillRoots,
  cursorPersonalSkillRoots,
  discoverCursorSkills,
} from "@t3tools/provider-cursor/server/skills";
import { discoverAntigravitySkills } from "./Drivers/AntigravitySkills.ts";
import { claudeManagedSkillRoots, discoverClaudeSkills } from "./Drivers/ClaudeSkills.ts";
import { codexManagedSkillRoots } from "./Drivers/CodexHomeLayout.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import {
  layer as layerProviderRegistry,
  ProviderRegistry,
  type WorkspaceSkillInventory,
  upsertProviderWorkspaceSnapshot,
} from "./ProviderRegistry.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { makeManagedSettings } from "../policy/managedSettings.ts";

vi.mock("node:fs/promises", { spy: true });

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
  readonly blockRefresh?: Effect.Effect<void>;
  readonly pins: ReadonlyArray<string> | undefined;
  readonly cwd: string | null;
  readonly conversationHasEarlierTurns?: boolean;
  readonly captain?: boolean;
}) =>
  Effect.gen(function* () {
    const service = yield* ActivePrompts.ActivePrompts;
    return yield* service.forTurn({
      appThread: {
        id: threadId,
        ...(input.pins === undefined ? {} : { activePromptSkills: input.pins }),
        ...(input.captain === true ? { captain: { promotedAt: "2027-01-01T00:00:00.000Z" } } : {}),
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
                Effect.sync(() => input.onRefresh?.(cwd)).pipe(
                  Effect.andThen(input.blockRefresh ?? Effect.void),
                  Effect.as(input.refreshed ?? input.providers),
                ),
            }),
            layerUnusedStores,
          ),
        ),
      ),
    ),
  );

it.layer(NodeServices.layer)("ActivePrompts.forTurn", (it) => {
  it.effect(
    "delivers checkout pins and selected instructions from verified revisions without provider discovery",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const warnings: unknown[] = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        const fallback = yield* writeSkill(cwd + "/provider", "review", "Provider fallback.");
        const big = yield* writeSkill(cwd + "/provider", "big", "x".repeat(24000));
        const source = cwd + "/package";
        yield* fs.makeDirectory(source + "/skills/review", { recursive: true });
        yield* fs.makeDirectory(source + "/instructions");
        yield* fs.writeFileString(
          source + "/t3-package.json",
          JSON.stringify({
            schemaVersion: 1,
            packageId: "team",
            components: [
              { id: "review", kind: "skill", path: "skills/review" },
              { id: "rules", kind: "instructions", path: "instructions/rules.md" },
              { id: "unsafe", kind: "instructions", path: "instructions/unsafe.md" },
            ],
          }),
        );
        yield* fs.writeFileString(
          source + "/skills/review/SKILL.md",
          "---\nname: review\ndescription: Check work\n---\nReview changes.",
        );
        yield* fs.writeFileString(
          source + "/instructions/rules.md",
          "---\nname: rules\n---\nTeam guidance.",
        );
        yield* fs.writeFileString(
          source + "/instructions/unsafe.md",
          "---\nname: unsafe\nhooks: {}\n---\nNever deliver.",
        );
        const appThread = { id: threadId, projectId, worktreePath: cwd };
        const services = Layer.mergeAll(
          LibraryCheckoutSelection.layer,
          LibraryMaterializer.layer,
        ).pipe(
          Layer.provideMerge(PackageLibrary.layer),
          Layer.provideMerge(ServerConfig.layerTest(cwd, { prefix: "library-prompts-" })),
          Layer.provideMerge(NodeCrypto.layer),
        );
        yield* Effect.gen(function* () {
          const library = yield* PackageLibrary.PackageLibrary;
          const { revision } = yield* library.importDirectory({ sourcePath: source });
          const { stateDir } = yield* ServerConfig.ServerConfig;
          yield* Effect.addFinalizer(() =>
            fs
              .chmod(
                `${stateDir}/library/materialized/v1/team/${revision.revisionId.slice(7)}/review`,
                0o700,
              )
              .pipe(Effect.ignore),
          );
          yield* library.applyProjectSelection({
            projectId,
            expectedGeneration: 0,
            entries: [{ packageId: revision.packageId, revisionId: revision.revisionId }],
          });
          yield* fs.writeFileString(
            cwd + "/t3.json",
            JSON.stringify({ library: { activePrompts: ["review"] } }),
          );
          const service = yield* ActivePrompts.ActivePrompts;
          const turn = {
            appThread,
            instanceId,
            cwd,
            conversationHasEarlierTurns: false,
            driver: ProviderDriverKind.make("cursor"),
          };
          const block = yield* service.forTurn(turn);
          assert.include(block ?? "", "Review changes.");
          assert.include(block ?? "", "Team guidance.");
          const durable = yield* service.forTurn({
            ...turn,
            driver: ProviderDriverKind.make("piDurable"),
          });
          assert.include(durable ?? "", "Review changes.");
          assert.include(durable ?? "", "Team guidance.");
          assert.notInclude(block ?? "", "Never deliver.");
          for (const driver of ["omp", "pi"]) {
            const entries = yield* service.forThread({
              threadId,
              instanceId,
              driver: ProviderDriverKind.make(driver),
            });
            assert.deepEqual(
              entries?.map((entry) => (typeof entry === "string" ? entry : entry.body)),
              ["Review changes.", "Team guidance."],
            );
          }
          yield* fs.writeFileString(
            cwd + "/t3.json",
            JSON.stringify({ library: { activePrompts: [] } }),
          );
          assert.notInclude((yield* service.forTurn(turn)) ?? "", "Review changes.");
          const crowded = yield* service.forTurn({
            ...turn,
            appThread: { ...appThread, activePromptSkills: ["one", "two"] },
          });
          const omitted = JSON.stringify(warnings);
          const checkout = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
          const selection = [{ packageId: revision.packageId, revisionId: revision.revisionId }];
          yield* fs.writeFileString(cwd + "/t3.json", JSON.stringify({ library: { selection } }));
          yield* checkout.writeRepositoryLock({
            projectId,
            cwd,
            expectedGeneration: 0,
            expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest(selection),
          });
          yield* fs.writeFileString(
            cwd + "/t3.json",
            JSON.stringify({ library: { activePrompts: [] } }),
          );
          const ordinary = { ...turn, appThread: { ...appThread, activePromptSkills: ["one"] } };
          warnings.length = 0;
          const absent = yield* service.forTurn({ ...ordinary, cwd: cwd + "/removed" });
          assert.notInclude(JSON.stringify(warnings), "Library selection unavailable");
          const opened = yield* library.openRevision(revision);
          const digest = opened.revision.files
            .find((file) => file.path === "skills/review/SKILL.md")!
            .sha256.slice(7);
          yield* fs.remove(opened.blobsDir + "/" + digest.slice(0, 2) + "/" + digest);
          const pinned = {
            ...turn,
            appThread: { ...appThread, activePromptSkills: ["review"] },
            conversationHasEarlierTurns: true,
          };
          const full = yield* service.forTurn({
            ...turn,
            appThread: {
              ...appThread,
              activePromptSkills: Array.from({ length: 16 }, (_, i) => "pin" + i),
            },
          });

          const damaged = yield* service.forTurn(pinned);
          assert.notInclude(damaged ?? "", "Provider fallback.");
          assert.notInclude(damaged ?? "", "Earlier active prompts");
          yield* library.applyProjectSelection({
            projectId,
            expectedGeneration: 1,
            entries: [
              {
                packageId: revision.packageId,
                revisionId: revision.revisionId,
                componentIds: [opened.revision.components.find((c) => c.id === "review")!.id],
              },
            ],
          });
          yield* fs.writeFileString(
            cwd + "/t3.json",
            JSON.stringify({ library: { activePrompts: ["review"] } }),
          );
          warnings.length = 0;
          const only = yield* service.forTurn(pinned);
          assert.include(JSON.stringify(warnings), "Library component unavailable");
          const mixed = yield* service.forTurn({
            ...turn,
            appThread: { ...appThread, activePromptSkills: ["review", "missing"] },
          });
          const pulled = yield* service.forThread({
            threadId,
            instanceId,
            driver: ProviderDriverKind.make("omp"),
          });
          yield* fs.writeFileString(
            cwd + "/t3.json",
            JSON.stringify({
              library: {
                selection: [{ ...selection[0], componentIds: ["review"] }],
              },
            }),
          );
          warnings.length = 0;
          assert.isUndefined(yield* service.forTurn(pinned));
          assert.isUndefined(
            yield* service.forTurn({ ...turn, conversationHasEarlierTurns: true }),
          );
          assert.include(JSON.stringify(warnings), "Library selection unavailable");
          const stale = yield* service.forTurn({
            ...ordinary,
            appThread: { ...appThread, activePromptSkills: ["review", "one"] },
          });
          assert.deepEqual(
            {
              only,
              mixed,
              pulled,
              missingFolder: absent?.includes('skill="one"'),
              unrelated: stale?.includes('skill="one"'),
              fallback: stale?.includes("Provider fallback."),
            },
            {
              only: undefined,
              mixed: undefined,
              pulled: undefined,
              missingFolder: true,
              unrelated: true,
              fallback: false,
            },
          );
          yield* fs.writeFileString(
            cwd + "/t3.json",
            JSON.stringify({ library: { unknownKey: true } }),
          );
          assert.include((yield* service.forTurn(ordinary)) ?? "", 'skill="one"');
          assert.isUndefined(yield* service.forTurn(pinned));
          assert.include(full ?? "", "Team guidance.");
          assert.include(crowded ?? "", 'Left out for size: "rules"');
          assert.include(omitted, "rules");
          assert.include(omitted, "prompt budget");
        }).pipe(
          Effect.scoped,
          Effect.provide(
            ActivePrompts.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  services,
                  Logger.layer([logger], { mergeWithExisting: false }),
                  Layer.mock(ProviderRegistry)({
                    refreshWorkspaceSnapshot: ({ cwd }) =>
                      Effect.succeed([
                        makeProvider({
                          workspace: {
                            cwd,
                            skills: [{ name: "one", path: big.file, enabled: true }],
                          },
                        }),
                      ]),
                    getProviders: Effect.succeed([
                      makeProvider({
                        skills: [{ name: "one", path: big.file, enabled: true, scope: "user" }],
                        workspace: {
                          cwd,
                          skills: [
                            { name: "review", path: fallback.file, enabled: true },
                            { name: "one", path: big.file, enabled: true },
                            { name: "two", path: big.file, enabled: true },
                          ],
                        },
                      }),
                    ]),
                  }),
                  ServerSettings.layerTest({ activePromptsEnabled: true }),
                  Layer.mock(ProjectionStore.ProjectionStoreV2)({
                    getThread: () => Effect.succeed(appThread as OrchestrationV2AppThread),
                  }),
                  Layer.mock(ProjectStore.ProjectStoreV2)({}),
                ),
              ),
            ),
          ),
        );
      }),
  );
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

      // A captain only talks: its pins are for its workers, and it drops those it heard before.
      const captain = { enabled: true, providers, pins: ["review"], cwd: null, captain: true };
      assert.isUndefined(yield* forTurn(captain));
      const promoted = yield* forTurn({ ...captain, conversationHasEarlierTurns: true });
      assert.include(promoted!, "Earlier active prompts no longer apply.");
      assert.notInclude(promoted!, "<active_prompt ");

      // Unpinning everything still sends a block, so earlier prompts stop applying.
      const cleared = yield* forTurn({ enabled: true, providers, pins: [], cwd: null });
      assert.include(cleared!, "Earlier active prompts no longer apply.");
      assert.notInclude(cleared!, "<active_prompt ");
    }),
  );

  it.effect.each([
    { case: "no snapshot", snapshot: undefined },
    { case: "expired snapshot", snapshot: { checkedAt: "1969-12-31T23:50:00.000Z" } },
    {
      case: "pending snapshot",
      snapshot: { checkedAt: "2026-11-17T00:00:00.000Z", slashCommandsPending: true },
    },
    {
      case: "skills pending after session start",
      snapshot: { checkedAt: "1970-01-01T00:00:00.000Z", skillsPending: true as const },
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
      assert.include(block!, "Newly installed rule.");
      assert.notInclude(block!, "Project rule.");
      assert.deepEqual(refreshCwds, ["/repo"]);
    }),
  );

  it.effect("uses held files and other providers if a provisional turn scan takes too long", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-pending-" });
      const own = yield* writeSkill(root, "held", "Held personal file.");
      const foreign = yield* writeSkill(root, "foreign", "Other provider file.");
      const held = makeProvider({
        skills: [{ name: "held", path: own.file, enabled: true }],
        workspace: { cwd: "/repo", skills: [] },
      });
      const providers = [
        {
          ...held,
          workspaceSnapshots: [{ ...held.workspaceSnapshots![0]!, skillsPending: true as const }],
        },
        {
          ...makeProvider({
            workspace: {
              cwd: "/repo",
              skills: [{ name: "foreign", path: foreign.file, enabled: true }],
            },
          }),
          instanceId: ProviderInstanceId.make("cursor"),
          driver: ProviderDriverKind.make("cursor"),
        },
      ];
      const turn = yield* Effect.forkChild(
        forTurn({
          enabled: true,
          providers,
          blockRefresh: Effect.never,
          pins: ["held", "foreign"],
          cwd: "/repo",
        }),
        { startImmediately: true },
      );
      yield* TestClock.adjust("300 millis");
      const block = yield* Fiber.join(turn);
      assert.include(block!, "Held personal file.");
      assert.include(block!, "Other provider file.");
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
        // Only enabled, inheriting threads also check for checkout defaults.
        assert.equal(projectLookups, 3);

        // The turn's cwd: the worktree when there is one, else the project root.
        stored = { ...stored, worktreePath: "/repo/.wt/feature", activePromptSkills: ["review"] };
        assert.deepEqual(yield* pull, ["review"]);
        assert.deepEqual(refreshCwds, ["/repo", "/repo", "/repo/.wt/feature"]);
        assert.equal(projectLookups, 3);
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
                  getProviders: Effect.succeed([makeProvider({})]),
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
                      getProviders: Effect.succeed([makeProvider({})]),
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
      const unrelated = yield* writeSkill(home, "unrelated-plugin", "Plugin prompt.");
      const managedRoot = path.join(home, ".claude", "plugins", "cache");
      yield* fs.makeDirectory(managedRoot, { recursive: true });
      yield* fs.symlink(managedRoot, path.join(home, ".claude", "skills"));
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
              getProviders: discovered.pipe(
                Effect.map((all) => [
                  makeProvider({ skills: all }),
                  providerOf("grok", {
                    skills: [
                      { name: "unrelated", path: unrelated.file, enabled: true, managed: "plugin" },
                    ],
                  }),
                ]),
              ),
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
              personalSkillReaders: () => Effect.succeed(new Set()),
              invalidateWorkspaceCatalogs: () => Effect.void,
            }),
            layerInstances(["claudeAgent"], () =>
              Effect.succeed([{ directory: managedRoot, kind: "plugin" }]),
            ),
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

        const redirected = yield* service
          .createSkill({
            instanceId,
            cwd: null,
            scope: "user",
            name: "managed-copy",
            body: "Rule.",
          })
          .pipe(Effect.flip);
        assert.equal(redirected.code, "not_editable");
        assert.isFalse(yield* fs.exists(path.join(managedRoot, "managed-copy")));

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
              getProviders: Effect.succeed([makeProvider({ skills })]),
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
              getProviders: Effect.succeed([makeProvider({ skills })]),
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
const layerInstances = (
  discovering: ReadonlyArray<string>,
  managedSkillRoots?: ProviderInstance["managedSkillRoots"],
) =>
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    listInstances: Effect.succeed(
      discovering.map(
        (id) =>
          ({
            instanceId: ProviderInstanceId.make(id),
            snapshotForCwd: () => Effect.die("not scanned in tests"),
            managedSkillRoots,
          }) as unknown as ProviderInstance,
      ),
    ),
  });

interface RegistryFixture {
  providers: ReadonlyArray<ServerProvider>;
  readonly scans: Array<{
    readonly instanceId: string;
    readonly cwd: string;
    readonly input: object;
  }>;
  readonly machineRefreshes: Array<string>;
  instanceLists: number;
  readonly onScan?: (
    instanceId: string,
    input: { readonly cwd: string; readonly scanCwd?: string },
  ) => Effect.Effect<void> | undefined;
  readonly inventory?: (
    instanceId: string,
    cwd: string | null,
  ) => WorkspaceSkillInventory | undefined;
  readonly discovering: ReadonlyArray<string>;
  thread?: Pick<
    OrchestrationV2AppThread,
    "id" | "projectId" | "worktreePath" | "activePromptSkills"
  >;
}

const registryFixture = (
  input: Pick<RegistryFixture, "providers" | "discovering" | "onScan" | "inventory" | "thread">,
): RegistryFixture => ({ ...input, scans: [], machineRefreshes: [], instanceLists: 0 });

// A held list is current until a test says otherwise; none held and no scan is `missing`.
const heldInventory = (
  fixture: RegistryFixture,
  id: string,
  cwd: string | null,
): WorkspaceSkillInventory => {
  const custom = fixture.inventory?.(id, cwd);
  if (custom !== undefined) return custom;
  if (!fixture.discovering.includes(id)) return { outcome: "unsupported" };
  if (cwd === null) return { outcome: "current", snapshot: undefined };
  const snapshot = fixture.providers
    .find((provider) => provider.instanceId === id)
    ?.workspaceSnapshots?.find((candidate) => candidate.cwd === cwd);
  return { outcome: snapshot === undefined ? "missing" : "current", snapshot };
};

const layerFixture = <E = never>(
  fixture: RegistryFixture,
  extra: Layer.Layer<never, E, FileSystem.FileSystem | Path.Path> = Layer.empty,
) =>
  ActivePrompts.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ activePromptsEnabled: true }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.sync(() => fixture.providers),
          refreshInstance: () => Effect.sync(() => fixture.providers),
          refreshMachineSkills: (id, refresh) =>
            Effect.sync(() => {
              if (refresh) fixture.machineRefreshes.push(id);
            }),
          refreshWorkspaceSnapshot: ({ instanceId: id, cwd, ...rest }) =>
            Effect.suspend(() => {
              fixture.scans.push({ instanceId: id, cwd, input: rest });
              return (
                fixture.onScan?.(id, {
                  cwd,
                  ...(rest.scanCwd === undefined ? {} : { scanCwd: rest.scanCwd }),
                }) ?? Effect.void
              ).pipe(Effect.andThen(Effect.sync(() => fixture.providers)));
            }),
          workspaceSkillInventory: ({ instanceId: id, cwd }) =>
            Effect.sync(() => heldInventory(fixture, id, cwd)),
          invalidateWorkspaceCatalogs: () => Effect.void,
          personalSkillReaders: () => Effect.succeed(new Set()),
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.sync(() => {
            fixture.instanceLists++;
            return fixture.discovering.map(
              (id) =>
                ({
                  instanceId: ProviderInstanceId.make(id),
                  snapshotForCwd: () => Effect.die("not scanned in tests"),
                }) as unknown as ProviderInstance,
            );
          }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.sync(() => fixture.thread as OrchestrationV2AppThread),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({}),
        extra,
      ),
    ),
  );

const CURRENT = "1970-01-01T00:00:00.000Z";
// Older than the snapshot TTL at the test clock's start.
const STALE = "1969-12-31T23:50:00.000Z";

const withSnapshot = (
  provider: ServerProvider,
  cwd: string,
  skills: ReadonlyArray<ServerProviderSkill>,
  checkedAt = CURRENT,
): ServerProvider => ({
  ...provider,
  workspaceSnapshots: [{ cwd, checkedAt, slashCommands: [], skills: [...skills] }],
});

it.layer(NodeServices.layer)("ActivePrompts environment catalog", (it) => {
  it.effect.each([
    {
      driver: "antigravity",
      project: ".gemini/skills",
      personal: ".gemini/antigravity-cli/skills",
    },
    { driver: "codex", project: ".agents/skills", personal: ".codex/skills" },
    { driver: "cursor", project: ".cursor/skills", personal: ".cursor/skills" },
    { driver: "fx", project: ".fx/skills", personal: ".claude/skills" },
    { driver: "grok", project: ".grok/skills", personal: ".grok/skills" },
    { driver: "opencode", project: ".opencode/skills", personal: ".config/opencode/skills" },
    { driver: "omp", project: ".omp/skills", personal: ".omp/skills" },
  ])("separates the $driver machine catalog from the server's launch project", (roots) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-machine-catalog-" }),
      );
      const cwd = path.join(root, "launch-project");
      const home = path.join(root, "home");
      const frontmatter = (name: string) => `---\nname: ${name}\n---\n`;
      const personal = yield* writeSkill(
        path.join(home, roots.personal),
        "shared",
        frontmatter("shared"),
      );
      const project = yield* writeSkill(
        path.join(cwd, roots.project),
        "shared",
        frontmatter("shared"),
      );
      const projectOnly = yield* writeSkill(
        path.join(cwd, roots.project),
        "project-only",
        frontmatter("project-only"),
      );
      const nativeSkill = (name: string, file: string, scope: "user" | "project") => ({
        name,
        path: file,
        enabled: true,
        ...(roots.driver === "opencode" ? {} : { scope }),
      });
      const launchSkills = [
        nativeSkill("shared", project.file, "project"),
        nativeSkill("project-only", projectOnly.file, "project"),
      ];
      const base = providerOf(roots.driver, { skills: launchSkills });
      const read = (directory?: string) =>
        Effect.gen(function* () {
          const skills =
            roots.driver === "cursor"
              ? yield* discoverCursorSkills(directory, { HOME: home })
              : roots.driver === "antigravity"
                ? yield* discoverAntigravitySkills({
                    cwd: directory,
                    userHome: home,
                    profileDirectory: home,
                  }).pipe(Effect.orDie)
                : directory === cwd
                  ? launchSkills
                  : [nativeSkill("shared", personal.file, "user")];
          return { ...base, skills };
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
      const instance: ProviderInstance = {
        instanceId: base.instanceId,
        driverKind: base.driver,
        continuationIdentity: { driverKind: base.driver, continuationKey: base.instanceId },
        displayName: undefined,
        enabled: true,
        machineSkillDiscovery:
          roots.driver === "antigravity" || roots.driver === "cursor"
            ? () => read()
            : "neutral-directory",
        snapshotForCwd: read,
        snapshot: {
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: base.driver,
                packageName: null,
              }),
            ),
          getSnapshot: Effect.succeed(base),
          refresh: Effect.succeed(base),
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
        },
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {} as ProviderInstance["textGeneration"],
      };
      const registryLayer = layerProviderRegistry.pipe(
        Layer.provideMerge(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () => Effect.succeed(instance),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
            ServerConfig.layerTest(cwd, path.join(root, "t3-home")),
            ModelManifest.layerTest,
            ProviderLatestVersions.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const folder = yield* service.listSkills({ cwd });
        assert.equal(
          folder.skills.find(({ name }) => name === "shared")?.copies[0]?.path,
          project.file,
        );
        const machine = yield* service.listSkills({ cwd: null });
        assert.deepEqual(
          machine.skills.flatMap(({ name, copies }) =>
            copies.map(({ path, scope }) => [name, path, scope]),
          ),
          [["shared", personal.file, "personal"]],
        );
        assert.deepEqual(yield* service.listSkills({ cwd }), folder);
      }).pipe(
        Effect.provide(
          ActivePrompts.layer.pipe(
            Layer.provide(registryLayer),
            Layer.provide(Layer.mergeAll(ServerSettings.layerTest({}), layerUnusedStores)),
          ),
        ),
      );
    }),
  );

  it.effect("rechecks a cold Codex catalog that lists only local skills for three minutes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-settling-" });
      const folder = yield* fs.makeTempDirectoryScoped({ directory: home });
      const localFile = yield* writeSkill(home, "local", "Local skill.");
      const codexOnly = yield* writeSkill(home, "codex-only", "Read from Codex's file.");
      const heldFile = yield* writeSkill(home, "held", "Read from a held machine listing.");
      const pluginName = "fixture:review";
      const plugin = yield* writeSkill(home, "review", "Read from Codex's plugin.");
      const other = yield* writeSkill(home, "review-copy", "Read from the other provider.");
      const early = { name: "local", enabled: true, path: localFile.file };
      const base = providerOf("codex", {
        skills: [
          early,
          { name: "held", enabled: true, path: heldFile.file, scope: "user", managed: "plugin" },
        ],
      });
      const foreign = providerOf("claudeAgent", {
        skills: [{ name: pluginName, enabled: true, path: other.file }],
      });
      const requests: Array<string> = [];
      const nativeChanges = yield* PubSub.unbounded<void>();
      const warnings: Array<unknown> = [];
      const logger = Logger.make(({ message }) => {
        if (
          Array.isArray(message) &&
          message[0] === "Active prompt skills are not available; skipping them."
        ) {
          warnings.push(message[1]);
        }
      });
      const fixtureInstance = (provider: ServerProvider): ProviderInstance => ({
        instanceId: provider.instanceId,
        driverKind: provider.driver,
        continuationIdentity: {
          driverKind: provider.driver,
          continuationKey: provider.instanceId,
        },
        displayName: undefined,
        enabled: true,
        snapshot: {
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: provider.driver,
                packageName: null,
              }),
            ),
          getSnapshot: Effect.succeed(provider),
          refresh: Effect.succeed(provider),
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
        },
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {} as ProviderInstance["textGeneration"],
      });
      const instances: ReadonlyArray<ProviderInstance> = [
        {
          ...fixtureInstance(base),
          machineSkillDiscovery: "neutral-directory",
          workspaceSkillChanges: Stream.fromPubSub(nativeChanges),
          snapshotForCwd: (cwd) =>
            Effect.gen(function* () {
              requests.push(cwd);
              const now = yield* Clock.currentTimeMillis;
              return {
                ...base,
                workspaceSkillDiscoveryStartedAt: 0,
                skills:
                  now < 180_000
                    ? [early]
                    : [
                        early,
                        { name: pluginName, path: plugin.file, enabled: true, managed: "plugin" },
                        {
                          name: "codex-only",
                          path: codexOnly.file,
                          enabled: true,
                          managed: "plugin",
                        },
                      ],
              };
            }),
        },
        fixtureInstance(foreign),
      ];
      const registryLayer = layerProviderRegistry.pipe(
        Layer.provideMerge(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: (id) =>
              Effect.succeed(instances.find(({ instanceId }) => instanceId === id)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
            ServerConfig.layerTest(folder, path.join(home, "t3-home")),
            ModelManifest.layerTest,
            ProviderLatestVersions.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const registry = yield* ProviderRegistry;
        const list = (refresh = false) => service.listSkills({ cwd: folder, refresh });
        const codexStatus = (catalog: ActivePromptListSkillsResult) =>
          catalog.instances.find(({ instanceId }) => instanceId === base.instanceId)?.status;
        const turn = service.forTurn({
          appThread: { id: threadId, activePromptSkills: [pluginName, "codex-only", "held"] },
          instanceId: base.instanceId,
          cwd: folder,
          conversationHasEarlierTurns: false,
        });
        const first = yield* list();
        assert.equal(requests.length, 1);
        assert.equal(codexStatus(first), "pending");
        assert.equal(
          first.instances.find(({ instanceId }) => instanceId === base.instanceId)?.retryAfterMs,
          2_000,
        );

        // No catalog consumer during this interval, and the turn starts at t=30s.
        yield* TestClock.adjust("30 seconds");
        assert.equal(requests.length, 1);
        const earlyBlock = yield* turn;
        assert.include(earlyBlock!, "Read from the other provider.");
        assert.include(earlyBlock!, "Read from a held machine listing.");
        assert.notInclude(earlyBlock!, "Read from Codex's plugin.");
        assert.equal(requests.length, 1);
        assert.deepInclude(warnings[0] as object, {
          unavailable: [{ skill: "codex-only", reason: "provider still discovering skills" }],
        });

        const manual = yield* list(true);
        assert.equal(codexStatus(manual), "pending");
        assert.equal(requests.length, 2);
        assert.deepEqual(yield* list(), manual);
        assert.equal(requests.length, 2);

        yield* TestClock.adjust("2 minutes");
        const stillSmall = yield* list();
        assert.equal(codexStatus(stillSmall), "pending");
        assert.isFalse(stillSmall.skills.some(({ name }) => name === "codex-only"));
        assert.equal(requests.length, 3);
        yield* TestClock.adjust("35 seconds");
        const grown = yield* list();
        assert.equal(codexStatus(grown), "pending");
        assert.isTrue(grown.skills.some(({ name }) => name === "codex-only"));

        yield* TestClock.adjust("15 seconds");
        const ready = yield* list();
        assert.equal(codexStatus(ready), "ready");
        assert.deepEqual(yield* list(), ready);
        assert.equal(requests.length, 5);
        assert.include((yield* turn)!, "Read from Codex's plugin.");
        assert.include((yield* turn)!, "Read from Codex's file.");
        assert.equal(requests.length, 5);

        const stamp = (providers: ReadonlyArray<ServerProvider>) =>
          providers.find(({ instanceId }) => instanceId === base.instanceId)?.workspaceRescannedAt;
        const before = stamp(yield* registry.getProviders);
        const invalidation = yield* Effect.forkChild(
          registry.streamChanges.pipe(
            Stream.filter((providers) => stamp(providers) !== before),
            Stream.runHead,
          ),
          { startImmediately: true },
        );
        yield* PubSub.publish(nativeChanges, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(invalidation)));
        assert.equal(requests.length, 5);
        assert.equal(codexStatus(yield* list()), "ready");
        assert.equal(requests.length, 6);
      }).pipe(
        Effect.provide(
          Layer.merge(
            ActivePrompts.layer.pipe(
              Layer.provideMerge(registryLayer),
              Layer.provide(
                Layer.mergeAll(
                  ServerSettings.layerTest({ activePromptsEnabled: true }),
                  layerUnusedStores,
                ),
              ),
            ),
            Logger.layer([logger], { mergeWithExisting: false }),
          ),
        ),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
    }),
  );

  it.effect.each([
    {
      driver: "codex",
      listing: "codex",
      directory: ".codex/plugins/cache",
      managed: "plugin",
      linked: false,
      caseVariant: false,
    },
    {
      driver: "codex",
      listing: "cursor",
      directory: ".codex/skills/.system",
      managed: "builtIn",
      linked: false,
      caseVariant: false,
    },
    {
      driver: "codex",
      listing: "cursor",
      directory: ".codex/skills/.system",
      managed: "builtIn",
      linked: true,
      caseVariant: true,
    },
    {
      driver: "grok",
      listing: "grok",
      directory: ".grok/installed-plugins",
      managed: "plugin",
      linked: false,
      caseVariant: true,
    },
    {
      driver: "claudeAgent",
      listing: "fx",
      directory: ".claude/plugins/synced",
      managed: "plugin",
      linked: true,
      caseVariant: false,
    },
    {
      driver: "claudeAgent",
      listing: "fx",
      directory: ".claude/plugins/marketplaces",
      managed: "plugin",
      linked: true,
      caseVariant: false,
    },
    {
      driver: "claudeAgent",
      listing: "claudeAgent",
      directory: ".claude/plugins/marketplaces",
      managed: "plugin",
      linked: false,
      caseVariant: true,
    },
    {
      driver: "claudeAgent",
      listing: "claudeAgent",
      directory: ".claude/skills/synced",
      managed: "builtIn",
      linked: false,
      caseVariant: false,
    },
    {
      driver: "claudeAgent",
      listing: "fx",
      directory: ".claude/skills/.trash",
      managed: "builtIn",
      linked: true,
      caseVariant: false,
    },
    {
      driver: "cursor",
      listing: "cursor",
      directory: ".cursor/skills-cursor",
      managed: "builtIn",
      linked: false,
      caseVariant: false,
    },
    {
      driver: "codex",
      listing: "cursor",
      directory: ".codex/skills/.system-user",
      managed: undefined,
      linked: false,
      caseVariant: false,
    },
  ] as const)(
    "enforces skill permissions under $directory (case variant: $caseVariant)",
    ({ driver, listing, directory, managed, linked, caseVariant }, context) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-managed-skill-" }),
        );
        const home = path.join(root, "home");
        const workspace = path.join(root, "repo");
        yield* fs.makeDirectory(home);
        if (caseVariant && !(yield* fs.exists(path.join(root, "HOME")))) {
          return context.skip("The temporary directory is on a case-sensitive file system.");
        }
        yield* fs.makeDirectory(workspace);
        const managedRoot = path.join(home, directory);
        if (managed === undefined) {
          yield* fs.makeDirectory(path.join(home, ".codex/skills/.system"), { recursive: true });
        }
        const skill = yield* writeSkill(
          path.join(managedRoot, "bundle/skills"),
          "rule",
          "Managed.",
        );
        const alias = path.join(workspace, "rule");
        const listedRoot = caseVariant ? path.join(home, directory.toUpperCase()) : managedRoot;
        const listedDirectory = path.join(listedRoot, "bundle/skills/rule");
        if (linked) yield* fs.symlink(listedDirectory, alias);
        const locator = linked ? alias : path.join(listedDirectory, "SKILL.md");
        if (driver === "claudeAgent" && caseVariant) {
          yield* fs.symlink(
            path.join(home, ".claude", "plugins", "MARKETPLACES"),
            path.join(home, ".claude", "skills"),
          );
        }
        const environment = { HOME: home, ProgramFiles: path.join(root, "program-files") };
        const skills =
          listing === "cursor" && driver === "codex" && !linked && managed !== undefined
            ? yield* discoverCursorSkills(workspace, environment)
            : [{ name: "rule", path: locator, enabled: true }];
        const provider = withSnapshot(providerOf(listing, {}), workspace, skills);
        const ownerRoots = (cwd: string | null) =>
          driver === "codex"
            ? Effect.succeed(
                codexManagedSkillRoots(path, {
                  mode: "direct",
                  sharedHomePath: path.join(home, ".codex"),
                  effectiveHomePath: undefined,
                  continuationKey: "fixture",
                }),
              )
            : driver === "grok"
              ? Effect.succeed([{ directory: managedRoot, kind: "plugin" as const }])
              : (driver === "claudeAgent"
                  ? claudeManagedSkillRoots(
                      { homePath: path.join(home, ".claude") },
                      cwd,
                      environment,
                    )
                  : cursorManagedSkillRoots(environment)
                ).pipe(
                  Effect.provideService(Path.Path, path),
                  Effect.provideService(HostProcess.Platform, "win32"),
                );
        const instances = [...new Set([driver, listing])].map((id) => ({
          instanceId: ProviderInstanceId.make(id),
          snapshotForCwd: () => Effect.succeed(provider),
          ...(id === driver
            ? {
                managedSkillRoots: ownerRoots,
              }
            : {}),
        })) as unknown as ReadonlyArray<ProviderInstance>;
        const layer = ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({ activePromptsEnabled: true }),
              Layer.succeed(HostProcess.HomeDirectory, home),
              Layer.succeed(HostProcess.Environment, { HOME: home }),
              Layer.mock(KnownWorkspaces)({
                contains: (real) => Effect.succeed(real === workspace),
              }),
              Layer.mock(ProviderRegistry)({
                getProviders: Effect.succeed([provider]),
                refreshInstance: () => Effect.succeed([provider]),
                refreshWorkspaceSnapshot: () => Effect.succeed([provider]),
                invalidateWorkspaceCatalogs: () => Effect.void,
                personalSkillReaders: () => Effect.succeed(new Set()),
                workspaceSkillInventory: () =>
                  Effect.succeed({
                    outcome: "current",
                    snapshot: provider.workspaceSnapshots?.[0],
                  }),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed(instances),
              }),
              layerUnusedStores,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const at = { instanceId: provider.instanceId, cwd: workspace, skillName: "rule" };
          const catalog = yield* service.listSkills({ cwd: workspace });
          const preview = yield* service.readSkill(at);
          const save = yield* service
            .writeSkill({
              ...at,
              expectedRevision: preview.revision!,
              content: "Changed.",
            })
            .pipe(Effect.result);
          const edited = yield* fs.readFileString(skill.file);
          const remove = yield* service.deleteSkill(at).pipe(Effect.result);
          const create =
            driver === "claudeAgent" && caseVariant
              ? yield* service
                  .createSkill({
                    instanceId: provider.instanceId,
                    cwd: null,
                    scope: "user",
                    name: "managed-copy",
                    description: "A fixture skill.",
                    body: "New skill.",
                  })
                  .pipe(Effect.result)
              : undefined;
          const mutation = (result: typeof save | typeof remove) =>
            result._tag === "Failure" ? [result.failure.code, result.failure.detail] : "changed";
          const refusal = [
            "not_editable",
            "Skill 'rule' is managed by its provider, so it cannot be changed here.",
          ];
          assert.deepEqual(
            {
              management: catalog.skills[0]?.copies[0]?.managed,
              preview: [
                preview.body,
                preview.filePath,
                preview.managed,
                preview.editable,
                preview.deletable,
              ],
              save: mutation(save),
              edited,
              remove: mutation(remove),
              exists: yield* fs.exists(skill.file),
              ...(create === undefined
                ? {}
                : {
                    create: create._tag === "Failure" ? create.failure.code : "created",
                    createdDirectory: yield* fs.exists(path.join(managedRoot, "managed-copy")),
                  }),
            },
            {
              management: linked || caseVariant ? undefined : managed,
              preview: [
                "Managed.",
                linked ? path.join(alias, "SKILL.md") : locator,
                managed,
                managed === undefined,
                managed === undefined,
              ],
              save: managed === undefined ? "changed" : refusal,
              edited: managed === undefined ? "Changed." : "Managed.",
              remove: managed === undefined ? "changed" : refusal,
              exists: managed !== undefined,
              ...(create === undefined ? {} : { create: "not_editable", createdDirectory: false }),
            },
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("keeps case-distinct native skill roots editable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-case-distinct-skill-" }),
      );
      const managedRoot = path.join(root, ".system");
      const skill = yield* writeSkill(path.join(root, ".SYSTEM"), "rule", "Personal.");
      const { realpath } = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      using _native = vi
        .spyOn(NodeFSP, "realpath")
        .mockImplementation((async (target: string) =>
          target === managedRoot ? managedRoot : realpath(target)) as typeof NodeFSP.realpath);
      const provider = withSnapshot(providerOf("cursor", {}), root, [
        { name: "rule", path: skill.file, enabled: true },
      ]);
      const fixture = registryFixture({
        discovering: ["cursor"],
        providers: [provider],
      });
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const catalog = yield* service.listSkills({ cwd: root });
        const read = yield* service.readSkill({
          instanceId: provider.instanceId,
          cwd: root,
          skillName: "rule",
        });
        assert.deepEqual(
          [catalog.skills[0]?.copies[0]?.managed, read.managed, read.editable],
          [undefined, undefined, true],
        );
      }).pipe(
        Effect.provide(
          layerFixture(
            fixture,
            Layer.mergeAll(
              Layer.succeed(HostProcess.HomeDirectory, root),
              Layer.succeed(HostProcess.Environment, { HOME: root }),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.mock(KnownWorkspaces)({
                contains: (real) => Effect.succeed(real === root),
              }),
              layerInstances(["cursor"], () =>
                Effect.succeed([{ directory: managedRoot, kind: "builtIn" }]),
              ),
            ),
          ),
        ),
      );
    }),
  );

  it.effect.each(["file", "link"] as const)(
    "keeps a Grok bundled skill listed by its $0 read-only through Cursor across refreshes",
    (locator) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-bundled-skill-" }),
        );
        const home = path.join(root, "home");
        const cwd = path.join(root, "repo");
        const bundled = yield* writeSkill(
          path.join(home, ".local/share/grok/bundled/skills"),
          "internal-helper",
          "Grok bundled instructions.",
        );
        const cursorFolder = path.join(cwd, ".cursor/skills");
        const cursorLink = path.join(cursorFolder, "internal-helper");
        const grokLink = path.join(home, "grok-bundled-link");
        yield* fs.makeDirectory(cursorFolder, { recursive: true });
        yield* fs.symlink(bundled.directory, cursorLink);
        if (locator === "link") yield* fs.symlink(bundled.directory, grokLink);
        const cursor = ProviderInstanceId.make("cursor");
        const cursorProvider = withSnapshot(providerOf("cursor", {}), cwd, [
          { name: "internal-helper", path: cursorLink, scope: "project", enabled: true },
        ]);
        const grok = providerOf("grok", {});
        const grokSkill = {
          name: "internal-helper",
          path: locator === "file" ? bundled.file : grokLink,
          scope: "bundled",
          enabled: false,
        };
        const fixture = registryFixture({
          discovering: ["cursor", "grok"],
          providers: [cursorProvider, withSnapshot(grok, cwd, [grokSkill])],
        });
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const at = { instanceId: cursor, cwd, skillName: "internal-helper" };
          const coldPreview = yield* service.readSkill(at);
          const catalog = yield* service.listSkills({ cwd });
          const copies = catalog.skills[0]?.copies ?? [];
          assert.lengthOf(copies, 1);
          const copy = copies[0]!;
          assert.equal(copy.managed, "builtIn");
          const listing = activePromptCopyListing(copy, ProviderInstanceId.make("grok"));
          assert.equal(listing?.instanceId, cursor);

          // A refreshed snapshot holds a new skill object for the same locator.
          fixture.providers = [cursorProvider, withSnapshot(grok, cwd, [{ ...grokSkill }])];
          const preview = yield* service.readSkill(at);
          fixture.providers = [
            cursorProvider,
            withSnapshot(grok, cwd, [
              {
                ...grokSkill,
                name: "grok-internal-helper",
                path: locator === "file" ? bundled.file : `${grokLink}${path.sep}`,
              },
            ]),
          ];
          const renamedPreview = yield* service.readSkill(at);
          const save = yield* service
            .writeSkill({ ...at, expectedRevision: preview.revision!, content: "Edited." })
            .pipe(Effect.result);
          const remove = yield* service.deleteSkill(at).pipe(Effect.result);
          const refusal = (result: typeof save | typeof remove) =>
            result._tag === "Failure" ? [result.failure.code, result.failure.detail] : "changed";
          const managed = [
            "not_editable",
            "Skill 'internal-helper' is managed by its provider, so it cannot be changed here.",
          ];
          assert.deepEqual(
            {
              coldPreview: [coldPreview.managed, coldPreview.editable],
              preview: [preview.managed, preview.editable, preview.deletable],
              renamedPreview: [renamedPreview.managed, renamedPreview.editable],
              save: refusal(save),
              remove: refusal(remove),
              contents: yield* fs.readFileString(bundled.file),
            },
            {
              coldPreview: ["builtIn", false],
              preview: ["builtIn", false, false],
              renamedPreview: ["builtIn", false],
              save: managed,
              remove: managed,
              contents: "Grok bundled instructions.",
            },
          );
        }).pipe(
          Effect.provide(
            layerFixture(
              fixture,
              Layer.mergeAll(
                Layer.succeed(HostProcess.HomeDirectory, home),
                Layer.succeed(HostProcess.Environment, { HOME: home }),
                Layer.mock(KnownWorkspaces)({
                  contains: (real) => Effect.succeed(real === cwd),
                }),
              ),
            ),
          ),
        );
      }),
  );

  it.effect.each([
    "crowded catalog",
    "disabled owner",
    "missing managed file",
    "257 managed locators",
    "257 declared roots",
  ] as const)("keeps an ordinary skill editable and deletable with a %s", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-user-skill-" }),
      );
      const cwd = path.join(home, "project");
      const user = yield* writeSkill(cwd, "personal-rule", "Original.");
      const atBudgetBoundary =
        scenario === "257 managed locators" || scenario === "257 declared roots";
      const late = atBudgetBoundary
        ? yield* writeSkill(path.join(home, "provider-owned"), "late-rule", "Managed.")
        : undefined;
      const ownerPath =
        scenario === "missing managed file"
          ? path.join(home, "absent", "SKILL.md")
          : (yield* writeSkill(home, "managed", "Provider-owned.")).file;
      const managed = {
        name: scenario === "crowded catalog" ? "managed-rule" : "personal-rule",
        path: ownerPath,
        scope: "bundled",
        enabled: true,
      };
      const others =
        scenario === "crowded catalog"
          ? yield* Effect.forEach(
              Array.from({ length: 5_000 }, (_, index) => `filler-${index}`),
              (name) => {
                const file = path.join(cwd, `${name}.md`);
                return fs
                  .writeFileString(file, name)
                  .pipe(Effect.as({ name, path: file, enabled: true }));
              },
              { concurrency: 16 },
            )
          : [];
      const cursor = withSnapshot(providerOf("cursor", {}), cwd, [
        { name: "personal-rule", path: user.file, enabled: true },
        ...(late === undefined ? [] : [{ name: "late-rule", path: late.file, enabled: true }]),
        ...others,
      ]);
      const grok = providerOf("grok", {
        enabled: scenario === "missing managed file",
        skills:
          scenario === "257 managed locators"
            ? Array.from({ length: 257 }, (_, index) => ({
                ...managed,
                path:
                  index === 256
                    ? late!.file
                    : path.join(home, "bundled", String(index), "SKILL.md"),
              }))
            : [managed],
      });
      const roots =
        scenario === "257 declared roots"
          ? layerInstances(["cursor"], () =>
              Effect.succeed(
                Array.from({ length: 257 }, (_, index) => ({
                  directory:
                    index === 256 ? late!.directory : path.join(home, "declared", String(index)),
                  kind: "builtIn" as const,
                })),
              ),
            )
          : Layer.empty;
      const fixture = registryFixture({
        discovering: ["cursor"],
        providers: [cursor, grok],
      });
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const catalog = yield* service.listSkills({ cwd });
        assert.lengthOf(catalog.skills, others.length + (atBudgetBoundary ? 2 : 1));
        const at = { instanceId: cursor.instanceId, cwd, skillName: "personal-rule" };
        const read = yield* service.readSkill(at);
        const written = yield* service
          .writeSkill({
            ...at,
            expectedFileId: read.fileId!,
            expectedRevision: read.revision!,
            content: "Saved.",
          })
          .pipe(Effect.result);
        const saved = yield* fs.readFileString(user.file);
        const removed = yield* service
          .deleteSkill({
            ...at,
            expectedFileId: read.fileId!,
            expectedRevision:
              written._tag === "Success" ? written.success.revision : read.revision!,
          })
          .pipe(Effect.result);
        const created = atBudgetBoundary
          ? yield* service
              .createSkill({
                instanceId: cursor.instanceId,
                cwd,
                scope: "project",
                name: "new-rule",
                body: "New.",
              })
              .pipe(Effect.result)
          : null;
        const protectedSkill = atBudgetBoundary
          ? yield* service.readSkill({ ...at, skillName: "late-rule" })
          : null;
        assert.deepEqual(
          {
            read: [read.managed, read.editable, read.deletable],
            saved,
            remove: removed._tag === "Success" ? removed.success.deleted : removed.failure.code,
            create:
              created === null
                ? null
                : created._tag === "Success"
                  ? created.success.filePath
                  : created.failure.code,
            late:
              protectedSkill === null ? null : [protectedSkill.managed, protectedSkill.editable],
          },
          {
            read: [undefined, true, true],
            saved: "Saved.",
            remove: true,
            create: atBudgetBoundary
              ? path.join(cwd, ".agents", "skills", "new-rule", "SKILL.md")
              : null,
            late: atBudgetBoundary ? ["builtIn", false] : null,
          },
        );
      }).pipe(
        Effect.provide(
          layerFixture(
            fixture,
            Layer.mergeAll(
              Layer.succeed(HostProcess.HomeDirectory, home),
              Layer.succeed(HostProcess.Environment, { HOME: home }),
              Layer.mock(KnownWorkspaces)({
                contains: (real) => Effect.succeed(real === cwd),
              }),
              roots,
            ),
          ),
        ),
      );
    }),
  );

  it.effect.each([
    { held: "status", enabled: true, nested: false },
    { held: "other workspace", enabled: false, nested: false },
    { held: "machine", enabled: false, nested: true },
  ] as const)(
    "refuses edits through a differently named alias using the $held inventory",
    ({ held, enabled, nested }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-managed-alias-" }),
        );
        const cwd = path.join(home, "repo");
        const bundled = yield* writeSkill(home, "managed", "Provider-owned.");
        const target = nested
          ? yield* writeSkill(bundled.directory, "nested", "Provider-owned.")
          : bundled;
        const installLink = path.join(home, "provider-install");
        yield* fs.symlink(bundled.directory, installLink);
        yield* fs.makeDirectory(cwd);
        const alias = path.join(cwd, "my-alias");
        yield* fs.symlink(target.directory, alias);
        const cursor = withSnapshot(providerOf("cursor", {}), cwd, [
          { name: "my-alias", path: alias, enabled: true },
        ]);
        const managed = {
          name: "provider-rule",
          path: `${installLink}${path.sep}`,
          enabled: false,
          managed: "builtIn",
        } satisfies ServerProviderSkill;
        const grokId = ProviderInstanceId.make("grok");
        const owner = () => {
          const provider = providerOf("grok", {
            enabled,
            skills: held === "status" ? [{ ...managed }] : [],
          });
          return held === "other workspace"
            ? withSnapshot(provider, home, [{ ...managed }])
            : provider;
        };
        const fixture = registryFixture({
          discovering: ["cursor"],
          providers: [cursor, owner()],
          inventory: (id, directory) =>
            held === "machine" && id === grokId && directory === null
              ? { outcome: "current", snapshot: undefined, machineSkills: [{ ...managed }] }
              : undefined,
        });
        const at = { instanceId: cursor.instanceId, cwd, skillName: "my-alias" };
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const check = Effect.gen(function* () {
            const read = yield* service.readSkill(at);
            const write = yield* service
              .writeSkill({ ...at, expectedRevision: read.revision!, content: "Changed." })
              .pipe(Effect.result);
            const remove = yield* service.deleteSkill(at).pipe(Effect.result);
            const refusal = (result: typeof write | typeof remove) =>
              result._tag === "Failure" ? [result.failure.code, result.failure.detail] : "changed";
            const managedRefusal = [
              "not_editable",
              "Skill 'my-alias' is managed by its provider, so it cannot be changed here.",
            ];
            assert.deepEqual(
              [
                [read.managed, read.editable, read.deletable],
                refusal(write),
                refusal(remove),
                yield* fs.readFileString(target.file),
              ],
              [["builtIn", false, false], managedRefusal, managedRefusal, "Provider-owned."],
            );
          });
          yield* check;
          for (const _refresh of [1, 2, 3]) {
            fixture.providers = [cursor, owner()];
            yield* service.listSkills({ cwd, refresh: true });
            yield* check;
          }
          yield* fs.remove(installLink);
          assert.isTrue((yield* service.readSkill(at)).editable);
          yield* fs.symlink(bundled.directory, installLink);
          assert.isFalse((yield* service.readSkill(at)).editable);
        }).pipe(
          Effect.provide(
            layerFixture(
              fixture,
              Layer.mergeAll(
                Layer.succeed(HostProcess.HomeDirectory, home),
                Layer.succeed(HostProcess.Environment, { HOME: home }),
                Layer.mock(KnownWorkspaces)({
                  contains: (real) => Effect.succeed(real === cwd),
                }),
                Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                  listInstances: Effect.succeed([
                    { instanceId: cursor.instanceId, snapshotForCwd: () => Effect.die("stubbed") },
                    ...(held === "machine"
                      ? [
                          {
                            instanceId: grokId,
                            machineSkillDiscovery: "neutral-directory",
                          },
                        ]
                      : []),
                  ] as unknown as ReadonlyArray<ProviderInstance>),
                }),
              ),
            ),
          ),
        );
      }),
  );

  it.effect("keeps a pending catalog's held project skills in their observed folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-held-project-skills-" }),
      );
      const launchCwd = path.join(root, "launch");
      const otherCwd = path.join(root, "other");
      const home = path.join(root, "home");
      const launch = yield* writeSkill(launchCwd, "launch-project", "Launch project.");
      yield* fs.makeDirectory(otherCwd);
      const shared = yield* Effect.forEach(
        [
          { name: "personal", scope: "user" },
          { name: "plugin", scope: "plugin" },
          { name: "system", scope: "system" },
        ],
        ({ name, scope }) =>
          writeSkill(home, name, name).pipe(
            Effect.map(({ file }) => ({ name, path: file, scope, enabled: true })),
          ),
      );
      const skills = [
        { name: "launch-project", path: launch.file, scope: "repo", enabled: true },
        ...shared,
      ];
      const provider = withSnapshot(providerOf("codex", { skills }), launchCwd, skills);
      const fixture = registryFixture({
        discovering: ["codex"],
        providers: [provider],
        inventory: (_id, cwd) =>
          cwd === launchCwd
            ? { outcome: "scanning", snapshot: provider.workspaceSnapshots?.[0] }
            : { outcome: "missing", snapshot: undefined },
      });
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const at = { instanceId: provider.instanceId, skillName: "launch-project" };
        const launchCatalog = yield* service.listSkills({ cwd: launchCwd });
        const otherCatalog = yield* service.listSkills({ cwd: otherCwd });
        assert.equal(launchCatalog.instances[0]?.status, "pending");
        assert.equal(otherCatalog.instances[0]?.status, "pending");
        assert.deepEqual(
          launchCatalog.skills.map(({ name }) => name),
          ["launch-project", "personal", "plugin", "system"],
        );
        assert.deepEqual(
          otherCatalog.skills.map(({ name }) => name),
          ["personal", "plugin", "system"],
        );
        assert.isTrue((yield* service.readSkill({ ...at, cwd: launchCwd })).found);
        assert.isFalse((yield* service.readSkill({ ...at, cwd: otherCwd })).found);
      }).pipe(
        Effect.provide(
          layerFixture(
            fixture,
            Layer.mergeAll(
              Layer.succeed(HostProcess.HomeDirectory, home),
              Layer.succeed(HostProcess.Environment, { HOME: home }),
              Layer.mock(KnownWorkspaces)({
                contains: (real) => Effect.succeed(real === launchCwd || real === otherCwd),
              }),
            ),
          ),
        ),
      );
    }),
  );

  it.effect.each(["workspace", "home"] as const)(
    "keeps personal skills in other catalogs when the server starts in %s",
    (launch) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-unscoped-launch-skills-" }),
        );
        const home = path.join(root, "home");
        const launchCwd = launch === "home" ? home : path.join(root, "launch");
        const otherCwd = path.join(home, "projects", "other");
        const externalCwd = path.join(root, "external");
        yield* fs.makeDirectory(otherCwd, { recursive: true });
        yield* fs.makeDirectory(externalCwd);
        const launchSkill = yield* writeSkill(
          path.join(launchCwd, ".opencode", "skills"),
          "launch-oc",
          "Launch project.",
        );
        const personal = yield* Effect.forEach(
          [
            ["agents-oc", ".agents/skills"],
            ["claude-oc", ".claude/skills"],
            ["personal-oc", ".config/opencode/skills"],
          ] as const,
          ([name, directory]) =>
            writeSkill(path.join(home, directory), name, "Personal.").pipe(
              Effect.map(({ file }) => ({ name, path: file, enabled: true })),
            ),
        );
        let outcome: "scanning" | "failed" = "scanning";
        const fixture = registryFixture({
          discovering: ["opencode"],
          providers: [
            providerOf("opencode", {
              skills: [{ name: "launch-oc", path: launchSkill.file, enabled: true }, ...personal],
            }),
          ],
          inventory: () => ({ outcome, snapshot: undefined }),
        });
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const rows = (catalog: ActivePromptListSkillsResult) =>
            catalog.skills.map(({ name, copies }) => [name, copies[0]?.scope]);
          const launchCatalog = yield* service.listSkills({ cwd: launchCwd });
          assert.equal(launchCatalog.instances[0]?.status, "pending");
          assert.deepInclude(rows(launchCatalog), ["launch-oc", "project"]);
          const expectedPersonal = [
            ["agents-oc", "personal"],
            ["claude-oc", "personal"],
            ["personal-oc", "personal"],
          ];
          const pending = yield* service.listSkills({ cwd: otherCwd });
          assert.equal(pending.instances[0]?.status, "pending");
          assert.deepEqual(rows(pending), expectedPersonal);
          assert.deepEqual(rows(yield* service.listSkills({ cwd: externalCwd })), expectedPersonal);
          outcome = "failed";
          const failed = yield* service.listSkills({ cwd: otherCwd });
          assert.equal(failed.instances[0]?.status, "failed");
          assert.deepEqual(rows(failed), expectedPersonal);
        }).pipe(
          Effect.provide(
            layerFixture(
              fixture,
              Layer.mergeAll(
                ServerConfig.layerTest(launchCwd, path.join(root, "t3-home")),
                Layer.succeed(HostProcess.HomeDirectory, home),
                Layer.succeed(HostProcess.Environment, { HOME: home }),
              ),
            ),
          ),
        );
      }),
  );

  it.effect("merges every enabled instance by name and reports each list's inventory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-merge-" }),
      );
      const cwd = path.join(root, "repo");
      const home = path.join(root, "home");
      const review = yield* writeSkill(path.join(cwd, ".claude/skills"), "review", "Review.");
      const style = yield* writeSkill(path.join(home, ".agents/skills"), "style", "Style.");
      const unrelated = yield* writeSkill(home, "unrelated-plugin", "Plugin.");
      let unrelatedStats = 0;
      const trackedFiles = FileSystem.FileSystem.of({
        ...fs,
        stat: (file) => {
          if (file === unrelated.file) unrelatedStats++;
          return fs.stat(file);
        },
      });
      using realpath = vi.spyOn(NodeFSP, "realpath");
      const priorRealpaths = realpath.mock.calls.length;
      // The same file through a linked folder and a linked file.
      yield* fs.makeDirectory(path.join(home, ".claude/skills"), { recursive: true });
      yield* fs.symlink(style.directory, path.join(home, ".claude/skills/style"));
      yield* fs.makeDirectory(path.join(root, "links"), { recursive: true });
      yield* fs.symlink(style.file, path.join(root, "links/STYLE.md"));
      const shared = { name: "style", path: style.file, enabled: true };
      const fixture = registryFixture({
        discovering: ["claudeAgent", "cursor", "fx", "codex", "opencode", "grok"],
        providers: [
          withSnapshot(providerOf("claudeAgent", {}), cwd, [
            { name: "Review", path: review.file, enabled: true },
            { name: "style", path: path.join(home, ".claude/skills/style"), enabled: true },
          ]),
          // A folder locator next to its SKILL.md, listed enabled here and disabled by fx.
          withSnapshot(providerOf("cursor", {}), cwd, [
            shared,
            { name: "review", path: review.directory, enabled: true },
          ]),
          withSnapshot(providerOf("fx", {}), cwd, [
            { name: "review", path: review.file, enabled: false },
            { name: "style", path: path.join(root, "links/STYLE.md"), enabled: true },
          ]),
          // The last refresh failed: its older list stands, marked stale.
          withSnapshot(providerOf("codex", {}), cwd, [
            { name: "system-only", path: "/codex/skills/sys", scope: "system", enabled: true },
          ]),
          // Still scanning: its earlier folder list stands in, marked pending.
          withSnapshot(providerOf("opencode", {}), cwd, [
            { name: "late", path: path.join(cwd, ".opencode/skills/late"), enabled: false },
          ]),
          // Discovery failed with nothing held: its machine list only.
          providerOf("grok", {
            skills: [
              { name: "machine", path: "/grok/machine", enabled: true },
              { name: "unrelated-plugin", path: unrelated.file, enabled: true, managed: "plugin" },
            ],
          }),
          providerOf("kiro", {}),
          providerOf("acpRegistry", {
            skills: [{ name: "Review", path: "acp://skill/review", enabled: true }],
          }),
          providerOf("muse", { enabled: false, skills: [shared] }),
        ],
        inventory: (id) => {
          const snapshot = fixture.providers.find((provider) => provider.instanceId === id)
            ?.workspaceSnapshots?.[0];
          return id === "codex"
            ? { outcome: "stale", snapshot }
            : id === "opencode"
              ? { outcome: "scanning", snapshot }
              : id === "grok"
                ? { outcome: "failed", snapshot: undefined }
                : undefined;
        },
        onScan: (id) => (id === "opencode" ? Effect.never : undefined),
      });
      const catalog = yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const fiber = yield* Effect.forkChild(service.listSkills({ cwd }));
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(layerFixture(fixture, Layer.succeed(FileSystem.FileSystem, trackedFiles))),
      );
      assert.equal(unrelatedStats, 0);
      assert.isFalse(
        realpath.mock.calls.slice(priorRealpaths).some(([file]) => file === unrelated.file),
      );

      assert.deepEqual(fixture.scans.map((scan) => scan.instanceId).toSorted(), [
        "claudeAgent",
        "codex",
        "cursor",
        "fx",
        "grok",
        "opencode",
      ]);
      assert.deepEqual(
        catalog.instances.map(({ instanceId: id, status }) => `${id}:${status}`),
        [
          "claudeAgent:ready",
          "cursor:ready",
          "fx:ready",
          "codex:stale",
          "opencode:pending",
          "grok:failed",
          "kiro:unsupported",
          "acpRegistry:ready",
        ],
      );
      assert.deepEqual(
        catalog.skills.map((skill) => skill.name),
        ["late", "machine", "Review", "style", "system-only", "unrelated-plugin"],
      );
      const byName = new Map(catalog.skills.map((skill) => [skill.name, skill.copies] as const));
      const realReview = yield* fs.realPath(review.file);
      const realStyle = yield* fs.realPath(style.file);
      // A folder and its SKILL.md are one copy; each instance keeps its own locator and state.
      assert.deepEqual(byName.get("Review"), [
        {
          origin: "provider",
          id: `file:${realReview}`,
          path: review.file,
          scope: "project",
          enabled: true,
          instanceIds: ["claudeAgent", "cursor", "fx"].map((id) => ProviderInstanceId.make(id)),
          listings: [
            {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              name: "Review",
              path: review.file,
              enabled: true,
            },
            {
              instanceId: ProviderInstanceId.make("cursor"),
              name: "review",
              path: review.directory,
              enabled: true,
            },
            {
              instanceId: ProviderInstanceId.make("fx"),
              name: "review",
              path: review.file,
              enabled: false,
            },
          ],
        },
        {
          origin: "provider",
          id: "locator:acp://skill/review",
          path: "acp://skill/review",
          scope: "other",
          enabled: true,
          instanceIds: [ProviderInstanceId.make("acpRegistry")],
          listings: [
            {
              instanceId: ProviderInstanceId.make("acpRegistry"),
              name: "Review",
              path: "acp://skill/review",
              enabled: true,
            },
          ],
        },
      ]);
      // Links to one file are one copy; a disabled instance adds nothing.
      assert.deepEqual(
        byName.get("style")?.map((copy) => [copy.id, copy.scope, copy.instanceIds.join(",")]),
        [[`file:${realStyle}`, "personal", "claudeAgent,cursor,fx"]],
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

  it.effect("rereads every list once on refresh, through a cleaned-up worktree's project", () =>
    Effect.gen(function* () {
      const fixture = registryFixture({
        discovering: ["claudeAgent", "cursor"],
        inventory: (id) =>
          id === "acpRegistry"
            ? { outcome: "current", snapshot: undefined, machineSkills: [] }
            : undefined,
        providers: [
          providerOf("claudeAgent", {}),
          providerOf("cursor", {}),
          providerOf("acpRegistry", {}),
          providerOf("kiro", {}),
        ],
      });
      const projectService = Layer.mock(ProjectService)({
        workspaceScanDirectory: (cwd) =>
          Effect.succeed(cwd === "/worktrees/gone" ? "/projects/app" : cwd),
      });
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        yield* service.listSkills({ cwd: "/worktrees/gone" });
        // Scanned through the project, kept under the worktree.
        assert.deepEqual(
          fixture.scans.map(({ instanceId: id, cwd, input }) => [id, cwd, input]),
          [
            ["claudeAgent", "/worktrees/gone", { scanCwd: "/projects/app", skillsOnly: true }],
            ["cursor", "/worktrees/gone", { scanCwd: "/projects/app", skillsOnly: true }],
          ],
        );
        fixture.scans.length = 0;
        yield* service.listSkills({ cwd: "/projects/app", refresh: true });
        // Each instance once, fresh, without invalidating the others' lists.
        assert.deepEqual(
          fixture.scans.map(({ instanceId: id, cwd, input }) => [id, cwd, input]),
          [
            [
              "claudeAgent",
              "/projects/app",
              { fresh: true, keepOtherInstances: true, skillsOnly: true },
            ],
            [
              "cursor",
              "/projects/app",
              { fresh: true, keepOtherInstances: true, skillsOnly: true },
            ],
          ],
        );
        assert.deepEqual(fixture.machineRefreshes, ["acpRegistry"]);
        fixture.scans.length = 0;
        fixture.machineRefreshes.length = 0;
        yield* service.listSkills({ cwd: null, refresh: true });
        assert.deepEqual(fixture.scans, []);
        assert.deepEqual(fixture.machineRefreshes, [
          "claudeAgent",
          "cursor",
          "acpRegistry",
          "kiro",
        ]);
      }).pipe(Effect.provide(layerFixture(fixture, projectService)));
    }),
  );

  it.effect.each(["machine", "folder", "enrichment", "unconfirmed OpenCode 2"] as const)(
    "completes a cold %s catalog automatically and reuses the finished skill list",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cold-skill-catalog-" });
        const folder = path.join(root, "repo");
        const early = { name: "early", path: path.join(root, "early.md"), enabled: true };
        const plugin = yield* writeSkill(root, "plugin", "Plugin skill.");
        const late = { name: "plugin", path: plugin.file, enabled: true };
        const driver =
          kind === "folder"
            ? "antigravity"
            : kind === "machine"
              ? "codex"
              : kind === "enrichment"
                ? "acpRegistry"
                : "opencode";
        const base = providerOf(driver, { skills: [early] });
        const provisional = {
          cwd: folder,
          checkedAt: CURRENT,
          slashCommands: [],
          skills: [early],
          skillsPending: true as const,
        };
        const providers = yield* PubSub.unbounded<ServerProvider>();
        let published =
          kind === "folder"
            ? { ...base, workspaceSnapshots: [provisional] }
            : { ...base, ...(kind === "enrichment" ? { skillsPending: true as const } : {}) };
        const started = yield* Deferred.make<string>();
        const release = yield* Deferred.make<void>();
        let scans = 0;
        const instance: ProviderInstance = {
          instanceId: base.instanceId,
          driverKind: base.driver,
          continuationIdentity: {
            driverKind: base.driver,
            continuationKey: base.instanceId,
          },
          displayName: undefined,
          enabled: true,
          ...(kind === "machine" ? { machineSkillDiscovery: "neutral-directory" as const } : {}),
          ...(kind === "enrichment" ? { machineSkillsFromStatus: true as const } : {}),
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: base.driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.sync(() => published),
            refresh: Effect.sync(() => {
              assert.equal(kind, "enrichment", "a plain catalog read must not refresh health");
              published = { ...base, skills: [late] };
              return published;
            }),
            streamChanges: Stream.fromPubSub(providers),
            applyUsageLimits: () => Effect.void,
          },
          ...(kind === "enrichment"
            ? {}
            : {
                snapshotForCwd: (directory: string) =>
                  Effect.gen(function* () {
                    scans++;
                    yield* Deferred.succeed(started, directory);
                    if (kind === "unconfirmed OpenCode 2" && scans === 1) {
                      return { ...base, skills: [early], workspaceSkillsUnread: true as const };
                    }
                    yield* Deferred.await(release);
                    return {
                      ...base,
                      skills: [early, late],
                      slashCommandsPending: kind === "folder",
                    };
                  }),
              }),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        };
        const registryLayer = layerProviderRegistry.pipe(
          Layer.provideMerge(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.succeed(instance),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
              ServerConfig.layerTest(folder, path.join(root, "t3-home")),
              ModelManifest.layerTest,
              ProviderLatestVersions.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const registry = yield* ProviderRegistry;
          const cwd = kind === "folder" || kind === "unconfirmed OpenCode 2" ? folder : null;
          const first = yield* Effect.forkChild(service.listSkills({ cwd }));
          yield* TestClock.adjust("4 seconds");
          const pending = yield* Fiber.join(first);
          assert.equal(pending.instances[0]?.status, "pending");
          if (kind === "unconfirmed OpenCode 2") {
            assert.isAbove(pending.instances[0]?.retryAfterMs ?? 0, 0);
          }
          assert.deepEqual(
            pending.skills.map((skill) => skill.name),
            kind === "machine" ? [] : ["early"],
          );
          if (kind !== "enrichment") {
            const directory = yield* Deferred.await(started);
            if (kind === "machine") {
              assert.notEqual(directory, folder);
              assert.deepEqual(yield* fs.readDirectory(directory), []);
            } else {
              assert.equal(directory, folder);
            }
          }

          const followUp = yield* Effect.forkChild(
            service.listSkills({ cwd, waitForPending: true }),
            { startImmediately: true },
          );
          yield* TestClock.adjust("5 seconds");
          if (kind === "enrichment") {
            published = { ...base, skills: [early, late] };
            yield* PubSub.publish(providers, published);
          } else {
            yield* Deferred.succeed(release, undefined);
          }
          const completed = yield* Fiber.join(followUp);
          assert.equal(completed.instances[0]?.status, "ready");
          assert.deepEqual(
            completed.skills.map((skill) => skill.name),
            ["early", "plugin"],
          );
          assert.deepEqual(yield* service.listSkills({ cwd }), completed);
          assert.equal(
            scans,
            kind === "enrichment" ? 0 : kind === "unconfirmed OpenCode 2" ? 2 : 1,
          );
          if (kind === "machine") {
            const preview = yield* service.readSkill({
              instanceId: base.instanceId,
              cwd: null,
              skillName: late.name,
            });
            assert.equal(preview.body, "Plugin skill.");
          }
          if (kind === "enrichment") {
            const observedEmpty = yield* Effect.forkChild(
              registry.streamChanges.pipe(
                Stream.filter((providers) =>
                  providers.some(
                    ({ instanceId, skills }) =>
                      instanceId === base.instanceId && skills.length === 0,
                  ),
                ),
                Stream.runHead,
              ),
              { startImmediately: true },
            );
            published = { ...base, skills: [] };
            yield* PubSub.publish(providers, published);
            yield* Fiber.join(observedEmpty);
            const empty = yield* service.listSkills({ cwd: folder });
            const refreshed = yield* service.listSkills({ cwd: folder, refresh: true });
            assert.deepEqual(
              refreshed.skills.map(({ name }) => name),
              ["plugin"],
            );
            assert.equal(empty.instances[0]?.status, "ready");
            assert.equal(refreshed.instances[0]?.status, "ready");
          }
        }).pipe(
          Effect.provide(
            ActivePrompts.layer.pipe(
              Layer.provideMerge(registryLayer),
              Layer.provide(
                Layer.mergeAll(
                  ServerSettings.layerTest({ activePromptsEnabled: true }),
                  layerUnusedStores,
                ),
              ),
            ),
          ),
        );
      }),
  );

  it.effect("reports failed and timed-out machine refreshes as stale, failed, or pending", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-machine-" });
      const held = { name: "held", path: path.join(root, "held.md"), enabled: true };
      const old = { name: "old", path: path.join(root, "old.md"), enabled: true };
      const fresh = { name: "fresh", path: path.join(root, "fresh.md"), enabled: true };
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let slowRefreshes = 0;
      const instances = [
        providerOf("claudeAgent", {}),
        providerOf("codex", { skills: [held] }),
        providerOf("cursor", {}),
        providerOf("opencode", { skills: [old] }),
      ].map((provider): ProviderInstance => {
        const { instanceId, driver } = provider;
        let snapshot = provider;
        return {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: instanceId },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.sync(() => snapshot),
            refresh: Effect.gen(function* () {
              if (instanceId === "codex" || instanceId === "cursor")
                return yield* Effect.die("probe failed");
              if (instanceId === "opencode") {
                slowRefreshes++;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                snapshot = { ...provider, skills: [fresh] };
              }
              return snapshot;
            }),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          snapshotForCwd: () => Effect.succeed(provider),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        };
      });
      const registryLayer = layerProviderRegistry.pipe(
        Layer.provideMerge(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: (id) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === id)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
            ServerConfig.layerTest(root, path.join(root, "t3-home")),
            ModelManifest.layerTest,
            ProviderLatestVersions.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const fiber = yield* Effect.forkChild(service.listSkills({ cwd: null, refresh: true }));
        yield* Deferred.await(started);
        yield* TestClock.adjust("4 seconds");
        const catalog = yield* Fiber.join(fiber);
        assert.deepEqual(
          Object.fromEntries(
            catalog.instances.map(({ instanceId, status }) => [instanceId, status]),
          ),
          { claudeAgent: "ready", codex: "stale", cursor: "failed", opencode: "pending" },
        );
        assert.deepEqual(
          catalog.skills.map((skill) => skill.name),
          ["held", "old"],
        );

        const followUp = yield* Effect.forkChild(service.listSkills({ cwd: null }), {
          startImmediately: true,
        });
        yield* TestClock.adjust("4 seconds");
        assert.deepEqual(yield* Fiber.join(followUp), catalog);
        assert.equal(slowRefreshes, 1);

        const waiting = yield* Effect.forkChild(service.listSkills({ cwd: null }), {
          startImmediately: true,
        });
        yield* Deferred.succeed(release, undefined);
        const completed = yield* Fiber.join(waiting);
        assert.equal(
          completed.instances.find((instance) => instance.instanceId === "opencode")?.status,
          "ready",
        );
        assert.deepEqual(
          completed.skills.map((skill) => skill.name),
          ["fresh", "held"],
        );
        assert.equal(slowRefreshes, 1);
      }).pipe(
        Effect.provide(
          ActivePrompts.layer.pipe(
            Layer.provide(registryLayer),
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest({ activePromptsEnabled: true }),
                layerUnusedStores,
              ),
            ),
          ),
        ),
      );
    }),
  );

  it.effect(
    "resolves a foreign pin on both the turn path and pull path for a cleaned-up managed worktree",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-gone-wt-" });
        const projectRoot = path.join(root, "repo");
        const goneWorktree = path.join(root, "worktrees/gone");
        const foreignSkill = yield* writeSkill(
          path.join(projectRoot, ".agents/skills"),
          "worktree-rule",
          "Rule from project.",
        );
        const restoredSkillPath = path.join(goneWorktree, ".agents/skills/worktree-rule/SKILL.md");
        const fixture = registryFixture({
          discovering: ["claudeAgent", "cursor"],
          providers: [providerOf("claudeAgent", {}), providerOf("cursor", {})],
          onScan: (id, scan) =>
            id === "cursor"
              ? Effect.sync(() => {
                  const scanCwd = scan.scanCwd ?? scan.cwd;
                  fixture.providers = fixture.providers.map((provider) =>
                    provider.instanceId === ProviderInstanceId.make("cursor")
                      ? upsertProviderWorkspaceSnapshot(
                          provider,
                          scan.cwd,
                          {
                            ...provider,
                            checkedAt: CURRENT,
                            skills: [
                              {
                                name: "worktree-rule",
                                path:
                                  scanCwd === projectRoot ? foreignSkill.file : restoredSkillPath,
                                scope: "project",
                                enabled: true,
                              },
                            ],
                          },
                          scanCwd,
                        )
                      : provider,
                  );
                })
              : undefined,
          thread: {
            id: threadId,
            projectId,
            worktreePath: goneWorktree,
            activePromptSkills: ["worktree-rule"],
          },
        });
        const projectService = Layer.mock(ProjectService)({
          workspaceScanDirectory: (cwd) =>
            fs.exists(cwd).pipe(
              Effect.map((exists) => (exists ? cwd : projectRoot)),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const turn = service.forTurn({
            appThread: { id: threadId, activePromptSkills: ["worktree-rule"] },
            instanceId,
            cwd: goneWorktree,
            conversationHasEarlierTurns: false,
          });
          assert.equal(
            yield* turn,
            renderActivePromptsBlock([
              { name: "worktree-rule", path: foreignSkill.file, body: "Rule from project." },
            ]),
          );
          // Both the turn provider's own scan and the foreign provider's scan read through the project.
          assert.deepEqual(
            fixture.scans.map(({ instanceId: id, cwd, input }) => [id, cwd, input]),
            [
              ["claudeAgent", goneWorktree, { scanCwd: projectRoot }],
              ["cursor", goneWorktree, { scanCwd: projectRoot }],
            ],
          );

          const pull = yield* service.forThread({ threadId, instanceId });
          assert.deepEqual(pull, [
            { name: "worktree-rule", path: foreignSkill.file, body: "Rule from project." },
          ]);
          yield* writeSkill(
            path.join(goneWorktree, ".agents/skills"),
            "worktree-rule",
            "Rule from restored worktree.",
          );
          assert.equal(
            yield* turn,
            renderActivePromptsBlock([
              {
                name: "worktree-rule",
                path: restoredSkillPath,
                body: "Rule from restored worktree.",
              },
            ]),
          );
        }).pipe(Effect.provide(layerFixture(fixture, projectService)));
      }),
  );

  it.effect(
    "delivers a pin the turn provider lacks from a personal copy first, under that copy's name",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-catalog-" });
        const cwd = path.join(root, "repo");
        const home = path.join(root, "home");
        const config = ServerConfig.layerTest(root, path.join(root, "t3"));
        const { secretsDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
        const own = yield* writeSkill(path.join(cwd, ".claude/skills"), "own", "Own rule.");
        const offElsewhere = yield* writeSkill(
          path.join(home, ".agents/skills"),
          "off-here",
          "Off.",
        );
        const shared = yield* writeSkill(path.join(home, ".agents/skills"), "shared", "Shared.");
        const project = yield* writeSkill(path.join(cwd, ".agents/skills"), "ordered", "Project.");
        const personal = yield* writeSkill(
          path.join(home, ".agents/skills"),
          "Ordered",
          "Personal.",
        );
        const empty = yield* writeSkill(path.join(home, ".agents/skills"), "hollow", "");
        const filled = yield* writeSkill(path.join(cwd, ".agents/skills"), "hollow", "Filled.");
        const internal = yield* writeSkill(secretsDir, "guarded", "Secret.");
        const guarded = yield* writeSkill(path.join(cwd, ".agents/skills"), "guarded", "Guarded.");
        const fallback = yield* writeSkill(
          path.join(home, ".agents/skills"),
          "broken",
          "Fallback.",
        );
        const fixture = registryFixture({
          discovering: ["claudeAgent", "cursor", "codex", "omp"],
          providers: [
            withSnapshot(providerOf("claudeAgent", {}), cwd, [
              { name: "own", path: own.file, enabled: true },
              {
                name: "off-here",
                path: path.join(home, ".claude/skills/off-here"),
                enabled: false,
              },
            ]),
            withSnapshot(providerOf("codex", {}), cwd, [
              { name: "ordered", path: project.file, enabled: true },
              { name: "hollow", path: filled.file, enabled: true },
              { name: "guarded", path: guarded.file, enabled: true },
              // Personal and listed first, but its file is gone, so the next copy delivers.
              { name: "broken", path: path.join(home, ".agents/skills/gone"), enabled: true },
            ]),
            withSnapshot(providerOf("cursor", {}), cwd, [
              { name: "shared", path: shared.file, enabled: true },
              { name: "off-here", path: offElsewhere.file, enabled: true },
              { name: "Ordered", path: personal.file, enabled: true },
              { name: "hollow", path: empty.file, enabled: true },
              { name: "guarded", path: internal.file, enabled: true },
              { name: "broken", path: fallback.file, enabled: true },
            ]),
            withSnapshot(providerOf("omp", {}), cwd, [
              { name: "agent-only", path: "omp:skill:agent-only", enabled: true },
            ]),
          ],
          thread: {
            id: threadId,
            projectId,
            worktreePath: cwd,
            activePromptSkills: ["agent-only", "shared"],
          },
        });
        const warnings: Array<unknown> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const turn = (pins: ReadonlyArray<string>, id = instanceId) =>
            service.forTurn({
              appThread: { id: threadId, activePromptSkills: pins },
              instanceId: id,
              cwd,
              conversationHasEarlierTurns: false,
            });

          const block = yield* turn([
            "own",
            "ordered",
            "shared",
            "hollow",
            "guarded",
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
              // A repository's copy never replaces a personal one.
              { name: "Ordered", path: personal.file, body: "Personal." },
              { name: "shared", path: shared.file, body: "Shared." },
              // An empty personal file falls through to the next copy.
              { name: "hollow", path: filled.file, body: "Filled." },
              // T3's own files are never delivered, as they are never previewed.
              { name: "guarded", path: guarded.file, body: "Guarded." },
              { name: "broken", path: fallback.file, body: "Fallback." },
            ]),
          );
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

          // OMP reads its own skills at its pull; one it lacks arrives as the text T3 read.
          const omp = ProviderInstanceId.make("omp");
          assert.deepEqual(yield* service.forThread({ threadId, instanceId: omp }), [
            "agent-only",
            { name: "shared", path: shared.file, body: "Shared." },
          ]);
          // Its turn carries no block, so nothing is resolved twice.
          const scansBefore = fixture.scans.length;
          assert.isUndefined(yield* turn(["shared"], omp));
          assert.equal(fixture.scans.length, scansBefore);
        }).pipe(
          Effect.provide(
            Layer.merge(
              layerFixture(fixture, config),
              Logger.layer([logger], { mergeWithExisting: false }),
            ),
          ),
        );
      }),
  );

  it.effect("answers a pull with its own names and what resolved in time when a read stalls", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-budget-" });
      const cwd = path.join(root, "repo");
      const first = yield* writeSkill(path.join(root, "home/.agents/skills"), "first", "First.");
      const slow = yield* writeSkill(path.join(root, "home/.agents/skills"), "slow", "Slow.");
      const slowReal = yield* fs.realPath(slow.file);
      const fixture = registryFixture({
        discovering: ["omp", "cursor"],
        providers: [
          withSnapshot(providerOf("omp", {}), cwd, [
            { name: "own", path: "omp:skill:own", enabled: true },
          ]),
          withSnapshot(providerOf("cursor", {}), cwd, [
            { name: "first", path: first.file, enabled: true },
            { name: "slow", path: slow.file, enabled: true },
          ]),
        ],
        thread: {
          id: threadId,
          projectId,
          worktreePath: cwd,
          activePromptSkills: ["own", "first", "slow"],
        },
      });
      // A read that never finishes, as on a hung network folder.
      const slowReadStarted = Promise.withResolvers<void>();
      const slowClosed = Promise.withResolvers<void>();
      const nativeFsp = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      const openSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (target, ...rest) => {
        const handle = await nativeFsp.open(target, ...rest);
        if (String(target) === slowReal) {
          const origClose = handle.close.bind(handle);
          handle.close = (async () => {
            try {
              return await origClose();
            } finally {
              slowClosed.resolve();
            }
          }) as typeof handle.close;
          handle.read = (() => {
            slowReadStarted.resolve();
            return new Promise<never>(() => {});
          }) as typeof handle.read;
        }
        return handle;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => openSpy.mockRestore()));
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const pull = yield* Effect.forkChild(
          service.forThread({ threadId, instanceId: ProviderInstanceId.make("omp") }),
        );
        // The extension's own deadline.
        const client = yield* Effect.forkChild(
          Effect.race(
            Fiber.join(pull),
            Effect.sleep("2 seconds").pipe(Effect.as("pull timed out" as const)),
          ),
        );
        yield* Effect.promise(() => slowReadStarted.promise);
        // Advance only the foreign budget so async handle.close() cannot race the 2 s client deadline.
        yield* TestClock.adjust("600 millis");
        assert.deepEqual(yield* Fiber.join(client), [
          "own",
          { name: "first", path: first.file, body: "First." },
        ]);
        yield* Effect.promise(() => slowClosed.promise);
      }).pipe(Effect.provide(layerFixture(fixture)));
    }),
  );

  it.effect("skips stalled foreign reads once an own read uses 1500 ms of the pull deadline", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-pull-cap-" });
      const cwd = path.join(root, "repo");
      const slow = yield* writeSkill(path.join(root, "home/.agents/skills"), "slow", "Slow.");
      const slowReal = yield* fs.realPath(slow.file);
      const ompScanStarted = yield* Deferred.make<void>();
      const fixture = registryFixture({
        discovering: ["omp", "cursor"],
        providers: [
          withSnapshot(providerOf("omp", {}), cwd, [
            { name: "own", path: "omp:skill:own", enabled: true },
          ]),
          withSnapshot(providerOf("cursor", {}), cwd, [
            { name: "slow", path: slow.file, enabled: true },
          ]),
        ],
        onScan: (id) =>
          id === "omp"
            ? Deferred.succeed(ompScanStarted, undefined).pipe(
                Effect.andThen(Effect.sleep("1500 millis")),
              )
            : undefined,
        thread: {
          id: threadId,
          projectId,
          worktreePath: cwd,
          activePromptSkills: ["own", "slow"],
        },
      });
      let slowOpened = false;
      const nativeFsp = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      const openSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (target, ...rest) => {
        const handle = await nativeFsp.open(target, ...rest);
        if (String(target) === slowReal) {
          slowOpened = true;
          handle.read = (() => new Promise<never>(() => {})) as typeof handle.read;
        }
        return handle;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => openSpy.mockRestore()));
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const pull = yield* Effect.forkChild(
          service.forThread({ threadId, instanceId: ProviderInstanceId.make("omp") }),
        );
        const client = yield* Effect.forkChild(
          Effect.race(
            Fiber.join(pull),
            Effect.sleep("2 seconds").pipe(Effect.as("pull timed out" as const)),
          ),
        );
        yield* Deferred.await(ompScanStarted);
        yield* TestClock.adjust("1500 millis");
        assert.deepEqual(yield* Fiber.join(client), ["own"]);
        assert.isFalse(slowOpened);
      }).pipe(Effect.provide(layerFixture(fixture)));
    }),
  );

  it.effect(
    "warms a cold pull-only provider once in the background on a pinned turn, never for warm or unpinned",
    () =>
      Effect.gen(function* () {
        const cwd = "/repo";
        const releaseWarm = yield* Deferred.make<void>();
        const warmDone = yield* Deferred.make<void>();
        const omp = ProviderInstanceId.make("omp");
        const pi = ProviderInstanceId.make("pi");
        const fixture = registryFixture({
          discovering: ["omp", "pi"],
          providers: [
            // Cold: holds no workspace snapshot for cwd yet.
            providerOf("omp", {}),
            // Warm: already holds a workspace snapshot for cwd.
            withSnapshot(providerOf("pi", {}), cwd, [
              { name: "own", path: "pi:skill:own", enabled: true },
            ]),
          ],
          onScan: (id) =>
            id === "omp"
              ? Deferred.await(releaseWarm).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      fixture.providers = fixture.providers.map((provider) =>
                        provider.instanceId === omp
                          ? withSnapshot(provider, cwd, [
                              { name: "own", path: "omp:skill:own", enabled: true },
                            ])
                          : provider,
                      );
                    }),
                  ),
                  Effect.tap(() => Deferred.succeed(warmDone, undefined)),
                )
              : undefined,
        });
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const turn = (pins: ReadonlyArray<string> | undefined, id: ProviderInstanceId) =>
            service.forTurn({
              appThread: {
                id: threadId,
                ...(pins === undefined ? {} : { activePromptSkills: pins }),
              },
              instanceId: id,
              cwd,
              conversationHasEarlierTurns: false,
            });

          // No pins: starts nothing even for a cold pull-only provider.
          assert.isUndefined(yield* turn(undefined, omp));
          assert.lengthOf(fixture.scans, 0);

          // Warm pull-only provider: starts nothing.
          assert.isUndefined(yield* turn(["own"], pi));
          assert.lengthOf(fixture.scans, 0);

          // Cold pull-only provider with pins: starts background warm-up without waiting or returning a block.
          assert.isUndefined(yield* turn(["own"], omp));
          assert.deepEqual(
            fixture.scans.map((scan) => scan.instanceId),
            ["omp"],
          );

          // A second turn while warm-up is in flight does not start a second refresh.
          assert.isUndefined(yield* turn(["own"], omp));
          assert.lengthOf(fixture.scans, 1);

          // Once warm, subsequent turns do not start another refresh.
          yield* Deferred.succeed(releaseWarm, undefined);
          yield* Deferred.await(warmDone);
          assert.isUndefined(yield* turn(["own"], omp));
          assert.lengthOf(fixture.scans, 1);
        }).pipe(Effect.provide(layerFixture(fixture)));
      }),
  );

  it.effect(
    "keeps foreign lookup off the turn unless a pin is absent, and scans at most once",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-cost-" });
        const cwd = path.join(root, "repo");
        const own = yield* writeSkill(path.join(cwd, ".claude/skills"), "own", "Own.");
        const warm = yield* writeSkill(path.join(root, "home/.agents/skills"), "warm", "Warm.");
        const old = yield* writeSkill(path.join(root, "home/.codex/skills"), "old", "Old.");
        const coldStarted = yield* Deferred.make<void>();
        const fixture = registryFixture({
          discovering: ["claudeAgent", "cursor", "codex", "opencode"],
          providers: [
            withSnapshot(providerOf("claudeAgent", {}), cwd, [
              { name: "own", path: own.file, enabled: true },
              { name: "off", path: path.join(cwd, ".claude/skills/off"), enabled: false },
            ]),
            withSnapshot(providerOf("cursor", {}), cwd, [
              { name: "warm", path: warm.file, enabled: true },
              { name: "off", path: warm.file, enabled: true },
            ]),
            // Held but past its TTL: used as it is and refreshed in the background.
            withSnapshot(
              providerOf("codex", {}),
              cwd,
              [{ name: "old", path: old.file, enabled: true }],
              STALE,
            ),
            // Holds nothing for the folder yet, and its scan never ends.
            providerOf("opencode", {}),
            providerOf("kiro", {}),
          ],
          onScan: (id) =>
            id === "opencode"
              ? Deferred.succeed(coldStarted, undefined).pipe(Effect.andThen(Effect.never))
              : id === "codex"
                ? Effect.never
                : undefined,
        });
        const foreignScans = () => fixture.scans.filter((scan) => scan.instanceId !== instanceId);
        let scanDirectoryCalls = 0;
        const projectService = Layer.mock(ProjectService)({
          workspaceScanDirectory: (cwd) =>
            Effect.sync(() => {
              scanDirectoryCalls++;
              return cwd;
            }),
        });
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const turn = (pins: ReadonlyArray<string> | undefined) =>
            service.forTurn({
              appThread: {
                id: threadId,
                ...(pins === undefined ? {} : { activePromptSkills: pins }),
              },
              instanceId,
              cwd,
              conversationHasEarlierTurns: false,
            });

          // Never pinned: nothing is read, not even the turn provider's own list.
          assert.isUndefined(yield* turn(undefined));
          assert.lengthOf(fixture.scans, 0);
          // Pins the provider lists, or lists only disabled, never look elsewhere.
          assert.include(yield* turn(["own"]), "Own.");
          assert.notInclude(yield* turn(["off"]), "Warm.");
          assert.lengthOf(foreignScans(), 0);
          assert.equal(fixture.instanceLists, 0);
          assert.equal(scanDirectoryCalls, 0);

          // The first absent pin waits once for the instance holding nothing, briefly.
          const first = yield* Effect.forkChild(turn(["warm", "old"]));
          yield* Deferred.await(coldStarted);
          yield* TestClock.adjust("300 millis");
          const block = yield* Fiber.join(first);
          assert.include(block, "Warm.");
          assert.include(block, "Old.");
          assert.deepEqual(
            foreignScans()
              .map((scan) => scan.instanceId)
              .toSorted(),
            ["codex", "opencode"],
          );

          // Later turns reuse what is held, waiting for nothing and scanning nothing.
          assert.include(yield* turn(["warm", "old"]), "Warm.");
          assert.lengthOf(foreignScans(), 2);
          // A pin nothing lists is remembered: a lookup in memory, then not even that.
          assert.notInclude(yield* turn(["nowhere"]), 'nowhere"');
          const listsAfterLookup = fixture.instanceLists;
          assert.notInclude(yield* turn(["nowhere"]), 'nowhere"');
          assert.equal(fixture.instanceLists, listsAfterLookup);
          assert.lengthOf(foreignScans(), 2);
          assert.equal(scanDirectoryCalls, 0);
        }).pipe(Effect.provide(layerFixture(fixture, projectService)));
      }),
  );

  it.effect(
    "uses a pending foreign provider's held personal skill without waiting for its scan",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pending-foreign-skill-" });
        const cwd = path.join(root, "repo");
        const personal = yield* writeSkill(root, "ag-rule", "Held personal instructions.");
        const project = yield* writeSkill(
          root,
          "ag-project",
          "A different project's instructions.",
        );
        const foreign = withSnapshot(
          providerOf("antigravity", {
            skills: [
              { name: "ag-rule", path: personal.file, scope: "user", enabled: true },
              { name: "ag-project", path: project.file, scope: "project", enabled: true },
            ],
          }),
          cwd,
          [],
        );
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const codex = ProviderInstanceId.make("codex");
        const fixture = registryFixture({
          discovering: ["codex", "antigravity"],
          providers: [
            withSnapshot(providerOf("codex", {}), cwd, []),
            {
              ...foreign,
              workspaceSnapshots: [{ ...foreign.workspaceSnapshots![0]!, skillsPending: true }],
            },
          ],
          onScan: (id) =>
            id === "antigravity"
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish)))
              : undefined,
        });
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const turn = service.forTurn({
            appThread: { id: threadId, activePromptSkills: ["ag-rule", "ag-project"] },
            instanceId: codex,
            cwd,
            conversationHasEarlierTurns: false,
          });
          const before = yield* Clock.currentTimeMillis;
          const block = yield* turn;
          assert.include(block, "Held personal instructions.");
          assert.notInclude(block, "A different project's instructions.");
          assert.equal(yield* Clock.currentTimeMillis, before);
          assert.isTrue(yield* Deferred.isDone(started));
          assert.isFalse(yield* Deferred.isDone(finish));

          assert.include(yield* turn, "Held personal instructions.");
          assert.deepEqual(
            fixture.scans.map(({ instanceId }) => instanceId),
            ["antigravity"],
          );
        }).pipe(Effect.provide(layerFixture(fixture)));
      }),
  );

  it.effect("binds an edit or delete to the file previewed and reports what still lists it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-bind-" });
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-bind-home-" });
      const shown = yield* writeSkill(path.join(workspace, ".claude/skills"), "rule", "Shown.");
      const other = yield* writeSkill(path.join(home, ".claude/skills"), "rule", "Other.");
      const managedRoot = path.join(home, ".claude/plugins/cache");
      const plugin = yield* writeSkill(managedRoot, "rule", "Plugin.");
      const shownReal = yield* fs.realPath(shown.file);
      // The provider lists both under one name: the winner is the first it lists.
      let listed: ReadonlyArray<ServerProviderSkill> = [
        { name: "rule", path: shown.file, scope: "project", enabled: true },
        { name: "rule", path: other.file, scope: "user", enabled: true },
      ];
      let retainMissing = false;
      let replaceAfterRead = false;
      let linkAfterRead = false;
      let acpPending = false;
      const acp = providerOf("acpRegistry", {});
      const nativeFsp = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      const replaceShownAsync = async () => {
        if (!replaceAfterRead) return;
        replaceAfterRead = false;
        await nativeFsp.rename(shown.file, path.join(workspace, "original.md"));
        if (linkAfterRead) await nativeFsp.symlink(plugin.file, shown.file);
        else await nativeFsp.writeFile(shown.file, "Shown.");
      };
      const openSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (target, ...rest) => {
        const handle = await nativeFsp.open(target, ...rest);
        if (String(target) === shownReal) {
          const realRead = handle.read.bind(handle);
          handle.read = (async (...args: Parameters<typeof handle.read>) => {
            const readResult = await realRead(...args);
            await replaceShownAsync();
            return readResult;
          }) as typeof handle.read;
        }
        return handle;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => openSpy.mockRestore()));
      const serviceFs = fs;
      const current = () =>
        Effect.gen(function* () {
          const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
          const kept: Array<ServerProviderSkill> = [];
          for (const skill of listed) {
            if (retainMissing || (yield* exists(skill.path))) kept.push(skill);
          }
          return [makeProvider({ skills: kept, workspace: { cwd: workspace, skills: kept } }), acp];
        });
      const layer = ActivePrompts.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, serviceFs),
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
              getProviders: current(),
              refreshInstance: () => current(),
              refreshWorkspaceSnapshot: () => current(),
              invalidateWorkspaceCatalogs: () => Effect.void,
              personalSkillReaders: () => Effect.succeed(new Set()),
              workspaceSkillInventory: ({ instanceId: id, cwd }) =>
                id === acp.instanceId
                  ? Effect.succeed(
                      cwd === null && acpPending
                        ? { outcome: "missing", snapshot: undefined }
                        : { outcome: "unsupported" },
                    )
                  : current().pipe(
                      Effect.map((providers) => ({
                        outcome: "current" as const,
                        snapshot: providers[0]?.workspaceSnapshots?.[0],
                      })),
                    ),
            }),
            layerInstances(["claudeAgent"], () =>
              Effect.succeed([{ directory: managedRoot, kind: "plugin" }]),
            ),
            layerUnusedStores,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const at = { instanceId, cwd: workspace, skillName: "rule" };
        const preview = yield* service.readSkill(at);
        assert.equal(preview.body, "Shown.");
        assert.isString(preview.fileId);

        // The provider now resolves the name to the other file.
        listed = [listed[1]!, listed[0]!];
        const save = yield* service
          .writeSkill({
            ...at,
            expectedRevision: preview.revision!,
            expectedFileId: preview.fileId!,
            content: "Overwritten.",
          })
          .pipe(Effect.flip);
        assert.equal(save.code, "conflict");
        const remove = yield* service
          .deleteSkill({ ...at, expectedFileId: preview.fileId! })
          .pipe(Effect.flip);
        assert.equal(remove.code, "conflict");
        assert.equal(yield* fs.readFileString(shown.file), "Shown.");
        assert.equal(yield* fs.readFileString(other.file), "Other.");

        // Replacing the previewed file with a symlink fails with conflict, leaving the target untouched.
        listed = [listed[1]!, listed[0]!];
        yield* fs.remove(shown.file);
        yield* fs.symlink(other.file, shown.file);
        const symlinkRemove = yield* service
          .deleteSkill({
            ...at,
            expectedFileId: preview.fileId!,
            expectedRevision: preview.revision!,
          })
          .pipe(Effect.flip);
        assert.equal(symlinkRemove.code, "conflict");
        assert.equal(yield* fs.readFileString(other.file), "Other.");

        yield* fs.remove(shown.file);
        const allCopies = listed;
        listed = [listed[0]!];
        const removePreview = () =>
          service.deleteSkill({
            ...at,
            expectedFileId: preview.fileId!,
            expectedRevision: preview.revision!,
          });
        const vanished = yield* removePreview().pipe(Effect.result);
        retainMissing = true;
        yield* fs.symlink(path.join(workspace, "missing.md"), shown.file);
        const dangling = yield* removePreview().pipe(Effect.result);
        retainMissing = false;
        listed = allCopies;

        yield* fs.remove(shown.file);
        yield* fs.writeFileString(shown.file, "Shown.");
        const beforeReplace = yield* service.readSkill(at);
        replaceAfterRead = true;
        const replaced = yield* service
          .deleteSkill({
            ...at,
            expectedFileId: beforeReplace.fileId!,
            expectedRevision: beforeReplace.revision!,
          })
          .pipe(Effect.result);
        assert.isFalse(replaceAfterRead);
        assert.deepEqual(
          [vanished, dangling, replaced].map((result) =>
            result._tag === "Failure" ? result.failure.code : "deleted",
          ),
          ["conflict", "conflict", "conflict"],
        );
        assert.equal(yield* fs.readFileString(shown.file), "Shown.");

        // Restoring the regular file and editing it in place fails delete with conflict when revision is sent.
        yield* fs.remove(shown.file);
        yield* fs.writeFileString(shown.file, "Shown.");
        const beforeEdit = yield* service.readSkill(at);
        yield* fs.writeFileString(shown.file, "Edited in place.");
        const inPlaceRemove = yield* service
          .deleteSkill({
            ...at,
            expectedFileId: beforeEdit.fileId!,
            expectedRevision: beforeEdit.revision!,
          })
          .pipe(Effect.flip);
        assert.equal(inPlaceRemove.code, "conflict");
        assert.equal(yield* fs.readFileString(shown.file), "Edited in place.");

        const beforeLink = yield* service.readSkill(at);
        replaceAfterRead = true;
        linkAfterRead = true;
        const redirected = yield* service
          .writeSkill({
            ...at,
            expectedFileId: beforeLink.fileId!,
            expectedRevision: beforeLink.revision!,
            content: "Overwritten.",
          })
          .pipe(Effect.result);
        assert.isFalse(replaceAfterRead);
        assert.deepEqual(
          [
            redirected._tag === "Failure" ? redirected.failure.code : "saved",
            yield* fs.readFileString(plugin.file),
          ],
          ["conflict", "Plugin."],
        );
        yield* fs.remove(shown.file);
        yield* fs.rename(path.join(workspace, "original.md"), shown.file);

        // Deleting the file shown lets the same provider's other copy surface, so the pin stays.
        const reread = yield* service.readSkill(at);
        const deleted = yield* service.deleteSkill({
          ...at,
          expectedFileId: reread.fileId!,
          expectedRevision: reread.revision!,
        });
        assert.equal(deleted.remaining, "some");
        assert.isFalse(yield* fs.exists(shown.file));
        assert.equal((yield* service.readSkill(at)).body, "Other.");
        // An older client that sends no fileId or revision deletes the current file as before.
        assert.equal((yield* service.deleteSkill(at)).remaining, "none");

        // A machine-status provider that is still listing skills cannot confirm this was the last.
        yield* writeSkill(path.join(home, ".claude/skills"), "rule", "Personal.");
        acpPending = true;
        const machineDelete = yield* service.deleteSkill({ ...at, cwd: null });
        assert.deepEqual(
          { remains: machineDelete.remaining, exists: yield* fs.exists(other.file) },
          { remains: "unknown", exists: false },
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "evaluates S0 edit context without probing providers and requires KnownWorkspaces for project cwd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-s0-edit-context-" }),
        );
        const home = path.join(root, "home");
        const workspace = path.join(root, "registered-repo");
        const taskOnlyCheckout = path.join(root, "task-folder-checkout");
        yield* fs.makeDirectory(home);
        yield* fs.makeDirectory(workspace);
        yield* fs.makeDirectory(taskOnlyCheckout);

        const editable = yield* writeSkill(
          path.join(workspace, ".agents", "skills"),
          "review",
          "# Review\n",
        );
        const taskSkill = yield* writeSkill(
          path.join(taskOnlyCheckout, ".agents", "skills"),
          "task-skill",
          "# Task\n",
        );
        const linkedDir = path.join(workspace, ".agents", "skills", "linked");
        yield* fs.symlink(path.dirname(editable.file), linkedDir);
        const linkedFile = path.join(linkedDir, "SKILL.md");

        const synced = yield* writeSkill(
          path.join(home, ".claude", "skills", "synced"),
          "acct",
          "# Synced\n",
        );
        const trashed = yield* writeSkill(
          path.join(home, ".claude", "skills", ".trash"),
          "old",
          "# Trash\n",
        );
        const admin = yield* writeSkill(workspace, "admin-rule", "# Admin\n");

        const bytesOf = (text: string) => new TextEncoder().encode(text);
        const editableInfo = yield* fs.stat(editable.file);
        const taskInfo = yield* fs.stat(taskSkill.file);
        const syncedInfo = yield* fs.stat(synced.file);
        const trashedInfo = yield* fs.stat(trashed.file);

        const claudeId = ProviderInstanceId.make("claudeAgent");
        const codexId = ProviderInstanceId.make("codex");
        const protectedSkills = [
          { file: synced.file, info: syncedInfo, name: "acct", scope: "user" },
          { file: trashed.file, info: trashedInfo, name: "old", scope: "user" },
          {
            file: admin.file,
            info: yield* fs.stat(admin.file),
            name: "admin-rule",
            scope: "admin",
          },
        ];
        const codexWithWorkspace = withSnapshot(providerOf("codex", {}), workspace, [
          { name: "review", path: editable.file, scope: "project", enabled: true },
          { name: "linked", path: linkedDir, scope: "project", enabled: true },
        ]);
        const taskSnapshot = withSnapshot(providerOf("codex", {}), taskOnlyCheckout, [
          { name: "task-skill", path: taskSkill.file, scope: "project", enabled: true },
        ]).workspaceSnapshots![0]!;
        const providers = [
          {
            ...codexWithWorkspace,
            workspaceSnapshots: [...codexWithWorkspace.workspaceSnapshots!, taskSnapshot],
          },
          withSnapshot(
            providerOf("claudeAgent", {}),
            workspace,
            protectedSkills.map(({ name, file, scope }) => ({
              name,
              path: file,
              scope,
              enabled: true,
            })),
          ),
        ];
        const environment = { HOME: home, ProgramFiles: path.join(root, "program-files") };
        const claudeRoots = (cwd: string | null) =>
          claudeManagedSkillRoots({ homePath: path.join(home, ".claude") }, cwd, environment).pipe(
            Effect.provideService(Path.Path, path),
            Effect.provideService(HostProcess.Platform, "win32"),
          );

        const instances = [
          {
            instanceId: claudeId,
            managedSkillRoots: claudeRoots,
            snapshotForCwd: () => Effect.die("evaluateSkillEditContext must not probe providers"),
          },
          {
            instanceId: codexId,
            snapshotForCwd: () => Effect.die("evaluateSkillEditContext must not probe providers"),
          },
        ] as unknown as ReadonlyArray<ProviderInstance>;

        const layer = ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({ activePromptsEnabled: true }),
              Layer.succeed(HostProcess.HomeDirectory, home),
              Layer.succeed(HostProcess.Environment, environment),
              Layer.mock(KnownWorkspaces)({
                contains: (real) => Effect.succeed(real === workspace),
              }),
              Layer.mock(ProviderRegistry)({
                getProviders: Effect.succeed(providers),
                refreshInstance: () => Effect.die("must not refresh instance"),
                refreshMachineSkills: () => Effect.die("must not refresh machine skills"),
                refreshWorkspaceSnapshot: () => Effect.die("must not refresh workspace snapshot"),
                invalidateWorkspaceCatalogs: () => Effect.void,
                personalSkillReaders: () => Effect.succeed(new Set()),
                workspaceSkillInventory: ({ instanceId, cwd }) =>
                  Effect.succeed({
                    outcome: "current",
                    snapshot: providers
                      .find((provider) => provider.instanceId === instanceId)
                      ?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd),
                  }),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed(instances),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
              Layer.mock(ProjectStore.ProjectStoreV2)({}),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;

          const ok = yield* service.evaluateSkillEditContext({
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            skillName: "review",
            cwd: workspace,
            file: { file: editable.file, real: editable.file, info: editableInfo },
            bytes: bytesOf("# Review\n"),
          });
          assert.isDefined(ok);
          assert.strictEqual(ok!.instanceId, codexId);
          assert.strictEqual(ok!.skillName, "review");
          assert.strictEqual(ok!.cwd, workspace);
          assert.isTrue(ok!.canEdit);
          assert.isTrue(ok!.canDelete);

          // Symlinked editable skill keeps edit true and delete false.
          const viaLink = yield* service.evaluateSkillEditContext({
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            skillName: "linked",
            cwd: workspace,
            file: { file: linkedFile, real: editable.file, info: editableInfo },
            bytes: bytesOf("# Review\n"),
          });
          assert.isDefined(viaLink);
          assert.isTrue(viaLink!.canEdit);
          assert.isFalse(viaLink!.canDelete);

          // C-7: checkout outside KnownWorkspaces receives no s0EditContext.
          const unowned = yield* service.evaluateSkillEditContext({
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            skillName: "task-skill",
            cwd: taskOnlyCheckout,
            file: { file: taskSkill.file, real: taskSkill.file, info: taskInfo },
            bytes: bytesOf("# Task\n"),
          });
          assert.isUndefined(unowned);

          // Protected Claude roots and admin/managed scopes receive no s0EditContext.
          for (const candidate of protectedSkills) {
            const refused = yield* service.evaluateSkillEditContext({
              instanceId: claudeId,
              driver: ProviderDriverKind.make("claudeAgent"),
              skillName: candidate.name,
              cwd: workspace,
              file: { file: candidate.file, real: candidate.file, info: candidate.info },
              bytes: bytesOf("# Body\n"),
            });
            assert.isUndefined(refused);
          }
        }).pipe(Effect.provide(layer));
      }),
  );
});

it.layer(NodeServices.layer)("ActivePrompts project harness pins and admitted driver", (it) => {
  const projectId = ProjectId.make("project:harness-pins");
  const driverPins = (
    entries: Readonly<Record<string, ReadonlyArray<string>>>,
  ): Readonly<Record<ProviderDriverKind, ReadonlyArray<string>>> =>
    Object.fromEntries(
      Object.entries(entries).map(([driver, skills]) => [ProviderDriverKind.make(driver), skills]),
    );

  const makeDriverProvider = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly skills: ReadonlyArray<ServerProviderSkill>;
    readonly cwd: string;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-17T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    workspaceSnapshots: [
      {
        cwd: input.cwd,
        checkedAt: "2026-11-17T00:00:00.000Z",
        slashCommands: [],
        skills: [...input.skills],
      },
    ],
  });

  it.effect(
    "resolves thread > driver > project > environment precedence, separates Claude and oMLX, and skips driver pins when binding is absent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-pins-" });
        const envSkill = yield* writeSkill(root, "env-skill", "Environment rule.");
        const projectSkill = yield* writeSkill(root, "project-skill", "Project rule.");
        const claudeSkill = yield* writeSkill(root, "claude-skill", "Claude rule.");
        const omlxSkill = yield* writeSkill(root, "omlx-skill", "oMLX rule.");
        const threadSkill = yield* writeSkill(root, "thread-skill", "Thread rule.");
        const skills: ReadonlyArray<ServerProviderSkill> = [
          { name: "env-skill", path: envSkill.file, enabled: true },
          { name: "project-skill", path: projectSkill.file, enabled: true },
          { name: "claude-skill", path: claudeSkill.file, enabled: true },
          { name: "omlx-skill", path: omlxSkill.file, enabled: true },
          { name: "thread-skill", path: threadSkill.file, enabled: true },
        ];
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const omlxInstanceId = ProviderInstanceId.make("omlx");
        const providers = [
          makeDriverProvider({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            skills,
            cwd: root,
          }),
          makeDriverProvider({
            instanceId: omlxInstanceId,
            driver: ProviderDriverKind.make("omlx"),
            skills,
            cwd: root,
          }),
        ];
        const settingsLayer = ServerSettings.layerTest({
          activePromptsEnabled: true,
          defaultActivePromptSkills: ["env-skill"],
          projectSettingsOverrides: {
            [projectId]: {
              defaultActivePromptSkills: ["project-skill"],
              activePromptSkillsByDriver: driverPins({
                claudeAgent: ["claude-skill"],
                omlx: ["omlx-skill"],
              }),
            },
          },
        });
        const layer = ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              settingsLayer,
              Layer.mock(ProviderRegistry)({
                getProviders: Effect.succeed(providers),
                refreshWorkspaceSnapshot: () => Effect.succeed(providers),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: (id) =>
                  Effect.succeed({
                    id,
                    projectId,
                    worktreePath: null,
                    activePromptSkills: undefined,
                    activePromptsReset: false,
                  } as unknown as OrchestrationV2AppThread),
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: () =>
                  Effect.succeed(
                    Option.some({
                      id: projectId,
                      workspaceRoot: root,
                    }) as never,
                  ),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;

          // Distinct driver overrides for Claude and oMLX on the same project.
          const claudeBlock = yield* service.forTurn({
            appThread: { id: threadId, projectId },
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cwd: root,
            conversationHasEarlierTurns: false,
          });
          assert.include(claudeBlock!, "Claude rule.");
          assert.notInclude(claudeBlock!, "oMLX rule.");
          assert.notInclude(claudeBlock!, "Project rule.");

          const omlxBlock = yield* service.forTurn({
            appThread: { id: threadId, projectId },
            instanceId: omlxInstanceId,
            driver: ProviderDriverKind.make("omlx"),
            cwd: root,
            conversationHasEarlierTurns: false,
          });
          assert.include(omlxBlock!, "oMLX rule.");
          assert.notInclude(omlxBlock!, "Claude rule.");

          // Thread override outranks driver override.
          const threadBlock = yield* service.forTurn({
            appThread: { id: threadId, projectId, activePromptSkills: ["thread-skill"] },
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cwd: root,
            conversationHasEarlierTurns: false,
          });
          assert.include(threadBlock!, "Thread rule.");
          assert.notInclude(threadBlock!, "Claude rule.");

          // Absent driver skips driver-specific inheritance and falls back to project default.
          const unboundBlock = yield* service.forTurn({
            appThread: { id: threadId, projectId },
            instanceId: claudeInstanceId,
            cwd: root,
            conversationHasEarlierTurns: false,
          });
          assert.include(unboundBlock!, "Project rule.");
          assert.notInclude(unboundBlock!, "Claude rule.");

          // Driver without an override falls back to project default.
          const codexBlock = yield* service.forTurn({
            appThread: { id: threadId, projectId },
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("codex"),
            cwd: root,
            conversationHasEarlierTurns: false,
          });
          assert.include(codexBlock!, "Project rule.");

          // Pull path mirrors the same driver vs absent-driver inheritance.
          const pullClaude = yield* service.forThread({
            threadId,
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
          });
          assert.deepEqual(pullClaude, ["claude-skill"]);

          const pullUnbound = yield* service.forThread({
            threadId,
            instanceId: claudeInstanceId,
          });
          assert.deepEqual(pullUnbound, ["project-skill"]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "revokes on paused driver override and explicit empty driver override (C-8), and suppresses driver pins under policy lock",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-c8-" });
        const review = yield* writeSkill(root, "review", "Review rule.");
        const policySkill = yield* writeSkill(root, "policy-skill", "Policy rule.");
        const skills: ReadonlyArray<ServerProviderSkill> = [
          { name: "review", path: review.file, enabled: true },
          { name: "policy-skill", path: policySkill.file, enabled: true },
        ];
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const providers = [
          makeDriverProvider({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            skills,
            cwd: root,
          }),
        ];

        const runWithSettings = (
          settingsOverrides: Parameters<typeof ServerSettings.layerTest>[0],
        ) =>
          ActivePrompts.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest(settingsOverrides),
                Layer.mock(ProviderRegistry)({
                  getProviders: Effect.succeed(providers),
                  refreshWorkspaceSnapshot: () => Effect.succeed(providers),
                }),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      projectId,
                      worktreePath: null,
                      activePromptSkills: undefined,
                      activePromptsReset: false,
                    } as unknown as OrchestrationV2AppThread),
                }),
                Layer.mock(ProjectStore.ProjectStoreV2)({
                  get: () =>
                    Effect.succeed(
                      Option.some({
                        id: projectId,
                        workspaceRoot: root,
                      }) as never,
                    ),
                }),
              ),
            ),
          );

        // C-8 case 1: Paused (activePromptsEnabled: false) with non-empty driver override
        // and empty project/env defaults still revokes on both push and pull.
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const push = yield* service.forTurn({
            appThread: { id: threadId, projectId },
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cwd: root,
            conversationHasEarlierTurns: false,
          });
          assert.equal(push, renderActivePromptsBlock([]));
          const pull = yield* service.forThread({
            threadId,
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
          });
          assert.deepEqual(pull, []);
        }).pipe(
          Effect.provide(
            runWithSettings({
              activePromptsEnabled: false,
              defaultActivePromptSkills: [],
              projectSettingsOverrides: {
                [projectId]: {
                  activePromptSkillsByDriver: driverPins({
                    claudeAgent: ["review"],
                  }),
                },
              },
            }),
          ),
        );

        // C-8 case 2: Enabled with explicit empty driver override `[]` revokes even when
        // conversationHasEarlierTurns is false and active prompts never applied before.
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const push = yield* service.forTurn({
            appThread: { id: threadId, projectId },
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cwd: root,
            conversationHasEarlierTurns: false,
          });
          assert.equal(push, renderActivePromptsBlock([]));
          const pull = yield* service.forThread({
            threadId,
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
          });
          assert.deepEqual(pull, []);
        }).pipe(
          Effect.provide(
            runWithSettings({
              activePromptsEnabled: true,
              defaultActivePromptSkills: ["review"],
              projectSettingsOverrides: {
                [projectId]: {
                  defaultActivePromptSkills: ["review"],
                  activePromptSkillsByDriver: driverPins({
                    claudeAgent: [],
                  }),
                },
              },
            }),
          ),
        );

        // Managed Policy lock hides activePromptSkillsByDriver from effective settings so
        // the locked default applies instead of the stored driver override.
        const compiled = makeManagedSettings({
          defaultActivePromptSkills: { value: ["policy-skill"], locked: true },
        });
        assert.equal(compiled._tag, "Valid");
        if (compiled._tag !== "Valid") return;
        const lockedEffective = compiled.settings.applyLocks({
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          projectSettingsOverrides: {
            [projectId]: {
              activePromptSkillsByDriver: driverPins({
                claudeAgent: ["review"],
              }),
            },
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;
          const block = yield* service.forTurn({
            appThread: { id: threadId, projectId },
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cwd: root,
            conversationHasEarlierTurns: false,
          });
          assert.include(block!, "Policy rule.");
          assert.notInclude(block!, "Review rule.");
        }).pipe(Effect.provide(runWithSettings(lockedEffective)));
      }),
  );

  it.effect(
    "uses admitted driver for pull-only routing and keeps piDurable storage-only without recording applied state",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-admitted-" });
        const review = yield* writeSkill(root, "review", "Review rule.");
        const skills: ReadonlyArray<ServerProviderSkill> = [
          { name: "review", path: review.file, enabled: true },
        ];
        const reconfiguredInstanceId = ProviderInstanceId.make("reconfigured");
        // Registry claims this instance is currently `omp` (pull-only), while an already-admitted
        // `claudeAgent` turn should still push and an admitted `omp` turn should still pull.
        const providers = [
          makeDriverProvider({
            instanceId: reconfiguredInstanceId,
            driver: ProviderDriverKind.make("omp"),
            skills,
            cwd: root,
          }),
        ];
        const layer = ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                activePromptsEnabled: true,
                projectSettingsOverrides: {
                  [projectId]: {
                    activePromptSkillsByDriver: driverPins({
                      piDurable: ["review"],
                      claudeAgent: ["review"],
                      omp: ["review"],
                    }),
                  },
                },
              }),
              Layer.mock(ProviderRegistry)({
                getProviders: Effect.succeed(providers),
                refreshWorkspaceSnapshot: () => Effect.succeed(providers),
                workspaceSkillInventory: () => Effect.succeed({ outcome: "unsupported" } as const),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: (id) =>
                  Effect.succeed({
                    id,
                    projectId,
                    worktreePath: null,
                    activePromptSkills: undefined,
                    activePromptsReset: false,
                  } as unknown as OrchestrationV2AppThread),
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: () =>
                  Effect.succeed(
                    Option.some({
                      id: projectId,
                      workspaceRoot: root,
                    }) as never,
                  ),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;

          // piDurable is storage-only: neither push nor pull delivers or revokes, and it does
          // not flip appliedOnEnvironment.
          assert.isUndefined(
            yield* service.forTurn({
              appThread: { id: threadId, projectId },
              instanceId: reconfiguredInstanceId,
              driver: ProviderDriverKind.make("piDurable"),
              cwd: root,
              conversationHasEarlierTurns: true,
            }),
          );
          assert.isUndefined(
            yield* service.forThread({
              threadId,
              instanceId: reconfiguredInstanceId,
              driver: ProviderDriverKind.make("piDurable"),
            }),
          );

          // Confirm piDurable did NOT mark appliedOnEnvironment: an unpinned resumed turn for a
          // driver without pins still receives undefined (no spurious revocation).
          assert.isUndefined(
            yield* service.forTurn({
              appThread: { id: threadId, projectId },
              instanceId: reconfiguredInstanceId,
              driver: ProviderDriverKind.make("codex"),
              cwd: root,
              conversationHasEarlierTurns: true,
            }),
          );

          // Admitted pull-only driver (`omp`) skips push delivery in forTurn...
          assert.isUndefined(
            yield* service.forTurn({
              appThread: { id: threadId, projectId },
              instanceId: reconfiguredInstanceId,
              driver: ProviderDriverKind.make("omp"),
              cwd: root,
              conversationHasEarlierTurns: false,
            }),
          );
          // ...while admitted push driver (`claudeAgent`) pushes even though registry says `omp`.
          const pushed = yield* service.forTurn({
            appThread: { id: threadId, projectId },
            instanceId: reconfiguredInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cwd: root,
            conversationHasEarlierTurns: false,
          });
          assert.include(pushed!, "Review rule.");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "blocks protected roots and deterministic ancestor swaps across forTurn, readSkill, writeSkill, createSkill, and deleteSkill while allowing ordinary hard links",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-l2-" }),
        );
        const workspace = path.join(root, "workspace");
        const home = path.join(root, "home");
        const baseDir = path.join(root, ".t3");
        const serverConfigLayer = ServerConfig.layerTest(workspace, baseDir).pipe(
          Layer.provide(NodeServices.layer),
        );
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(serverConfigLayer));
        const protectedDir = path.join(config.stateDir, "secret-request-files");
        const privateKeysDir = path.join(config.baseDir, "private-keys");
        yield* fs.makeDirectory(workspace, { recursive: true });
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(protectedDir, { recursive: true });
        yield* fs.makeDirectory(privateKeysDir, { recursive: true });

        // 1. Ordinary hard-linked skill inside workspace must still work.
        const ordinarySrc = path.join(workspace, "ordinary-src.md");
        const ordinaryDir = path.join(workspace, ".claude", "skills", "ordinary");
        const ordinarySkillFile = path.join(ordinaryDir, "SKILL.md");
        yield* fs.makeDirectory(ordinaryDir, { recursive: true });
        yield* fs.writeFileString(ordinarySrc, "---\nname: ordinary\n---\nOrdinary body.\n");
        yield* fs.link(ordinarySrc, ordinarySkillFile);

        // 2. Protected files and a symlink alias to a protected file.
        const protectedSkill = path.join(protectedDir, "SKILL.md");
        const privateKeySkill = path.join(privateKeysDir, "SKILL.md");
        yield* fs.writeFileString(
          protectedSkill,
          "---\nname: secret\n---\nPROTECTED_SKILL_SECRET\n",
        );
        yield* fs.writeFileString(privateKeySkill, "---\nname: key\n---\nPRIVATE_KEY_SECRET\n");
        const aliasDir = path.join(workspace, ".claude", "skills", "aliased");
        const aliasedSkillFile = path.join(aliasDir, "SKILL.md");
        yield* fs.makeDirectory(aliasDir, { recursive: true });
        yield* fs.symlink(protectedSkill, aliasedSkillFile);

        // 3. Race target: swapped right before NodeFSP.open.
        const raceSub = path.join(workspace, ".claude", "skills", "raced");
        const raceParked = path.join(workspace, ".claude", "skills", "raced-parked");
        const raceSkillFile = path.join(raceSub, "SKILL.md");
        yield* fs.makeDirectory(raceSub, { recursive: true });
        yield* fs.writeFileString(raceSkillFile, "---\nname: raced\n---\nSafe raced body.\n");
        const canonicalRaceFile = yield* fs.realPath(raceSkillFile);

        const projectId = ProjectId.make("project-active-prompts-l2");
        const skills: ReadonlyArray<ServerProviderSkill> = [
          { name: "ordinary", path: ordinarySkillFile, enabled: true, scope: "project" },
          { name: "protected-req", path: protectedSkill, enabled: true, scope: "project" },
          { name: "protected-key", path: privateKeySkill, enabled: true, scope: "project" },
          { name: "aliased", path: aliasedSkillFile, enabled: true, scope: "project" },
          { name: "raced", path: raceSkillFile, enabled: true, scope: "project" },
        ];
        const providers = [makeProvider({ skills, workspace: { cwd: workspace, skills } })];
        const layer = ActivePrompts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              serverConfigLayer,
              ServerSettings.layerTest({ activePromptsEnabled: true }),
              Layer.succeed(HostProcess.HomeDirectory, home),
              Layer.succeed(HostProcess.Environment, { HOME: home }),
              Layer.mock(KnownWorkspaces)({
                contains: (candidate) => Effect.succeed(candidate === workspace),
              }),
              Layer.mock(ProviderRegistry)({
                getProviders: Effect.succeed(providers),
                refreshInstance: () => Effect.succeed(providers),
                refreshWorkspaceSnapshot: () => Effect.succeed(providers),
                invalidateWorkspaceCatalogs: () => Effect.void,
                personalSkillReaders: () => Effect.succeed(new Set()),
                workspaceSkillInventory: () =>
                  Effect.succeed({
                    outcome: "current" as const,
                    snapshot: providers[0]?.workspaceSnapshots?.[0],
                  }),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: (id) =>
                  Effect.succeed({
                    id,
                    projectId,
                    worktreePath: null,
                    activePromptSkills: undefined,
                    activePromptsReset: false,
                  } as unknown as OrchestrationV2AppThread),
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: () =>
                  Effect.succeed(
                    Option.some({
                      id: projectId,
                      workspaceRoot: workspace,
                    }) as never,
                  ),
              }),
            ),
          ),
        );

        const nativeFsp = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );

        yield* Effect.gen(function* () {
          const service = yield* ActivePrompts.ActivePrompts;

          // Ordinary hard-linked skill reads and delivers cleanly.
          const ordinaryRead = yield* service.readSkill({
            instanceId,
            cwd: workspace,
            skillName: "ordinary",
          });
          assert.isTrue(ordinaryRead.found);
          assert.include(ordinaryRead.body ?? "", "Ordinary body.");

          // Direct protected roots and hard-link alias must fail readSkill and deliver nothing in forTurn.
          for (const skillName of ["protected-req", "protected-key", "aliased"] as const) {
            const read = yield* service.readSkill({ instanceId, cwd: workspace, skillName });
            assert.equal(
              read.unavailableReason,
              "unreadable",
              `readSkill should refuse ${skillName}`,
            );
            assert.isNull(read.rawContent);
            assert.isNull(read.body);
          }
          const block = yield* service.forTurn({
            appThread: {
              id: threadId,
              projectId,
              activePromptSkills: ["ordinary", "protected-req", "protected-key", "aliased"],
            },
            instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cwd: workspace,
            conversationHasEarlierTurns: false,
          });
          assert.include(block ?? "", "Ordinary body.");
          assert.notInclude(block ?? "", "PROTECTED_SKILL_SECRET");
          assert.notInclude(block ?? "", "PRIVATE_KEY_SECRET");

          // Read valid race skill once to obtain its revision/fileId before injecting swap.
          const initialRaceRead = yield* service.readSkill({
            instanceId,
            cwd: workspace,
            skillName: "raced",
          });
          assert.isTrue(initialRaceRead.found);

          // Swap right before NodeFSP.open during readSkill -> refused.
          let swappedForRead = false;
          const readSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (target, ...rest) => {
            if (!swappedForRead && String(target) === canonicalRaceFile) {
              swappedForRead = true;
              await nativeFsp.rename(raceSub, raceParked);
              await nativeFsp.symlink(protectedDir, raceSub, "junction");
            }
            return nativeFsp.open(target, ...rest);
          });
          const restoreRace = Effect.suspend(() =>
            Effect.gen(function* () {
              readSpy.mockRestore();
              if (swappedForRead) {
                yield* fs.remove(raceSub, { force: true }).pipe(Effect.ignore);
                yield* fs.rename(raceParked, raceSub).pipe(Effect.ignore);
              }
            }),
          );
          const racedRead = yield* service
            .readSkill({ instanceId, cwd: workspace, skillName: "raced" })
            .pipe(Effect.ensuring(restoreRace));
          assert.isTrue(swappedForRead);
          assert.equal(racedRead.unavailableReason, "unreadable");
          assert.isNull(racedRead.rawContent);
          assert.isNull(racedRead.body);

          // Swap right before NodeFSP.open during writeSkill -> conflict, protectedSkill untouched.
          let swappedForWrite = false;
          const writeSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (target, ...rest) => {
            if (!swappedForWrite && String(target) === canonicalRaceFile) {
              swappedForWrite = true;
              await nativeFsp.rename(raceSub, raceParked);
              await nativeFsp.symlink(protectedDir, raceSub, "junction");
            }
            return nativeFsp.open(target, ...rest);
          });
          const restoreWriteRace = Effect.suspend(() =>
            Effect.gen(function* () {
              writeSpy.mockRestore();
              if (swappedForWrite) {
                yield* fs.remove(raceSub, { force: true }).pipe(Effect.ignore);
                yield* fs.rename(raceParked, raceSub).pipe(Effect.ignore);
              }
            }),
          );
          const writeError = yield* service
            .writeSkill({
              instanceId,
              cwd: workspace,
              skillName: "raced",
              expectedRevision: initialRaceRead.revision!,
              expectedFileId: initialRaceRead.fileId!,
              content: "OVERWRITTEN_BY_RACE",
            })
            .pipe(Effect.flip, Effect.ensuring(restoreWriteRace));
          assert.isTrue(swappedForWrite);
          assert.equal(writeError.code, "conflict");
          assert.include(yield* fs.readFileString(protectedSkill), "PROTECTED_SKILL_SECRET");

          // R-L2-B: Swap right before openCheckedDirectory during createSkill leaves swap target untouched.
          if (HostProcess.Platform.defaultValue() !== "win32") {
            const outsideCreate = path.join(root, "outside-create");
            yield* fs.makeDirectory(outsideCreate, { recursive: true });
            const skillsDir = yield* fs.realPath(path.join(workspace, ".claude", "skills"));
            const parkedSkills = path.join(workspace, ".claude", "skills-parked");
            let swappedCreate = false;
            const createSpy = vi
              .spyOn(NodeFSP, "open")
              .mockImplementation(async (target, ...rest) => {
                if (!swappedCreate && String(target) === skillsDir) {
                  swappedCreate = true;
                  await nativeFsp.rename(skillsDir, parkedSkills);
                  await nativeFsp.symlink(outsideCreate, skillsDir);
                }
                return nativeFsp.open(target, ...rest);
              });
            const restoreCreate = Effect.suspend(() =>
              Effect.gen(function* () {
                createSpy.mockRestore();
                if (swappedCreate) {
                  yield* fs.remove(skillsDir, { force: true }).pipe(Effect.ignore);
                  yield* fs.rename(parkedSkills, skillsDir).pipe(Effect.ignore);
                }
              }),
            );
            const createError = yield* service
              .createSkill({
                instanceId,
                cwd: workspace,
                scope: "project",
                name: "swapped-skill",
                description: "must not escape",
                body: "Body",
              })
              .pipe(Effect.flip, Effect.ensuring(restoreCreate));
            assert.isTrue(swappedCreate);
            assert.equal(createError.code, "not_editable");
            assert.deepEqual(yield* fs.readDirectory(outsideCreate), []);
            assert.isFalse(yield* fs.exists(path.join(skillsDir, "swapped-skill")));

            // R-L2-B: Swap right before openCheckedDirectory during deleteSkill leaves swap target untouched.
            const canonicalRaceDir = yield* fs.realPath(raceSub);
            let swappedDelete = false;
            const deleteSpy = vi
              .spyOn(NodeFSP, "open")
              .mockImplementation(async (target, ...rest) => {
                if (!swappedDelete && String(target) === canonicalRaceDir) {
                  swappedDelete = true;
                  await nativeFsp.rename(raceSub, raceParked);
                  await nativeFsp.symlink(protectedDir, raceSub);
                }
                return nativeFsp.open(target, ...rest);
              });
            const restoreDelete = Effect.suspend(() =>
              Effect.gen(function* () {
                deleteSpy.mockRestore();
                if (swappedDelete) {
                  yield* fs.remove(raceSub, { force: true }).pipe(Effect.ignore);
                  yield* fs.rename(raceParked, raceSub).pipe(Effect.ignore);
                }
              }),
            );
            const deleteError = yield* service
              .deleteSkill({
                instanceId,
                cwd: workspace,
                skillName: "raced",
                expectedFileId: initialRaceRead.fileId!,
              })
              .pipe(Effect.flip, Effect.ensuring(restoreDelete));
            assert.isTrue(swappedDelete);
            assert.equal(deleteError.code, "conflict");
            assert.include(yield* fs.readFileString(protectedSkill), "PROTECTED_SKILL_SECRET");
          }
        }).pipe(Effect.provide(layer));
      }),
  );
});
