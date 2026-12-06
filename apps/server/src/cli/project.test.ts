import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
// @effect-diagnostics nodeBuiltinImport:off - CLI integration uses temporary Node paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ProjectId,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import * as SecretStoreAdmission from "../auth/SecretStoreAdmission.ts";
import { acquireLayoutLock, secretStoreLockPath } from "../auth/SecretStoreLock.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
} from "../auth/secretStoreIsolation.testkit.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { cli } from "../binCli.ts";
import { makeProjectCliRuntimeLayer } from "./project.ts";
import * as ServerConfig from "../config.ts";
import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);
const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(Effect.provide(layerCliRuntime));

const makeRefusedFetch = (): typeof globalThis.fetch => () =>
  Promise.reject(
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    }),
  );

const makeDropPostFetch =
  (onPost: () => void): typeof globalThis.fetch =>
  async (_input, init) => {
    if (init?.method === "POST") {
      onPost();
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      });
    }
    return Response.json({ projects: [], updatedAt: "2026-01-01T00:00:00.000Z" });
  };

const makeConfig = (baseDir: string) =>
  Effect.gen(function* () {
    const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    return {
      logLevel: "Info",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otelEnvironment: OtelEnvironment.none,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      mode: "web",
      port: 0,
      host: "127.0.0.1",
      cwd: process.cwd(),
      baseDir,
      ...derivedPaths,
      staticDir: undefined,
      devUrl: undefined,
      devAllowedOrigins: [],
      noBrowser: true,
      startupPresentation: "browser",
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    } satisfies ServerConfig.ServerConfig["Service"];
  });

