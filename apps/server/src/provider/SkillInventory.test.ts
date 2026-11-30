import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SkillInventoryError,
  SkillInventoryPage,
  SkillReadFileResult,
  ThreadId,
  type OrchestrationV2AppThread,
  type ServerProvider,
  type ServerProviderSkill,
  type TaskFolder,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import inventoryFixture from "../../../../packages/contracts/src/__fixtures__/skillsS1Inventory.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import { KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import * as ActivePrompts from "./ActivePrompts.ts";
import { claudeManagedSkillRoots } from "./Drivers/ClaudeSkills.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderRegistry, type WorkspaceSkillInventory } from "./ProviderRegistry.ts";
import * as SkillInventory from "./SkillInventory.ts";

const ENV_ID = EnvironmentId.make("env-skill-test");
const OTHER_ENV_ID = EnvironmentId.make("env-other-test");
const SESSION_A = AuthSessionId.make("session-a");
const SESSION_B = AuthSessionId.make("session-b");
const FULL_SCOPES = [AuthOrchestrationReadScope, AuthFilesystemReadScope] as const;
const NARROW_SCOPES = [AuthOrchestrationReadScope] as const;
const FS_ONLY_SCOPES = [AuthFilesystemReadScope] as const;

const decodePage = Schema.decodeUnknownSync(SkillInventoryPage);
const decodeReadResult = Schema.decodeUnknownSync(SkillReadFileResult);

const makeServerConfig = (root: string, path: Path.Path) =>
  ServerConfig.ServerConfig.of({
    mode: "web",
    port: 0,
    host: undefined,
    cwd: root,
    baseDir: path.join(root, ".t3"),
    staticDir: undefined,
    devUrl: undefined,
    noBrowser: true,
    desktopBootstrapToken: undefined,
    desktopAppUpdate: false,
    desktopTelemetryControlFd: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    shellEnvironmentPrepared: false,
    stateDir: path.join(root, ".t3", "userdata"),
    dbPath: path.join(root, ".t3", "userdata", "statev2.sqlite"),
    keybindingsConfigPath: path.join(root, ".t3", "userdata", "keybindings.json"),
    settingsPath: path.join(root, ".t3", "userdata", "settings.json"),
    worktreesDir: path.join(root, ".t3", "worktrees"),
    attachmentsDir: path.join(root, ".t3", "userdata", "attachments"),
    logsDir: path.join(root, ".t3", "userdata", "logs"),
    serverLogPath: path.join(root, ".t3", "userdata", "logs", "server.log"),
    providerLogsDir: path.join(root, ".t3", "userdata", "logs", "provider"),
    providerEventLogPath: path.join(root, ".t3", "userdata", "logs", "provider", "events.log"),
    terminalLogsDir: path.join(root, ".t3", "userdata", "logs", "terminal"),
    anonymousIdPath: path.join(root, ".t3", "userdata", "anonymous-id"),
    secretsDir: path.join(root, ".t3", "userdata", "secrets"),
    serverRuntimeStatePath: path.join(root, ".t3", "userdata", "runtime-state.json"),
    environmentIdPath: path.join(root, ".t3", "userdata", "environment-id"),
    providerStatusCachePath: path.join(root, ".t3", "userdata", "provider-status-cache.json"),
    devEnablePiDurable: false,
  });

const makeProjectRow = (input: {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly trackedFolders?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
}): ProjectStore.ProjectRow => ({
  projectId: input.projectId,
  title: input.projectId,
  hasCustomTitle: false,
  workspaceRoot: input.workspaceRoot,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [...(input.trackedFolders ?? [])],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-11-30T12:00:00.000Z",
  updatedAt: "2026-11-30T12:00:00.000Z",
  deletedAt: null,
});

const makeThreadRow = (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath?: string | null;
  readonly archived?: boolean;
  readonly deleted?: boolean;
}): OrchestrationV2AppThread =>
  ({
    id: input.id,
    projectId: input.projectId,
    title: input.id,
    worktreePath: input.worktreePath ?? null,
    archivedAt: input.archived ? DateTime.nowUnsafe() : null,
    deletedAt: input.deleted ? DateTime.nowUnsafe() : null,
  }) as unknown as OrchestrationV2AppThread;

const makeProvider = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: ServerProvider["status"];
  readonly skills?: ReadonlyArray<ServerProviderSkill>;
  readonly workspaceSnapshots?: ReadonlyArray<{
    readonly cwd: string;
    readonly checkedAt?: string;
    readonly skills: ReadonlyArray<ServerProviderSkill>;
    readonly skillsPending?: true;
  }>;
}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(input.instanceId),
  driver: ProviderDriverKind.make(input.driver),
  enabled: input.enabled ?? true,
  installed: input.installed ?? true,
  version: "1.0.0",
  status: input.status ?? "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-30T12:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [...(input.skills ?? [])],
  ...(input.workspaceSnapshots === undefined
    ? {}
    : {
        workspaceSnapshots: input.workspaceSnapshots.map((snapshot) => ({
          cwd: snapshot.cwd,
          checkedAt: snapshot.checkedAt ?? "2026-11-30T12:00:00.000Z",
          slashCommands: [],
          skills: [...snapshot.skills],
          ...(snapshot.skillsPending === true ? { skillsPending: true as const } : {}),
        })),
      }),
});

