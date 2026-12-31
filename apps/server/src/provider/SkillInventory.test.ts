// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests inject a failure into streaming directory reads.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
  ActivePromptSkillName,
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
import {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import { SkillPlacementId } from "@t3tools/contracts/skillOperations";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import inventoryFixture from "../../../../packages/contracts/src/__fixtures__/skillsS1Inventory.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Executor from "../skills/SkillOperationExecutor.ts";
import { SkillPlacementChanges } from "../skills/SkillPlacementChanges.ts";
import { formatSkillEntryIdentity, SkillPlacementStore } from "../skills/SkillPlacementStore.ts";
import { prepareCopyProvenance } from "../skills/skillCopyProvenance.ts";
import {
  skillLogicalRootKey,
  skillPhysicalRootKey,
  skillProjectCheckoutKey,
} from "../skills/skillOperationClaims.ts";
import { KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import * as ActivePrompts from "./ActivePrompts.ts";
import { claudeManagedSkillRoots } from "./Drivers/ClaudeSkills.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderRegistry, type WorkspaceSkillInventory } from "./ProviderRegistry.ts";
import * as SkillInventory from "./SkillInventory.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const native = await importOriginal<typeof NodeFSP>();
  return { ...native, opendir: vi.fn(native.opendir), open: vi.fn(native.open) };
});

const ENV_ID = EnvironmentId.make("env-skill-test");
const OTHER_ENV_ID = EnvironmentId.make("env-other-test");
const SESSION_A = AuthSessionId.make("session-a");
const SESSION_B = AuthSessionId.make("session-b");
const FULL_SCOPES = [AuthOrchestrationReadScope, AuthFilesystemReadScope] as const;
const NARROW_SCOPES = [AuthOrchestrationReadScope] as const;
const FS_ONLY_SCOPES = [AuthFilesystemReadScope] as const;

const decodePage = Schema.decodeUnknownSync(SkillInventoryPage);
const decodeReadResult = Schema.decodeUnknownSync(SkillReadFileResult);