const withProjectService = <A, E>(
  baseDir: string,
  use: (projects: ProjectService.ProjectService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const config = yield* makeConfig(baseDir);
    const layer = RuntimeLayer.layerProjectService.pipe(
      Layer.provideMerge(ProjectEnrichmentService.layer),
      Layer.provideMerge(RepositoryIdentityResolver.layer),
      Layer.provideMerge(ProjectFaviconResolver.layer),
      Layer.provideMerge(T3ProjectFileLoader.layer),
      Layer.provideMerge(WorkspacePaths.layer),
      Layer.provideMerge(
        ServerSettings.layer.pipe(
          Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
        ),
      ),
      Layer.provideMerge(SqlitePersistence.layerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
    );
    return yield* ProjectService.ProjectService.pipe(Effect.flatMap(use), Effect.provide(layer));
  });

const readProjects = (baseDir: string) =>
  withProjectService(baseDir, (projects) => projects.snapshot);

it.effect(
  "adds, renames, and removes projects, and tracks folders on add, through the V2 project CLI domain",
  () =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-cli-"));
      const workspaceRoot = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-v2-project-workspace-"),
      );

      yield* runCli(["project", "add", workspaceRoot, "--title", "Alpha", "--base-dir", baseDir]);
      const added = (yield* readProjects(baseDir)).projects[0];
      assert.equal(added?.title, "Alpha");
      assert.equal(added?.workspaceRoot, workspaceRoot);

      yield* runCli(["project", "rename", workspaceRoot, "Beta", "--base-dir", baseDir]);
      assert.equal((yield* readProjects(baseDir)).projects[0]?.title, "Beta");

      yield* runCli(["project", "remove", added?.id ?? "", "--base-dir", baseDir]);
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);

      // Repositories inside the folder are found; `--track` adds one from outside it.
      const shared = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-shared-"));
      NodeFS.mkdirSync(NodePath.join(workspaceRoot, "api", ".git"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(workspaceRoot, "notes"));
      yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        `${shared}${NodePath.sep}`,
        "--base-dir",
        baseDir,
      ]);
      assert.deepEqual((yield* readProjects(baseDir)).projects[0]?.trackedFolders, [
        { path: NodePath.join(workspaceRoot, "api"), name: "api", discovered: true },
        { path: shared, name: NodePath.basename(shared) },
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("the owning local CLI refuses forced removal of a project with Skills repair debt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-cli-skills-" });
    const workspaceRoot = NodePath.join(baseDir, "workspace");
    yield* fs.makeDirectory(workspaceRoot);
    yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]);
    const [project] = (yield* readProjects(baseDir)).projects;
    const projectId = project?.id ?? assert.fail("Project was not created");
    const { dbPath } = yield* makeConfig(baseDir);
    const changeStatus = (status: "repair-required" | "retired") =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
        INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
          operation_kind, schema_version, precondition_digest, plan_json, reserved_bytes,
          created_at, finished_at, project_id, status)
        VALUES (${"c".repeat(32)}, 'session', 'req', 'target', 'install-copy', 1,
          ${"a".repeat(64)}, '{}', 0, 0, 0, ${projectId}, ${status})
        ON CONFLICT(op_id) DO UPDATE SET status = excluded.status
      `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    yield* changeStatus("repair-required");
    const remove = runCli(["project", "remove", projectId, "--force", "--base-dir", baseDir]);
    const refusal = yield* remove.pipe(Effect.result);
    assert.equal(refusal._tag, "Failure");
    if (refusal._tag === "Failure") {
      assert.propertyVal(refusal.failure, "_tag", "ProjectSkillsRetirementBlockedError");
      assert.propertyVal(refusal.failure, "reason", "repair-required");
    }
    assert.equal((yield* readProjects(baseDir)).projects[0]?.id, projectId);
    yield* changeStatus("retired");
    yield* remove;
    assert.deepEqual((yield* readProjects(baseDir)).projects, []);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["snapshot", "mutation"] as const)(
  "waits for a busy live server's %s response",
  (slowRequest) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-project-cli-" });
      const baseDir = NodePath.join(root, "state");
      const workspaceRoot = NodePath.join(root, "workspace");
      yield* fs.makeDirectory(workspaceRoot);
      const stateDir = NodePath.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations();
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: NodePath.join(stateDir, "statev2.sqlite") }),
        ),
      );
      yield* persistServerRuntimeState({
        path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const now = "2026-01-01T00:00:00.000Z";
      const requestReceived = Promise.withResolvers<void>();
      const releaseResponse = Promise.withResolvers<void>();
      let snapshotRequests = 0;
      let mutations = 0;
      const fetch: typeof globalThis.fetch = async (_input, init) => {
        const isMutation = init?.method === "POST";
        if (isMutation) mutations++;
        else snapshotRequests++;
        if (slowRequest === "mutation" ? isMutation : !isMutation) {
          requestReceived.resolve();
          await releaseResponse.promise;
        }
        return Response.json(
          isMutation
            ? {
                id: "live-project",
                title: NodePath.basename(workspaceRoot),
                workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
              }
            : { projects: [], updatedAt: now },
        );
      };

      const add = yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.forkChild,
      );
      yield* Effect.promise(() => requestReceived.promise);
      yield* TestClock.adjust("2 seconds");
      releaseResponse.resolve();
      yield* Fiber.join(add);

      assert.equal(snapshotRequests, 1);
      assert.equal(mutations, 1);
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not send a token to whatever took over a dead server's port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dead-project-cli-" });
    const baseDir = NodePath.join(root, "state");
    const workspaceRoot = NodePath.join(root, "workspace");
    yield* fs.makeDirectory(workspaceRoot);
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    });
    yield* persistServerRuntimeState({
      path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
      // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
      state: { ...state, pid: 4_194_305 },
    });
    let requests = 0;
    const fetch: typeof globalThis.fetch = async () => {
      requests++;
      return Response.json({ projects: [], updatedAt: "2026-01-01T00:00:00.000Z" });
    };

    yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );

    assert.equal(requests, 0);
    assert.equal((yield* readProjects(baseDir)).projects[0]?.workspaceRoot, workspaceRoot);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const makeProjectLookupFixture = Effect.fn("ProjectCliTest.makeProjectLookupFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-project-lookup-" });
  const baseDir = NodePath.join(root, "state");
  const workspaceRoot = NodePath.join(root, "workspace");
  yield* fs.makeDirectory(workspaceRoot);
  yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]);
  const project = (yield* readProjects(baseDir)).projects[0];
  assert.isDefined(project);
  return { baseDir, workspaceRoot, project: project! };
});

it.effect.each([
  { label: "keeps its title", args: [], expectedTitle: undefined, named: false },
  {
    label: "applies --title",
    args: ["--title", " Back again "],
    expectedTitle: "Back again",
    named: false,
  },
  { label: "adds the --track folders to the ones it had", args: [], named: true },
])(
  "adding an archived project's folder again unarchives it and $label",
  ({ args, expectedTitle, named }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
      const kept = { path: NodePath.join(baseDir, "..", "cli-kept"), name: "Kept" };
      const added = { path: NodePath.join(baseDir, "..", "cli-named"), name: "cli-named" };
      yield* fs.makeDirectory(kept.path);
      yield* fs.makeDirectory(added.path);
      yield* withProjectService(baseDir, (projects) =>
        projects.update({
          commandId: CommandId.make("project-cli-archive"),
          projectId: project.id,
          archived: true,
          trackedFolders: [kept],
        }),
      );

      yield* runCli([
        "project",
        "add",
        workspaceRoot,
        ...args,
        ...(named ? ["--track", kept.path, "--track", added.path] : []),
        "--base-dir",
        baseDir,
      ]);

      const projects = (yield* readProjects(baseDir)).projects;
      assert.deepEqual(
        projects.map((entry) => ({
          id: entry.id,
          title: entry.title,
          archivedAt: entry.archivedAt,
          trackedFolders: entry.trackedFolders,
        })),
        [
          {
            id: project.id,
            title: expectedTitle ?? project.title,
            archivedAt: null,
            trackedFolders: named ? [kept, added] : [kept],
          },
        ],
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

const makeThreadPersistenceLayer = Effect.fn("ProjectCliTest.makeThreadPersistenceLayer")(
  function* (baseDir: string) {
    const config = yield* makeConfig(baseDir);
    return Layer.mergeAll(
      RuntimeLayer.layerEventSink,
      ProjectionStore.layer,
      EventStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
    );
  },
);

const seedNativeThreads = Effect.fn("ProjectCliTest.seedNativeThreads")(function* (
  baseDir: string,
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly archived: boolean;
  }>,
) {
  const layer = yield* makeThreadPersistenceLayer(baseDir);
  const createdAt = DateTime.makeUnsafe("2026-09-04T12:00:00.000Z");
  const providerInstanceId = ProviderInstanceId.make("codex");
  yield* Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      commandId: CommandId.make("project-cli-seed-threads"),
      events: threads.map(({ id, projectId, archived }) => {
        const payload: OrchestrationV2AppThread = {
          createdBy: "user",
          creationSource: "web",
          id,
          projectId,
          title: id,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
          forkedFrom: null,
          createdAt,
          updatedAt: createdAt,
          archivedAt: archived ? createdAt : null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        return {
          id: EventId.make(`project-cli-create-${id}`),
          type: "thread.created" as const,
          threadId: id,
          providerInstanceId,
          occurredAt: createdAt,
          payload,
        };
      }),
    });
  }).pipe(Effect.provide(layer));
});

const readNativeThreadState = Effect.fn("ProjectCliTest.readNativeThreadState")(function* (
  baseDir: string,
  threadId: ThreadId,
) {
  const layer = yield* makeThreadPersistenceLayer(baseDir);
  return yield* Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventStore.EventStoreV2;
    return {
      thread: yield* projections.getThread(threadId),
      events: yield* events.read({ threadId }).pipe(Stream.runCollect),
    };
  }).pipe(Effect.provide(layer));
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "project deletion with native V2 threads",
  (it) => {
    it.effect(
      "operator project add re-admits the same project and preserves its native thread after a workspace writer changes the checkout",
      () =>
        Effect.gen(function* () {
          const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
          const threadId = ThreadId.make("binding-preserved-thread");
          yield* seedNativeThreads(baseDir, [
            { id: threadId, projectId: project.id, archived: false },
          ]);
          const before = yield* readNativeThreadState(baseDir, threadId);
          NodeChildProcess.execFileSync("git", ["init", "--template=", "-q", workspaceRoot]);
          const root = NodeFS.realpathSync.native(workspaceRoot);
          const admin = NodePath.join(root, ".git");
          yield* runCli([
            "project",
            "add",
            workspaceRoot,
            "--confirm-checkout",
            JSON.stringify({ root, admin, common: admin }),
            "--base-dir",
            baseDir,
          ]);
          const added = (yield* readProjects(baseDir)).projects;
          assert.deepEqual(
            added.map((p) => p.id),
            [project.id],
          );
          assert.deepEqual(yield* readNativeThreadState(baseDir, threadId), before);
          const duplicate = yield* runCli([
            "project",
            "add",
            workspaceRoot,
            "--base-dir",
            baseDir,
          ]).pipe(Effect.flip);
          assert.isTrue(Predicate.isTagged(duplicate, "ProjectAlreadyExistsError"));
          const moved = NodePath.join(baseDir, "temporarily-moved-project");
          NodeFS.renameSync(workspaceRoot, moved);
          yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]).pipe(
            Effect.ensuring(Effect.sync(() => NodeFS.renameSync(moved, workspaceRoot))),
          );
          const diagnostic = (yield* TestConsole.logLines).at(-1) ?? "";
          assert.include(diagnostic, JSON.stringify({ root, admin, common: admin }));
          assert.include(diagnostic, JSON.stringify({ root: null, admin: null, common: null }));
          assert.deepEqual(yield* readNativeThreadState(baseDir, threadId), before);
        }),
    );
    it.effect.each([
      { label: "an active thread", archived: false, missing: false },
      {
        label: "an archived thread after its workspace disappears",
        archived: true,
        missing: true,
      },
    ])("rejects unforced removal of a project with $label", ({ archived, missing }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        const threadId = ThreadId.make("project-cli-preserved-thread");
        yield* seedNativeThreads(baseDir, [{ id: threadId, projectId: project.id, archived }]);
        const before = yield* readNativeThreadState(baseDir, threadId);
        if (missing) yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);

        const error = yield* runCli([
          "project",
          "remove",
          missing ? workspaceRoot : project.id,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("Removing a nonempty project must require --force."),
          }),
        );

        assert.include(error.message, "not empty");
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.deepEqual(yield* readNativeThreadState(baseDir, threadId), before);
        assert.equal(yield* fs.exists(workspaceRoot), !missing);
      }),
    );

    it.effect.each(["present", "missing"] as const)(
      "force-removes active and archived V2 threads with the workspace %s, preserving unrelated projects",
      (workspace) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
          const otherWorkspace = `${workspaceRoot}-other`;
          yield* fs.makeDirectory(otherWorkspace);
          yield* runCli(["project", "add", otherWorkspace, "--base-dir", baseDir]);
          const otherProject = (yield* readProjects(baseDir)).projects.find(
            (entry) => entry.workspaceRoot === otherWorkspace,
          );
          assert.isDefined(otherProject);
          const activeId = ThreadId.make("project-cli-deleted-active");
          const archivedId = ThreadId.make("project-cli-deleted-archived");
          const unrelatedId = ThreadId.make("project-cli-unrelated-thread");
          yield* seedNativeThreads(baseDir, [
            { id: activeId, projectId: project.id, archived: false },
            { id: archivedId, projectId: project.id, archived: true },
            { id: unrelatedId, projectId: otherProject!.id, archived: false },
          ]);
          const unrelatedBefore = yield* readNativeThreadState(baseDir, unrelatedId);
          if (workspace === "missing") {
            yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
          }

          yield* runCli([
            "project",
            "remove",
            workspace === "missing" ? workspaceRoot : project.id,
            "--force",
            "--base-dir",
            baseDir,
          ]);

          assert.deepEqual(
            (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
            [otherProject!.id],
          );
          for (const threadId of [activeId, archivedId]) {
            const state = yield* readNativeThreadState(baseDir, threadId);
            assert.isNotNull(state.thread.deletedAt);
            assert.lengthOf(
              state.events.filter((record) => record.event.type === "thread.deleted"),
              1,
            );
          }
          assert.deepEqual(yield* readNativeThreadState(baseDir, unrelatedId), unrelatedBefore);
          assert.equal(yield* fs.exists(workspaceRoot), workspace === "present");
          assert.isTrue(yield* fs.exists(otherWorkspace));
        }),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "project lookup with unavailable workspaces",
  (it) => {
    it.effect.each([
      "id",
      "stored path",
      "relative path",
      "path with a trailing separator",
    ] as const)("removes an empty project by %s after its directory is gone", (identifier) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
        const target = {
          id: project.id,
          "stored path": workspaceRoot,
          "relative path": NodePath.relative(process.cwd(), workspaceRoot),
          "path with a trailing separator": `${workspaceRoot}${NodePath.sep}`,
        }[identifier];
        yield* runCli(["project", "remove", target, "--base-dir", baseDir]);
        assert.deepEqual((yield* readProjects(baseDir)).projects, []);
        assert.isFalse(yield* fs.exists(workspaceRoot));
      }),
    );

    it.effect("does not resolve another environment's project ID in an empty database", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
        const replacementDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-v2-project-empty-",
        });
        const error = yield* runCli([
          "project",
          "remove",
          project.id,
          "--force",
          "--base-dir",
          replacementDir,
        ]).pipe(Effect.flip);
        assert.include(error.message, "No active project found");
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.deepEqual((yield* readProjects(replacementDir)).projects, []);
      }),
    );

    it.effect("normalizes existing paths without conflating separately registered symlinks", () =>
      Effect.gen(function* () {
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        yield* runCli([
          "project",
          "rename",
          `${workspaceRoot}${NodePath.sep}.`,
          "Normalized",
          "--base-dir",
          baseDir,
        ]);
        assert.equal((yield* readProjects(baseDir)).projects[0]?.title, "Normalized");
        const aliasPath = `${workspaceRoot}-alias`;
        NodeFS.symlinkSync(workspaceRoot, aliasPath, "junction");
        const unknownAlias = yield* runCli([
          "project",
          "remove",
          aliasPath,
          "--base-dir",
          baseDir,
        ]).pipe(Effect.flip);
        assert.include(unknownAlias.message, "No active project found");
        yield* runCli(["project", "add", aliasPath, "--base-dir", baseDir]);
        const added = (yield* readProjects(baseDir)).projects;
        assert.equal(added.length, 2);
        const aliasProject = added.find((entry) => entry.workspaceRoot === aliasPath);
        assert.isDefined(aliasProject);
        assert.notEqual(aliasProject?.id, project.id);
        yield* runCli(["project", "remove", `${aliasPath}${NodePath.sep}.`, "--base-dir", baseDir]);
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.isTrue(NodeFS.existsSync(workspaceRoot));
      }),
    );

    it.effect(
      "falls back locally with pending migration after live scope release, refuses fallback on unanswered send, and refuses fenced homes",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;

          // 1. Stopped fallback (ECONNREFUSED) closes live shared scope before claiming local ownership
          //    and succeeds even when DB needs pending migration.
          const fallbackFixture = yield* acquireIsolatedHomeFixture("t3-project-fallback-", {
            createStateDir: true,
          });
          const workspaceRoot = NodePath.join(fallbackFixture.fixtureRoot, "workspace");
          yield* fs.makeDirectory(workspaceRoot, { recursive: true });
          const fallbackDb = NodePath.join(fallbackFixture.stateDir, "statev2.sqlite");
          const pendingId = migrationManifest.at(-2)![0];
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* runMigrations({ toMigrationInclusive: pendingId });
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: fallbackDb })));
          yield* persistServerRuntimeState({
            path: NodePath.join(fallbackFixture.stateDir, "server-runtime.json"),
            state: {
              ...(yield* makePersistedServerRuntimeState({
                config: { host: "127.0.0.1", devUrl: undefined },
                port: 3_773,
              })),
              ownerId: "dead-owner",
            },
          });
          const unreachableFetch = makeRefusedFetch();
          yield* runCli([
            "project",
            "add",
            workspaceRoot,
            "--title",
            "FallbackMigrated",
            "--base-dir",
            fallbackFixture.baseDir,
          ]).pipe(
            Effect.provide(fallbackFixture.hostLayer),
            Effect.provideService(FetchHttpClient.Fetch, unreachableFetch),
          );
          assert.equal(
            (yield* readProjects(fallbackFixture.baseDir)).projects[0]?.title,
            "FallbackMigrated",
          );
          // Exclusive lock succeeds after fallback finishes (all scopes released).
          const lockAfterFallback = acquireLayoutLock(fallbackFixture.stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: false,
          });
          lockAfterFallback.release();

          // 2. Uncertain connected send (socket drop after connect) fails with RunningServerNoReplyError
          //    and NEVER falls back to local mutation.
          const uncertainFixture = yield* acquireIsolatedHomeFixture("t3-project-uncertain-", {
            createStateDir: true,
          });
          const uncertainWorkspace = NodePath.join(uncertainFixture.fixtureRoot, "workspace");
          yield* fs.makeDirectory(uncertainWorkspace, { recursive: true });
          const uncertainDb = NodePath.join(uncertainFixture.stateDir, "statev2.sqlite");
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* runMigrations();
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: uncertainDb })));
          yield* persistServerRuntimeState({
            path: NodePath.join(uncertainFixture.stateDir, "server-runtime.json"),
            state: {
              ...(yield* makePersistedServerRuntimeState({
                config: { host: "127.0.0.1", devUrl: undefined },
                port: 3_773,
              })),
              ownerId: "live-owner",
            },
          });
          let postSeen = false;
          const dropAfterConnect = makeDropPostFetch(() => {
            postSeen = true;
          });
          const noReplyErr = yield* runCli([
            "project",
            "add",
            uncertainWorkspace,
            "--title",
            "ShouldNotFallback",
            "--base-dir",
            uncertainFixture.baseDir,
          ]).pipe(
            Effect.provide(uncertainFixture.hostLayer),
            Effect.provideService(FetchHttpClient.Fetch, dropAfterConnect),
            Effect.flip,
          );
          assert.isTrue(postSeen);
          assert.isTrue(Predicate.isTagged(noReplyErr, "RunningServerNoReplyError"));
          assert.deepEqual((yield* readProjects(uncertainFixture.baseDir)).projects, []);

          // 3. Fenced home refuses project mutation before touching DB.
          const fencedFixture = yield* acquireIsolatedHomeFixture("t3-project-fenced-", {
            createStateDir: true,
          });
          const fencedWorkspace = NodePath.join(fencedFixture.fixtureRoot, "workspace");
          yield* fs.makeDirectory(fencedWorkspace, { recursive: true });
          yield* fs.writeFileString(
            NodePath.join(fencedFixture.stateDir, "environment-restore-journal.json"),
            '{"version":1}\n',
          );
          const fencedErr = yield* runCli([
            "project",
            "add",
            fencedWorkspace,
            "--base-dir",
            fencedFixture.baseDir,
          ]).pipe(Effect.provide(fencedFixture.hostLayer), Effect.flip);
          assert.isTrue(Predicate.isTagged(fencedErr, "SecretStoreAdmissionError"));
          assert.isFalse(yield* fs.exists(NodePath.join(fencedFixture.stateDir, "statev2.sqlite")));
          yield* fs.remove(
            NodePath.join(fencedFixture.stateDir, "environment-restore-journal.json"),
          );
          const updateRecord = NodePath.join(fencedFixture.stateDir, ".service-update-pending");
          yield* fs.writeFileString(
            updateRecord,
            JSON.stringify({
              updateId: "pending-update",
              launcherBaseDir: fencedFixture.baseDir,
            }),
          );
          const addProject = runCli([
            "project",
            "add",
            fencedWorkspace,
            "--base-dir",
            fencedFixture.baseDir,
          ]).pipe(Effect.provide(fencedFixture.hostLayer));
          assert.propertyVal(
            yield* addProject.pipe(Effect.flip),
            "reason",
            "service_update_pending",
          );
          assert.isFalse(yield* fs.exists(NodePath.join(fencedFixture.stateDir, "statev2.sqlite")));
          yield* fs.remove(updateRecord);
          yield* addProject;
          assert.equal((yield* readProjects(fencedFixture.baseDir)).projects.length, 1);
        }),
    );

    it.effect(
      "assembles local project storage once through Sqlite.layerOwnedCliStorage requiring an inherited layout lease",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;

          const unleasedFixture = yield* acquireIsolatedHomeFixture("t3-project-unleased-", {
            createStateDir: true,
          });
          const unleasedConfig = yield* makeIsolatedServerConfig(unleasedFixture);
          const unleasedLayer = makeProjectCliRuntimeLayer(RuntimeLayer.layerProjectService).pipe(
            Layer.provide(ServerConfig.layer(unleasedConfig)),
            Layer.provide(Layer.succeed(References.MinimumLogLevel, unleasedConfig.logLevel)),
          ) as unknown as Layer.Layer<
            ProjectService.ProjectService,
            Error,
            FileSystem.FileSystem | NodeServices.NodeServices
          >;
          const unleasedExit = yield* Effect.scoped(
            Effect.void.pipe(Effect.provide(unleasedLayer)),
          ).pipe(Effect.exit);
          assert.isTrue(
            Exit.isFailure(unleasedExit),
            "project CLI runtime layer must require an inherited SecretStoreLayoutLease through Sqlite.layerOwnedCliStorage",
          );
          assert.isFalse(yield* fs.exists(secretStoreLockPath(unleasedFixture.stateDir)));
          assert.isFalse(yield* fs.exists(unleasedConfig.secretsDir));

          const corruptFixture = yield* acquireIsolatedHomeFixture("t3-project-corrupt-db-", {
            createStateDir: true,
          });
          const corruptConfig = yield* makeIsolatedServerConfig(corruptFixture);
          yield* fs.writeFileString(corruptConfig.dbPath, "not a sqlite database");
          const corruptExit = yield* Effect.scoped(
            Effect.gen(function* () {
              const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
                baseDir: corruptConfig.baseDir,
                stateDir: corruptConfig.stateDir,
                mode: "shared",
                busyTimeoutMs: 0,
                createIfMissing: true,
              });
              return yield* Effect.void.pipe(
                Effect.provide(
                  makeProjectCliRuntimeLayer(RuntimeLayer.layerProjectService).pipe(
                    Layer.provide(
                      Layer.succeed(SecretStoreAdmission.SecretStoreLayoutLease, lease),
                    ),
                    Layer.provide(ServerConfig.layer(corruptConfig)),
                    Layer.provide(
                      Layer.succeed(References.MinimumLogLevel, corruptConfig.logLevel),
                    ),
                  ),
                ),
              );
            }),
          ).pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(corruptExit));
          assert.isFalse(yield* fs.exists(corruptConfig.secretsDir));

          const healthyFixture = yield* acquireIsolatedHomeFixture("t3-project-owned-storage-", {
            createStateDir: true,
          });
          const healthyConfig = yield* makeIsolatedServerConfig(healthyFixture);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
                baseDir: healthyConfig.baseDir,
                stateDir: healthyConfig.stateDir,
                mode: "shared",
                busyTimeoutMs: 0,
                createIfMissing: true,
              });
              return yield* Effect.gen(function* () {
                const projects = yield* ProjectService.ProjectService;
                const store = yield* ServerSecretStore.ServerSecretStore;
                assert.deepEqual((yield* projects.snapshot).projects, []);
                assert.isTrue(Option.isNone(yield* store.get("absent-key")));
              }).pipe(
                Effect.provide(
                  makeProjectCliRuntimeLayer(RuntimeLayer.layerProjectService).pipe(
                    Layer.provide(
                      Layer.succeed(SecretStoreAdmission.SecretStoreLayoutLease, lease),
                    ),
                    Layer.provide(ServerConfig.layer(healthyConfig)),
                    Layer.provide(
                      Layer.succeed(References.MinimumLogLevel, healthyConfig.logLevel),
                    ),
                  ),
                ),
              );
            }),
          );
        }),
    );
  },
);