const writeSkillFile = Effect.fn(function* (
  skillsRoot: string,
  folderName: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(skillsRoot, folderName);
  yield* fs.makeDirectory(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  yield* fs.writeFileString(file, content);
  return { dir, file };
});

const makeSkillInventoryHarness = (input: {
  readonly root: string;
  readonly home: string;
  readonly path: Path.Path;
  readonly environmentId?: () => EnvironmentId;
  readonly projects?: ReadonlyArray<ProjectStore.ProjectRow>;
  readonly threads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly providers?: () => ReadonlyArray<ServerProvider>;
  readonly instances?: ReadonlyArray<ProviderInstance>;
  readonly workspaceSkillInventory?: (req: {
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string | null;
  }) => WorkspaceSkillInventory;
  readonly taskFolderStore?: Partial<TaskFolderStore["Service"]>;
  readonly knownWorkspacesContains?: (realPath: string) => boolean;
  readonly providerSettings?: ServerSettings.ServerSettingsService["Service"];
  readonly environment?: NodeJS.ProcessEnv;
  readonly activePromptsLayer?: Layer.Layer<ActivePrompts.ActivePrompts>;
}) => {
  const config = makeServerConfig(input.root, input.path);
  const projectMap = new Map(
    (input.projects ?? []).map((project) => [project.projectId, project] as const),
  );
  const threadMap = new Map((input.threads ?? []).map((thread) => [thread.id, thread] as const));
  const env = input.environment ?? {
    HOME: input.home,
    ProgramFiles: input.path.join(input.root, "pf"),
  };

  const providerRegistryLayer = Layer.mock(ProviderRegistry)({
    getProviders: Effect.sync(() => (input.providers ? input.providers() : [])),
    refresh: () => Effect.die("SkillInventory must never call ProviderRegistry.refresh"),
    refreshInstance: () => Effect.die("SkillInventory must never call refreshInstance"),
    refreshMachineSkills: () => Effect.die("SkillInventory must never call refreshMachineSkills"),
    refreshWorkspaceSnapshot: () =>
      Effect.die("SkillInventory must never call refreshWorkspaceSnapshot"),
    invalidateWorkspaceCatalogs: () =>
      Effect.die("SkillInventory must never call invalidateWorkspaceCatalogs"),
    personalSkillReaders: () => Effect.succeed(new Set()),
    workspaceSkillInventory: (req) =>
      Effect.sync(() =>
        input.workspaceSkillInventory
          ? input.workspaceSkillInventory(req)
          : { outcome: "current" as const, snapshot: undefined },
      ),
  });

  const instanceRegistryLayer = Layer.mock(ProviderInstanceRegistry)({
    listInstances: Effect.succeed(input.instances ?? []),
    listUnavailable: Effect.succeed([]),
  });

  const baseDeps = Layer.mergeAll(
    Layer.succeed(ServerConfig.ServerConfig, config),
    Layer.succeed(HostProcess.HomeDirectory, input.home),
    Layer.succeed(HostProcess.Environment, env),
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.sync(() => (input.environmentId ? input.environmentId() : ENV_ID)),
    }),
    input.providerSettings !== undefined
      ? Layer.succeed(ServerSettings.ServerSettingsService, input.providerSettings)
      : ServerSettings.layerTest({ activePromptsEnabled: true }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (projectId) => {
        const row = projectMap.get(projectId);
        return Effect.succeed(row === undefined ? Option.none() : Option.some(row));
      },
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findThread: (threadId) => Effect.succeed(threadMap.get(threadId) ?? null),
    }),
    Layer.mock(TaskFolderStore)({
      findContaining: () => Effect.succeed(null),
      list: Effect.succeed([]),
      put: () => Effect.void,
      remove: () => Effect.void,
      ...input.taskFolderStore,
    }),
    Layer.mock(KnownWorkspaces)({
      contains: (realPath) =>
        Effect.succeed(
          input.knownWorkspacesContains ? input.knownWorkspacesContains(realPath) : false,
        ),
    }),
    providerRegistryLayer,
    instanceRegistryLayer,
  );

  const activePromptsLayer =
    input.activePromptsLayer ?? ActivePrompts.layer.pipe(Layer.provide(baseDeps));
  return SkillInventory.layer.pipe(Layer.provide(Layer.mergeAll(baseDeps, activePromptsLayer)));
};

