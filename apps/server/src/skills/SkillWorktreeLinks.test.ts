// @effect-diagnostics nodeBuiltinImport:off -- Local Git fixture.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ByteSize from "effect/ByteSize";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sessions from "../auth/SessionStore.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Materializer from "../library/LibraryMaterializer.ts";
import * as Library from "../library/PackageLibrary.ts";
import * as Projects from "../orchestration-v2/ProjectStore.ts";
import * as Projection from "../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Vcs from "../vcs/VcsProcess.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import * as Excludes from "./GitSkillExcludes.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import * as Startup from "./SkillOperationStartup.ts";
import * as Operations from "./SkillPlacementOperations.ts";
import * as Placements from "./SkillPlacements.ts";
import {
  SkillPlacementId,
  SkillPlacementStore,
  type SkillPlacementWithRealizations,
} from "./SkillPlacementStore.ts";
import { SkillWorktreeLinks } from "./SkillWorktreeLinks.ts";
import { realizeNewCheckout } from "./skillLinkRealize.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import { skillPhysicalRootKey } from "./skillOperationClaims.ts";
import * as Setup from "./skillSetup.ts";

const environmentId = EnvironmentId.make("hook-test");
const projectId = ProjectId.make("hook-project");
const digest = LibraryContentDigest.make(`sha256:${"a".repeat(64)}`);
const revisionId = LibraryRevisionId.make(digest);
const componentId = LibraryComponentId.make("demo");
const packageId = LibraryPackageId.make("hook-package");
const input = { sourceCwd: "/repo", worktreePath: "/checkout" };
const receipt = `v1 ${digest}\n`;
const cache = "/cache/demo";
type HookDeps = Parameters<typeof realizeNewCheckout>[0];
type Assert<T extends true> = T;
// @ts-expect-error -- Automatic hooks must never depend on a materializer.
type HookCanMaterialize = Assert<"materializer" extends keyof HookDeps ? true : false>;
type HookOmitsMaterializer = Assert<HookCanMaterialize extends false ? true : false>;

const placementIdFor = (leaf: string) =>
  SkillPlacementId.make(Buffer.from(leaf, "utf8").toString("hex").padEnd(32, "0"));

const entry = (leaf: string): SkillPlacementWithRealizations => {
  const placementId = placementIdFor(leaf);
  const identity = { dev: 1n, ino: 2n };
  return {
    placement: {
      placementId,
      scopeKind: "project",
      projectId,
      checkoutKey: null,
      rootKind: ".agents/skills",
      leaf,
      leafKey: leaf,
      mode: "link",
      packageId,
      revisionId,
      componentId,
      intent: "active",
      installedFingerprint: null,
      materializedTreeDigest: digest,
      requiresClaudeAlias: false,
      rowVersion: 1,
      createdAt: 0,
      updatedAt: 0,
      lastOperationId: null,
    },
    realizations: [
      {
        placementId,
        checkoutKey: "registered",
        aliasKind: "neutral",
        checkoutLocator: {
          version: 1,
          requested: { kind: "registered", projectId },
          scope: "registered",
          projectId,
          checkoutKey: "registered",
          workspaceRoot: input.sourceCwd,
          rootKind: ".agents/skills",
          boundaryPath: input.sourceCwd,
          boundaryIdentity: { dev: "1", ino: "1" },
          parentIdentities: [],
          git: { kind: "none", reason: "no-repository" },
        },
        ownedRootId: "root",
        leaf,
        leafKey: leaf,
        entryIdentity: identity,
        literalTarget: cache,
        treeFingerprint: null,
        revisionId,
        observedState: "present",
      },
    ],
  };
};

const layerExecutor = Executor.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.mock(Startup.SkillOperationStartup)({
        currentSync: () => "ready",
        beginStop: () => undefined,
        stop: () => Effect.void,
      }),
      Layer.succeed(Startup.SkillOperationExecutorConfig, { startupInspectors: {} }),
    ),
  ),
);

const unexpected = () => {
  throw new Error("Unexpected service call during worktree hook");
};
const targetStub = {
  proveLinkPreflight: unexpected,
  sameParkMove: unexpected,
  sameTarget: unexpected,
};