const makeServerConfigLayer = (root: string, path: Path.Path, serverCwd = root) =>
  ServerConfig.layerTest(serverCwd, path.join(root, ".t3")).pipe(Layer.provide(NodeServices.layer));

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
  snoozedUntil: null,
  snoozedAt: null,
  lastSnoozeWakeAt: null,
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
  readonly serverCwd?: string;
  readonly environmentId?: () => EnvironmentId;
  readonly projects?: ReadonlyArray<ProjectStore.ProjectRow>;
  readonly getProject?: (projectId: ProjectId) => ProjectStore.ProjectRow | undefined;
  readonly threads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly providers?: () => ReadonlyArray<ServerProvider>;
  readonly beforeReadingProviders?: Effect.Effect<void>;
  readonly instances?: ReadonlyArray<ProviderInstance>;
  readonly workspaceSkillInventory?: (req: {
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string | null;
    readonly scanCwd?: string;
  }) => WorkspaceSkillInventory;
  readonly allowRefreshMachineSkills?: () => boolean;
  readonly taskFolderStore?: Partial<TaskFolderStore["Service"]>;
  readonly knownWorkspacesContains?: (realPath: string) => boolean;
  readonly providerSettings?: ServerSettings.ServerSettingsService["Service"];
  readonly environment?: NodeJS.ProcessEnv;
  readonly activePromptsLayer?: Layer.Layer<ActivePrompts.ActivePrompts>;
  readonly fileSystemLayer?: Layer.Layer<FileSystem.FileSystem>;
}) => {
  const projectMap = new Map(
    (input.projects ?? []).map((project) => [project.projectId, project] as const),
  );
  const threadMap = new Map((input.threads ?? []).map((thread) => [thread.id, thread] as const));
  const env = input.environment ?? {
    HOME: input.home,
    ProgramFiles: input.path.join(input.root, "pf"),
  };

  const providerRegistryLayer = Layer.mock(ProviderRegistry)({
    getProviders: (input.beforeReadingProviders ?? Effect.void).pipe(
      Effect.andThen(Effect.sync(() => input.providers?.() ?? [])),
    ),
    refresh: () => Effect.die("SkillInventory must never call ProviderRegistry.refresh"),
    refreshInstance: () =>
      input.allowRefreshMachineSkills?.()
        ? Effect.sync(() => (input.providers ? input.providers() : []))
        : Effect.die("SkillInventory must never call refreshInstance"),
    refreshMachineSkills: () =>
      input.allowRefreshMachineSkills?.()
        ? Effect.void
        : Effect.die("SkillInventory must never call refreshMachineSkills"),
    refreshWorkspaceSnapshot: () =>
      Effect.die("SkillInventory must never call refreshWorkspaceSnapshot"),
    invalidateWorkspaceCatalogs: () =>
      input.allowRefreshMachineSkills?.()
        ? Effect.void
        : Effect.die("SkillInventory must never call invalidateWorkspaceCatalogs"),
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
    makeServerConfigLayer(input.root, input.path, input.serverCwd ?? input.root),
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
        const row = input.getProject ? input.getProject(projectId) : projectMap.get(projectId);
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
    ...(input.fileSystemLayer ? [input.fileSystemLayer] : []),
  );

  const activePromptsLayer =
    input.activePromptsLayer ?? ActivePrompts.layer.pipe(Layer.provide(baseDeps));
  return Layer.mergeAll(
    SkillInventory.layer.pipe(Layer.provide(Layer.mergeAll(baseDeps, activePromptsLayer))),
    activePromptsLayer,
  );
};

const placementDatabase = SkillPlacementStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const placementPackage = LibraryPackageId.make("fixture-tools");
const placementComponent = LibraryComponentId.make("fixture-skill");
const placementRevision = LibraryRevisionId.make(`sha256:${"a".repeat(64)}`);
const homeSkillsChange = {
  kind: "operation",
  environmentId: ENV_ID,
  projectId: null,
  logicalRootKeys: [
    skillLogicalRootKey({
      scope: "environment",
      projectId: null,
      checkoutKey: null,
      rootFamily: "neutral",
    }),
  ],
} as const;

const writeCopyFixture = Effect.fn("SkillInventoryTest.writeCopyFixture")(function* (
  skillsRoot: string,
  leaf: string,
  packageId = placementPackage,
) {
  const contents = `---\nname: ${leaf}\n---\nBody with a supporting file.\n`;
  const { dir, file } = yield* writeSkillFile(skillsRoot, leaf, contents);
  const support = new TextEncoder().encode("Support");
  const packet = prepareCopyProvenance({
    packageId,
    revisionId: placementRevision,
    componentId: placementComponent,
    spaceHint: "team:private",
    files: [
      { path: "SKILL.md", bytes: new TextEncoder().encode(contents), executable: false },
      { path: "support.txt", bytes: support, executable: false },
    ],
  });
  if (!packet.ok) return assert.fail(packet.detail);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFile(file, packet.skillMdBytes);
  yield* fs.writeFile(path.join(dir, "support.txt"), support);
  return { dir, file };
});

const seedPlacement = Effect.fn("SkillInventoryTest.seedPlacement")(function* (input: {
  readonly id: string;
  readonly cwd: string;
  readonly projectId: ProjectId | null;
  readonly leaf: string;
  readonly mode?: "copy" | "link";
  readonly intent?: "active" | "unlinked";
  readonly literalTarget?: string;
  readonly noRealization?: boolean;
  readonly otherCheckout?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = SkillPlacementId.make(input.id.padStart(32, "0"));
  const mode = input.mode ?? "copy";
  const placementCheckoutKey =
    input.projectId === null || mode === "link" ? null : (input.otherCheckout ?? "registered");
  const checkoutKey =
    input.projectId === null ? "environment" : (input.otherCheckout ?? "registered");
  yield* sql`
    INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind,
      leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint,
      materialized_tree_digest, row_version, created_at, updated_at)
    VALUES (${id}, ${input.projectId === null ? "environment" : "project"}, ${input.projectId},
      ${placementCheckoutKey}, '.agents/skills', ${input.leaf}, ${input.leaf}, ${mode}, ${placementPackage},
      ${placementRevision}, ${placementComponent}, ${input.intent ?? "active"},
      ${mode === "copy" ? placementRevision : null}, ${mode === "link" ? placementRevision : null}, 1, 0, 0)
  `;
  if (input.noRealization) return id;
  const agents = path.join(input.cwd, ".agents");
  const skills = path.join(agents, "skills");
  const identity = Effect.fn("SkillInventoryTest.identity")(function* (candidate: string) {
    const info = yield* fs.lstat(candidate);
    return { dev: info.dev, ino: Option.getOrThrow(info.ino) };
  });
  const boundary = yield* identity(input.cwd);
  const parentIdentities = [yield* identity(agents), yield* identity(skills)];
  const entry = yield* identity(path.join(skills, input.leaf));
  const locator = JSON.stringify(
    {
      version: 1,
      requested:
        input.projectId === null
          ? { kind: "environment" }
          : { kind: "registered", projectId: input.projectId },
      scope:
        checkoutKey === "environment"
          ? "environment"
          : checkoutKey === "registered"
            ? "registered"
            : "worktree",
      projectId: input.projectId,
      checkoutKey: input.projectId === null ? null : checkoutKey,
      workspaceRoot: input.projectId === null ? null : input.cwd,
      rootKind: ".agents/skills",
      boundaryPath: input.cwd,
      boundaryIdentity: boundary,
      parentIdentities,
      git: { kind: "none", reason: input.projectId === null ? "environment" : "no-repository" },
    },
    (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
  );
  yield* sql`
    INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind, checkout_locator_json,
      owned_root_id, leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id, observed_state)
    VALUES (${id}, ${checkoutKey}, 'neutral', ${locator},
      ${skillPhysicalRootKey({ rootFamily: "neutral", boundaryIdentity: boundary })},
      ${input.leaf}, ${input.leaf}, ${formatSkillEntryIdentity(entry)}, ${input.literalTarget ?? null},
      ${mode === "copy" ? placementRevision : null}, ${placementRevision}, 'present')
  `;
  return id;
});

it.layer(NodeServices.layer)("SkillInventory", (it) => {
  it.effect.each([true, false])(
    "invalidates a project generation on personal Skills commit only if it read home (home present: %s)",
    (hasHome) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "skills-home-inventory-" }),
        );
        const home = path.join(root, "home");
        const workspaceRoot = path.join(root, "checkout");
        if (hasHome) yield* fs.makeDirectory(home);
        const projectSkills = path.join(workspaceRoot, ".agents", "skills");
        yield* writeCopyFixture(projectSkills, "project-skill");
        yield* writeCopyFixture(projectSkills, "second-project-skill");
        const projectId = ProjectId.make("project-with-personal-inventory");
        const harness = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot })],
        });
        yield* Effect.gen(function* () {
          const inventory = yield* SkillInventory.SkillInventory;
          const changes = yield* SkillPlacementChanges;
          const sql = yield* SqlClient.SqlClient;
          const context = { sessionId: SESSION_A, scopes: FULL_SCOPES };
          const request = {
            target: { kind: "project" as const, projectId },
            includePlacements: true,
          };
          const before = yield* inventory.listInventory({ ...request, limit: 1 }, context);
          const cursor = before.nextCursor ?? assert.fail("Missing project inventory cursor");

          yield* writeCopyFixture(path.join(home, ".agents", "skills"), "new-personal-skill");
          yield* NodeSqlite.withDurableTransaction(sql)(
            seedPlacement({ id: "1", cwd: home, projectId: null, leaf: "new-personal-skill" }).pipe(
              Effect.andThen(sql.afterCommit(changes.notify(homeSkillsChange))),
            ),
          );

          const after = yield* inventory.listInventory(request, context);
          const expected = ["project-skill", "second-project-skill"];
          if (hasHome) expected.push("new-personal-skill");
          assert.sameMembers(
            after.rows.map(({ name }) => name),
            expected,
          );
          const continuation = inventory.listInventory({ ...request, cursor }, context);
          if (hasHome) {
            assert.propertyVal(yield* continuation.pipe(Effect.flip), "reason", "cursor-expired");
          } else {
            assert.equal((yield* continuation).snapshotId, before.snapshotId);
          }
        }).pipe(Effect.provide(harness));
      }).pipe(Effect.provide(Layer.merge(placementDatabase, Executor.layerPlacementChanges))),
  );

  it.effect.each([
    { target: "project", cut: "definition" },
    { target: "project", cut: "home" },
    { target: "environment", cut: "home" },
  ] as const)(
    "drops an in-flight $target scan after a home commit during the $cut lookup",
    ({ target, cut }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "skills-home-scan-" }),
        );
        const home = path.join(root, "home");
        const workspaceRoot = path.join(root, "checkout");
        yield* fs.makeDirectory(workspaceRoot);
        const personal = yield* writeCopyFixture(path.join(home, ".agents", "skills"), "personal");
        const placementId = yield* seedPlacement({
          id: "1",
          cwd: home,
          projectId: null,
          leaf: "personal",
        });
        const lookupStarted = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const atCut = Deferred.succeed(lookupStarted, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        );
        let providerListed = false;
        let providerSkills: ReadonlyArray<ServerProviderSkill> = [
          { name: "personal", path: personal.file, enabled: true, scope: "personal" },
        ];
        const projectId = ProjectId.make("project-scanning-personal-skills");
        const harness = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot })],
          providers: () => {
            providerListed = true;
            return [makeProvider({ instanceId: "codex", driver: "codex", skills: providerSkills })];
          },
          fileSystemLayer: Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.make({
              ...fs,
              lstat: (candidate) =>
                Effect.suspend(() => {
                  const stat = fs.lstat(candidate);
                  if (!providerListed) return stat;
                  if (cut === "home" && candidate === home) return atCut.pipe(Effect.andThen(stat));
                  if (cut === "definition" && candidate === personal.file) {
                    return stat.pipe(Effect.tap(() => atCut));
                  }
                  return stat;
                }),
            }),
          ),
        });
        yield* Effect.gen(function* () {
          const inventory = yield* SkillInventory.SkillInventory;
          const changes = yield* SkillPlacementChanges;
          const sql = yield* SqlClient.SqlClient;
          const request = {
            target:
              target === "project"
                ? { kind: "project" as const, projectId }
                : { kind: "environment" as const },
            includePlacements: true,
          };
          const context = { sessionId: SESSION_A, scopes: FULL_SCOPES };
          const scan = yield* inventory
            .listInventory(request, context)
            .pipe(Effect.result, Effect.forkChild);
          yield* Effect.gen(function* () {
            yield* Deferred.await(lookupStarted);
            yield* fs.rename(personal.dir, path.join(root, "removed-personal-skill"));
            yield* NodeSqlite.withDurableTransaction(sql)(
              sql`DELETE FROM skill_placements WHERE placement_id = ${placementId}`.pipe(
                Effect.andThen(sql.afterCommit(changes.notify(homeSkillsChange))),
              ),
            );
            providerSkills = [];
          }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
          const invalidated = yield* Fiber.join(scan);
          const cached = yield* inventory.listInventory(request, context);
          assert.notInclude(
            cached.rows.map(({ name }) => name),
            "personal",
          );
          assert.equal(invalidated._tag, "Failure");
          if (invalidated._tag === "Failure") {
            assert.propertyVal(invalidated.failure, "reason", "snapshot-changed");
          }
        }).pipe(Effect.provide(harness));
      }).pipe(Effect.provide(Layer.merge(placementDatabase, Executor.layerPlacementChanges))),
  );

  it.effect.each(["PermissionDenied", "NotFound"] as const)(
    "expires a personal provider row and its cursor after a home commit despite a %s home lookup",
    (fault) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "skills-home-lookup-" }),
        );
        const home = path.join(root, "home");
        const workspaceRoot = path.join(root, "checkout");
        const personal = yield* writeCopyFixture(path.join(home, ".agents", "skills"), "personal");
        yield* writeCopyFixture(path.join(workspaceRoot, ".agents", "skills"), "local");
        const placementId = yield* seedPlacement({
          id: "1",
          cwd: home,
          projectId: null,
          leaf: "personal",
        });
        const projectId = ProjectId.make("project-reading-personal-skill");
        let homeLookupFailed = false;
        const harness = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot })],
          providers: () => [
            makeProvider({
              instanceId: "codex",
              driver: "codex",
              skills: [{ name: "personal", path: personal.file, enabled: true, scope: "personal" }],
            }),
          ],
          fileSystemLayer: Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.make({
              ...fs,
              lstat: (candidate) =>
                Effect.suspend(() => {
                  if (candidate !== home || homeLookupFailed) return fs.lstat(candidate);
                  homeLookupFailed = true;
                  return Effect.fail(
                    PlatformError.systemError({
                      _tag: fault,
                      module: "FileSystem",
                      method: "lstat",
                      pathOrDescriptor: candidate,
                    }),
                  );
                }),
            }),
          ),
        });
        yield* Effect.gen(function* () {
          const inventory = yield* SkillInventory.SkillInventory;
          const changes = yield* SkillPlacementChanges;
          const sql = yield* SqlClient.SqlClient;
          const request = {
            target: { kind: "project" as const, projectId },
            includePlacements: true,
          };
          const context = { sessionId: SESSION_A, scopes: FULL_SCOPES };
          const personalIdentity = (page: SkillInventoryPage) =>
            page.rows.find(({ name }) => name === "personal")?.identityMode;
          const before = yield* inventory.listInventory(request, context);
          const first = yield* inventory.listInventory({ ...request, limit: 1 }, context);
          const cursor = first.nextCursor ?? assert.fail("Missing inventory cursor");
          assert.isTrue(homeLookupFailed);
          assert.equal(personalIdentity(before), "canonical");

          yield* fs.rename(personal.dir, path.join(root, "removed-personal-skill"));
          yield* NodeSqlite.withDurableTransaction(sql)(
            sql`DELETE FROM skill_placements WHERE placement_id = ${placementId}`.pipe(
              Effect.andThen(sql.afterCommit(changes.notify(homeSkillsChange))),
            ),
          );
          const after = yield* inventory.listInventory(request, context);
          assert.equal(personalIdentity(after), "lexical");
          const expired = yield* inventory
            .listInventory({ ...request, cursor }, context)
            .pipe(Effect.flip);
          assert.propertyVal(expired, "reason", "cursor-expired");
        }).pipe(Effect.provide(harness));
      }).pipe(Effect.provide(Layer.merge(placementDatabase, Executor.layerPlacementChanges))),
  );

  it.effect("reserves first-page placement status at the retained inventory byte limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "skills-placement-budget-" }),
      );
      const home = path.join(root, "home");
      yield* fs.makeDirectory(home);
      yield* seedPlacement({
        id: "6",
        cwd: home,
        projectId: null,
        leaf: "unlinked-skill",
        mode: "link",
        intent: "unlinked",
        noRealization: true,
      });
      const virtualSkill = (index: number, descriptionBytes = 660): ServerProviderSkill => ({
        name: `${"例".repeat(215)}-${String(index).padStart(4, "0")}`,
        displayName: "記".repeat(250),
        description:
          "語".repeat(Math.floor(descriptionBytes / 3)) + "x".repeat(descriptionBytes % 3),
        path: `virtual-${String(index).padStart(4, "0")}`,
        enabled: true,
        scope: "personal",
      });
      let skills = [virtualSkill(0)];
      const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
      const harness = makeSkillInventoryHarness({
        root,
        home,
        path,
        providers: () => [makeProvider({ instanceId: "provider", driver: "codex", skills })],
      });
      yield* Effect.gen(function* () {
        const inventory = yield* SkillInventory.SkillInventory;
        const request = { target: { kind: "environment" as const }, limit: 250 };
        const context = { sessionId: SESSION_A, scopes: FULL_SCOPES };
        const sample = yield* inventory.listInventory(
          { ...request, includePlacements: true },
          context,
        );
        assert.lengthOf(sample.placements ?? [], 1);
        assert.lengthOf(sample.rows, 1);

        const catalogTarget = 2 * 1024 * 1024 - 8;
        const firstRowCost = bytes(sample.rows[0]) + 64;
        let estimatedBytes = bytes(sample.instances) + firstRowCost;
        while (estimatedBytes < catalogTarget && skills.length < 1_024) {
          const index = skills.length;
          skills.push(virtualSkill(index));
          estimatedBytes += firstRowCost + String(index).length - 1;
        }
        assert.isAtLeast(estimatedBytes, catalogTarget);
        let excess = estimatedBytes - catalogTarget;
        for (let index = 0; excess > 0; index++) {
          const trim = Math.min(excess, 659);
          skills[index] = virtualSkill(index, 660 - trim);
          excess -= trim;
        }

        let legacy = yield* inventory.listInventory(
          { ...request, includePlacements: false },
          context,
        );
        assert.equal(legacy.coverage, "held");
        let retainedBytes = bytes(legacy.instances);
        let rowCount = 0;
        while (true) {
          assert.notProperty(legacy, "placements");
          assert.notProperty(legacy, "placementsTruncated");
          assert.isAtMost(bytes(legacy), SkillInventory.SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES);
          for (const row of legacy.rows) {
            assert.equal(row.kind, "virtual");
            retainedBytes += bytes(row) + 64;
            rowCount++;
          }
          if (legacy.nextCursor === null) break;
          legacy = yield* inventory.listInventory(
            { ...request, cursor: legacy.nextCursor },
            context,
          );
        }
        assert.equal(rowCount, skills.length);
        assert.equal(retainedBytes, catalogTarget);

        const optedIn = { ...request, includePlacements: true, refresh: true };
        const full = yield* inventory.listInventory(optedIn, context);
        if (full.coverage === "held") assert.isTrue(full.placementsTruncated);
        else assert.equal(full.coverage, "partial-truncated");

        const statusBytes = bytes({ placements: [], placementsTruncated: false }) - 1;
        const lastIndex = skills.length - 1;
        skills[lastIndex] = virtualSkill(lastIndex, 660 - (statusBytes - 8));
        const tight = yield* inventory.listInventory(optedIn, context);
        assert.equal(tight.coverage, "held");
        assert.deepEqual(tight.placements, []);
        assert.isTrue(tight.placementsTruncated);
        assert.isAtMost(bytes(tight), SkillInventory.SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES);
        const cursor = tight.nextCursor ?? assert.fail("Missing opted-in inventory cursor");
        const continuation = yield* inventory.listInventory(
          { ...request, includePlacements: true, cursor },
          context,
        );
        assert.notProperty(continuation, "placements");
        assert.notProperty(continuation, "placementsTruncated");
      }).pipe(Effect.provide(harness));
    }).pipe(Effect.provide(placementDatabase)),
  );

  it.effect("enriches only the opted-in verified checkout and never adopts portable lineage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "skills-placement-inventory-" }),
      );
      const home = path.join(root, "home");
      const workspaceRoot = path.join(root, "checkout");
      const skills = path.join(workspaceRoot, ".agents", "skills");
      yield* fs.makeDirectory(home);
      const ownedCopy = yield* writeCopyFixture(skills, "owned");
      yield* writeCopyFixture(skills, "cloned");
      yield* writeCopyFixture(skills, "edited", LibraryPackageId.make("edited-tools"));
      const missingCopy = yield* writeCopyFixture(skills, "missing");
      const conflictingCopy = yield* writeCopyFixture(skills, "replaced");
      const unreadableCopy = yield* writeCopyFixture(skills, "unreadable");
      yield* writeCopyFixture(path.join(home, ".agents", "skills"), "environment-copy");
      const projectId = ProjectId.make("checkout-inventory");
      const project = makeProjectRow({ projectId, workspaceRoot });
      const sql = yield* SqlClient.SqlClient;
      const ids = yield* Effect.forEach(
        ["owned", "edited", "missing", "replaced", "unreadable"] as const,
        (leaf, index) =>
          seedPlacement({ id: String(index + 1), cwd: workspaceRoot, projectId, leaf }),
      );
      yield* fs.rename(missingCopy.dir, path.join(root, "moved-copy"));
      yield* fs.rename(conflictingCopy.dir, path.join(root, "old-replaced"));
      yield* writeCopyFixture(skills, "replaced");
      yield* fs.writeFileString(
        path.join(ownedCopy.dir, "support.txt"),
        "changed outside SKILL.md",
      );
      const unlinked = yield* seedPlacement({
        id: "6",
        cwd: workspaceRoot,
        projectId,
        leaf: "unlinked",
        mode: "link",
        intent: "unlinked",
        noRealization: true,
      });
      const unrealized = yield* seedPlacement({
        id: "7",
        cwd: workspaceRoot,
        projectId,
        leaf: "unrealized",
        mode: "link",
        noRealization: true,
      });
      yield* seedPlacement({
        id: "8",
        cwd: workspaceRoot,
        projectId,
        leaf: "elsewhere",
        otherCheckout: "other-worktree",
        noRealization: true,
      });
      const personal = yield* seedPlacement({
        id: "9",
        cwd: home,
        projectId: null,
        leaf: "environment-copy",
      });
      yield* seedPlacement({
        id: "10",
        cwd: workspaceRoot,
        projectId: ProjectId.make("unrelated"),
        leaf: "other-project",
        noRealization: true,
      });
      const reads: string[] = [];
      const harness = makeSkillInventoryHarness({
        root,
        home,
        path,
        projects: [project],
        providers: () => [
          makeProvider({
            instanceId: "codex",
            driver: "codex",
            skills: [{ name: "owned", path: ownedCopy.file, enabled: true, scope: "workspace" }],
          }),
        ],
        fileSystemLayer: Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.make({
            ...fs,
            lstat: (candidate) =>
              candidate === unreadableCopy.dir
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "lstat",
                      pathOrDescriptor: candidate,
                    }),
                  )
                : fs.lstat(candidate),
          }),
        ),
      });
      yield* Effect.gen(function* () {
        const inventory = yield* SkillInventory.SkillInventory;
        const target = { kind: "project" as const, projectId };
        const context = { sessionId: SESSION_A, scopes: FULL_SCOPES };
        const list = (input: Parameters<typeof inventory.listInventory>[0], owner = context) =>
          inventory.listInventory(input, owner).pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              Effect.sync(() => {
                const [query] = statement.compile();
                if (/\bskill_(placements|realizations)\b/u.test(query)) reads.push(query);
                return statement;
              }),
            ),
          );
        const legacy = yield* list({ target });
        const narrow = yield* inventory.listInventory(
          { target, includePlacements: true },
          { sessionId: SESSION_A, scopes: NARROW_SCOPES },
        );
        assert.isUndefined(legacy.placements);
        assert.isUndefined(narrow.placements);
        for (const row of [...legacy.rows, ...narrow.rows]) {
          assert.isUndefined(row.placement);
          assert.isUndefined(row.copyLineage);
        }
        assert.deepEqual(reads, []);
        const page = decodePage(yield* list({ target, includePlacements: true, limit: 1 }));
        const cursor = page.nextCursor ?? assert.fail("Expected a second page");
        const rest = decodePage(yield* list({ target, includePlacements: true, cursor }));
        const wrongCursor = yield* list({ target, cursor }).pipe(Effect.flip);
        assert.propertyVal(wrongCursor, "reason", "cursor-invalid");
        assert.isUndefined(rest.placements);
        assert.lengthOf(reads, 2);
        const rows = new Map([...page.rows, ...rest.rows].map((row) => [row.name, row]));
        assert.deepInclude(rows.get("owned")?.placement ?? {}, {
          placementId: ids[0],
          observation: "unverified",
          realizedRevisionId: placementRevision,
        });
        assert.deepEqual(rows.get("owned")?.copyLineage, {
          packageId: placementPackage,
          revisionId: placementRevision,
          componentId: placementComponent,
          status: "hint",
        });
        assert.deepEqual(rows.get("cloned")?.copyLineage, rows.get("owned")?.copyLineage);
        assert.isUndefined(rows.get("cloned")?.placement);
        assert.equal(rows.get("edited")?.copyLineage?.status, "changed");
        assert.equal(rows.get("edited")?.placement?.observation, "conflict");
        assert.isUndefined(rows.get("replaced")?.placement);
        assert.isUndefined(rows.get("environment-copy")?.placement);
        assert.isUndefined(rows.get("environment-copy")?.copyLineage);
        assert.deepEqual(
          page.placements?.map(({ placementId, observation, intent }) => [
            placementId,
            observation,
            intent,
          ]),
          [
            [ids[2], "missing", "active"],
            [ids[3], "conflict", "active"],
            [ids[4], "unverified", "active"],
            [unlinked, "missing", "unlinked"],
            [unrealized, "missing", "active"],
          ],
        );
        assert.isFalse(page.placementsTruncated);
        const cached = decodePage(
          yield* list({ target, includePlacements: true }, { ...context, sessionId: SESSION_B }),
        );
        assert.deepEqual(cached.rows, [...page.rows, ...rest.rows]);
        assert.lengthOf(reads, 2);
        const env = decodePage(
          yield* list({ target: { kind: "environment" }, includePlacements: true }),
        );
        assert.equal(
          env.rows.find((row) => row.name === "environment-copy")?.placement?.placementId,
          personal,
        );
        assert.lengthOf(reads, 4);
        assert.lengthOf(yield* sql`SELECT 1 FROM skill_placements`, 10);
        assert.lengthOf(yield* sql`SELECT 1 FROM skill_realizations`, 6);
        yield* Effect.forEach(
          Array.from({ length: 64 }, (_, index) => index + 11),
          (index) =>
            seedPlacement({
              id: String(index),
              cwd: workspaceRoot,
              projectId,
              leaf: `missing-${index}`,
              mode: "link",
              noRealization: true,
            }),
          { discard: true },
        );
        const capped = decodePage(yield* list({ target, includePlacements: true, refresh: true }));
        assert.lengthOf(capped.placements ?? [], 64);
        assert.isTrue(capped.placementsTruncated);
        assert.isAtMost(
          Buffer.byteLength(JSON.stringify(capped), "utf8"),
          SkillInventory.SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES,
        );
        yield* sql`UPDATE skill_realizations SET checkout_locator_json = '{}' WHERE placement_id = ${ids[0]!}`;
        const writesSeen = yield* sql<{ checkout_locator_json: string }>`
          SELECT checkout_locator_json FROM skill_realizations WHERE placement_id = ${ids[0]!}
        `;
        assert.deepEqual(writesSeen, [{ checkout_locator_json: "{}" }]);
        const beforeRefresh = reads.length;
        const io = yield* list({ target, includePlacements: true, refresh: true }).pipe(
          Effect.result,
        );
        assert.lengthOf(
          reads,
          beforeRefresh + 2,
          "Refresh must read the current placement snapshot",
        );
        assert.equal(io._tag, "Failure");
        if (io._tag === "Failure") assert.propertyVal(io.failure, "reason", "io-error");
      }).pipe(Effect.provide(harness));
    }).pipe(Effect.provide(placementDatabase)),
  );

  it.effect("matches an exact published Link for display and keeps its S1 protections", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "skills-link-inventory-" }),
      );
      const home = path.join(root, "home");
      const workspaceRoot = path.join(root, "checkout");
      const skills = path.join(workspaceRoot, ".agents", "skills");
      const materialized = path.join(
        root,
        ".t3",
        "userdata",
        "library",
        "materialized",
        "v1",
        placementPackage,
        placementRevision.slice(7),
      );
      const cached = yield* writeSkillFile(
        materialized,
        placementComponent,
        "---\nname: Link\n---\nProtected body\n",
      );
      yield* fs.makeDirectory(home);
      yield* fs.makeDirectory(skills, { recursive: true });
      const link = path.join(skills, "linked");
      const file = path.join(link, "SKILL.md");
      yield* fs.symlink(cached.dir, link);
      const projectId = ProjectId.make("owned-link-project");
      const placementId = yield* seedPlacement({
        id: "1",
        cwd: workspaceRoot,
        projectId,
        leaf: "linked",
        mode: "link",
        literalTarget: cached.dir,
      });
      const scope = makeSkillInventoryHarness({
        root,
        home,
        path,
        projects: [makeProjectRow({ projectId, workspaceRoot })],
        providers: () => [
          makeProvider({
            instanceId: "codex",
            driver: "codex",
            workspaceSnapshots: [
              {
                cwd: workspaceRoot,
                skills: [{ name: "linked", path: file, enabled: true, scope: "project" }],
              },
            ],
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const inventory = yield* SkillInventory.SkillInventory;
        const target = { kind: "project" as const, projectId };
        const context = { sessionId: SESSION_A, scopes: FULL_SCOPES };
        const first = decodePage(
          yield* inventory.listInventory({ target, includePlacements: true }, context),
        );
        const row =
          first.rows.find(({ name }) => name === "linked") ?? assert.fail("Missing held Link row");
        assert.deepEqual(row.placement, {
          placementId,
          mode: "link",
          intent: "active",
          observation: "present",
          desiredRevisionId: placementRevision,
          realizedRevisionId: placementRevision,
        });
        assert.isTrue(row.protected);
        assert.isUndefined(row.copyLineage);
        assert.deepEqual(first.placements, []);
        const binding = yield* SkillInventory.readSkillMutationBinding(context, {
          snapshotId: first.snapshotId,
          copyId: row.copyId,
          aliasId: row.aliases[0]!.aliasId,
        }).pipe(Effect.flip);
        assert.propertyVal(binding, "reason", "protected");
        const preview = yield* inventory.readFile(
          { target, snapshotId: first.snapshotId, copyId: row.copyId },
          context,
        );
        assert.equal(preview.status, "found");
        if (preview.status === "found") assert.isUndefined(preview.s0EditContext);
        assert.isFalse(JSON.stringify(first).includes(cached.dir));

        yield* fs.rename(cached.dir, path.join(root, "moved-cache"));
        const dangling = decodePage(
          yield* inventory.listInventory(
            { target, includePlacements: true, refresh: true },
            context,
          ),
        );
        assert.deepInclude(dangling.placements?.[0] ?? {}, {
          placementId,
          observation: "missing",
          realizedRevisionId: null,
        });
        assert.isUndefined(dangling.rows.find(({ name }) => name === "linked")?.placement);
        assert.equal(yield* fs.readLink(link), cached.dir);
        assert.isFalse(yield* fs.exists(cached.dir));

        yield* fs.rename(link, path.join(skills, "old-link"));
        yield* fs.symlink(path.join(root, "elsewhere"), link);
        const replaced = decodePage(
          yield* inventory.listInventory(
            { target, includePlacements: true, refresh: true },
            context,
          ),
        );
        assert.deepInclude(replaced.placements?.[0] ?? {}, {
          placementId,
          observation: "conflict",
        });
        assert.equal(yield* fs.readLink(link), path.join(root, "elsewhere"));
      }).pipe(Effect.provide(scope));
    }).pipe(Effect.provide(placementDatabase)),
  );

  it.effect(
    "drops only affected checkout generations after commit, including an in-flight scan",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "skills-invalidation-" }),
        );
        const home = path.join(root, "home");
        const workspaceRoot = path.join(root, "checkout");
        const taskRoot = path.join(root, "task");
        const taskCheckout = path.join(taskRoot, "checkout");
        yield* fs.makeDirectory(home);
        const skills = path.join(workspaceRoot, ".agents", "skills");
        const worktreeSkills = path.join(taskCheckout, ".agents", "skills");
        yield* writeCopyFixture(skills, "owned");
        yield* writeCopyFixture(skills, "second");
        yield* writeCopyFixture(worktreeSkills, "worktree");
        yield* writeCopyFixture(worktreeSkills, "worktree-second");
        const projectId = ProjectId.make("invalidated-project");
        const threadId = ThreadId.make("worktree-thread");
        const taskFolder: TaskFolder = {
          root: taskRoot,
          projectId,
          projectRoot: workspaceRoot,
          anchor: root,
          projectPath: taskCheckout,
          projectIsWorktree: false,
          repositories: [],
        };
        const worktreeKey = skillProjectCheckoutKey("worktree", taskCheckout);
        const own = yield* seedPlacement({ id: "1", cwd: workspaceRoot, projectId, leaf: "owned" });
        const other = yield* seedPlacement({
          id: "2",
          cwd: taskCheckout,
          projectId,
          leaf: "worktree",
          otherCheckout: worktreeKey,
        });
        const sql = yield* SqlClient.SqlClient;
        const durable = NodeSqlite.withDurableTransaction(sql);
        const changes = yield* SkillPlacementChanges;
        const scanning = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let pauseNextScan = false;
        let environmentId = ENV_ID;
        const harness = makeSkillInventoryHarness({
          root,
          home,
          path,
          environmentId: () => environmentId,
          projects: [makeProjectRow({ projectId, workspaceRoot })],
          threads: [makeThreadRow({ id: threadId, projectId, worktreePath: taskCheckout })],
          taskFolderStore: {
            findContaining: (cwd) => Effect.succeed(cwd === taskCheckout ? taskFolder : null),
          },
          beforeReadingProviders: Effect.suspend(() => {
            if (!pauseNextScan) return Effect.void;
            pauseNextScan = false;
            return Deferred.succeed(scanning, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
            );
          }),
        });
        yield* Effect.gen(function* () {
          const inventory = yield* SkillInventory.SkillInventory;
          const context = { sessionId: SESSION_A, scopes: FULL_SCOPES };
          const registered = {
            target: { kind: "project" as const, projectId },
            includePlacements: true,
            limit: 1,
          };
          const worktree = { ...registered, target: { kind: "thread" as const, threadId } };
          const page = yield* inventory.listInventory(registered, context);
          const worktreePage = yield* inventory.listInventory(worktree, context);
          assert.equal(worktreePage.checkout, "worktree");
          const worktreeCursor = worktreePage.nextCursor ?? assert.fail("Missing worktree cursor");
          const registeredCursor = page.nextCursor ?? assert.fail("Missing registered cursor");
          const worktreeRest = yield* inventory.listInventory(
            { ...worktree, cursor: worktreeCursor },
            context,
          );
          assert.deepEqual(
            [...worktreePage.rows, ...worktreeRest.rows].flatMap(
              (row) => row.placement?.placementId ?? [],
            ),
            [other],
          );

          environmentId = OTHER_ENV_ID;
          const parallelPage = yield* inventory.listInventory(registered, context);
          const parallelCursor =
            parallelPage.nextCursor ?? assert.fail("Missing other environment cursor");
          environmentId = ENV_ID;
          const change = changes.notify({
            kind: "operation",
            environmentId: ENV_ID,
            projectId,
            logicalRootKeys: [
              skillLogicalRootKey({
                scope: "registered",
                projectId,
                checkoutKey: "registered",
                rootFamily: "neutral",
              }),
            ],
          });
          yield* durable(
            sql.afterCommit(change).pipe(Effect.andThen(Effect.fail("rollback"))),
          ).pipe(Effect.flip);
          yield* inventory.listInventory({ ...registered, cursor: registeredCursor }, context);
          pauseNextScan = true;
          const inFlight = yield* inventory
            .listInventory({ ...registered, refresh: true }, context)
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(scanning);
          yield* durable(
            sql`DELETE FROM skill_placements WHERE placement_id = ${own}`.pipe(
              Effect.andThen(sql.afterCommit(change)),
            ),
          );
          yield* Deferred.succeed(resume, undefined);
          const staleScan = yield* Fiber.join(inFlight);
          assert.equal(staleScan._tag, "Failure");
          if (staleScan._tag === "Failure")
            assert.propertyVal(staleScan.failure, "reason", "snapshot-changed");
          const stale = yield* inventory
            .listInventory({ ...registered, cursor: registeredCursor }, context)
            .pipe(Effect.flip);
          assert.propertyVal(stale, "reason", "cursor-expired");
          yield* inventory.listInventory({ ...worktree, cursor: worktreeCursor }, context);
          environmentId = OTHER_ENV_ID;
          yield* inventory.listInventory({ ...registered, cursor: parallelCursor }, context);
          environmentId = ENV_ID;
          const refreshed = yield* inventory.listInventory({ ...registered, limit: 10 }, context);
          assert.isFalse(refreshed.rows.some((row) => row.placement !== undefined));

          const store = yield* SkillPlacementStore;
          yield* durable(
            store.retireProjectPlacements(
              projectId,
              changes.notify({ kind: "project-retired", projectId }),
            ),
          );
          const retired = yield* inventory
            .listInventory({ ...worktree, cursor: worktreeCursor }, context)
            .pipe(Effect.flip);
          assert.propertyVal(retired, "reason", "cursor-expired");
        }).pipe(Effect.provide(harness));
      }).pipe(Effect.provide(Layer.merge(placementDatabase, Executor.layerPlacementChanges))),
  );

  it.effect("exposes write evidence only for an exact live enriched snapshot reference", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-binding-" }),
      );
      const home = path.join(root, "home");
      const { dir, file } = yield* writeSkillFile(
        path.join(home, ".agents", "skills"),
        "proof",
        "proof",
      );
      const alternate = path.join(dir, "also-skill.md");
      yield* fs.writeFileString(alternate, "second copy");
      const target = { kind: "environment" } as const;
      let environmentId = ENV_ID;

      yield* Effect.gen(function* () {
        const inventory = yield* SkillInventory.SkillInventory;
        const session = { sessionId: SESSION_A, scopes: FULL_SCOPES };
        const sessionB = { sessionId: SESSION_B, scopes: FULL_SCOPES };
        const listedAt = yield* Clock.currentTimeMillis;
        const page = yield* inventory.listInventory({ target }, session);
        const row = page.rows[0]!;
        const ref = {
          snapshotId: page.snapshotId,
          copyId: row.copyId,
          aliasId: row.aliases[0]!.aliasId,
        };
        const binding = yield* SkillInventory.readSkillMutationBinding(session, ref);
        assert.strictEqual(binding.canonicalPath, file);
        assert.strictEqual(binding.lexicalPath, file);
        assert.strictEqual(binding.ancestry.length, 64);
        assert.match(binding.generationId, /^[0-9a-f]{32}$/);
        assert.strictEqual(
          binding.expiresAt,
          listedAt + SkillInventory.SKILL_INVENTORY_CACHE_TTL_MS,
        );
        assert.isTrue(binding.isCurrent());

        const sharedPageB = yield* inventory.listInventory({ target }, sessionB);
        const sharedRowB = sharedPageB.rows[0]!;
        const sharedBindingB = yield* SkillInventory.readSkillMutationBinding(sessionB, {
          snapshotId: sharedPageB.snapshotId,
          copyId: sharedRowB.copyId,
          aliasId: sharedRowB.aliases[0]!.aliasId,
        });
        assert.strictEqual(sharedBindingB.generationId, binding.generationId);
        assert.strictEqual(sharedBindingB.expiresAt, binding.expiresAt);
        assert.isTrue(sharedBindingB.isCurrent());

        for (const [context, candidate, reason] of [
          [sessionB, ref, "snapshot-mismatch"],
          [session, { ...ref, snapshotId: "0".repeat(32) }, "snapshot-expired"],
          [session, { ...ref, copyId: "0".repeat(32) }, "missing-evidence"],
          [session, { ...ref, aliasId: "0".repeat(32) }, "missing-evidence"],
        ] as const) {
          const refusal = yield* Effect.flip(
            SkillInventory.readSkillMutationBinding(context, candidate),
          );
          assert.strictEqual(refusal.reason, reason);
        }

        environmentId = OTHER_ENV_ID;
        const elsewhere = yield* Effect.result(
          SkillInventory.readSkillMutationBinding(session, ref),
        );
        assert.strictEqual(
          elsewhere._tag === "Failure" ? elsewhere.failure.reason : "accepted",
          "snapshot-mismatch",
        );
        environmentId = ENV_ID;

        const narrow = yield* inventory.listInventory(
          { target },
          { ...session, scopes: NARROW_SCOPES },
        );
        assert.strictEqual(
          (yield* Effect.flip(
            SkillInventory.readSkillMutationBinding(session, {
              ...ref,
              snapshotId: narrow.snapshotId,
            }),
          )).reason,
          "lexical-evidence",
        );
        yield* TestClock.adjust(Duration.millis(SkillInventory.SKILL_INVENTORY_CACHE_TTL_MS - 1));
        assert.isTrue(binding.isCurrent());
        yield* TestClock.adjust(Duration.millis(1));
        assert.isFalse(binding.isCurrent());
        assert.isFalse(sharedBindingB.isCurrent());
        assert.strictEqual(
          (yield* Effect.flip(SkillInventory.readSkillMutationBinding(session, ref))).reason,
          "snapshot-expired",
        );

        // Release ends the released session's binding even when another session shares the generation.
        const relPageA = yield* inventory.listInventory({ target }, session);
        const relPageB = yield* inventory.listInventory({ target }, sessionB);
        const relBindingA = yield* SkillInventory.readSkillMutationBinding(session, {
          snapshotId: relPageA.snapshotId,
          copyId: relPageA.rows[0]!.copyId,
          aliasId: relPageA.rows[0]!.aliases[0]!.aliasId,
        });
        const relBindingB = yield* SkillInventory.readSkillMutationBinding(sessionB, {
          snapshotId: relPageB.snapshotId,
          copyId: relPageB.rows[0]!.copyId,
          aliasId: relPageB.rows[0]!.aliases[0]!.aliasId,
        });
        assert.strictEqual(relBindingA.generationId, relBindingB.generationId);
        assert.isTrue(relBindingA.isCurrent());
        assert.isTrue(relBindingB.isCurrent());
        yield* inventory.releaseSession(SESSION_A);
        assert.isFalse(relBindingA.isCurrent());
        assert.isTrue(relBindingB.isCurrent());
        yield* inventory.releaseSession(SESSION_B);
        assert.isFalse(relBindingB.isCurrent());
      }).pipe(
        Effect.provide(
          makeSkillInventoryHarness({ root, home, path, environmentId: () => environmentId }),
        ),
      );

      // Evicting a live generation ends its binding immediately before TTL expiry.
      const evictionProjects = Array.from(
        { length: SkillInventory.SKILL_INVENTORY_CACHE_MAX_ENTRIES },
        (_, i) => makeProjectRow({ projectId: ProjectId.make(`evict-${i}`), workspaceRoot: root }),
      );
      yield* Effect.gen(function* () {
        const inventory = yield* SkillInventory.SkillInventory;
        const session = { sessionId: SESSION_A, scopes: FULL_SCOPES };
        const evictPage = yield* inventory.listInventory({ target }, session);
        const evictRef = {
          snapshotId: evictPage.snapshotId,
          copyId: evictPage.rows[0]!.copyId,
          aliasId: evictPage.rows[0]!.aliases[0]!.aliasId,
        };
        const evictBinding = yield* SkillInventory.readSkillMutationBinding(session, evictRef);
        assert.isTrue(evictBinding.isCurrent());
        for (const project of evictionProjects) {
          yield* inventory.listInventory(
            { target: { kind: "project", projectId: project.projectId } },
            session,
          );
        }
        assert.isFalse(evictBinding.isCurrent());
        assert.strictEqual(
          (yield* Effect.flip(SkillInventory.readSkillMutationBinding(session, evictRef))).reason,
          "snapshot-expired",
        );
        const freshPage = yield* inventory.listInventory({ target }, session);
        const freshBinding = yield* SkillInventory.readSkillMutationBinding(session, {
          snapshotId: freshPage.snapshotId,
          copyId: freshPage.rows[0]!.copyId,
          aliasId: freshPage.rows[0]!.aliases[0]!.aliasId,
        });
        assert.notStrictEqual(freshBinding.generationId, evictBinding.generationId);
        assert.isTrue(freshBinding.isCurrent());
        assert.isFalse(evictBinding.isCurrent());

        // Exact handle eviction ends that binding even while its generation stays live.
        yield* inventory.releaseSession(SESSION_A, freshBinding.privateBinding);
        assert.isTrue(freshBinding.isCurrent());
        const handlePages = [freshPage];
        for (let i = 0; i < SkillInventory.SKILL_INVENTORY_CACHE_MAX_ENTRIES; i += 1) {
          handlePages.push(yield* inventory.listInventory({ target }, session));
        }
        const newestPage = handlePages.at(-1)!;
        const newestBinding = yield* SkillInventory.readSkillMutationBinding(session, {
          snapshotId: newestPage.snapshotId,
          copyId: newestPage.rows[0]!.copyId,
          aliasId: newestPage.rows[0]!.aliases[0]!.aliasId,
        });
        assert.strictEqual(newestBinding.generationId, freshBinding.generationId);
        assert.isTrue(newestBinding.isCurrent());
        assert.isFalse(freshBinding.isCurrent());
        freshBinding.privateBinding.release();
        assert.isTrue(newestBinding.isCurrent());
      }).pipe(
        Effect.provide(makeSkillInventoryHarness({ root, home, path, projects: evictionProjects })),
      );

      const alternateProvider = makeProvider({
        instanceId: "codex",
        driver: "codex",
        skills: [{ name: "also-skill", path: alternate, enabled: true, scope: "user" }],
      });
      yield* Effect.gen(function* () {
        const inventory = yield* SkillInventory.SkillInventory;
        const session = { sessionId: SESSION_A, scopes: FULL_SCOPES };
        const { snapshotId, rows } = yield* inventory.listInventory({ target }, session);
        assert.lengthOf(rows, 2);
        const row = rows.find((row) => row.name === "proof")!;
        const failure = yield* Effect.flip(
          SkillInventory.readSkillMutationBinding(session, {
            snapshotId,
            copyId: row.copyId,
            aliasId: row.aliases[0]!.aliasId,
          }),
        );
        assert.strictEqual(failure.reason, "ambiguous-copy");
      }).pipe(
        Effect.provide(
          makeSkillInventoryHarness({ root, home, path, providers: () => [alternateProvider] }),
        ),
      );
    }),
  );

  it.effect(
    "withdraws public access while retaining just one exact inventory binding (R-99j)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "skill-inventory-last-close-" }),
        );
        const home = path.join(root, "home");
        const workspaceRoot = path.join(root, "checkout");
        const skills = path.join(workspaceRoot, ".agents", "skills");
        yield* writeSkillFile(skills, "first", "first");
        yield* writeSkillFile(skills, "second", "second");
        const projectId = ProjectId.make("last-close-inventory-project");
        const session = { sessionId: SESSION_A, scopes: FULL_SCOPES };
        const other = { sessionId: SESSION_B, scopes: FULL_SCOPES };
        const target = { kind: "project", projectId } as const;
        const harness = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot })],
        });
        yield* Effect.gen(function* () {
          const inventory = yield* SkillInventory.SkillInventory;
          const changes = yield* SkillPlacementChanges;
          const list = { target, limit: 1 };
          const read = Effect.fnUntraced(function* (context: typeof session) {
            const page = yield* inventory.listInventory(list, context);
            const row = page.rows[0]!;
            const ref = {
              snapshotId: page.snapshotId,
              copyId: row.copyId,
              aliasId: row.aliases[0]!.aliasId,
            };
            const binding = yield* SkillInventory.readSkillMutationBinding(context, ref);
            return { page, ref, binding };
          });
          const old = yield* read(session);
          const sameHandle = yield* SkillInventory.readSkillMutationBinding(session, old.ref);
          const otherIssuer = yield* read(other);
          assert.strictEqual(otherIssuer.binding.generationId, old.binding.generationId);
          yield* inventory.releaseSession(SESSION_A, old.binding.privateBinding);
          assert.isTrue(old.binding.isCurrent());
          assert.isFalse(sameHandle.isCurrent());
          assert.isTrue(otherIssuer.binding.isCurrent());
          assert.propertyVal(
            yield* Effect.flip(
              inventory.listInventory({ ...list, cursor: old.page.nextCursor! }, session),
            ),
            "reason",
            "cursor-expired",
          );
          assert.propertyVal(
            yield* Effect.flip(
              inventory.readFile(
                { target, snapshotId: old.ref.snapshotId, copyId: old.ref.copyId },
                session,
              ),
            ),
            "reason",
            "cursor-expired",
          );
          const reconnected = yield* read(session);
          assert.notEqual(reconnected.ref.snapshotId, old.ref.snapshotId);
          assert.strictEqual(reconnected.binding.generationId, old.binding.generationId);
          old.binding.privateBinding.release();
          assert.isFalse(old.binding.isCurrent());
          assert.isTrue(reconnected.binding.isCurrent());
          assert.isTrue(otherIssuer.binding.isCurrent());

          yield* inventory.releaseSession(SESSION_A, reconnected.binding.privateBinding);
          yield* TestClock.adjust(Duration.millis(SkillInventory.SKILL_INVENTORY_CACHE_TTL_MS - 1));
          assert.isTrue(reconnected.binding.isCurrent());
          yield* TestClock.adjust(Duration.millis(1));
          assert.isFalse(reconnected.binding.isCurrent());
          reconnected.binding.privateBinding.release();

          const invalidated = yield* read(session);
          yield* inventory.releaseSession(SESSION_A, invalidated.binding.privateBinding);
          assert.isTrue(invalidated.binding.isCurrent());
          yield* changes.notify({ kind: "project-retired", projectId });
          assert.isFalse(invalidated.binding.isCurrent());
          const renewed = yield* read(session);
          assert.notEqual(renewed.binding.generationId, invalidated.binding.generationId);
          invalidated.binding.privateBinding.release();
          assert.isTrue(renewed.binding.isCurrent());
          renewed.binding.privateBinding.release();
          yield* inventory.releaseSession(SESSION_A, renewed.binding.privateBinding);
          assert.isFalse(renewed.binding.isCurrent());
          assert.strictEqual(
            (yield* Effect.flip(SkillInventory.readSkillMutationBinding(session, renewed.ref)))
              .reason,
            "snapshot-expired",
          );
        }).pipe(Effect.provide(harness));
      }).pipe(Effect.provide(Executor.layerPlacementChanges)),
  );

  it.effect.each([false, true])(
    "serves a reconnect's first page when the old owner exits during checkout verification (retained: %s, R-99w)",
    (transfer) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "skill-inventory-reconnect-" }),
        );
        const workspaceRoot = path.join(root, "checkout");
        const skills = path.join(workspaceRoot, ".agents", "skills");
        yield* writeSkillFile(skills, "first", "first");
        yield* writeSkillFile(skills, "second", "second");
        const projectId = ProjectId.make("reconnect-inventory-project");
        const verificationEntered = yield* Deferred.make<void>();
        const continueVerification = yield* Deferred.make<void>();
        let pauseVerification = false;
        let providerReads = 0;
        const harness = makeSkillInventoryHarness({
          root,
          home: path.join(root, "home"),
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot })],
          beforeReadingProviders: Effect.sync(() => {
            providerReads += 1;
          }),
          fileSystemLayer: Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.make({
              ...fs,
              lstat: (candidate) =>
                Effect.suspend(() => {
                  const stat = fs.lstat(candidate);
                  if (!pauseVerification || candidate !== workspaceRoot) return stat;
                  pauseVerification = false;
                  return Deferred.succeed(verificationEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(continueVerification)),
                    Effect.andThen(stat),
                  );
                }),
            }),
          ),
        });
        yield* Effect.gen(function* () {
          const inventory = yield* SkillInventory.SkillInventory;
          const session = { sessionId: SESSION_A, scopes: FULL_SCOPES };
          const request = {
            target: { kind: "project" as const, projectId },
            includePlacements: true,
            limit: 1,
          };
          const proveFirstRow = ({ snapshotId, rows }: SkillInventoryPage) =>
            SkillInventory.readSkillMutationBinding(session, {
              snapshotId,
              copyId: rows[0]!.copyId,
              aliasId: rows[0]!.aliases[0]!.aliasId,
            });
          const old = yield* inventory.listInventory(request, session);
          const cursor = old.nextCursor ?? assert.fail("Missing inventory cursor");
          const binding = yield* proveFirstRow(old);
          yield* inventory.releaseSession(SESSION_A, transfer ? binding.privateBinding : undefined);
          assert.strictEqual(binding.isCurrent(), transfer);
          const readsBeforeReconnect = providerReads;

          pauseVerification = true;
          const reconnect = yield* Effect.forkScoped(inventory.listInventory(request, session));
          yield* Deferred.await(verificationEntered);
          binding.privateBinding.release();
          assert.isFalse(binding.isCurrent());
          yield* Deferred.succeed(continueVerification, undefined);

          const fresh = decodePage(yield* Fiber.join(reconnect));
          assert.isArray(fresh.placements);
          assert.notEqual(fresh.snapshotId, old.snapshotId);
          const freshBinding = yield* proveFirstRow(fresh);
          assert.notEqual(freshBinding.generationId, binding.generationId);
          assert.isTrue(freshBinding.isCurrent());
          assert.strictEqual(providerReads, readsBeforeReconnect + 1);
          assert.propertyVal(
            yield* Effect.flip(inventory.listInventory({ ...request, cursor }, session)),
            "reason",
            "cursor-expired",
          );
        }).pipe(Effect.provide(harness));
      }).pipe(Effect.provide(placementDatabase)),
  );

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

        const forbiddenFs = FileSystem.layerNoop({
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
          if (fsOnlyList._tag === "EnvironmentAuthorizationError") {
            assert.strictEqual(fsOnlyList.requiredScope, AuthOrchestrationReadScope);
          }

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
          if (fsOnlyRead._tag === "EnvironmentAuthorizationError") {
            assert.strictEqual(fsOnlyRead.requiredScope, AuthOrchestrationReadScope);
          }

          // Narrow client gets checkout:"environment" only for { kind: "environment" }; scratch thread gets "held" (C-7).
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
          assert.strictEqual(scratchPage.checkout, "held");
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
          if (narrowRead._tag === "EnvironmentAuthorizationError") {
            assert.strictEqual(narrowRead.requiredScope, AuthOrchestrationReadScope);
            assert.strictEqual(narrowRead.requiredPermission, AuthFilesystemReadScope);
          }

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
          const req = (index: number, refresh = false, sessionId = SESSION_A) =>
            service.listInventory(
              { target: { kind: "thread", threadId: ThreadId.make(`thread-${index}`) }, refresh },
              { sessionId, scopes: FULL_SCOPES },
            );

          // Start 4 running jobs.
          const runningFibers = yield* Effect.forEach([0, 1, 2, 3], (i) =>
            Effect.forkChild(req(i, false, i === 1 ? SESSION_B : SESSION_A), {
              startImmediately: true,
            }),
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
          const unadmitted = yield* service.listInventory(
            {
              target: { kind: "thread", threadId: ThreadId.make("thread-20") },
              includePlacements: true,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(unadmitted.coverage, "partial-pending");
          assert.strictEqual(unadmitted.checkout, "held");
          assert.isUndefined(unadmitted.placements);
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

          // Disconnect with a job still running. Reconnecting cannot adopt that abandoned job.
          yield* Fiber.join(runningFibers[1]!);
          yield* service.releaseSession(SESSION_B);
          assert.strictEqual((yield* req(1, false, SESSION_B)).coverage, "partial-pending");
          const afterAbandoned = yield* Effect.forkChild(req(5), { startImmediately: true });
          yield* Deferred.succeed(releases.get(threads[1]!.worktreePath!)!, undefined);
          yield* Deferred.await(started.get(threads[5]!.worktreePath!)!);

          // Release remaining running fibers before joining/cleaning up all waiters.
          for (let i = 1; i < totalTargets; i += 1) {
            yield* Deferred.succeed(releases.get(threads[i]!.worktreePath!)!, undefined);
          }
          const completed4 = yield* Fiber.join(queuedAfterTimeout);
          assert.strictEqual(completed4.coverage, "held");
          assert.strictEqual(completed4.checkout, "worktree");
          yield* Fiber.join(afterAbandoned);
          assert.strictEqual((yield* req(1, false, SESSION_B)).coverage, "held");
          assert.strictEqual(callsByTarget.get(threads[1]!.worktreePath!), 2);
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
              { target: { kind: "project", projectId }, includePlacements: true, limit: 250 },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(first.coverage, "partial-truncated");
          assert.isUndefined(first.placements);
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
                {
                  target: { kind: "project", projectId },
                  includePlacements: true,
                  cursor,
                  limit: 250,
                },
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
          const bindingRefusal = yield* Effect.flip(
            SkillInventory.readSkillMutationBinding(
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
              {
                snapshotId: first.snapshotId,
                copyId: sharedRow!.copyId,
                aliasId: sharedRow!.aliases[0]!.aliasId,
              },
            ),
          );
          assert.strictEqual(bindingRefusal.reason, "truncated-evidence");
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
              makeServerConfigLayer(root, path),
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

          // P3-2: Replacing a file while keeping the original alive guarantees a distinct inode -> snapshot-changed.
          const oldEditableStat = yield* fs.lstat(editable.file);
          const keptOldEditable = path.join(root, "kept-old-editable.md");
          yield* fs.rename(editable.file, keptOldEditable);
          yield* fs.writeFileString(editable.file, "# Replaced Inode\n");
          const newEditableStat = yield* fs.lstat(editable.file);
          assert.notStrictEqual(
            Option.getOrUndefined(newEditableStat.ino),
            Option.getOrUndefined(oldEditableStat.ino),
          );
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
              { target: { kind: "thread", threadId: missingThreadId }, includePlacements: true },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(missingPage.checkout, "worktree-missing");
          assert.strictEqual(missingPage.coverage, "held");
          assert.isUndefined(missingPage.placements);
          const deployProjectRow = missingPage.rows.find((row) =>
            row.observations.some(
              (obs) => obs.instanceId === "codex" && obs.resolution === "winner",
            ),
          );
          assert.isDefined(deployProjectRow);
          const fallbackRefusal = yield* Effect.flip(
            SkillInventory.readSkillMutationBinding(
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
              {
                snapshotId: missingPage.snapshotId,
                copyId: deployProjectRow!.copyId,
                aliasId: deployProjectRow!.aliases[0]!.aliasId,
              },
            ),
          );
          assert.strictEqual(fallbackRefusal.reason, "checkout-fallback");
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

  it.effect(
    "P1-1: refuses supplemental roots escaping verified boundary or pointing into server-internal dirs before open",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p1-1-" }),
        );
        const home = path.join(root, "home");
        const repoInternal = path.join(root, "repo-internal");
        const repoEscape = path.join(root, "repo-escape");
        const secretsDir = path.join(root, ".t3", "userdata", "secrets");
        const outsideDir = path.join(root, "outside-skills");
        const projInternal = ProjectId.make("proj-internal-supp");
        const projEscape = ProjectId.make("proj-escape-supp");

        for (const dir of [
          home,
          path.join(repoInternal, ".agents"),
          path.join(repoEscape, ".agents"),
        ]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        const secretSkill = yield* writeSkillFile(
          secretsDir,
          "secret-skill",
          "---\nname: Secret Frontmatter\ndescription: TOP_SECRET_LEAK\n---\nBody\n",
        );
        const outsideSkill = yield* writeSkillFile(
          outsideDir,
          "outside-skill",
          "---\nname: Escaped Frontmatter\ndescription: OUTSIDE_LEAK\n---\nBody\n",
        );
        yield* fs.symlink(secretsDir, path.join(repoInternal, ".agents", "skills"));
        yield* fs.symlink(outsideDir, path.join(repoEscape, ".agents", "skills"));

        const openedPaths: Array<string> = [];
        const nativeFsp = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const openSpy = vi.mocked(NodeFSP.open).mockImplementation(async (target, ...rest) => {
          openedPaths.push(String(target));
          return nativeFsp.open(target, ...rest);
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => openSpy.mockReset().mockImplementation(nativeFsp.open)),
        );
        const spyFs = Layer.succeed(FileSystem.FileSystem, {
          ...fs,
          open: (filePath, options) => {
            openedPaths.push(filePath);
            return fs.open(filePath, options);
          },
        });

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [
            makeProjectRow({ projectId: projInternal, workspaceRoot: repoInternal }),
            makeProjectRow({ projectId: projEscape, workspaceRoot: repoEscape }),
          ],
          fileSystemLayer: spyFs,
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const internalPage = yield* service.listInventory(
            { target: { kind: "project", projectId: projInternal } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.deepStrictEqual(internalPage.rows, []);

          const escapePage = yield* service.listInventory(
            { target: { kind: "project", projectId: projEscape } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.deepStrictEqual(escapePage.rows, []);
        }).pipe(Effect.provide(layer));

        assert.isFalse(openedPaths.includes(secretSkill.file));
        assert.isFalse(openedPaths.includes(outsideSkill.file));
      }),
  );

  it.effect("P1-3: checks resolved file type and identity before calling open on preview", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p1-3-" }),
      );
      const home = path.join(root, "home");
      const repoDir = path.join(root, "repo");
      const projectId = ProjectId.make("proj-p1-3");
      yield* fs.makeDirectory(home, { recursive: true });
      const skill = yield* writeSkillFile(
        path.join(repoDir, ".agents", "skills"),
        "review",
        "# Review\n",
      );

      let overrideMode: "normal" | "fifo" | "new-ino" = "normal";
      const nativeFsp = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      const openSpy = vi.mocked(NodeFSP.open).mockImplementation(async (target, ...rest) => {
        if (String(target) === skill.file && overrideMode !== "normal") {
          throw new Error(`P1-3: open must not be reached in mode ${overrideMode}`);
        }
        return nativeFsp.open(target, ...rest);
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => openSpy.mockReset().mockImplementation(nativeFsp.open)),
      );
      const spyFs = Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        lstat: (target) =>
          fs.lstat(target).pipe(
            Effect.map((info) => {
              if (target !== skill.file || overrideMode === "normal") return info;
              if (overrideMode === "fifo") return { ...info, type: "FIFO" as const };
              return {
                ...info,
                ino: Option.some(Option.getOrElse(info.ino, () => 1n) + 9999n),
              };
            }),
          ),
        open: (target, options) => {
          if (target === skill.file && overrideMode !== "normal") {
            return Effect.die(`P1-3: open must not be reached in mode ${overrideMode}`);
          }
          return fs.open(target, options);
        },
      });

      const layer = makeSkillInventoryHarness({
        root,
        home,
        path,
        projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
        fileSystemLayer: spyFs,
      });

      yield* Effect.gen(function* () {
        const service = yield* SkillInventory.SkillInventory;
        const page = yield* service.listInventory(
          { target: { kind: "project", projectId } },
          { sessionId: SESSION_A, scopes: FULL_SCOPES },
        );
        assert.strictEqual(page.rows.length, 1);
        const copyId = page.rows[0]!.copyId;

        overrideMode = "fifo";
        const fifoRes = yield* service.readFile(
          { target: { kind: "project", projectId }, snapshotId: page.snapshotId, copyId },
          { sessionId: SESSION_A, scopes: FULL_SCOPES },
        );
        assert.deepStrictEqual(fifoRes, { status: "forbidden", copyId });

        overrideMode = "new-ino";
        const changedErr = yield* Effect.flip(
          service.readFile(
            { target: { kind: "project", projectId }, snapshotId: page.snapshotId, copyId },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          ),
        );
        assert.strictEqual(changedErr._tag, "SkillInventoryError");
        if (changedErr._tag === "SkillInventoryError") {
          assert.strictEqual(changedErr.reason, "snapshot-changed");
        }
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "P1-4: keeps queue admission, coalescing, and waiter cleanup atomic under forced-yield scheduling",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p1-4-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projectId = ProjectId.make("proj-p1-4");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(repoDir, { recursive: true });

        const threads: Array<OrchestrationV2AppThread> = [];
        const taskFolders = new Map<string, TaskFolder>();
        const started = new Map<string, Deferred.Deferred<void>>();
        const releases = new Map<string, Deferred.Deferred<void>>();
        const callsByTarget = new Map<string, number>();
        let activeCount = 0;
        let maxActiveCount = 0;

        for (let i = 0; i < 8; i += 1) {
          const wtDir = path.join(root, `task-${i}`, "repo");
          yield* fs.makeDirectory(wtDir, { recursive: true });
          threads.push(
            makeThreadRow({ id: ThreadId.make(`p14-thread-${i}`), projectId, worktreePath: wtDir }),
          );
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
                callsByTarget.set(target, (callsByTarget.get(target) ?? 0) + 1);
                activeCount += 1;
                maxActiveCount = Math.max(maxActiveCount, activeCount);
                const s = started.get(target);
                if (s !== undefined) yield* Deferred.succeed(s, undefined);
                const r = releases.get(target);
                if (r !== undefined) yield* Deferred.await(r);
                activeCount -= 1;
                return taskFolders.get(target) ?? null;
              }),
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const req = (i: number) =>
            service
              .listInventory(
                { target: { kind: "thread", threadId: ThreadId.make(`p14-thread-${i}`) } },
                { sessionId: SESSION_A, scopes: FULL_SCOPES },
              )
              .pipe(Effect.provideService(References.MaxOpsBeforeYield, 1));

          // Occupy 3 of 4 running slots.
          const firstThree = yield* Effect.forEach([0, 1, 2], (i) =>
            Effect.forkChild(req(i), { startImmediately: true }),
          );
          for (const i of [0, 1, 2]) {
            yield* Deferred.await(started.get(threads[i]!.worktreePath!)!);
          }

          // Race two DIFFERENT targets (3 and 4) AND two IDENTICAL targets (3 and 3) on the 4th slot
          // with MaxOpsBeforeYield=1 so any non-atomic check-yield-set interleaves immediately.
          const raceA = yield* Effect.forkChild(req(3));
          const raceB = yield* Effect.forkChild(req(4));
          const raceDup = yield* Effect.forkChild(req(3));

          // Let the scheduler run all admission steps until one enters slot 4.
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          // Release everything and join.
          for (let i = 0; i < 8; i += 1) {
            yield* Deferred.succeed(releases.get(threads[i]!.worktreePath!)!, undefined);
          }
          yield* Effect.forEach([...firstThree, raceA, raceB, raceDup], Fiber.join);

          assert.isAtMost(maxActiveCount, SkillInventory.SKILL_INVENTORY_MAX_RUNNING_JOBS);
          assert.strictEqual(callsByTarget.get(threads[3]!.worktreePath!), 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "P1-5: charges failed partial prefix reads, marks shortened last prefix truncated, and strips full ServerProviderSkill from descriptors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p1-5-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projA = ProjectId.make("proj-p1-5-desc");
        const projB = ProjectId.make("proj-p1-5-prefix");
        yield* fs.makeDirectory(path.join(home, ".agents", "skills"), { recursive: true });
        yield* fs.makeDirectory(path.join(repoDir, ".agents", "skills"), { recursive: true });
        const goodSkill = yield* writeSkillFile(
          path.join(repoDir, ".agents", "skills"),
          "good",
          "# Good\n",
        );

        // (a) Failed partial prefix read MUST charge bytes already read against the 8 MiB budget:
        //     s-0000 reads 4096 bytes then fails; s-0001..s-1023 read 1023 * 8192 = 8,380,416 bytes;
        //     only 4096 bytes remain for s-1024 (size 8192), so s-1024 MUST read <= 4096 bytes!
        const prefixRepo = path.join(root, "repo-prefix");
        const prefixSkillsRoot = path.join(prefixRepo, ".agents", "skills");
        yield* fs.makeDirectory(prefixSkillsRoot, { recursive: true });
        const fakeFiles: Array<string> = [];
        for (let i = 0; i < 1025; i += 1) {
          const f = yield* writeSkillFile(
            prefixSkillsRoot,
            `s-${String(i).padStart(4, "0")}`,
            "# s\n",
          );
          fakeFiles.push(f.file);
        }
        const failFile = fakeFiles[0]!;
        const lastFile = fakeFiles[1024]!;
        const fakeFileSet = new Set(fakeFiles);
        let bytesReadFromLastFile = 0;

        const observedEditSkills: Array<Record<string, unknown>> = [];
        const nativeFsp = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const openSpy = vi.mocked(NodeFSP.open).mockImplementation(async (target, ...rest) => {
          const targetPath = String(target);
          const handle = await nativeFsp.open(target, ...rest);
          if (!fakeFileSet.has(targetPath)) return handle;
          let pos = 0;
          let readCalls = 0;
          const realStat = handle.stat.bind(handle);
          handle.stat = (async (options?: Parameters<typeof handle.stat>[0]) => {
            const info = await realStat(options);
            return Object.assign(Object.create(Object.getPrototypeOf(info)), info, {
              size: options?.bigint ? 8192n : 8192,
            });
          }) as typeof handle.stat;
          handle.read = (async (
            buffer: NodeJS.ArrayBufferView,
            offset?: number | null,
            length?: number | null,
          ) => {
            const resolvedOffset = offset ?? 0;
            const resolvedLength = length ?? buffer.byteLength;
            readCalls += 1;
            const bytes = new Uint8Array(
              buffer.buffer,
              buffer.byteOffset + resolvedOffset,
              resolvedLength,
            );
            if (targetPath === failFile && readCalls === 1) {
              const n = Math.min(resolvedLength, 4096);
              bytes.fill(0x61, 0, n);
              pos += n;
              return { bytesRead: n, buffer };
            }
            if (targetPath === failFile) {
              throw Object.assign(new Error("simulated read failure"), { code: "EIO" });
            }
            const rem = Math.max(0, 8192 - pos);
            const n = Math.min(resolvedLength, rem);
            bytes.fill(0x61, 0, n);
            pos += n;
            if (targetPath === lastFile) bytesReadFromLastFile += n;
            return { bytesRead: n, buffer };
          }) as typeof handle.read;
          return handle;
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => openSpy.mockReset().mockImplementation(nativeFsp.open)),
        );
        const spyFs = Layer.succeed(FileSystem.FileSystem, fs);

        const hugeDesc = "Z".repeat(256 * 1024);
        const codexProvider = makeProvider({
          instanceId: "codex-p15",
          driver: "codex",
          workspaceSnapshots: [
            {
              cwd: repoDir,
              skills: [
                {
                  name: "good",
                  description: hugeDesc,
                  path: goodSkill.file,
                  enabled: true,
                  scope: "project",
                },
              ],
            },
          ],
        });

        const layerB = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [
            makeProjectRow({ projectId: projB, workspaceRoot: prefixRepo }),
            makeProjectRow({ projectId: projA, workspaceRoot: repoDir }),
          ],
          providers: () => [codexProvider],
          fileSystemLayer: spyFs,
          activePromptsLayer: Layer.mock(ActivePrompts.ActivePrompts)({
            evaluateSkillEditContext: (req) =>
              Effect.sync(() => {
                observedEditSkills.push({ ...req });
                return undefined;
              }),
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const truncPage = yield* service.listInventory(
            { target: { kind: "project", projectId: projB }, limit: 10 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(truncPage.coverage, "partial-truncated");
          assert.strictEqual(bytesReadFromLastFile, 4096);

          const descPage = yield* service.listInventory(
            { target: { kind: "project", projectId: projA } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          const goodRow = descPage.rows.find((r) => r.name === "good")!;
          yield* service.readFile(
            {
              target: { kind: "project", projectId: projA },
              snapshotId: descPage.snapshotId,
              copyId: goodRow.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(observedEditSkills.length, 1);
          assert.strictEqual(observedEditSkills[0]!.skillName, "good");
          assert.isFalse("skill" in observedEditSkills[0]!);
          assert.isFalse("description" in observedEditSkills[0]!);
        }).pipe(Effect.provide(layerB));
      }),
  );

  it.effect("charges partial directory reads even when the directory fails mid-stream", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const home = path.join(root, "home");
      const repo = path.join(root, "repo");
      const homeSkills = path.join(home, ".agents", "skills");
      const repoSkills = path.join(repo, ".agents", "skills");
      yield* fs.makeDirectory(homeSkills, { recursive: true });
      yield* fs.makeDirectory(repoSkills, { recursive: true });
      yield* fs.writeFileString(path.join(homeSkills, "SKILL.md"), "# Discarded\n");
      yield* fs.writeFileString(path.join(repoSkills, "SKILL.md"), "# Over budget\n");
      yield* fs.writeFileString(path.join(repoSkills, "other"), "");

      const { opendir } = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      const beforeError = SkillInventory.SKILL_INVENTORY_MAX_DIR_ENTRIES - 1;
      let consumed = 0;
      let closed = false;
      using _open = vi.spyOn(NodeFSP, "opendir").mockImplementation(async (target, options) => {
        const dir = await opendir(target, options);
        if (target !== homeSkills) return dir;
        const close = dir.close.bind(dir);
        return Object.assign(dir, {
          read: () =>
            consumed === beforeError
              ? Promise.reject(
                  Object.assign(new Error("Fixture directory read failed"), { code: "EIO" }),
                )
              : Promise.resolve({ name: consumed++ === 0 ? "SKILL.md" : "unrelated" }),
          close: () => {
            closed = true;
            return close();
          },
        });
      });

      const projectId = ProjectId.make("partial-dir-read");
      yield* Effect.gen(function* () {
        const service = yield* SkillInventory.SkillInventory;
        const page = yield* service.listInventory(
          { target: { kind: "project", projectId } },
          { sessionId: SESSION_A, scopes: FULL_SCOPES },
        );
        assert.strictEqual(consumed, beforeError);
        assert.isTrue(closed);
        assert.deepEqual([page.coverage, page.rows], ["partial-truncated", []]);
      }).pipe(
        Effect.provide(
          makeSkillInventoryHarness({
            root,
            home,
            path,
            projects: [makeProjectRow({ projectId, workspaceRoot: repo })],
          }),
        ),
      );
    }),
  );

  it.effect("starts lexical snapshot expiry after held evidence has finished collecting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const target = { kind: "environment" } as const;
      const session = { sessionId: SESSION_A, scopes: NARROW_SCOPES };
      const layer = makeSkillInventoryHarness({
        root,
        path,
        home: root,
        beforeReadingProviders: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
        ),
        providers: () => [
          makeProvider({
            instanceId: "omp",
            driver: "omp",
            skills: ["first", "second"].map((name) => ({
              name,
              path: `omp:skill:${name}`,
              enabled: true,
            })),
          }),
        ],
      });

      yield* Effect.gen(function* () {
        const service = yield* SkillInventory.SkillInventory;
        const waiting = yield* Effect.forkChild(
          service.listInventory({ target, limit: 1 }, session),
          {
            startImmediately: true,
          },
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.succeed(finish, undefined);
        const first = yield* Fiber.join(waiting);
        const next = service.listInventory({ target, cursor: first.nextCursor! }, session);
        yield* TestClock.adjust("58 seconds");
        assert.strictEqual((yield* next).snapshotId, first.snapshotId);
        yield* TestClock.adjust("2 seconds");
        const expired = yield* next.pipe(Effect.flip);
        assert.instanceOf(expired, SkillInventoryError);
        if (expired._tag === "SkillInventoryError")
          assert.strictEqual(expired.reason, "cursor-expired");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("releases departed owners and stops the timer when the last snapshot leaves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const clock = yield* Clock.Clock;
      let activeTimers = 0;
      const trackedClock: Clock.Clock = {
        ...clock,
        sleep: (duration) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              activeTimers++;
            }),
            () => clock.sleep(duration),
            () =>
              Effect.sync(() => {
                activeTimers--;
              }),
          ),
      };
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const home = path.join(root, "home");
      const skills = path.join(root, ".agents", "skills");
      const projectId = ProjectId.make("release-inventory");
      const target = { kind: "project", projectId } as const;
      const first = { sessionId: SESSION_A, scopes: FULL_SCOPES };
      const second = { sessionId: SESSION_B, scopes: FULL_SCOPES };
      yield* fs.makeDirectory(home);
      yield* writeSkillFile(skills, "first", "# First\n");
      yield* writeSkillFile(skills, "second", "# Second\n");
      const layer = makeSkillInventoryHarness({
        root,
        home,
        path,
        projects: [makeProjectRow({ projectId, workspaceRoot: root })],
      });

      yield* Effect.gen(function* () {
        const service = yield* SkillInventory.SkillInventory;
        const a = yield* service.listInventory({ target, limit: 1 }, first);
        const b = yield* service.listInventory({ target, limit: 1 }, second);
        assert.strictEqual(activeTimers, 1);
        yield* service.releaseSession(SESSION_A);
        const gone = yield* service
          .listInventory({ target, cursor: a.nextCursor! }, first)
          .pipe(Effect.flip);
        assert.instanceOf(gone, SkillInventoryError);
        if (gone._tag === "SkillInventoryError") assert.strictEqual(gone.reason, "cursor-expired");
        const stillHere = yield* service.listInventory({ target, cursor: b.nextCursor! }, second);
        assert.strictEqual(stillHere.snapshotId, b.snapshotId);
        assert.strictEqual(activeTimers, 1);
        yield* service.releaseSession(SESSION_B);
        assert.strictEqual(activeTimers, 0);

        yield* writeSkillFile(skills, "third", "# Third\n");
        const reconnect = yield* service.listInventory({ target }, second);
        assert.lengthOf(reconnect.rows, 3);
      }).pipe(Effect.provide(layer), Effect.provideService(Clock.Clock, trackedClock));
    }),
  );

  it.effect("refresh keeps another session's pages and previews on the old generation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const home = path.join(root, "home");
      const skills = path.join(root, ".agents", "skills");
      const projectId = ProjectId.make("shared-refresh");
      const target = { kind: "project", projectId } as const;
      const owner = { sessionId: SESSION_A, scopes: FULL_SCOPES };
      const refresher = { sessionId: SESSION_B, scopes: FULL_SCOPES };
      yield* fs.makeDirectory(home);
      yield* writeSkillFile(skills, "first", "# First\n");
      yield* writeSkillFile(skills, "second", "# Second\n");

      yield* Effect.gen(function* () {
        const service = yield* SkillInventory.SkillInventory;
        const first = yield* service.listInventory({ target, limit: 1 }, owner);
        yield* writeSkillFile(skills, "third", "# Third\n");
        const refreshed = yield* service.listInventory({ target, refresh: true }, refresher);
        assert.lengthOf(refreshed.rows, 3);

        const next = yield* service.listInventory({ target, cursor: first.nextCursor! }, owner);
        assert.strictEqual(next.snapshotId, first.snapshotId);
        assert.lengthOf(next.rows, 1);
        const preview = yield* service.readFile(
          { target, snapshotId: first.snapshotId, copyId: first.rows[0]!.copyId },
          owner,
        );
        assert.strictEqual(preview.status, "found");
        const current = yield* service.listInventory({ target }, owner);
        assert.deepStrictEqual(current.rows, refreshed.rows);
      }).pipe(
        Effect.provide(
          makeSkillInventoryHarness({
            root,
            home,
            path,
            projects: [makeProjectRow({ projectId, workspaceRoot: root })],
          }),
        ),
      );
    }),
  );

  it.effect(
    "P1-6: enforces single 16-payload budget, cross-session handle fairness, completion-anchored active expiry, and auth before LRU touch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p1-6-" }),
        );
        const home = path.join(root, "home");
        yield* fs.makeDirectory(home, { recursive: true });

        const projectRows: Array<ProjectStore.ProjectRow> = [];
        const scanCounts = new Map<string, number>();
        for (let i = 0; i < 18; i += 1) {
          const dir = path.join(root, `p-${i}`);
          yield* writeSkillFile(path.join(dir, ".agents", "skills"), `sk-a-${i}`, "# A\n");
          yield* writeSkillFile(path.join(dir, ".agents", "skills"), `sk-b-${i}`, "# B\n");
          projectRows.push(
            makeProjectRow({ projectId: ProjectId.make(`p16-${i}`), workspaceRoot: dir }),
          );
        }

        const spyFs = Layer.succeed(FileSystem.FileSystem, {
          ...fs,
          lstat: (target) => {
            for (const row of projectRows) {
              if (target === path.join(row.workspaceRoot, ".agents", "skills")) {
                scanCounts.set(row.projectId, (scanCounts.get(row.projectId) ?? 0) + 1);
              }
            }
            return fs.lstat(target);
          },
        });

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: projectRows,
          fileSystemLayer: spyFs,
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;

          // (a) Single 16-payload budget: 16 enriched targets + 16 narrow first pages from distinct sessions
          //     cannot retain 32 payloads; p16-0 canonical payload must be evicted!
          let oldestQuiet: SkillInventoryPage | undefined;
          for (let i = 0; i < 16; i += 1) {
            const page = yield* service.listInventory(
              { target: { kind: "project", projectId: ProjectId.make(`p16-${i}`) }, limit: 1 },
              { sessionId: AuthSessionId.make(`canon-${i}`), scopes: FULL_SCOPES },
            );
            oldestQuiet ??= page;
          }
          yield* service.listInventory(
            { target: { kind: "project", projectId: ProjectId.make("p16-16") }, refresh: true },
            { sessionId: AuthSessionId.make("canon-15"), scopes: FULL_SCOPES },
          );
          const quietContinued = yield* service.listInventory(
            {
              target: { kind: "project", projectId: ProjectId.make("p16-0") },
              cursor: oldestQuiet!.nextCursor!,
            },
            { sessionId: AuthSessionId.make("canon-0"), scopes: FULL_SCOPES },
          );
          assert.strictEqual(quietContinued.snapshotId, oldestQuiet!.snapshotId);
          const scansBeforeNarrow = scanCounts.get("p16-0") ?? 0;
          for (let i = 0; i < 16; i += 1) {
            yield* service.listInventory(
              { target: { kind: "project", projectId: ProjectId.make(`p16-${i}`) }, limit: 1 },
              { sessionId: AuthSessionId.make(`narrow-${i}`), scopes: NARROW_SCOPES },
            );
          }
          yield* service.listInventory(
            { target: { kind: "project", projectId: ProjectId.make("p16-0") }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.isAbove(scanCounts.get("p16-0") ?? 0, scansBeforeNarrow);

          // (b) Cross-session fairness: Session A gets an enriched handle on p16-16;
          //     noisy Session B makes 16 narrow first pages on p16-17 -> Session A's cursor stays valid!
          const aPage = yield* service.listInventory(
            { target: { kind: "project", projectId: ProjectId.make("p16-16") }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          for (let i = 0; i < 16; i += 1) {
            yield* service.listInventory(
              { target: { kind: "project", projectId: ProjectId.make("p16-17") }, limit: 1 },
              { sessionId: SESSION_B, scopes: NARROW_SCOPES },
            );
          }
          const aPage2 = yield* service.listInventory(
            {
              target: { kind: "project", projectId: ProjectId.make("p16-16") },
              cursor: aPage.nextCursor!,
              limit: 1,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(aPage2.rows.length, 1);

          // (c) Anchored expiry: reusing cached p16-16 at age 59s expires at 60s from completion, NOT 119s!
          yield* TestClock.adjust(Duration.millis(59_000));
          const bReused = yield* service.listInventory(
            { target: { kind: "project", projectId: ProjectId.make("p16-16") }, limit: 1 },
            { sessionId: SESSION_B, scopes: FULL_SCOPES },
          );
          yield* TestClock.adjust(Duration.millis(2_000));
          const bExpired = yield* Effect.flip(
            service.listInventory(
              {
                target: { kind: "project", projectId: ProjectId.make("p16-16") },
                cursor: bReused.nextCursor!,
              },
              { sessionId: SESSION_B, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(bExpired._tag, "SkillInventoryError");
          if (bExpired._tag === "SkillInventoryError") {
            assert.strictEqual(bExpired.reason, "cursor-expired");
          }

          // (d) Ownership checked BEFORE LRU recency touch:
          //     Session A mints 16 handles (h0..h15). Session B tries h0 (cursor-invalid; must NOT bump h0!).
          //     Session A mints h16 -> h0 must be evicted (cursor-expired)!
          const h0 = yield* service.listInventory(
            { target: { kind: "project", projectId: ProjectId.make("p16-16") }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          for (let i = 1; i < SkillInventory.SKILL_INVENTORY_CACHE_MAX_ENTRIES; i += 1) {
            yield* service.listInventory(
              { target: { kind: "project", projectId: ProjectId.make("p16-16") }, limit: 1 },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            );
          }
          const foreignErr = yield* Effect.flip(
            service.listInventory(
              {
                target: { kind: "project", projectId: ProjectId.make("p16-16") },
                cursor: h0.nextCursor!,
              },
              { sessionId: SESSION_B, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(foreignErr._tag, "SkillInventoryError");
          if (foreignErr._tag === "SkillInventoryError") {
            assert.strictEqual(foreignErr.reason, "cursor-invalid");
          }
          // Mint 17th handle for Session A -> h0 should be the LRU victim since Session B did not touch it.
          yield* service.listInventory(
            { target: { kind: "project", projectId: ProjectId.make("p16-16") }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          const h0Evicted = yield* Effect.flip(
            service.listInventory(
              {
                target: { kind: "project", projectId: ProjectId.make("p16-16") },
                cursor: h0.nextCursor!,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(h0Evicted._tag, "SkillInventoryError");
          if (h0Evicted._tag === "SkillInventoryError") {
            assert.strictEqual(h0Evicted.reason, "cursor-expired");
          }

          // (e) Scope-owned active expiry on an idle server:
          //     Mint at current time, advance TestClock past 60s with ZERO incoming calls,
          //     then reset TestClock back before TTL -> active timer already purged the entry!
          const activePage = yield* service.listInventory(
            { target: { kind: "project", projectId: ProjectId.make("p16-17") }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          const beforeIdleMs = yield* Clock.currentTimeMillis;
          yield* TestClock.adjust(
            Duration.millis(SkillInventory.SKILL_INVENTORY_CACHE_TTL_MS + 10),
          );
          yield* TestClock.setTime(beforeIdleMs + 100);
          const activelyPurged = yield* Effect.flip(
            service.listInventory(
              {
                target: { kind: "project", projectId: ProjectId.make("p16-17") },
                cursor: activePage.nextCursor!,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(activelyPurged._tag, "SkillInventoryError");
          if (activelyPurged._tag === "SkillInventoryError") {
            assert.strictEqual(activelyPurged.reason, "cursor-expired");
          }

          // One session refreshing distinct canonical targets must churn its own payloads first.
          const quietTarget = { kind: "project", projectId: ProjectId.make("p16-17") } as const;
          const quietSession = { sessionId: SESSION_A, scopes: FULL_SCOPES };
          const quiet = yield* service.listInventory(
            { target: quietTarget, limit: 1 },
            quietSession,
          );
          let firstNoisy: SkillInventoryPage | undefined;
          for (const project of projectRows.slice(0, 16)) {
            const page = yield* service.listInventory(
              {
                target: { kind: "project", projectId: project.projectId },
                refresh: true,
                limit: 1,
              },
              { sessionId: SESSION_B, scopes: FULL_SCOPES },
            );
            firstNoisy ??= page;
          }
          const quietNext = yield* service.listInventory(
            { target: quietTarget, cursor: quiet.nextCursor! },
            quietSession,
          );
          assert.strictEqual(quietNext.snapshotId, quiet.snapshotId);
          const noisyEvicted = yield* Effect.flip(
            service.listInventory(
              {
                target: { kind: "project", projectId: projectRows[0]!.projectId },
                cursor: firstNoisy!.nextCursor!,
              },
              { sessionId: SESSION_B, scopes: FULL_SCOPES },
            ),
          );
          assert.instanceOf(noisyEvicted, SkillInventoryError);
          if (noisyEvicted._tag === "SkillInventoryError") {
            assert.strictEqual(noisyEvicted.reason, "cursor-expired");
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "P1-7: validates live checkout identity on canonical continuation and binds tracked-folder selection",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p1-7-" }),
        );
        const home = path.join(root, "home");
        const repoV1 = path.join(root, "repo-v1");
        const repoV2 = path.join(root, "repo-v2");
        const repoLink = path.join(root, "repo-link");
        const tracked1 = path.join(root, "tracked-1");
        const tracked2 = path.join(root, "tracked-2");
        const projectId = ProjectId.make("proj-p1-7");
        const wtThreadId = ThreadId.make("thread-p1-7-wt");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* writeSkillFile(path.join(repoV1, ".agents", "skills"), "a", "# A\n");
        yield* writeSkillFile(path.join(repoV1, ".agents", "skills"), "b", "# B\n");
        yield* writeSkillFile(path.join(repoV2, ".agents", "skills"), "c", "# C\n");
        yield* writeSkillFile(path.join(tracked1, ".agents", "skills"), "t1", "# T1\n");
        yield* writeSkillFile(path.join(tracked2, ".agents", "skills"), "t2", "# T2\n");
        yield* fs.symlink(repoV1, repoLink);

        // Verified T3-marked Git worktree under repoV1.
        const wtDir = path.join(root, "wt-live");
        const wtGitDir = path.join(repoV1, ".git", "worktrees", "wt-live");
        yield* fs.makeDirectory(wtGitDir, { recursive: true });
        yield* fs.writeFileString(path.join(wtGitDir, "commondir"), "../..\n");
        yield* fs.writeFileString(path.join(wtGitDir, "gitdir"), `${path.join(wtDir, ".git")}\n`);
        yield* fs.writeFileString(path.join(wtGitDir, T3_WORKTREE_MARKER), "t3\n");
        yield* fs.makeDirectory(wtDir, { recursive: true });
        yield* fs.writeFileString(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);
        yield* writeSkillFile(path.join(wtDir, ".agents", "skills"), "w1", "# W1\n");
        yield* writeSkillFile(path.join(wtDir, ".agents", "skills"), "w2", "# W2\n");

        let currentTracked = [{ name: "t1", path: tracked1 }];
        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          getProject: (id) =>
            id === projectId
              ? makeProjectRow({
                  projectId,
                  workspaceRoot: repoLink,
                  trackedFolders: currentTracked,
                })
              : undefined,
          threads: [makeThreadRow({ id: wtThreadId, projectId, worktreePath: wtDir })],
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;

          // 1) Retarget registered root symlink while keeping the same projected path string `repoLink`.
          const p1 = yield* service.listInventory(
            { target: { kind: "project", projectId }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.isNotNull(p1.nextCursor);
          yield* fs.remove(repoLink);
          yield* fs.symlink(repoV2, repoLink);
          const retargetErr = yield* Effect.flip(
            service.listInventory(
              { target: { kind: "project", projectId }, cursor: p1.nextCursor!, limit: 1 },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(retargetErr._tag, "SkillInventoryError");
          if (retargetErr._tag === "SkillInventoryError") {
            assert.strictEqual(retargetErr.reason, "snapshot-changed");
          }
          // Restore repoLink -> repoV1.
          yield* fs.remove(repoLink);
          yield* fs.symlink(repoV1, repoLink);

          // 2) Removing a verified T3-marked worktree between page 1 and page 2 invalidates continuation.
          const wtP1 = yield* service.listInventory(
            { target: { kind: "thread", threadId: wtThreadId }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(wtP1.checkout, "worktree");
          yield* fs.remove(wtDir, { recursive: true });
          const removedWtErr = yield* Effect.flip(
            service.listInventory(
              {
                target: { kind: "thread", threadId: wtThreadId },
                cursor: wtP1.nextCursor!,
                limit: 1,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
          );
          assert.strictEqual(removedWtErr._tag, "SkillInventoryError");
          if (removedWtErr._tag === "SkillInventoryError") {
            assert.strictEqual(removedWtErr.reason, "snapshot-changed");
          }

          // 3) Changing trackedFolders invalidates BOTH canonical cache reuse AND continuation cursors.
          const tf1 = yield* service.listInventory(
            { target: { kind: "project", projectId }, limit: 10 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.isDefined(tf1.rows.find((r) => r.name === "t1"));
          assert.isUndefined(tf1.rows.find((r) => r.name === "t2"));

          currentTracked = [{ name: "t2", path: tracked2 }];
          const tf2 = yield* service.listInventory(
            { target: { kind: "project", projectId }, limit: 10 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.isDefined(tf2.rows.find((r) => r.name === "t2"));
          assert.isUndefined(tf2.rows.find((r) => r.name === "t1"));

          // Keep the old directory alive so the replacement cannot reuse its inode.
          const beforeReplacement = yield* service.listInventory(
            { target: { kind: "project", projectId }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          const originalStat = yield* fs.stat(repoV1);
          yield* fs.rename(repoV1, path.join(root, "repo-retired"));
          yield* fs.makeDirectory(repoV1);
          assert.notDeepEqual((yield* fs.stat(repoV1)).ino, originalStat.ino);

          const target = { kind: "project", projectId } as const;
          const session = { sessionId: SESSION_A, scopes: FULL_SCOPES };
          const continued = yield* service
            .listInventory({ target, cursor: beforeReplacement.nextCursor! }, session)
            .pipe(Effect.result);
          const previewed = yield* service
            .readFile(
              {
                target,
                snapshotId: beforeReplacement.snapshotId,
                copyId: beforeReplacement.rows[0]!.copyId,
              },
              session,
            )
            .pipe(Effect.result);
          assert.deepEqual(
            [continued, previewed].map((result) =>
              result._tag === "Failure" && result.failure._tag === "SkillInventoryError"
                ? result.failure.reason
                : result._tag,
            ),
            ["snapshot-changed", "snapshot-changed"],
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "P1-8: binds cold personal machine skills to cwd:null for S0 round-trip, rejects mismatched scanDirectory, and revalidates winner alias",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p1-8-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const otherDir = path.join(root, "other-scan-dir");
        const projectId = ProjectId.make("proj-p1-8");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* fs.makeDirectory(otherDir, { recursive: true });

        const personalSkill = yield* writeSkillFile(
          path.join(home, ".agents", "skills"),
          "personal-s0",
          "---\nname: personal-s0\n---\n\nOriginal\n",
        );
        const mismatchedSkill = yield* writeSkillFile(
          path.join(repoDir, ".agents", "skills"),
          "stale-scan",
          "# Stale Scan\n",
        );
        const realAliased = yield* writeSkillFile(
          path.join(repoDir, ".agents", "skills"),
          "real-target",
          "# Aliased\n",
        );
        const aliasWinnerDir = path.join(repoDir, ".agents", "skills", "alias-winner");
        yield* fs.makeDirectory(aliasWinnerDir, { recursive: true });
        const aliasWinnerLink = path.join(aliasWinnerDir, "SKILL.md");
        yield* fs.symlink(realAliased.file, aliasWinnerLink);

        const launchDir = path.join(root, "launch-cwd");
        yield* fs.makeDirectory(launchDir, { recursive: true });
        const launchConflictSkill = yield* writeSkillFile(
          path.join(launchDir, ".agents", "skills"),
          "launch-conflict",
          "# Launch Conflict\n",
        );
        const homeConflictSkill = yield* writeSkillFile(
          path.join(home, ".agents", "skills"),
          "launch-conflict",
          "# Home Conflict\n",
        );

        const grokId = ProviderInstanceId.make("grok-machine");
        const mismatchId = ProviderInstanceId.make("codex-mismatch");
        const aliasId = ProviderInstanceId.make("codex-alias");
        const disagreeId = ProviderInstanceId.make("codex-disagree");

        const machineSkills: ReadonlyArray<ServerProviderSkill> = [
          { name: "personal-s0", path: personalSkill.file, enabled: true, scope: "user" },
        ];
        const mismatchSkills: ReadonlyArray<ServerProviderSkill> = [
          { name: "stale-scan", path: mismatchedSkill.file, enabled: true, scope: "project" },
        ];
        const providers: ReadonlyArray<ServerProvider> = [
          makeProvider({ instanceId: grokId, driver: "grok", skills: [] }),
          makeProvider({
            instanceId: mismatchId,
            driver: "codex",
            workspaceSnapshots: [{ cwd: repoDir, skills: mismatchSkills }],
          }),
          makeProvider({
            instanceId: aliasId,
            driver: "codex",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [
                  { name: "aliased", path: aliasWinnerLink, enabled: true, scope: "project" },
                ],
              },
            ],
          }),
          makeProvider({
            instanceId: disagreeId,
            driver: "codex",
            skills: [
              { name: "launch-conflict", path: launchConflictSkill.file, enabled: true },
              {
                name: "launch-conflict",
                path: homeConflictSkill.file,
                enabled: true,
                scope: "user",
              },
            ],
          }),
        ];

        const grokInstance = {
          instanceId: grokId,
          driverKind: ProviderDriverKind.make("grok"),
          machineSkillDiscovery: { roots: () => Effect.succeed([]) },
        } as unknown as ProviderInstance;

        let heldProviders = providers;
        let aliasCatalogScanning = false;
        let machineCatalogMissing = false;
        let allowS0WriteRefresh = false;
        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          serverCwd: launchDir,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          providers: () => heldProviders,
          instances: [grokInstance],
          allowRefreshMachineSkills: () => allowS0WriteRefresh,
          knownWorkspacesContains: (real) => real === repoDir,
          workspaceSkillInventory: ({ instanceId, cwd, scanCwd }) => {
            if (instanceId === grokId && cwd === null) {
              return {
                outcome: machineCatalogMissing ? "missing" : "current",
                snapshot: undefined,
                machineSkills,
              };
            }
            if (instanceId === aliasId && cwd === repoDir && aliasCatalogScanning) {
              return { outcome: "scanning", snapshot: heldProviders[2]!.workspaceSnapshots![0] };
            }
            if (instanceId === mismatchId && scanCwd !== undefined && scanCwd !== otherDir) {
              return { outcome: "stale", snapshot: providers[1]!.workspaceSnapshots![0] };
            }
            return { outcome: "current", snapshot: undefined };
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const activePrompts = yield* ActivePrompts.ActivePrompts;

          const page = yield* service.listInventory(
            { target: { kind: "project", projectId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );

          // 1) Cold personal machine skill returns cwd:null and succeeds in ActivePrompts.writeSkill!
          const personalRow = page.rows.find((r) => r.name === "personal-s0");
          assert.isDefined(personalRow);
          const personalRead = yield* service.readFile(
            {
              target: { kind: "project", projectId },
              snapshotId: page.snapshotId,
              copyId: personalRow!.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(personalRead.status, "found");
          if (personalRead.status === "found") {
            assert.isDefined(personalRead.s0EditContext);
            assert.isNull(personalRead.s0EditContext!.cwd);
            allowS0WriteRefresh = true;
            const written = yield* activePrompts.writeSkill({
              instanceId: personalRead.s0EditContext!.instanceId,
              cwd: personalRead.s0EditContext!.cwd,
              skillName: ActivePromptSkillName.make(personalRead.s0EditContext!.skillName),
              content: "---\nname: personal-s0\n---\n\nUpdated\n",
              expectedFileId: personalRead.s0EditContext!.fileId,
              expectedRevision: personalRead.s0EditContext!.revision,
            });
            allowS0WriteRefresh = false;
            assert.isTrue(written.revision.length > 0);
          }

          // 2) Mismatched snapshot scanDirectory marks instance stale and omits s0EditContext.
          const mismatchStatus = page.instances.find((i) => i.instanceId === mismatchId)?.status;
          assert.strictEqual(mismatchStatus, "stale");
          const mismatchRow = page.rows.find((r) => r.name === "stale-scan");
          assert.isDefined(mismatchRow);
          const mismatchRead = yield* service.readFile(
            {
              target: { kind: "project", projectId },
              snapshotId: page.snapshotId,
              copyId: mismatchRow!.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(mismatchRead.status, "found");
          if (mismatchRead.status === "found") {
            assert.isUndefined(mismatchRead.s0EditContext);
          }

          const aliasedRow = page.rows.find((r) => r.name === "aliased");
          assert.isDefined(aliasedRow);
          const target = { kind: "project", projectId } as const;
          const session = { sessionId: SESSION_A, scopes: FULL_SCOPES };
          const readAliased = service.readFile(
            { target, snapshotId: page.snapshotId, copyId: aliasedRow!.copyId },
            session,
          );
          const current = yield* readAliased;
          heldProviders = providers.map((provider) =>
            provider.instanceId === aliasId
              ? makeProvider({
                  instanceId: aliasId,
                  driver: "codex",
                  workspaceSnapshots: [
                    {
                      cwd: repoDir,
                      skills: [
                        {
                          name: "aliased",
                          path: mismatchedSkill.file,
                          enabled: true,
                          scope: "project",
                        },
                        { name: "aliased", path: aliasWinnerLink, enabled: true, scope: "project" },
                      ],
                    },
                  ],
                })
              : provider,
          );
          const rebound = yield* readAliased;
          heldProviders = providers;
          aliasCatalogScanning = true;
          const scanning = yield* readAliased;
          aliasCatalogScanning = false;
          machineCatalogMissing = true;
          const missing = yield* service.readFile(
            { target, snapshotId: page.snapshotId, copyId: personalRow!.copyId },
            session,
          );
          assert.deepEqual(
            [current, rebound, scanning, missing].map((read) =>
              read.status === "found" ? read.s0EditContext?.canEdit : read.status,
            ),
            [true, undefined, undefined, undefined],
          );

          // Deleting the winning alias keeps the preview through the supplemental alias.
          yield* fs.remove(aliasWinnerLink);
          const aliasedRead = yield* readAliased;
          assert.strictEqual(aliasedRead.status, "found");
          if (aliasedRead.status === "found") {
            assert.isUndefined(aliasedRead.s0EditContext);
          }

          // 4) Cold fallback winner that disagrees with S0's unfiltered cwd:null winner omits s0EditContext.
          const disagreeRow = page.rows.find((r) => r.name === "launch-conflict");
          assert.isDefined(disagreeRow);
          const disagreeRead = yield* service.readFile(
            {
              target: { kind: "project", projectId },
              snapshotId: page.snapshotId,
              copyId: disagreeRow!.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(disagreeRead.status, "found");
          if (disagreeRead.status === "found") {
            assert.isUndefined(disagreeRead.s0EditContext);
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "P2-1: labels narrow scratch-thread inventory as held while keeping environment-only data",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p2-1-" }),
        );
        const home = path.join(root, "home");
        const scratchProjectId = ProjectId.make("proj-p2-1-scratch");
        const scratchThreadId = ThreadId.make("thread-p2-1-scratch");
        const scratchRoot = scratchFolderRoot(path.join(root, ".t3"), path);

        const provider = makeProvider({
          instanceId: "codex",
          driver: "codex",
          skills: [
            {
              name: "env-skill",
              path: path.join(home, ".agents", "skills", "env", "SKILL.md"),
              enabled: true,
              scope: "user",
            },
          ],
          workspaceSnapshots: [
            {
              cwd: scratchRoot,
              skills: [
                {
                  name: "scratch-leak",
                  path: path.join(scratchRoot, ".agents", "skills", "leak", "SKILL.md"),
                  enabled: true,
                  scope: "project",
                },
              ],
            },
          ],
        });

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId: scratchProjectId, workspaceRoot: scratchRoot })],
          threads: [makeThreadRow({ id: scratchThreadId, projectId: scratchProjectId })],
          providers: () => [provider],
          activePromptsLayer: ActivePrompts.layerEmpty,
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const page = yield* service.listInventory(
            { target: { kind: "thread", threadId: scratchThreadId } },
            { sessionId: SESSION_A, scopes: NARROW_SCOPES },
          );
          assert.strictEqual(page.checkout, "held");
          assert.strictEqual(page.coverage, "partial-no-fs-read");
          assert.deepStrictEqual(
            page.rows.map((r) => r.name),
            ["env-skill"],
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("P2-3-inv: deduplicates, caps, and flags protection roots when exceeding cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p2-3-inv-" }),
      );
      const home = path.join(root, "home");
      const repoDir = path.join(root, "repo");
      const projectId = ProjectId.make("proj-p2-3-inv");
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.makeDirectory(repoDir, { recursive: true });

      const manyRoots = Array.from({ length: 270 }, (_, idx) => ({
        directory: path.join(root, "managed", `r-${idx}`),
        kind: "builtIn" as const,
      }));
      const instance = {
        instanceId: ProviderInstanceId.make("many-roots-inst"),
        driverKind: ProviderDriverKind.make("codex"),
        managedSkillRoots: () => Effect.succeed(manyRoots),
      } as unknown as ProviderInstance;

      const layer = makeSkillInventoryHarness({
        root,
        home,
        path,
        projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
        instances: [instance],
      });

      yield* Effect.gen(function* () {
        const service = yield* SkillInventory.SkillInventory;
        const page = yield* service.listInventory(
          { target: { kind: "project", projectId } },
          { sessionId: SESSION_A, scopes: FULL_SCOPES },
        );
        assert.strictEqual(page.coverage, "partial-truncated");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "P2-4: preserves neutral machine skills when launch cwd encloses home and reports missing/scanning cold lists accurately",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p2-4-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(home, "repo");
        const projectId = ProjectId.make("proj-p2-4");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        const grokSkill = yield* writeSkillFile(
          path.join(home, ".grok", "skills"),
          "grok-neutral",
          "# Grok Neutral\n",
        );

        const grokId = ProviderInstanceId.make("grok-cold");
        const missingId = ProviderInstanceId.make("codex-missing");
        const scanningEmptyId = ProviderInstanceId.make("codex-scanning-empty");
        const scanningStaleId = ProviderInstanceId.make("codex-scanning-stale");

        const providers: ReadonlyArray<ServerProvider> = [
          makeProvider({ instanceId: grokId, driver: "grok", skills: [] }),
          makeProvider({ instanceId: missingId, driver: "codex", skills: [] }),
          makeProvider({ instanceId: scanningEmptyId, driver: "codex", skills: [] }),
          makeProvider({
            instanceId: scanningStaleId,
            driver: "codex",
            skills: [
              { name: "stale-fallback", path: grokSkill.file, enabled: true, scope: "user" },
            ],
          }),
        ];

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          // Launch cwd (`root`) encloses `home` (`root/home`), like launching from `/`.
          serverCwd: root,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          providers: () => providers,
          workspaceSkillInventory: ({ instanceId, cwd }) => {
            if (instanceId === grokId && cwd === null) {
              return {
                outcome: "current",
                snapshot: undefined,
                machineSkills: [{ name: "grok-neutral", path: grokSkill.file, enabled: true }],
              };
            }
            if (instanceId === missingId) return { outcome: "missing", snapshot: undefined };
            if (instanceId === scanningEmptyId) return { outcome: "scanning", snapshot: undefined };
            if (instanceId === scanningStaleId) return { outcome: "scanning", snapshot: undefined };
            return { outcome: "current", snapshot: undefined };
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const page = yield* service.listInventory(
            { target: { kind: "project", projectId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.isDefined(page.rows.find((r) => r.name === "grok-neutral"));

          const statusById = new Map(page.instances.map((i) => [i.instanceId, i.status]));
          assert.strictEqual(statusById.get(grokId), "held");
          assert.strictEqual(statusById.get(missingId), "unavailable");
          assert.strictEqual(statusById.get(scanningEmptyId), "unavailable");
          assert.strictEqual(statusById.get(scanningStaleId), "stale");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "P2-5: computes foreignRank per (pinKey, copyId) and deduplicates repeated aliases per instance without burning observation slots",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p2-5-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projectId = ProjectId.make("proj-p2-5");
        yield* fs.makeDirectory(home, { recursive: true });

        const fileA = yield* writeSkillFile(path.join(home, ".agents", "skills"), "a", "# A\n");
        const fileB = yield* writeSkillFile(path.join(home, ".agents", "skills"), "b", "# B\n");
        const fileC = yield* writeSkillFile(path.join(home, ".agents", "skills"), "c", "# C\n");
        const aliasesA: Array<string> = [fileA.file];
        for (let i = 1; i <= 3; i += 1) {
          const dir = path.join(repoDir, ".agents", "skills", `alias-a-${i}`);
          yield* fs.makeDirectory(dir, { recursive: true });
          const link = path.join(dir, "SKILL.md");
          yield* fs.symlink(fileA.file, link);
          aliasesA.push(link);
        }

        // Provider 0 lists fileA as personal `docs`.
        // Provider 1 lists fileB as personal `review`.
        // Provider 2 lists fileA as project `review` via 4 enabled aliases!
        // Providers 3..8 also list fileA as project `review` (so total 8 unique instances observe fileA).
        const providers: Array<ServerProvider> = [
          makeProvider({
            instanceId: "p0",
            driver: "codex",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [
                  { name: "docs", path: fileA.file, enabled: true, scope: "user" },
                  { name: "triage", path: fileC.file, enabled: false, scope: "user" },
                ],
              },
            ],
          }),
          makeProvider({
            instanceId: "p1",
            driver: "claudeAgent",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [
                  { name: "review", path: fileB.file, enabled: true, scope: "user" },
                  { name: "triage", path: fileB.file, enabled: true, scope: "user" },
                ],
              },
            ],
          }),
          makeProvider({
            instanceId: "p2",
            driver: "cursor",
            workspaceSnapshots: [
              {
                cwd: repoDir,
                skills: [
                  ...aliasesA.map((p) => ({
                    name: "review",
                    path: p,
                    enabled: true,
                    scope: "project",
                  })),
                  { name: "triage", path: fileC.file, enabled: true, scope: "project" },
                ],
              },
            ],
          }),
          ...Array.from({ length: 6 }, (_, idx) =>
            makeProvider({
              instanceId: `p${idx + 3}`,
              driver: "codex",
              workspaceSnapshots: [
                {
                  cwd: repoDir,
                  skills: [{ name: "review", path: fileA.file, enabled: true, scope: "project" }],
                },
              ],
            }),
          ),
        ];

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          providers: () => providers,
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const page = yield* service.listInventory(
            { target: { kind: "project", projectId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          const rowA = page.rows.find((r) => r.observations.some((o) => o.pinKey === "docs"))!;
          const rowB = page.rows.find((r) => r.observations.some((o) => o.instanceId === "p1"))!;
          const rowC = page.rows.find((r) =>
            r.observations.some((o) => o.instanceId === "p0" && o.pinKey === "triage"),
          )!;

          // For pinKey "review", fileB (personal, p1) MUST outrank fileA (project, p2), NOT inherit p0's "docs" scope!
          const reviewB = rowB.observations.find((o) => o.pinKey === "review")!;
          const reviewA = rowA.observations.find(
            (o) => o.instanceId === "p2" && o.pinKey === "review",
          )!;
          assert.strictEqual(reviewB.foreignRank, 0);
          assert.strictEqual(reviewA.foreignRank, 1);

          // For "triage", C keeps its first listing's personal scope and order when p2 enables it.
          assert.deepEqual(
            [
              rowC.observations.find((o) => o.instanceId === "p0")?.foreignRank,
              rowC.observations.find((o) => o.instanceId === "p2")?.foreignRank,
              rowB.observations.find((o) => o.pinKey === "triage")?.foreignRank,
            ],
            [undefined, 0, 1],
          );

          // All 4 aliases of fileA are preserved independently, while p2 emitted ONLY 1 observation
          // so all 8 instances (p0, p2..p8) fit without truncating observations!
          assert.isAtLeast(rowA.aliases.length, 4);
          assert.strictEqual(rowA.observations.filter((o) => o.instanceId === "p2").length, 1);
          assert.strictEqual(rowA.observations.length, 8);
          assert.isFalse(rowA.observationsTruncated);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "P2-6: rejects unknown or virtual copies in readFile before running checkout resolution or disk I/O",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p2-6-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projectId = ProjectId.make("proj-p2-6");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(repoDir, { recursive: true });

        let lstatCount = 0;
        const spyFs = Layer.succeed(FileSystem.FileSystem, {
          ...fs,
          lstat: (target) => {
            lstatCount += 1;
            return fs.lstat(target);
          },
        });

        const ompProvider = makeProvider({
          instanceId: "omp",
          driver: "omp",
          workspaceSnapshots: [
            { cwd: repoDir, skills: [{ name: "virt", path: "omp:skill:virt", enabled: true }] },
          ],
        });

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          providers: () => [ompProvider],
          fileSystemLayer: spyFs,
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const page = yield* service.listInventory(
            { target: { kind: "project", projectId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          const virtRow = page.rows.find((r) => r.kind === "virtual")!;

          lstatCount = 0;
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
          assert.strictEqual(lstatCount, 0);

          assert.deepStrictEqual(
            yield* service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: virtRow.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            ),
            { status: "virtual", copyId: virtRow.copyId },
          );
          assert.strictEqual(lstatCount, 0);
        }).pipe(Effect.provide(layer));

        // Managed-root cap in ActivePrompts.evaluateSkillEditContext fails closed past 256 roots.
        const capSkill = yield* writeSkillFile(
          path.join(repoDir, ".agents", "skills"),
          "cap-edit",
          "# Cap Edit\n",
        );
        const capProvider = makeProvider({
          instanceId: "codex-cap",
          driver: "codex",
          workspaceSnapshots: [
            {
              cwd: repoDir,
              skills: [{ name: "cap-edit", path: capSkill.file, enabled: true, scope: "project" }],
            },
          ],
        });
        const tooManyManaged = Array.from({ length: 270 }, (_, idx) => ({
          directory: path.join(root, "managed-cap", `r-${idx}`),
          kind: "builtIn" as const,
        }));
        const capInstance = {
          instanceId: ProviderInstanceId.make("codex-cap"),
          driverKind: ProviderDriverKind.make("codex"),
          managedSkillRoots: () => Effect.succeed(tooManyManaged),
        } as unknown as ProviderInstance;
        const capLayer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          providers: () => [capProvider],
          instances: [capInstance],
          knownWorkspacesContains: (real) => real === repoDir,
        });
        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const capPage = yield* service.listInventory(
            { target: { kind: "project", projectId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          const capRow = capPage.rows.find((r) => r.name === "cap-edit")!;
          const capRead = yield* service.readFile(
            {
              target: { kind: "project", projectId },
              snapshotId: capPage.snapshotId,
              copyId: capRow.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(capRead.status, "found");
          if (capRead.status === "found") {
            assert.isUndefined(capRead.s0EditContext);
          }
        }).pipe(Effect.provide(capLayer));
      }),
  );

  it.effect(
    "P3-1: slices multi-page responses under 250 KiB using precomputed row sizes without re-serializing rows",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p3-1-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projectId = ProjectId.make("proj-p3-1");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(repoDir, { recursive: true });

        const desc250 = "D".repeat(250);
        const skills: ReadonlyArray<ServerProviderSkill> = Array.from({ length: 600 }, (_, i) => ({
          name: `virt-skill-${String(i).padStart(4, "0")}`,
          description: desc250,
          path: `omp:skill:virt-${i}`,
          enabled: true,
        }));
        const provider = makeProvider({
          instanceId: "omp-p31",
          driver: "omp",
          workspaceSnapshots: [{ cwd: repoDir, skills }],
        });

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          providers: () => [provider],
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          // Populate canonical generation once.
          yield* service.listInventory(
            { target: { kind: "project", projectId }, limit: 1 },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );

          // Now paginate the cached 600-row generation and ensure page slicing never re-stringifies rows or pages.
          let nonCursorStringifies = 0;
          const origStringify = JSON.stringify;
          using _spy = vi.spyOn(JSON, "stringify").mockImplementation((value, replacer, space) => {
            if (!Array.isArray(value) || value.length !== 3 || value[0] !== 1) {
              nonCursorStringifies += 1;
            }
            return origStringify(value, replacer as never, space);
          });

          const collected: Array<string> = [];
          let cursor: string | undefined;
          let pages = 0;
          do {
            const page = yield* service.listInventory(
              {
                target: { kind: "project", projectId },
                ...(cursor === undefined ? {} : { cursor }),
                limit: 250,
              },
              { sessionId: SESSION_B, scopes: FULL_SCOPES },
            );
            pages += 1;
            const byteLen = Buffer.byteLength(origStringify(page), "utf8");
            assert.isAtMost(byteLen, SkillInventory.SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES);
            for (const row of page.rows) collected.push(row.copyId);
            cursor = page.nextCursor ?? undefined;
          } while (cursor !== undefined);

          assert.strictEqual(collected.length, 600);
          assert.isAtLeast(pages, 3);
          assert.strictEqual(nonCursorStringifies, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "P3-3: exact preview reads at most ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES from the opened handle",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-p3-3-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projectId = ProjectId.make("proj-p3-3");
        yield* fs.makeDirectory(home, { recursive: true });
        const bigDir = path.join(repoDir, ".agents", "skills", "big");
        yield* fs.makeDirectory(bigDir, { recursive: true });
        const bigFile = path.join(bigDir, "SKILL.md");
        yield* fs.writeFile(
          bigFile,
          new Uint8Array(ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 100).fill(0x61),
        );

        let bytesReadFromBigFile = 0;
        const nativeFsp = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const openSpy = vi.mocked(NodeFSP.open).mockImplementation(async (target, ...rest) => {
          const handle = await nativeFsp.open(target, ...rest);
          if (String(target) === bigFile) {
            const realRead = handle.read.bind(handle);
            handle.read = (async (...args: Parameters<typeof handle.read>) => {
              const res = await realRead(...args);
              bytesReadFromBigFile += res.bytesRead;
              return res;
            }) as typeof handle.read;
          }
          return handle;
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => openSpy.mockReset().mockImplementation(nativeFsp.open)),
        );
        const spyFs = Layer.succeed(FileSystem.FileSystem, fs);

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
          fileSystemLayer: spyFs,
        });

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const page = yield* service.listInventory(
            { target: { kind: "project", projectId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          bytesReadFromBigFile = 0;
          const res = yield* service.readFile(
            {
              target: { kind: "project", projectId },
              snapshotId: page.snapshotId,
              copyId: page.rows[0]!.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(res.status, "found");
          if (res.status === "found") {
            assert.isTrue(res.truncated);
            assert.strictEqual(res.byteLength, ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 100);
          }
          assert.isAtMost(bytesReadFromBigFile, ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "blocks protected symlink aliases and deterministic ancestor swaps in listInventory and readFile while allowing ordinary hard links",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-l2-guard-" }),
        );
        const home = path.join(root, "home");
        const repoDir = path.join(root, "repo");
        const projectId = ProjectId.make("proj-l2-guard");
        const stateDir = path.join(root, ".t3", "userdata");
        const protectedDir = path.join(stateDir, "secret-request-files");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(protectedDir, { recursive: true });

        // 1. Ordinary hard-linked skill inside workspace must still scan and preview cleanly.
        const ordinarySrc = path.join(repoDir, "ordinary-src.md");
        const ordinaryDir = path.join(repoDir, ".agents", "skills", "ordinary");
        const ordinaryFile = path.join(ordinaryDir, "SKILL.md");
        yield* fs.makeDirectory(ordinaryDir, { recursive: true });
        yield* fs.writeFileString(
          ordinarySrc,
          "---\nname: OrdinaryHardLink\ndescription: Ordinary ok\n---\nOrdinary body\n",
        );
        yield* fs.link(ordinarySrc, ordinaryFile);

        // 2. Symlink alias inside .agents/skills pointing to a protected file must not leak frontmatter or body.
        const protectedSecret = path.join(protectedDir, "SKILL.md");
        yield* fs.writeFileString(
          protectedSecret,
          "---\nname: SecretAlias\ndescription: PROTECTED_DESC_SECRET\n---\nPROTECTED_BODY_SECRET\n",
        );
        const aliasDir = path.join(repoDir, ".agents", "skills", "aliased");
        const aliasFile = path.join(aliasDir, "SKILL.md");
        yield* fs.makeDirectory(aliasDir, { recursive: true });
        yield* fs.symlink(protectedSecret, aliasFile);

        // 3. Race target: swapped right before NodeFSP.open during readFile.
        const raceDir = path.join(repoDir, ".agents", "skills", "raced");
        const raceParked = path.join(repoDir, ".agents", "skills", "raced-parked");
        const raceFile = path.join(raceDir, "SKILL.md");
        yield* fs.makeDirectory(raceDir, { recursive: true });
        yield* fs.writeFileString(raceFile, "---\nname: RacedSkill\n---\nSafe raced body\n");
        const canonicalRaceFile = yield* fs.realPath(raceFile);

        const layer = makeSkillInventoryHarness({
          root,
          home,
          path,
          projects: [makeProjectRow({ projectId, workspaceRoot: repoDir })],
        });
        const nativeFsp = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );

        yield* Effect.gen(function* () {
          const service = yield* SkillInventory.SkillInventory;
          const page = yield* service.listInventory(
            { target: { kind: "project", projectId } },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );

          // Ordinary hard-linked skill gets its parsed frontmatter and readable preview.
          const ordinaryRow = page.rows.find((row) => row.name === "OrdinaryHardLink");
          assert.isDefined(ordinaryRow);
          const ordinaryRead = yield* service.readFile(
            {
              target: { kind: "project", projectId },
              snapshotId: page.snapshotId,
              copyId: ordinaryRow!.copyId,
            },
            { sessionId: SESSION_A, scopes: FULL_SCOPES },
          );
          assert.strictEqual(ordinaryRead.status, "found");
          if (ordinaryRead.status === "found") {
            assert.include(ordinaryRead.content, "Ordinary body");
          }

          // Hard-linked alias to protected file must NEVER leak frontmatter description in listInventory
          // and must NEVER return found/bytes in readFile.
          assert.isFalse(JSON.stringify(page.rows).includes("PROTECTED_DESC_SECRET"));
          const aliasRow = page.rows.find((row) => row.name === "aliased");
          if (aliasRow !== undefined) {
            const aliasRead = yield* service.readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: aliasRow.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            );
            assert.strictEqual(aliasRead.status, "forbidden");
          }

          // Ancestor swap right before NodeFSP.open during readFile must refuse without leaking bytes.
          const raceRow = page.rows.find((row) => row.name === "RacedSkill");
          assert.isDefined(raceRow);
          let swapped = false;
          const openSpy = vi.mocked(NodeFSP.open).mockImplementation(async (target, ...rest) => {
            if (!swapped && String(target) === canonicalRaceFile) {
              swapped = true;
              await nativeFsp.rename(raceDir, raceParked);
              await nativeFsp.symlink(protectedDir, raceDir, "junction");
            }
            return nativeFsp.open(target, ...rest);
          });
          const cleanupSwap = Effect.suspend(() =>
            Effect.gen(function* () {
              openSpy.mockReset().mockImplementation(nativeFsp.open);
              if (swapped) {
                yield* fs.remove(raceDir, { force: true }).pipe(Effect.ignore);
                yield* fs.rename(raceParked, raceDir).pipe(Effect.ignore);
              }
            }),
          );
          const racedRead = yield* service
            .readFile(
              {
                target: { kind: "project", projectId },
                snapshotId: page.snapshotId,
                copyId: raceRow!.copyId,
              },
              { sessionId: SESSION_A, scopes: FULL_SCOPES },
            )
            .pipe(Effect.result, Effect.ensuring(cleanupSwap));
          assert.isTrue(swapped);
          assert.isFalse(racedRead._tag === "Success" && racedRead.success.status === "found");
        }).pipe(Effect.provide(layer));
      }),
  );
});