it.layer(NodeServices.layer)("SkillInventory", (it) => {
  it.effect(
    "enforces scope gates and runs narrow orchestration:read with zero filesystem I/O and zero probes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-narrow-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projectId = ProjectId.make("proj-narrow");
        const threadId = ThreadId.make("thread-narrow");
        const scratchProjectId = ProjectId.make("proj-scratch");
        const scratchThreadId = ThreadId.make("thread-scratch");
        const scratchRoot = scratchFolderRoot(path.join(root, ".t3"), path);

        const codexProvider = makeProvider({
          instanceId: "codex",
          driver: "codex",
          skills: [
            {
              name: "personal-skill",
              path: path.join(home, ".agents", "skills", "personal-skill", "SKILL.md"),
              enabled: true,
              scope: "user",
            },
          ],
          workspaceSnapshots: [
            {
              cwd: repoDir,
              skills: [
                {
                  name: "review",
                  path: path.join(repoDir, ".agents", "skills", "review", "SKILL.md"),
                  enabled: true,
                  scope: "project",
                },
              ],
            },
          ],
        });

        const forbiddenFs = Layer.mock(FileSystem.FileSystem)({
          lstat: () => Effect.die("narrow tier must not call lstat"),
          stat: () => Effect.die("narrow tier must not call stat"),
          realPath: () => Effect.die("narrow tier must not call realPath"),
          readFile: () => Effect.die("narrow tier must not call readFile"),
          readFileString: () => Effect.die("narrow tier must not call readFileString"),
          readDirectory: () => Effect.die("narrow tier must not call readDirectory"),
          open: () => Effect.die("narrow tier must not call open"),
          exists: () => Effect.die("narrow tier must not call exists"),
        });

        const baseLayer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [
            makeProjectRow({ projectId, workspaceRoot: repoDir }),
            makeProjectRow({ projectId: scratchProjectId, workspaceRoot: scratchRoot }),
          ],
          threads: [
            makeThreadRow({ id: threadId, projectId }),
            makeThreadRow({ id: scratchThreadId, projectId: scratchProjectId }),
          ],
          providers: () => [codexProvider],
          activePromptsLayer: ActivePrompts.layerEmpty,
        }).pipe(Layer.provide(forbiddenFs));

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;

          // Filesystem-only client cannot enter either RPC.
          const fsOnlyList = yield* Effect.flip(
            service.listInventory(
              { target: { kind: "environment" } },
              { sessionId: SESSION_A, scopes: FS_ONLY_SCOPES },
            ),
          );
          assert.strictEqual(fsOnlyList._tag, "EnvironmentAuthorizationError");
          assert.strictEqual(fsOnlyList.requiredScope, AuthOrchestrationReadScope);

          const fsOnlyRead = yield* Effect.flip(
            service.readFile(
              {
                target: { kind: "environment" },
                snapshotId: inventoryFixture.read.snapshotId,
                copyId: inventoryFixture.read.copyId,
              },
              { sessionId: SESSION_A, scopes: FS_ONLY_SCOPES },
            ),
          );
          assert.strictEqual(fsOnlyRead._tag, "EnvironmentAuthorizationError");
          assert.strictEqual(fsOnlyRead.requiredScope, AuthOrchestrationReadScope);

          // Narrow client gets checkout:"environment" on environment & scratch, checkout:"held" on project/thread.
          const envPage = decodePage(
            yield* service.listInventory(
              { target: { kind: "environment" } },
              { sessionId: SESSION_A, scopes: NARROW_SCOPES },
            ),
          );
          assert.strictEqual(envPage.checkout, "environment");
          assert.strictEqual(envPage.coverage, "partial-no-fs-read");
          assert.strictEqual(envPage.rows.length, 1);
          assert.strictEqual(envPage.rows[0]!.identityMode, "lexical");
          assert.deepStrictEqual(envPage.rows[0]!.aliases, []);

          const scratchPage = decodePage(
            yield* service.listInventory(
              { target: { kind: "thread", threadId: scratchThreadId } },
              { sessionId: SESSION_A, scopes: NARROW_SCOPES },
            ),
          );
          assert.strictEqual(scratchPage.checkout, "environment");
          assert.strictEqual(scratchPage.coverage, "partial-no-fs-read");

          const projectPage = decodePage(
            yield* service.listInventory(
              { target: { kind: "project", projectId } },
              { sessionId: SESSION_A, scopes: NARROW_SCOPES },
            ),
          );
          assert.strictEqual(projectPage.checkout, "held");
          assert.strictEqual(projectPage.coverage, "partial-no-fs-read");

          // Narrow client cannot call readFile.
          const narrowRead = yield* Effect.flip(
            service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: projectPage.snapshotId,
                copyId: projectPage.rows[0]!.copyId,
              },
              { sessionId: SESSION_A, scopes: NARROW_SCOPES },
            ),
          );
          assert.strictEqual(narrowRead._tag, "EnvironmentAuthorizationError");
          assert.strictEqual(narrowRead.requiredScope, AuthOrchestrationReadScope);
          assert.strictEqual(narrowRead.requiredPermission, AuthFilesystemReadScope);

          // Lexical-only snapshot handed to readFile after grant upgrade returns snapshot-changed.
          const upgradedRead = yield* Effect.flip(
            service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: projectPage.snapshotId,
                copyId: projectPage.rows[0]!.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.instanceOf(upgradedRead, SkillInventoryError);
          if (upgradedRead._tag === "SkillInventoryError") {
            assert.strictEqual(upgradedRead.reason, "snapshot-changed");
          }
        }).pipe(Effect.provide(baseLayer));

        // Verify empty stub layer fails closed with target-unavailable.
        yield* Effect.gen(function* () {
          const empty = yield* SkillInventory.SkillInventory;
          const listErr = yield* Effect.flip(
            empty.listInventory(
              { target: { kind: "environment" } },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(listErr._tag, "SkillInventoryError");
          const readErr = yield* Effect.flip(
            empty.readFile(
              {
                target: { kind: "environment" },
                snapshotId: inventoryFixture.read.snapshotId,
                copyId: inventoryFixture.read.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(readErr._tag, "SkillInventoryError");
        }).pipe(Effect.provide(SkillInventory.layerEmpty));
      }),
  );

  it.effect(
    "bounds 4 running and 16 queued jobs, drops empty queued jobs, handles 4s timeouts without releasing permits early, and caches late completions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-queue-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projectId = ProjectId.make("proj-queue");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(repoDir, { recursive: true });

        const totalTargets =
          SkillInventory.SKILL_INVENTORY_MAX_RUNNING_JOBS +
          SkillInventory.SKILL_INVENTORY_MAX_QUEUED_JOBS +
          3;
        const threads: Array<OrchestrationV2AppThread> = [];
        const taskFolders = new Map<string, TaskFolder>();
        const started = new Map<string, Deferred.Deferred<void>>();
        const releases = new Map<string, Deferred.Deferred<void>>();
        const callsByTarget = new Map<string, number>();

        for (let i = 0; i < totalTargets; i += 1) {
          const wtDir = path.join(root, `task-${i}`, "repo");
          yield* fs.makeDirectory(wtDir, { recursive: true });
          const threadId = ThreadId.make(`thread-${i}`);
          threads.push(makeThreadRow({ id: threadId, projectId, worktreePath: wtDir }));
          taskFolders.set(wtDir, {
            root: path.join(root, `task-${i}`),
            projectId,
            projectRoot: repoDir,
            anchor: root,
            projectPath: wtDir,
            projectIsWorktree: false,
            repositories: [],
          });
          started.set(wtDir, yield* Deferred.make<void>());
          releases.set(wtDir, yield* Deferred.make<void>());
        }

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          threads,
          taskFolderStore: {
            findContaining: (target) =>
              Effect.gen(function* () {
                const count = (callsByTarget.get(target) ?? 0) + 1;
                callsByTarget.set(target, count);
                const startedGate = started.get(target);
                if (startedGate !== undefined) yield* Deferred.succeed(startedGate, undefined);
                const releaseGate = releases.get(target);
                if (releaseGate !== undefined) yield* Deferred.await(releaseGate);
                return taskFolders.get(target) ?? null;
              }),
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const req = (index: number, refresh = false) =>
            service.listInventory(
              { target: { kind: "thread", threadId: ThreadId.make(`thread-${index}`) }, refresh },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            );

          // Start 4 running jobs.
          const runningFibers = yield* Effect.forEach([0, 1, 2, 3], (i) =>
            Effect.forkChild(req(i), { startImmediately: true }),
          );
          for (const i of [0, 1, 2, 3]) {
            yield* Deferred.await(started.get(threads[i]!.worktreePath!)!);
          }
          // Coalesce a refresh request onto already-running target 0 (must not consume another slot).
          const coalescedRefresh = yield* Effect.forkChild(req(0, true), {
            startImmediately: true,
          });

          // Enqueue 16 distinct targets (4..19).
          const queuedIndices = Array.from({ length: 16 }, (_, idx) => idx + 4);
          const queuedFibers = yield* Effect.forEach(queuedIndices, (i) =>
            Effect.forkChild(req(i), { startImmediately: true }),
          );
          assert.isFalse(yield* Deferred.isDone(started.get(threads[4]!.worktreePath!)!));

          // 21st target (index 20) is unadmitted and returns held partial-pending immediately.
          const unadmitted = yield* req(20);
          assert.strictEqual(unadmitted.coverage, "partial-pending");
          assert.strictEqual(unadmitted.checkout, "held");
          assert.strictEqual(callsByTarget.get(threads[20]!.worktreePath!) ?? 0, 0);

          // Dropping the only waiter on queued target 19 removes it from the pending queue.
          yield* Fiber.interrupt(queuedFibers[queuedFibers.length - 1]!);
          // Now target 21 is admitted into the freed 16th pending slot, filling the queue again.
          const admittedAfterDrop = yield* Effect.forkChild(req(21), { startImmediately: true });
          const unadmittedAgain = yield* req(22);
          assert.strictEqual(unadmittedAgain.coverage, "partial-pending");
          assert.strictEqual(callsByTarget.get(threads[22]!.worktreePath!) ?? 0, 0);

          // Advance TestClock by 4 seconds: running waiters time out and receive partial-pending,
          // while the 4 running fibers still hold their permits (target 4 has NOT started yet!).
          yield* TestClock.adjust(Duration.millis(SkillInventory.SKILL_INVENTORY_WAIT_MS));
          const timedOut0 = yield* Fiber.join(runningFibers[0]!);
          const timedOutCoalesced = yield* Fiber.join(coalescedRefresh);
          const timedOut21 = yield* Fiber.join(admittedAfterDrop);
          assert.strictEqual(timedOut0.coverage, "partial-pending");
          assert.strictEqual(timedOutCoalesced.coverage, "partial-pending");
          assert.strictEqual(timedOut21.coverage, "partial-pending");
          assert.isFalse(yield* Deferred.isDone(started.get(threads[4]!.worktreePath!)!));

          // Queue a fresh waiter on target 4 while all 4 running permits remain held: still queued.
          const queuedAfterTimeout = yield* Effect.forkChild(req(4), { startImmediately: true });
          assert.isFalse(yield* Deferred.isDone(started.get(threads[4]!.worktreePath!)!));

          // Releasing running job 0 finishes it into the 16-entry cache, THEN frees its permit
          // and starts target 4 via pumpQueue().
          yield* Deferred.succeed(releases.get(threads[0]!.worktreePath!)!, undefined);
          yield* Deferred.await(started.get(threads[4]!.worktreePath!)!);

          // Target 0 completed late into the 16-entry cache: next request hits cache immediately without rescanning!
          const callsBeforeCacheHit = callsByTarget.get(threads[0]!.worktreePath!)!;
          const cached0 = yield* req(0);
          assert.strictEqual(cached0.coverage, "held");
          assert.strictEqual(cached0.checkout, "worktree");
          assert.strictEqual(callsByTarget.get(threads[0]!.worktreePath!), callsBeforeCacheHit);

          // Release remaining running fibers before joining/cleaning up all waiters.
          for (let i = 1; i < totalTargets; i += 1) {
            yield* Deferred.succeed(releases.get(threads[i]!.worktreePath!)!, undefined);
          }
          const completed4 = yield* Fiber.join(queuedAfterTimeout);
          assert.strictEqual(completed4.coverage, "held");
          assert.strictEqual(completed4.checkout, "worktree");
          for (const fiber of [...runningFibers.slice(1), ...queuedFibers.slice(0, -1)]) {
            yield* Fiber.interrupt(fiber);
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "flags explicit truncation for 65 instances, 9 observations, 17 aliases, >4096 dir entries, and packs pages under 250 KiB",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-bounds-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projectId = ProjectId.make("proj-bounds");
        yield* fs.makeDirectory(path.join(home, ".agents", "skills"), { recursive: true });
        yield* fs.makeDirectory(path.join(repoDir, ".agents", "skills"), { recursive: true });

        const shared = yield* writeSkillFile(
          path.join(repoDir, ".agents", "skills"),
          "shared-skill",
          "---\nname: Shared Skill\ndescription: Shared across 9 instances and 17 aliases\n---\n\nBody\n",
        );

        // Create 17 symlink aliases inside `.agents/skills` pointing to the same canonical file.
        const aliasPaths: Array<string> = [];
        for (let i = 0; i < 17; i += 1) {
          const aliasDir = path.join(
            repoDir,
            ".agents",
            "skills",
            `alias-${String(i).padStart(2, "0")}`,
          );
          yield* fs.makeDirectory(aliasDir, { recursive: true });
          const link = path.join(aliasDir, "SKILL.md");
          yield* fs.symlink(shared.file, link);
          aliasPaths.push(link);
        }

        // Add 140 bulk skills observed by 6 instances each (~2.3 KiB/row -> >300 KiB total)
        // so a single `limit: 250` request MUST split across multiple pages under the 250 KiB cap.
        const longDesc = "d".repeat(250);
        const bulkSkills: Array<ServerProviderSkill> = [];
        for (let i = 0; i < 140; i += 1) {
          const name = `skill-${String(i).padStart(3, "0")}-${"x".repeat(200)}`;
          const written = yield* writeSkillFile(
            path.join(repoDir, ".agents", "skills"),
            `bulk-${String(i).padStart(3, "0")}`,
            `---\nname: ${name}\ndescription: ${longDesc}\n---\n`,
          );
          bulkSkills.push({
            name,
            description: longDesc,
            path: written.file,
            enabled: true,
            scope: "project",
          });
        }

        // Create 65 instances: first 9 observe the shared copy, first 6 also observe the 140 bulk copies.
        const providers: Array<ServerProvider> = [];
        for (let i = 0; i < 65; i += 1) {
          const instSkills: Array<ServerProviderSkill> = [];
          if (i < 9) {
            instSkills.push({
              name: "shared",
              path: aliasPaths[i]!,
              enabled: true,
              scope: "project",
            });
          }
          if (i < 6) {
            instSkills.push(...bulkSkills);
          }
          providers.push(
            makeProvider({
              instanceId: `inst-${String(i).padStart(2, "0")}`,
              driver: "codex",
              workspaceSnapshots: [{ cwd: repoDir, skills: instSkills }],
            }),
          );
        }

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          providers: () => providers,
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const first = decodePage(
            yield* service.listInventory(
              { target: { kind: "project", projectId }, limit: 250 },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(first.coverage, "partial-truncated");
          assert.isTrue(first.instancesTruncated);
          assert.strictEqual(first.instances.length, SkillInventory.SKILL_INVENTORY_MAX_INSTANCES);
          assert.isBelow(
            Buffer.byteLength(JSON.stringify(first), "utf8"),
            SkillInventory.SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES + 1,
          );

          const allRows = [...first.rows];
          let cursor = first.nextCursor;
          let pages = 1;
          while (cursor !== null) {
            const nextPage = decodePage(
              yield* service.listInventory(
                { target: { kind: "project", projectId }, cursor, limit: 250 },
                { sessionId: SESSION_A, scopes: FULL_SCOPES },
              ),
            );
            assert.strictEqual(nextPage.snapshotId, first.snapshotId);
            assert.strictEqual(nextPage.coverage, "partial-truncated");
            assert.isAbove(nextPage.rows.length, 0);
            assert.isBelow(
              Buffer.byteLength(JSON.stringify(nextPage), "utf8"),
              SkillInventory.SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES + 1,
            );
            allRows.push(...nextPage.rows);
            cursor = nextPage.nextCursor;
            pages += 1;
          }
          assert.isAtLeast(pages, 2);
          assert.strictEqual(allRows.length, 141);

          // Verify ascending copyId order and per-row alias/observation truncation flags.
          for (let i = 1; i < allRows.length; i += 1) {
            assert.isTrue(allRows[i - 1]!.copyId < allRows[i]!.copyId);
          }
          const sharedRow = allRows.find((row) => row.name === "shared");
          assert.isDefined(sharedRow);
          assert.strictEqual(
            sharedRow!.aliases.length,
            SkillInventory.SKILL_INVENTORY_MAX_ALIASES_PER_ROW,
          );
          assert.isTrue(sharedRow!.aliasesTruncated);
          assert.strictEqual(
            sharedRow!.observations.length,
            SkillInventory.SKILL_INVENTORY_MAX_OBSERVATIONS_PER_ROW,
          );
          assert.isTrue(sharedRow!.observationsTruncated);
        }).pipe(Effect.provide(layer));

        // Directory exceeding 4,096 entries discards its pending candidates and sets partial-truncated.
        const crowdDir = path.join(root, "crowded-repo");
        const crowdSkills = path.join(crowdDir, ".agents", "skills", "huge");
        yield* fs.makeDirectory(crowdSkills, { recursive: true });
        for (let i = 0; i <= SkillInventory.SKILL_INVENTORY_MAX_DIR_ENTRIES; i += 1) {
          yield* fs.writeFileString(path.join(crowdSkills, `e-${i}`), "");
        }
        yield* fs.writeFileString(path.join(crowdSkills, "SKILL.md"), "# Discarded\n");
        const crowdProjectId = ProjectId.make("proj-crowd");
        const crowdLayer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId: crowdProjectId, workspaceRoot: crowdDir })],
        });
        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const page = yield* service.listInventory(
            { target: { kind: "project", projectId: crowdProjectId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(page.coverage, "partial-truncated");
          assert.strictEqual(page.rows.length, 0);
        }).pipe(Effect.provide(crowdLayer));
      }),
  );

  it.effect(
    "enforces cursor authority, session/env/target binding, TTL expiry, and snapshot-changed on checkout mutation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-cursor-" }),
        );
        const home = path.join(root, "home");
        const repoA = path.join(root, "repo-a");
        const repoB = path.join(root, "repo-b");
        const projectIdA = ProjectId.make("proj-a");
        const projectIdB = ProjectId.make("proj-b");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* writeSkillFile(path.join(repoA, ".agents", "skills"), "one", "# One\n");
        yield* writeSkillFile(path.join(repoA, ".agents", "skills"), "two", "# Two\n");
        yield* fs.makeDirectory(repoB, { recursive: true });

        let activeEnvId = ENV_ID;
        let currentRootA = repoA;

        // Custom ProjectStore so we can simulate checkout root moving between page 1 and page 2.
        const dynamicLayer = SkillInventory.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerConfig.ServerConfig, makeServerConfig(root, path)),
              Layer.succeed(HostProcess.HomeDirectory, home),
              Layer.succeed(HostProcess.Environment, { HOME: home }),
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.sync(() => activeEnvId),
              }),
              ServerSettings.layerTest({ activePromptsEnabled: true }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: (id) =>
                  Effect.succeed(
                    id === projectIdA
                      ? Option.some(
                          makeProjectRow({ projectId: projectIdA, workspaceRoot: currentRootA }),
                        )
                      : id === projectIdB
                        ? Option.some(
                            makeProjectRow({ projectId: projectIdB, workspaceRoot: repoB }),
                          )
                        : Option.none(),
                  ),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                findThread: () => Effect.succeed(null),
              }),
              Layer.mock(TaskFolderStore)({
                findContaining: () => Effect.succeed(null),
              }),
              Layer.mock(KnownWorkspaces)({ contains: () => Effect.succeed(false) }),
              ActivePrompts.layerEmpty,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const p1 = yield* service.listInventory(
            { target: { kind: "project", projectId: projectIdA }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.isNotNull(p1.nextCursor);

          // refresh: true + cursor -> cursor-invalid
          const badRefresh = yield* Effect.flip(
            service.listInventory(
              {
                target: { kind: "project", projectId: projectIdA },
                cursor: p1.nextCursor!,
                refresh: true,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(badRefresh._tag, "SkillInventoryError");
          if (badRefresh._tag === "SkillInventoryError") {
            assert.strictEqual(badRefresh.reason, "cursor-invalid");
          }

          // Wrong session -> cursor-invalid
          const wrongSession = yield* Effect.flip(
            service.listInventory(
              { target: { kind: "project", projectId: projectIdA }, cursor: p1.nextCursor! },
              { sessionId: SESSION_B, scopes: FULL_SCOPES },
            ),
          );
          if (wrongSession._tag === "SkillInventoryError") {
            assert.strictEqual(wrongSession.reason, "cursor-invalid");
          }

          // Wrong target -> cursor-invalid
          const wrongTarget = yield* Effect.flip(
            service.listInventory(
              { target: { kind: "project", projectId: projectIdB }, cursor: p1.nextCursor! },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          if (wrongTarget._tag === "SkillInventoryError") {
            assert.strictEqual(wrongTarget.reason, "cursor-invalid");
          }

          // Wrong environment -> cursor-invalid
          activeEnvId = OTHER_ENV_ID;
          const wrongEnv = yield* Effect.flip(
            service.listInventory(
              { target: { kind: "project", projectId: projectIdA }, cursor: p1.nextCursor! },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          if (wrongEnv._tag === "SkillInventoryError") {
            assert.strictEqual(wrongEnv.reason, "cursor-invalid");
          }
          activeEnvId = ENV_ID;

          // Changed checkout -> snapshot-changed
          currentRootA = repoB;
          const changedCheckout = yield* Effect.flip(
            service.listInventory(
              { target: { kind: "project", projectId: projectIdA }, cursor: p1.nextCursor! },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          if (changedCheckout._tag === "SkillInventoryError") {
            assert.strictEqual(changedCheckout.reason, "snapshot-changed");
          }
          currentRootA = repoA;

          // Valid page 2 advances cleanly.
          const p2 = yield* service.listInventory(
            {
              target: { kind: "project", projectId: projectIdA },
              cursor: p1.nextCursor!,
              limit: 1,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(p2.rows.length, 1);
          assert.isNull(p2.nextCursor);
          assert.notStrictEqual(p2.rows[0]!.copyId, p1.rows[0]!.copyId);

          // Advance past 60s TTL -> cursor-expired.
          yield* TestClock.adjust(Duration.millis(SkillInventory.SKILL_INVENTORY_CACHE_TTL_MS + 1));
          const expired = yield* Effect.flip(
            service.listInventory(
              { target: { kind: "project", projectId: projectIdA }, cursor: p1.nextCursor! },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          if (expired._tag === "SkillInventoryError") {
            assert.strictEqual(expired.reason, "cursor-expired");
          }

          // Minting more than 16 snapshots evicts the oldest snapshot via bounded LRU.
          const oldest = yield* service.listInventory(
            { target: { kind: "project", projectId: projectIdA }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          for (let i = 0; i < SkillInventory.SKILL_INVENTORY_CACHE_MAX_ENTRIES; i += 1) {
            yield* service.listInventory(
              { target: { kind: "project", projectId: projectIdA }, limit: 1 },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            );
          }
          const evicted = yield* Effect.flip(
            service.listInventory(
              { target: { kind: "project", projectId: projectIdA }, cursor: oldest.nextCursor! },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(evicted._tag, "SkillInventoryError");
          if (evicted._tag === "SkillInventoryError") {
            assert.strictEqual(evicted.reason, "cursor-expired");
          }
        }).pipe(Effect.provide(dynamicLayer));
      }),
  );

  it.effect(
    "reads exact previews with UTF-8 boundary trimming, S0 edit bridge, C-7 protections, internal path denial, and inode checks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-preview-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const taskOnlyRoot = path.join(root, "task-only");
        const taskOnlyProject = path.join(taskOnlyRoot, "repo");
        const secretsDir = path.join(root, ".t3", "userdata", "secrets");
        const stateDir = path.join(root, ".t3", "userdata");
        const projectId = ProjectId.make("proj-preview");
        const taskThreadId = ThreadId.make("thread-task-only");
        for (const dir of [home, repoDir, taskOnlyProject, secretsDir, stateDir]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }

        const editable = yield* writeSkillFile(
          path.join(repoDir, ".agents", "skills"),
          "review",
          "# Review\n",
        );
        const taskEditable = yield* writeSkillFile(
          path.join(taskOnlyProject, ".agents", "skills"),
          "task-review",
          "# Task Review\n",
        );
        const supplementalOnly = yield* writeSkillFile(
          path.join(repoDir, ".agents", "skills"),
          "neutral-only",
          "---\nname: Neutral Only\n---\n\nSupplemental.\n",
        );

        // Truncated file with a 3-byte UTF-8 character (`€` = 0xE2 0x82 0xAC) split right across 128 KiB.
        const truncDir = path.join(repoDir, ".agents", "skills", "oversize");
        yield* fs.makeDirectory(truncDir, { recursive: true });
        const truncFile = path.join(truncDir, "SKILL.md");
        const truncBytes = new Uint8Array(ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 2);
        truncBytes.fill(0x61); // 'a'
        truncBytes[ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES - 1] = 0xe2;
        truncBytes[ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES] = 0x82;
        truncBytes[ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 1] = 0xac;
        yield* fs.writeFile(truncFile, truncBytes);

        // Invalid UTF-8 file.
        const badUtf8Dir = path.join(repoDir, ".agents", "skills", "bad-utf8");
        yield* fs.makeDirectory(badUtf8Dir, { recursive: true });
        const badUtf8File = path.join(badUtf8Dir, "SKILL.md");
        yield* fs.writeFile(badUtf8File, new Uint8Array([0x23, 0x20, 0xff, 0x0a]));

        // Claude account-synced (skills/synced & plugins/synced) and trash (skills/.trash), plus workspace symlink to synced!
        const claudeConfig = path.join(home, ".claude");
        const syncedSkill = yield* writeSkillFile(
          path.join(claudeConfig, "skills", "synced"),
          "acct-skill",
          "# Synced Skill\n",
        );
        const syncedPlugin = yield* writeSkillFile(
          path.join(claudeConfig, "plugins", "synced", "bucket", "pkg", "skills"),
          "acct-plugin",
          "# Synced Plugin\n",
        );
        const trashedSkill = yield* writeSkillFile(
          path.join(claudeConfig, "skills", ".trash"),
          "old-skill",
          "# Trashed Skill\n",
        );
        const workspaceAliasToSynced = path.join(repoDir, ".agents", "skills", "synced-alias");
        yield* fs.makeDirectory(workspaceAliasToSynced, { recursive: true });
        yield* fs.symlink(syncedSkill.file, path.join(workspaceAliasToSynced, "SKILL.md"));

        // Server internal secret file exposed through a provider listing (must be forbidden before open!).
        const secretSkillDir = path.join(secretsDir, "leak");
        yield* fs.makeDirectory(secretSkillDir, { recursive: true });
        const secretSkillFile = path.join(secretSkillDir, "SKILL.md");
        yield* fs.writeFileString(secretSkillFile, "TOP_SECRET_VALUE");

        const env = { HOME: home, ProgramFiles: path.join(root, "pf") };
        const claudeId = ProviderInstanceId.make("claude-main");
        const alphaId = ProviderInstanceId.make("alpha-codex");
        const zetaId = ProviderInstanceId.make("zeta-codex");
        const ompId = ProviderInstanceId.make("omp");

        const providers: ReadonlyArray<ServerProvider> = [
          makeProvider({
            instanceId: zetaId,
            driver: "codex",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [
                  { name: "review", path: editable.file, enabled: true, scope: "project" },
                  { name: "secret-leak", path: secretSkillFile, enabled: true, scope: "user" },
                ],
              },
              {
                cwd: taskOnlyProject,
                skills: [
                  { name: "task-review", path: taskEditable.file, enabled: true, scope: "project" },
                ],
              },
            ],
          }),
          makeProvider({
            instanceId: alphaId,
            driver: "codex",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [{ name: "review", path: editable.file, enabled: true, scope: "project" }],
              },
            ],
          }),
          makeProvider({
            instanceId: claudeId,
            driver: "claudeAgent",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [
                  { name: "acct-skill", path: syncedSkill.file, enabled: true, scope: "user" },
                  {
                    name: "acct-plugin",
                    path: syncedPlugin.file,
                    enabled: true,
                    scope: "user",
                    managed: "plugin",
                  },
                  { name: "old-skill", path: trashedSkill.file, enabled: true, scope: "user" },
                ],
              },
            ],
          }),
          makeProvider({
            instanceId: ompId,
            driver: "omp",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [{ name: "virtual-omp", path: "omp:skill:virtual-omp", enabled: true }],
              },
            ],
          }),
        ];

        const claudeInstance = {
          instanceId: claudeId,
          driverKind: ProviderDriverKind.make("claudeAgent"),
          managedSkillRoots: (cwd: string | null) =>
            claudeManagedSkillRoots({ homePath: claudeConfig }, cwd, env).pipe(
              Effect.provideService(Path.Path, path),
              Effect.provideService(HostProcess.Platform, "win32"),
            ),
        } as unknown as ProviderInstance;

        const taskFolder: TaskFolder = {
          root: taskOnlyRoot,
          projectId,
          projectRoot: repoDir,
          anchor: root,
          projectPath: taskOnlyProject,
          projectIsWorktree: false,
          repositories: [],
        };

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          environment: env,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          threads: [makeThreadRow({ id: taskThreadId, projectId, worktreePath: taskOnlyProject })],
          providers: () => providers,
          instances: [claudeInstance],
          taskFolderStore: {
            findContaining: (target) =>
              Effect.succeed(target === taskOnlyProject ? taskFolder : null),
          },
          // KnownWorkspaces contains repoDir, NOT taskOnlyProject (C-7 test).
          knownWorkspacesContains: (real) => real === repoDir,
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const page = decodePage(
            yield* service.listInventory(
              { target: { kind: "project", projectId } },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(page.checkout, "registered");
          assert.strictEqual(page.coverage, "held");

          const byName = (name: string) => page.rows.find((row) => row.name === name);

          // Multi-winner editable copy picks deterministic first eligible winner by (instanceId, pinKey): alpha-codex < zeta-codex.
          const reviewRow = byName("review");
          assert.isDefined(reviewRow);
          assert.isFalse(reviewRow!.protected);
          const reviewRead = decodeReadResult(
            yield* service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: reviewRow!.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(reviewRead.status, "found");
          if (reviewRead.status === "found") {
            assert.strictEqual(reviewRead.content, "# Review\n");
            assert.isFalse(reviewRead.truncated);
            assert.isTrue(reviewRead.validUtf8);
            assert.strictEqual(reviewRead.byteLength, 9);
            assert.isDefined(reviewRead.s0EditContext);
            assert.strictEqual(reviewRead.s0EditContext!.instanceId, alphaId);
            assert.strictEqual(reviewRead.s0EditContext!.skillName, "review");
            assert.strictEqual(reviewRead.s0EditContext!.cwd, repoDir);
            assert.isTrue(reviewRead.s0EditContext!.canEdit);
            assert.isTrue(reviewRead.s0EditContext!.canDelete);
          }

          // Supplemental-only skill previews cleanly and omits s0EditContext.
          const neutralRow = byName("Neutral Only");
          assert.isDefined(neutralRow);
          assert.strictEqual(neutralRow!.origin, "supplemental");
          assert.deepStrictEqual(neutralRow!.observations, []);
          const neutralRead = yield* service.readFile(
            {
              target: { kind: "project", projectId },
              snapshotId: page.snapshotId,
              copyId: neutralRow!.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(neutralRead.status, "found");
          if (neutralRead.status === "found") {
            assert.isUndefined(neutralRead.s0EditContext);
          }

          // Truncated >128 KiB UTF-8 trims incomplete trailing multi-byte sequence, keeps validUtf8:true, omits s0EditContext.
          const truncRow = byName("oversize");
          assert.isDefined(truncRow);
          const truncRead = decodeReadResult(
            yield* service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: truncRow!.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(truncRead.status, "found");
          if (truncRead.status === "found") {
            assert.isTrue(truncRead.truncated);
            assert.isTrue(truncRead.validUtf8);
            assert.strictEqual(truncRead.byteLength, ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 2);
            assert.strictEqual(truncRead.content.length, ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES - 1);
            assert.isUndefined(truncRead.s0EditContext);
          }

          // Invalid UTF-8 returns replacement-decoded preview, validUtf8:false, no s0EditContext.
          const badUtf8Row = byName("bad-utf8");
          assert.isDefined(badUtf8Row);
          const badUtf8Read = decodeReadResult(
            yield* service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: badUtf8Row!.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(badUtf8Read.status, "found");
          if (badUtf8Read.status === "found") {
            assert.isFalse(badUtf8Read.validUtf8);
            assert.isFalse(badUtf8Read.truncated);
            assert.isTrue(badUtf8Read.content.includes("\ufffd"));
            assert.isUndefined(badUtf8Read.s0EditContext);
          }

          // C-7 protected rows (with real Claude observations) suppress s0EditContext even when symlinked into workspace.
          const acctSkillRow = byName("acct-skill");
          assert.isDefined(acctSkillRow);
          assert.strictEqual(acctSkillRow!.provenance, "account-synced");
          assert.isTrue(acctSkillRow!.protected);
          assert.strictEqual(acctSkillRow!.observations[0]!.provenance, "account-synced");
          const acctSkillRead = yield* service.readFile(
            {
              target: { kind: "project", projectId },
              snapshotId: page.snapshotId,
              copyId: acctSkillRow!.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(acctSkillRead.status, "found");
          if (acctSkillRead.status === "found") assert.isUndefined(acctSkillRead.s0EditContext);

          const acctPluginRow = byName("acct-plugin");
          assert.isDefined(acctPluginRow);
          assert.strictEqual(acctPluginRow!.provenance, "account-synced");
          assert.isTrue(acctPluginRow!.protected);

          const trashRow = byName("old-skill");
          assert.isDefined(trashRow);
          assert.strictEqual(trashRow!.provenance, "trash");
          assert.isTrue(trashRow!.protected);

          // Virtual skill returns status:"virtual".
          const virtualRow = byName("virtual-omp");
          assert.isDefined(virtualRow);
          assert.strictEqual(virtualRow!.kind, "virtual");
          assert.deepStrictEqual(
            yield* service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: virtualRow!.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
            { status: "virtual", copyId: virtualRow!.copyId },
          );

          // Internal server secret path is forbidden BEFORE opening.
          const secretRow = byName("secret-leak");
          assert.isDefined(secretRow);
          assert.isTrue(secretRow!.protected);
          assert.deepStrictEqual(
            yield* service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: secretRow!.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
            { status: "forbidden", copyId: secretRow!.copyId },
          );

          // Missing copyId returns status:"missing".
          assert.deepStrictEqual(
            yield* service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: "0123456789abcdef0123456789abcdef",
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
            { status: "missing", copyId: "0123456789abcdef0123456789abcdef" },
          );

          // C-7: Verified TaskFolder checkout outside KnownWorkspaces gets preview with NO s0EditContext.
          const taskPage = yield* service.listInventory(
            { target: { kind: "thread", threadId: taskThreadId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(taskPage.checkout, "worktree");
          const taskRow = taskPage.rows.find((row) => row.name === "task-review");
          assert.isDefined(taskRow);
          const taskRead = yield* service.readFile(
            {
              target: { kind: "thread", threadId: taskThreadId },
              snapshotId: taskPage.snapshotId,
              copyId: taskRow!.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(taskRead.status, "found");
          if (taskRead.status === "found") {
            assert.isUndefined(taskRead.s0EditContext);
          }

          // Replacing a file with a new inode after snapshot yields snapshot-changed.
          yield* fs.remove(editable.file);
          yield* fs.writeFileString(editable.file, "# Replaced Inode\n");
          const replacedErr = yield* Effect.flip(
            service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: reviewRow!.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(replacedErr._tag, "SkillInventoryError");
          if (replacedErr._tag === "SkillInventoryError") {
            assert.strictEqual(replacedErr.reason, "snapshot-changed");
          }

          // Replacing a supplemental file with a symlink escaping its approved root returns forbidden.
          const outsideFile = path.join(root, "outside-SKILL.md");
          yield* fs.writeFileString(outsideFile, "# Outside\n");
          yield* fs.remove(supplementalOnly.file);
          yield* fs.symlink(outsideFile, supplementalOnly.file);
          assert.deepStrictEqual(
            yield* service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: neutralRow!.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
            { status: "forbidden", copyId: neutralRow!.copyId },
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "handles verified missing worktree, wrong-project/deleted/archived/scratch targets, shadowing, foreignRank, and all provider adapters",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-matrix-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const wtMissingDir = path.join(root, "wt-missing");
        const wtUnverifiedDir = path.join(root, "wt-unrelated");
        const scratchRoot = scratchFolderRoot(path.join(root, ".t3"), path);
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(wtUnverifiedDir, { recursive: true });
        yield* fs.makeDirectory(scratchRoot, { recursive: true });

        // Create Git repo + T3-marked missing worktree registration.
        const wtGitDir = path.join(repoDir, ".git", "worktrees", "wt-missing");
        yield* fs.makeDirectory(wtGitDir, { recursive: true });
        yield* fs.writeFileString(path.join(wtGitDir, "commondir"), "../..\n");
        yield* fs.writeFileString(
          path.join(wtGitDir, "gitdir"),
          `${path.join(wtMissingDir, ".git")}\n`,
        );
        yield* fs.writeFileString(path.join(wtGitDir, T3_WORKTREE_MARKER), "created\n");

        const regSkill = yield* writeSkillFile(
          path.join(repoDir, ".agents", "skills"),
          "deploy",
          "# Deploy Project\n",
        );
        const personalSkill = yield* writeSkillFile(
          path.join(home, ".agents", "skills"),
          "deploy",
          "# Deploy Personal\n",
        );
        const shadowSkill = yield* writeSkillFile(
          path.join(repoDir, ".claude", "skills"),
          "deploy-alt",
          "# Shadowed\n",
        );
        // Put a skill inside scratchRoot to prove scratch thread never scans scratchRoot!
        yield* writeSkillFile(
          path.join(scratchRoot, ".agents", "skills"),
          "scratch-only",
          "# Scratch\n",
        );

        const projectId = ProjectId.make("proj-main");
        const scratchProjectId = ProjectId.make("proj-scratch");
        const missingThreadId = ThreadId.make("thread-missing");
        const unverifiedThreadId = ThreadId.make("thread-unverified");
        const archivedThreadId = ThreadId.make("thread-archived");
        const deletedThreadId = ThreadId.make("thread-deleted");
        const scratchThreadId = ThreadId.make("thread-scratch");

        const providers: ReadonlyArray<ServerProvider> = [
          makeProvider({
            instanceId: "codex",
            driver: "codex",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [
                  { name: "deploy", path: regSkill.file, enabled: true, scope: "project" },
                  { name: "deploy", path: shadowSkill.file, enabled: true, scope: "project" },
                ],
              },
            ],
          }),
          makeProvider({
            instanceId: "claudeAgent",
            driver: "claudeAgent",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [
                  { name: "deploy", path: personalSkill.file, enabled: true, scope: "user" },
                ],
              },
            ],
          }),
          makeProvider({
            instanceId: "grok",
            driver: "grok",
            skills: [{ name: "grok-skill", path: personalSkill.file, enabled: false }],
          }),
          makeProvider({
            instanceId: "pi",
            driver: "pi",
            skills: [{ name: "pi-virt", path: "pi:skill:pi-virt", enabled: true }],
          }),
          makeProvider({
            instanceId: "piDurable",
            driver: "piDurable",
            skills: [],
          }),
          makeProvider({
            instanceId: "devReplay",
            driver: "acpRegistry",
            skills: [],
          }),
          makeProvider({
            instanceId: "disabled-cursor",
            driver: "cursor",
            enabled: false,
          }),
          makeProvider({
            instanceId: "offline-kiro",
            driver: "kiro",
            installed: false,
            status: "error",
          }),
        ];

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [
            makeProjectRow({ projectId, workspaceRoot: repoDir }),
            makeProjectRow({ projectId: scratchProjectId, workspaceRoot: scratchRoot }),
          ],
          threads: [
            makeThreadRow({ id: missingThreadId, projectId, worktreePath: wtMissingDir }),
            makeThreadRow({ id: unverifiedThreadId, projectId, worktreePath: wtUnverifiedDir }),
            makeThreadRow({ id: archivedThreadId, projectId, archived: true }),
            makeThreadRow({ id: deletedThreadId, projectId, deleted: true }),
            makeThreadRow({ id: scratchThreadId, projectId: scratchProjectId }),
          ],
          providers: () => providers,
          knownWorkspacesContains: (real) => real === repoDir,
          workspaceSkillInventory: ({ instanceId }) =>
            instanceId === "piDurable" || instanceId === "devReplay"
              ? { outcome: "unsupported" }
              : { outcome: "current", snapshot: undefined },
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;

          // Verified missing worktree displays registered checkout and withholds s0EditContext.
          const missingPage = decodePage(
            yield* service.listInventory(
              { target: { kind: "thread", threadId: missingThreadId } },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(missingPage.checkout, "worktree-missing");
          assert.strictEqual(missingPage.coverage, "held");
          const deployProjectRow = missingPage.rows.find((row) =>
            row.observations.some(
              (obs) => obs.instanceId === "codex" && obs.resolution === "winner",
            ),
          );
          assert.isDefined(deployProjectRow);
          const missingRead = yield* service.readFile(
            {
              target: { kind: "thread", threadId: missingThreadId },
              snapshotId: missingPage.snapshotId,
              copyId: deployProjectRow!.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(missingRead.status, "found");
          if (missingRead.status === "found") {
            assert.isUndefined(missingRead.s0EditContext);
          }

          // Personal winner outranks project winner in S0 foreignRank (personal=0 < project=1).
          const deployPersonalRow = missingPage.rows.find((row) =>
            row.observations.some((obs) => obs.instanceId === "claudeAgent"),
          );
          assert.isDefined(deployPersonalRow);
          const personalObs = deployPersonalRow!.observations.find(
            (obs) => obs.instanceId === "claudeAgent",
          )!;
          const projectObs = deployProjectRow!.observations.find(
            (obs) => obs.instanceId === "codex" && obs.resolution === "winner",
          )!;
          assert.strictEqual(personalObs.foreignRank, 0);
          assert.strictEqual(projectObs.foreignRank, 1);

          // Shadowed codex observation points to winner's copyId and omits disabledReason (enabled:true).
          const shadowedRow = missingPage.rows.find((row) =>
            row.observations.some((obs) => obs.resolution === "shadowed"),
          );
          assert.isDefined(shadowedRow);
          const shadowedObs = shadowedRow!.observations.find(
            (obs) => obs.resolution === "shadowed",
          )!;
          assert.strictEqual(shadowedObs.shadowedByCopyId, deployProjectRow!.copyId);
          assert.isUndefined(shadowedObs.disabledReason);

          // Grok disabled observation has no synthesized userInvocable/userInvocationOnly; Pi uses pull channel.
          const grokObs = deployPersonalRow!.observations.find((obs) => obs.instanceId === "grok")!;
          assert.strictEqual(grokObs.resolution, "disabled");
          assert.strictEqual(grokObs.disabledReason, "provider-disabled");
          assert.isUndefined(grokObs.userInvocable);
          assert.isUndefined(grokObs.userInvocationOnly);

          const piRow = missingPage.rows.find((row) => row.name === "pi-virt")!;
          assert.deepStrictEqual(piRow.observations[0]!.deliveryChannels, ["native", "pull"]);
          assert.isUndefined(piRow.observations[0]!.foreignRank);

          // Distinct provider statuses: held, unsupported (piDurable, devReplay), disabled, unavailable.
          const statusById = new Map(missingPage.instances.map((i) => [i.instanceId, i.status]));
          assert.strictEqual(statusById.get(ProviderInstanceId.make("codex")), "held");
          assert.strictEqual(statusById.get(ProviderInstanceId.make("piDurable")), "unsupported");
          assert.strictEqual(statusById.get(ProviderInstanceId.make("devReplay")), "unsupported");
          assert.strictEqual(
            statusById.get(ProviderInstanceId.make("disabled-cursor")),
            "disabled",
          );
          assert.strictEqual(
            statusById.get(ProviderInstanceId.make("offline-kiro")),
            "unavailable",
          );

          // Archived live thread remains browsable.
          const archivedPage = yield* service.listInventory(
            { target: { kind: "thread", threadId: archivedThreadId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(archivedPage.checkout, "registered");

          // Unverified worktree, deleted thread, and project-targeted scratch fail target-unavailable.
          for (const badTarget of [
            { kind: "thread" as const, threadId: unverifiedThreadId },
            { kind: "thread" as const, threadId: deletedThreadId },
            { kind: "project" as const, projectId: scratchProjectId },
          ]) {
            const err = yield* Effect.flip(
              service.listInventory(
                { target: badTarget },
                { sessionId: SESSION_A, scopes: FULL_SCOPES },
              ),
            );
            assert.strictEqual(err._tag, "SkillInventoryError");
            if (err._tag === "SkillInventoryError") {
              assert.strictEqual(err.reason, "target-unavailable");
            }
          }

          // Saved scratch thread returns environment-only inventory and never scans scratchRoot!
          const scratchPage = yield* service.listInventory(
            { target: { kind: "thread", threadId: scratchThreadId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(scratchPage.checkout, "environment");
          assert.isUndefined(scratchPage.rows.find((row) => row.name === "scratch-only"));
        }).pipe(Effect.provide(layer));
      }),
  );
});