const stub = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    | R
    | Executor.SkillOperationExecutor
    | Worker.SkillMutationWorker
    | Journal.SkillOperationJournal
    | Reviews.SkillOperationReviews
    | SqlClient.SqlClient
    | Excludes.GitSkillExcludes
    | ChildProcessSpawner.ChildProcessSpawner
  >,
) =>
  Effect.provide(
    effect,
    layerExecutor.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mock(Worker.SkillMutationWorker)({}),
          Layer.mock(Journal.SkillOperationJournal)({}),
          Layer.mock(Reviews.SkillOperationReviews)({ hold: unexpected }),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(unexpected),
          ),
          Layer.mock(Excludes.GitSkillExcludes)({}),
          NodeSqliteClient.layer({ filename: ":memory:" }),
        ),
      ),
    ),
  );

const readDeps = Effect.gen(function* () {
  return {
    executor: yield* Executor.SkillOperationExecutor,
    worker: yield* Worker.SkillMutationWorker,
    sql: yield* SqlClient.SqlClient,
    excludes: yield* Excludes.GitSkillExcludes,
    placementStore: yield* SkillPlacementStore,
    targets: yield* Target.SkillMutationTarget,
  } satisfies HookDeps;
});

const fsMissing = FileSystem.makeNoop({});
const directory = {
  type: "Directory",
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 1n,
  ino: Option.none(),
  mode: 0,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(0),
  blksize: Option.none(),
  blocks: Option.none(),
} satisfies FileSystem.File.Info;

it.effect("only reads active Links when there are none", () => {
  let queries = 0;
  let realPaths = 0;
  let permits = 0;
  let writes = 0;
  return stub(
    Effect.gen(function* () {
      const deps = yield* readDeps;
      const typeProof: HookOmitsMaterializer = true;
      assert.isTrue(typeProof);
      yield* realizeNewCheckout(
        {
          ...deps,
          executor: {
            ...deps.executor,
            withMaintenancePermit: (effect) => {
              permits++;
              return deps.executor.withMaintenancePermit(effect);
            },
          },
        },
        environmentId,
        input,
      );
      assert.strictEqual(queries, 1);
      assert.strictEqual(realPaths, 0);
      assert.strictEqual(permits, 0);
      assert.strictEqual(writes, 0);
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(SkillPlacementStore)({
          writeLinkRealizations: () =>
            Effect.sync(() => {
              writes++;
            }),
          listActiveProjectLinks: () =>
            Effect.sync(() => {
              queries++;
              return [];
            }),
        }),
        Layer.mock(Target.SkillMutationTarget)(targetStub),
        FileSystem.layerNoop({
          realPath: (path) =>
            Effect.sync(() => {
              realPaths++;
              return path;
            }),
        }),
        Path.layer,
      ),
    ),
  );
});

it.effect.each([
  { name: "missing directory", hasDirectory: false, contents: receipt, proved: 0 },
  { name: "missing receipt", hasDirectory: true, contents: null, proved: 0 },
  { name: "wrong digest", hasDirectory: true, contents: "v1 wrong\n", proved: 0 },
  { name: "missing newline", hasDirectory: true, contents: receipt.trimEnd(), proved: 0 },
  { name: "warm cache", hasDirectory: true, contents: receipt, proved: 1 },
  {
    name: "source subdirectory",
    hasDirectory: true,
    contents: receipt,
    proved: 0,
    realSource: "/repo/subdir",
  },
  {
    name: "placement updated after discovery",
    hasDirectory: true,
    contents: receipt,
    proved: 0,
    rowVersion: 2,
  },
])(
  "checks $name before proving the checkout target",
  ({ hasDirectory, contents, proved, realSource, rowVersion }) => {
    const proofs: string[] = [];
    return stub(
      Effect.gen(function* () {
        const deps = yield* readDeps;
        yield* realizeNewCheckout(deps, environmentId, input);
        assert.deepEqual(proofs, proved ? ["demo"] : []);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(SkillPlacementStore)({
            listActiveProjectLinks: () => Effect.succeed([entry("demo")]),
            findPlacementById: () => {
              const current = entry("demo");
              return Effect.succeedSome({
                ...current,
                placement: {
                  ...current.placement,
                  rowVersion: rowVersion ?? current.placement.rowVersion,
                },
              });
            },
          }),
          Layer.mock(Target.SkillMutationTarget)({
            ...targetStub,
            proveProjectCheckout: (_id, _path, leaf) =>
              Effect.sync(() => proofs.push(leaf)).pipe(
                Effect.andThen(
                  Effect.fail(new Target.SkillMutationTargetError({ reason: "wrong-checkout" })),
                ),
              ),
          }),
          FileSystem.layerNoop({
            realPath: (path) => Effect.succeed(realSource ?? path),
            stat: (path) =>
              path === cache && hasDirectory ? Effect.succeed(directory) : fsMissing.stat(path),
            readFileString: (path) =>
              path === "/cache/.ready.demo" && contents !== null
                ? Effect.succeed(contents)
                : fsMissing.readFileString(path),
          }),
          Path.layer,
        ),
      ),
    );
  },
);

