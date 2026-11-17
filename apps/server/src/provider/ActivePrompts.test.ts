import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerSettings as ServerSettingsValue,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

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

  it.effect("keeps a live session's active prompts current when pins or Labs change", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-active-prompts-" });
      const review = yield* writeSkill(root, "review", "Always check the tests.");
      const providers = [
        makeProvider({ skills: [{ name: "review", path: review.file, enabled: true }] }),
      ];
      let enabled = true;
      const changes = yield* PubSub.unbounded<ServerSettingsValue>();
      const synced = yield* Queue.unbounded<string | undefined>();
      const layer = ActivePrompts.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.sync(() => ({
                ...DEFAULT_SERVER_SETTINGS,
                activePromptsEnabled: enabled,
              })),
              subscribeChanges: PubSub.subscribe(changes).pipe(
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            }),
            Layer.mock(ProviderRegistry)({
              getProviders: Effect.succeed(providers),
              refreshWorkspaceSnapshot: () => Effect.succeed(providers),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ActivePrompts.ActivePrompts;
        const first = yield* service.forTurn({
          appThread: { id: threadId, activePromptSkills: ["review"] },
          instanceId,
          cwd: null,
          syncLive: (text) => Queue.offer(synced, text),
        });
        assert.include(first!, "Always check the tests.");

        // A pin change between turns reaches the session before its next native start.
        yield* service.syncThread({ id: threadId, activePromptSkills: [] });
        assert.include((yield* Queue.take(synced))!, "Earlier active prompts no longer apply.");
        yield* service.syncThread({ id: threadId, activePromptSkills: ["review"] });
        assert.include((yield* Queue.take(synced))!, "Always check the tests.");

        // Labs off revokes the pins without sending bodies; on again restores them.
        enabled = false;
        yield* PubSub.publish(changes, { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: false });
        const revoked = yield* Queue.take(synced);
        assert.include(revoked!, "Earlier active prompts no longer apply.");
        assert.notInclude(revoked!, "Always check the tests.");
        enabled = true;
        yield* PubSub.publish(changes, { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: true });
        assert.include((yield* Queue.take(synced))!, "Always check the tests.");

        // A thread whose next turn runs on a session without live sync is no longer tracked.
        yield* service.forTurn({
          appThread: { id: threadId, activePromptSkills: ["review"] },
          instanceId,
          cwd: null,
        });
        yield* service.syncThread({ id: threadId, activePromptSkills: [] });
        assert.equal(yield* Queue.size(synced), 0);
      }).pipe(Effect.provide(layer));
    }),
  );
});

it("cuts long skills and leaves out skills past the total cap", () => {
  const long = "x".repeat(ActivePrompts.ACTIVE_PROMPT_SKILL_MAX_CHARS + 10);
  const short = "y".repeat(100);
  const block = ActivePrompts.renderActivePromptsBlock([
    { name: "a", path: "/a/SKILL.md", body: long },
    { name: "b", path: "/b/SKILL.md", body: long },
    { name: "c", path: "/c/SKILL.md", body: long },
    { name: "d", path: "/d/SKILL.md", body: short },
  ]);
  assert.include(block, "[Truncated. Read /a/SKILL.md for the rest.]");
  assert.notInclude(block, '<active_prompt skill="b"');
  assert.include(block, 'Left out for size; read their SKILL.md when relevant: "b", "c".');
  // A short skill after a left-out one still fits.
  assert.include(block, '<active_prompt skill="d"');
  assert.isAtMost(block.length, ActivePrompts.ACTIVE_PROMPTS_TOTAL_MAX_CHARS + 2_000);
});
