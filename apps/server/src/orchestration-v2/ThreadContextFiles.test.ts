// @effect-diagnostics nodeBuiltinImport:off -- Temporary fixture setup for ThreadContextFiles service tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadContextFilesListError,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import type { DriverContextFilesDeclaration } from "@t3tools/provider-core/server/contextFiles";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { CodexDriver } from "../provider/Drivers/CodexDriver.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadContextFiles from "./ThreadContextFiles.ts";

async function writeFixtureFile(filePath: string, content: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, content, "utf8");
}

const withTempFixture = <A, E, R>(fn: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-thread-ctx-"));
      return NodeFSP.realpath(dir);
    }),
    fn,
    (dir) =>
      Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })).pipe(Effect.ignore),
  );

const threadId = ThreadId.make("thread-1");
const projectId = ProjectId.make("project-1");
const instanceId = ProviderInstanceId.make("codex-default");

function makeThread(overrides: Partial<OrchestrationV2AppThread> = {}): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId,
    title: "Context files test",
    modelSelection: {
      provider: ProviderDriverKind.make("codex"),
      instanceId,
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    deletedAt: null,
    ...overrides,
  } as OrchestrationV2AppThread;
}

function makeProject(workspaceRoot: string): ProjectStore.ProjectRow {
  return {
    projectId,
    title: "Test Project",
    hasCustomTitle: false,
    workspaceRoot,
    scripts: [],
    deletedAt: null,
  } as unknown as ProjectStore.ProjectRow;
}

function makeInstance(input: {
  readonly driverKind?: ProviderDriverKind | undefined;
  readonly contextFiles?: DriverContextFilesDeclaration | undefined;
  readonly userConfigDir?: string | undefined;
}): ProviderInstance {
  return {
    instanceId,
    driverKind: input.driverKind ?? ProviderDriverKind.make("codex"),
    enabled: true,
    ...(input.contextFiles === undefined ? {} : { contextFiles: input.contextFiles }),
    ...(input.userConfigDir === undefined
      ? {}
      : { contextFilesConfig: { userConfigDir: input.userConfigDir } }),
  } as unknown as ProviderInstance;
}

function makeServiceLayer(input: {
  readonly thread: OrchestrationV2AppThread | null;
  readonly project: ProjectStore.ProjectRow | null;
  readonly instance: ProviderInstance | undefined;
  readonly homeDirectory: string;
}) {
  const projectionLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThread: (id) =>
      input.thread !== null && input.thread.id === id
        ? Effect.succeed(input.thread)
        : Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id })),
  });
  const projectLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () => Effect.succeed(Option.fromNullishOr(input.project)),
  });
  const registryLayer = Layer.mock(ProviderInstanceRegistry)({
    getInstance: (id) => Effect.succeed(id === instanceId ? input.instance : undefined),
  });
  return ThreadContextFiles.layer.pipe(
    Layer.provide(Layer.mergeAll(projectionLayer, projectLayer, registryLayer)),
    Layer.provide(NodeServices.layer),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, input.homeDirectory)),
  );
}