it.effect("does nothing without a handler and contains handler failures and defects", () =>
  Effect.gen(function* () {
    const hooks = yield* SkillWorktreeLinks;
    yield* hooks.onCheckoutReady(input);
    let attempts = 0;
    for (const fail of [
      () => {
        throw new Error("synchronous handler defect");
      },
      () => Effect.die("effect defect"),
      // Simulate a runtime caller that violates the never-error contract.
      () => Effect.fail("handler failure" as never),
    ]) {
      yield* hooks.register(() => {
        attempts++;
        return fail();
      });
      yield* hooks.onCheckoutReady(input);
    }
    assert.strictEqual(attempts, 3);
  }).pipe(Effect.provide(SkillWorktreeLinks.layer)),
);

it.effect.each([false, true])(
  "times out and releases the permit when the worker settles (uninterruptible: %s)",
  (uninterruptible) => {
    const warnings: unknown[] = [];
    return stub(
      Effect.gen(function* () {
        const hooks = yield* SkillWorktreeLinks;
        const executor = yield* Executor.SkillOperationExecutor;
        const started = yield* Deferred.make<void>();
        const finishJob = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const job = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finishJob)),
        );
        yield* hooks.register(() =>
          executor
            .withMaintenancePermit(uninterruptible ? Effect.uninterruptible(job) : job)
            .pipe(Effect.ensuring(Deferred.succeed(released, undefined)), Effect.asVoid),
        );
        const resumed = yield* Deferred.make<boolean>();
        const call = yield* Effect.forkChild(
          hooks.onCheckoutReady(input).pipe(
            Effect.andThen(Deferred.isDone(released)),
            Effect.flatMap((done) => Deferred.succeed(resumed, done)),
          ),
        );
        yield* Effect.gen(function* () {
          yield* Deferred.await(started);
          yield* TestClock.adjust("14999 millis");
          assert.isFalse(yield* Deferred.isDone(resumed));
          yield* TestClock.adjust("1 millis");
          if (uninterruptible) {
            assert.deepEqual(yield* executor.withMaintenancePermit(Effect.void), { kind: "busy" });
            assert.isFalse(yield* Deferred.isDone(resumed));
          } else {
            assert.isTrue(yield* Deferred.await(resumed));
          }
        }).pipe(Effect.ensuring(Deferred.succeed(finishJob, undefined)));
        yield* Fiber.join(call);
        yield* Deferred.await(released);
        assert.isTrue(yield* Deferred.await(resumed));
        assert.lengthOf(warnings, 1);
        assert.match(String(warnings[0]), /timed out/i);
        assert.strictEqual((yield* executor.withMaintenancePermit(Effect.void)).kind, "acquired");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          SkillWorktreeLinks.layer,
          Logger.layer(
            [
              Logger.make(({ message, logLevel }) => {
                if (logLevel === "Warn") warnings.push(message);
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      ),
    );
  },
);

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Hook Test",
      "-c",
      "user.email=hook@example.test",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  ).trim();

it.live("registers the hook and writes warm Links per placement in a marked Git worktree", () =>
  Effect.gen(function* () {
    if (!isSupportedWorkerHost(yield* HostProcess.Platform, yield* HostProcess.Architecture))
      return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-link-hook-" }));
    const repo = path.join(root, "repo");
    const skills = ".agents/skills";
    yield* fs.makeDirectory(path.join(repo, skills), { recursive: true });
    git(repo, "init", "-q");
    yield* fs.writeFileString(path.join(repo, skills, ".keep"), "");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "root");
    const marked = path.join(root, "marked");
    const unmarked = path.join(root, "unmarked");
    for (const worktree of [marked, unmarked])
      git(repo, "worktree", "add", "-q", "--detach", worktree);
    yield* fs.writeFileString(
      path.join(git(marked, "rev-parse", "--absolute-git-dir"), T3_WORKTREE_MARKER),
      "t3\n",
    );
    const literalTarget = path.join(root, "cache", "demo");
    yield* fs.makeDirectory(literalTarget, { recursive: true });
    yield* fs.writeFileString(path.join(root, "cache", ".ready.demo"), receipt);
    const stamp = "2026-12-01T00:00:00Z";
    const project: Projects.ProjectRow = {
      projectId,
      workspaceRoot: repo,
      title: "Hook project",
      hasCustomTitle: false,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [],
      faviconPath: null,
      projectIcon: null,
      pinnedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastSnoozeWakeAt: null,
      archivedAt: null,
      defaultThreadEnvMode: null,
      autoPull: false,
      createdAt: stamp,
      updatedAt: stamp,
      deletedAt: null,
    };
    let materializations = 0;
    let firstRowVisibleDuringSecondMutation = false;
    const base = Layer.mergeAll(
      Config.layerTest(repo, path.join(root, "state")),
      NodeSqliteClient.layer({ filename: path.join(root, "state.sqlite") }),
      Layer.succeed(HostProcess.HomeDirectory, root),
      Layer.mock(Library.PackageLibrary)({}),
      Layer.mock(Materializer.LibraryMaterializer)({
        materialize: () =>
          Effect.sync(() => materializations++).pipe(
            Effect.andThen(Effect.die("hook materialized")),
          ),
      }),
      Layer.mock(Sessions.SessionStore)({ cookieName: "test", legacyCookieName: undefined }),
      Layer.mock(Setup.SkillSetup)({}),
      Layer.mock(Environment.ServerEnvironmentIdentity)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      Vcs.layer,
      Layer.mock(Projects.ProjectStoreV2)({ get: () => Effect.succeedSome(project) }),
      Layer.mock(Projection.ProjectionStoreV2)({}),
      Layer.mock(TaskFolderStore)({ findContaining: () => Effect.succeed(null) }),
      SkillWorktreeLinks.layer,
    );
    const core = Layer.mergeAll(
      Excludes.layer,
      Target.layer,
      Journal.layer,
      Reviews.layer,
      SkillPlacementStore.layer,
      Layer.effect(
        Worker.SkillMutationWorker,
        Effect.gen(function* () {
          const worker = yield* Worker.SkillMutationWorker;
          const store = yield* SkillPlacementStore;
          return {
            ...worker,
            placeLink: (proof, expected, target) =>
              proof.leaf === "second" && proof.boundary.path === marked
                ? store.findPlacementById(placementIdFor("first")).pipe(
                    Effect.orDie,
                    Effect.tap((row) =>
                      Effect.sync(() => {
                        firstRowVisibleDuringSecondMutation = Option.getOrThrow(
                          row,
                        ).realizations.some((item) => item.checkoutLocator.boundaryPath === marked);
                      }),
                    ),
                    Effect.andThen(
                      Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" })),
                    ),
                  )
                : worker.placeLink(proof, expected, target),
          };
        }),
      ).pipe(
        Layer.provide(
          Layer.merge(
            SkillPlacementStore.layer,
            Worker.layer.pipe(Layer.provide(Layer.succeed(Worker.SkillMutationWorkerConfig, {}))),
          ),
        ),
      ),
    ).pipe(Layer.provideMerge(base));
    const runtime = Placements.SkillPlacements.layer.pipe(
      Layer.provideMerge(layerExecutor),
      Layer.provideMerge(core),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${projectId}, ${project.title}, ${repo}, '[]', ${stamp}, ${stamp})`;
      const { placementStore, targets, worker, executor } = yield* readDeps;
      const leaves = ["first", "second", "third"];
      for (const leaf of leaves) {
        const target = yield* targets.proveDestination(
          {
            sessionId: AuthSessionId.make("hook-session"),
            authority: "ordinary",
            scopes: [AuthFilesystemReadScope, AuthFilesystemWriteScope, AuthOrchestrationReadScope],
          },
          { kind: "registered", projectId },
          leaf,
          { observeLink: true },
        );
        const observed = yield* worker.observeLink(target);
        if (!target.checkoutWitness?.checkoutKey || observed.kind !== "absent")
          return assert.fail("seed Link proof");
        const placed = yield* worker.placeLink(target, observed, literalTarget);
        yield* placementStore.insertLinkPlacement(
          {
            placementId: placementIdFor(leaf),
            scopeKind: "project",
            projectId,
            realizationCheckoutKey: target.checkoutWitness.checkoutKey,
            rootKind: skills,
            leaf,
            packageId,
            revisionId,
            componentId,
            materializedTreeDigest: digest,
            literalTarget,
            requiresClaudeAlias: false,
            ownedRootId: skillPhysicalRootKey({
              rootFamily: "neutral",
              boundaryIdentity: target.boundary.identity,
            }),
            checkoutLocator: target.checkoutWitness,
          },
          placed.identity,
          null,
        );
      }

      const hooks = yield* SkillWorktreeLinks;
      yield* Layer.build(Operations.layer);
      const checkout = { sourceCwd: repo, worktreePath: marked };
      const assertUntouched = (worktreePath: string) =>
        Effect.gen(function* () {
          assert.lengthOf(yield* fs.readDirectory(path.join(worktreePath, skills)), 1);
          for (const leaf of leaves) {
            const row = Option.getOrThrow(
              yield* placementStore.findPlacementById(placementIdFor(leaf)),
            );
            assert.lengthOf(row.realizations, 1);
          }
          assert.lengthOf(yield* sql`SELECT op_id FROM skill_operations`, 0);
        });
      const excludeBefore = yield* fs.readFileString(path.join(repo, ".git", "info", "exclude"));
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const owner = yield* Effect.forkChild(
        executor.withMaintenancePermit(
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      );
      yield* Deferred.await(held);
      yield* Effect.gen(function* () {
        yield* hooks.onCheckoutReady(checkout);
        yield* assertUntouched(marked);
        assert.strictEqual(
          yield* fs.readFileString(path.join(repo, ".git", "info", "exclude")),
          excludeBefore,
        );
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      assert.strictEqual((yield* Fiber.join(owner)).kind, "acquired");
      yield* hooks.onCheckoutReady({ ...checkout, worktreePath: unmarked });
      yield* assertUntouched(unmarked);

      yield* hooks.onCheckoutReady(checkout);
      assert.isTrue(firstRowVisibleDuringSecondMutation);
      for (const leaf of leaves) {
        const row = Option.getOrThrow(
          yield* placementStore.findPlacementById(placementIdFor(leaf)),
        );
        const realized = row.realizations.find(
          (item) => item.checkoutLocator.boundaryPath === marked,
        );
        const link = path.join(marked, skills, leaf);
        if (leaf === "second") {
          assert.isUndefined(realized);
          assert.isTrue(Result.isFailure(yield* Effect.result(fs.lstat(link))));
        } else {
          assert.strictEqual(yield* fs.readLink(link), literalTarget);
          assert.include(realized, { literalTarget, revisionId, observedState: "present" });
        }
      }
      assert.strictEqual(materializations, 0);
      assert.lengthOf(yield* sql`SELECT op_id FROM skill_operations`, 0);
    }).pipe(Effect.provide(runtime));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