describe("ThreadContextFiles", () => {
  it.effect("uses the worktree when present and falls back when it is missing or a link", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const hasDescriptorLookups = (yield* HostProcess.Platform) === "linux";
        const home = NodePath.join(root, "home");
        const projectRoot = NodePath.join(root, "project");
        const worktree = NodePath.join(root, "worktree");
        const customCodexHome = NodePath.join(home, "custom-codex");

        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(projectRoot, ".git"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(worktree, ".git"), { recursive: true });
          await writeFixtureFile(NodePath.join(projectRoot, "AGENTS.md"), "project root agents");
          await writeFixtureFile(NodePath.join(worktree, "AGENTS.md"), "worktree agents");
          await writeFixtureFile(NodePath.join(customCodexHome, "AGENTS.md"), "custom home agents");
        });

        const instance = makeInstance({
          driverKind: CodexDriver.driverKind,
          contextFiles: CodexDriver.contextFiles,
          userConfigDir: customCodexHome,
        });
        const thread = makeThread({ worktreePath: worktree });
        const project = makeProject(projectRoot);

        const liveWorktreeResult = yield* Effect.flatMap(
          ThreadContextFiles.ThreadContextFiles,
          (service) => service.list(threadId, { includeHostEntries: true }),
        ).pipe(
          Effect.provide(makeServiceLayer({ thread, project, instance, homeDirectory: home })),
        );

        expect(liveWorktreeResult.driver).toBe("codex");
        expect(liveWorktreeResult.cwd).toBe(worktree);
        expect(liveWorktreeResult.ruleUnknown).toBe(true);
        expect(liveWorktreeResult.unavailableReason).toBeUndefined();
        expect(liveWorktreeResult.files.map((file) => [file.scope, file.path])).toEqual([
          ["user", "~/custom-codex/AGENTS.md"],
          ["cwd", NodePath.join(worktree, "AGENTS.md")],
        ]);
        expect(liveWorktreeResult.hostEntriesWithheld).toBe(false);
        expect(liveWorktreeResult.files.every((file) => !("sha256Prefix" in file))).toBe(true);

        const listWithoutHostEntries = Effect.flatMap(
          ThreadContextFiles.ThreadContextFiles,
          (service) => service.list(threadId),
        ).pipe(
          Effect.provide(makeServiceLayer({ thread, project, instance, homeDirectory: home })),
        );
        yield* Effect.promise(() => NodeFSP.rm(worktree, { recursive: true, force: true }));
        const fallbackResult = yield* listWithoutHostEntries;

        expect(fallbackResult.cwd).toBe(projectRoot);
        expect(fallbackResult.unavailableReason).toBe(
          hasDescriptorLookups ? undefined : "unsupported-platform",
        );
        expect(fallbackResult.files.map((file) => [file.scope, file.path])).toEqual(
          hasDescriptorLookups ? [["cwd", NodePath.join(projectRoot, "AGENTS.md")]] : [],
        );
        expect(fallbackResult.hostEntriesWithheld).toBe(true);
        yield* Effect.promise(() => NodeFSP.symlink(customCodexHome, worktree, "dir"));
        expect(yield* listWithoutHostEntries).toEqual(fallbackResult);
      }),
    ),
  );

  it.effect("reads the declaration attached to the provider instance directly", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const supported = (yield* HostProcess.Platform) === "linux";
        const home = NodePath.join(root, "home");
        const projectRoot = NodePath.join(root, "project");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(home, { recursive: true });
          await writeFixtureFile(NodePath.join(projectRoot, "CUSTOM_RULES.md"), "custom rule");
        });

        const customDeclaration: DriverContextFilesDeclaration = {
          status: "known",
          rules: [{ scope: "cwd", pattern: { kind: "file", relativePath: "CUSTOM_RULES.md" } }],
          precedence: ["cwd"],
          sizeLimit: { kind: "none" },
        };

        const result = yield* Effect.flatMap(ThreadContextFiles.ThreadContextFiles, (service) =>
          service.list(threadId),
        ).pipe(
          Effect.provide(
            makeServiceLayer({
              thread: makeThread(),
              project: makeProject(projectRoot),
              instance: makeInstance({ contextFiles: customDeclaration }),
              homeDirectory: home,
            }),
          ),
        );

        expect(result.ruleUnknown).toBe(!supported);
        expect(result.unavailableReason).toBe(supported ? undefined : "unsupported-platform");
        expect(result.files.map(({ path }) => path)).toEqual(
          supported ? [NodePath.join(projectRoot, "CUSTOM_RULES.md")] : [],
        );
      }),
    ),
  );

  it.effect(
    "fails with typed reasons when the thread, provider, or workspace cannot be resolved",
    () =>
      withTempFixture((root) =>
        Effect.gen(function* () {
          const home = NodePath.join(root, "home");
          const missingDir = NodePath.join(root, "does-not-exist");
          const validDir = NodePath.join(root, "valid");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(home, { recursive: true });
            await NodeFSP.mkdir(validDir, { recursive: true });
          });

          const deletedThread = makeThread({
            deletedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
          });
          const instance = makeInstance({ contextFiles: CodexDriver.contextFiles });

          const missingThreadErr = yield* Effect.flatMap(
            ThreadContextFiles.ThreadContextFiles,
            (service) => service.list(threadId),
          ).pipe(
            Effect.provide(
              makeServiceLayer({
                thread: null,
                project: makeProject(validDir),
                instance,
                homeDirectory: home,
              }),
            ),
            Effect.flip,
          );
          expect(missingThreadErr).toEqual(
            new ThreadContextFilesListError({ threadId, reason: "thread" }),
          );

          const deletedThreadErr = yield* Effect.flatMap(
            ThreadContextFiles.ThreadContextFiles,
            (service) => service.list(threadId),
          ).pipe(
            Effect.provide(
              makeServiceLayer({
                thread: deletedThread,
                project: makeProject(validDir),
                instance,
                homeDirectory: home,
              }),
            ),
            Effect.flip,
          );
          expect(deletedThreadErr).toEqual(
            new ThreadContextFilesListError({ threadId, reason: "thread" }),
          );

          const missingProviderErr = yield* Effect.flatMap(
            ThreadContextFiles.ThreadContextFiles,
            (service) => service.list(threadId),
          ).pipe(
            Effect.provide(
              makeServiceLayer({
                thread: makeThread(),
                project: makeProject(validDir),
                instance: undefined,
                homeDirectory: home,
              }),
            ),
            Effect.flip,
          );
          expect(missingProviderErr).toEqual(
            new ThreadContextFilesListError({ threadId, reason: "provider" }),
          );

          const missingWorkspaceErr = yield* Effect.flatMap(
            ThreadContextFiles.ThreadContextFiles,
            (service) => service.list(threadId),
          ).pipe(
            Effect.provide(
              makeServiceLayer({
                thread: makeThread({ worktreePath: missingDir }),
                project: makeProject(missingDir),
                instance,
                homeDirectory: home,
              }),
            ),
            Effect.flip,
          );
          expect(missingWorkspaceErr).toEqual(
            new ThreadContextFilesListError({ threadId, reason: "workspace" }),
          );
        }),
      ),
  );
});
