// @effect-diagnostics nodeBuiltinImport:off -- Local Git fixture.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type OrchestrationV2AppThread,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  SkillOperationRequestId,
  type SkillPlacementLibraryRef,
} from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as Config from "../config.ts";
import * as Materializer from "../library/LibraryMaterializer.ts";
import * as Library from "../library/PackageLibrary.ts";
import * as Projects from "../orchestration-v2/ProjectStore.ts";
import * as Projection from "../orchestration-v2/ProjectionStore.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ActivePrompts from "../provider/ActivePrompts.ts";
import * as Inventory from "../provider/SkillInventory.ts";
import * as Vcs from "../vcs/VcsProcess.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import * as Excludes from "./GitSkillExcludes.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import {
  decodeOperationEnvelope,
  SkillOperationExecutorError,
} from "./SkillOperationObservation.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import * as Startup from "./SkillOperationStartup.ts";
import { SkillPlacementId, SkillPlacementStore } from "./SkillPlacementStore.ts";
import {
  applyLink,
  applyLinkUndo,
  decodeLinkPlan,
  makeLinkObserver,
  previewLink,
  previewLinkUndo,
} from "./skillLink.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import {
  buildSkillRootClaims,
  skillLeafKey,
  skillPhysicalRootKey,
} from "./skillOperationClaims.ts";
import { linkImage } from "./skillTreeObservation.ts";

const projectId = ProjectId.make("project-link");
const otherProjectId = ProjectId.make("other-link-project");
const call = {
  environmentId: EnvironmentId.make("env-link"),
  session: {
    sessionId: AuthSessionId.make("session-link"),
    authority: "ordinary",
    scopes: [AuthFilesystemReadScope, AuthFilesystemWriteScope, AuthOrchestrationReadScope],
  },
} as const;
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Link Test",
      "-c",
      "user.email=link@example.test",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
const init = (cwd: string) => {
  git(cwd, "init", "-q");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "root");
};
type Action = Parameters<typeof previewLink>[1]["action"];

const fixture = Effect.fn("skillLink.testFixture")(function* (
  unsupported = false,
  liveCut?: "postimage" | "foreign" | "remove",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-link-" }));
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  const leaf = "demo";
  const relative = ".agents/skills/demo";
  const entry = path.join(repo, relative);
  const personal = path.join(home, relative);
  const base = path.join(root, "state");
  for (const dir of [entry, personal])
    yield* fs.makeDirectory(path.dirname(dir), { recursive: true });
  init(repo);
  const project: Projects.ProjectRow = {
    projectId,
    workspaceRoot: repo,
    title: "Link project",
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
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    deletedAt: null,
  };
  const threads = new Map<ThreadId, OrchestrationV2AppThread>();
  const lower = Layer.mergeAll(
    Config.layerTest(repo, base),
    NodeSqliteClient.layer({ filename: path.join(root, "state.sqlite") }),
    Layer.succeed(HostProcess.HomeDirectory, home),
    Vcs.layer,
    Layer.mock(Projects.ProjectStoreV2)({
      get: (id) =>
        Effect.succeedSome(id === otherProjectId ? { ...project, projectId: id } : project),
    }),
    Layer.mock(Projection.ProjectionStoreV2)({
      findThread: (id) => Effect.succeed(threads.get(id) ?? null),
    }),
    Layer.mock(TaskFolderStore)({ findContaining: () => Effect.succeed(null) }),
  );
  const migrate = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${project.title}, ${repo}, '[]', ${project.createdAt}, ${project.updatedAt})`;
    }),
  ).pipe(Layer.provideMerge(lower));
  const core = Layer.mergeAll(
    Excludes.layer,
    Target.layer,
    Journal.layer,
    Reviews.layer,
    SkillPlacementStore.layer,
    Library.layer,
    Worker.layer.pipe(Layer.provide(Layer.succeed(Worker.SkillMutationWorkerConfig, {}))),
  ).pipe(Layer.provideMerge(migrate));
  const runtime = Layer.mergeAll(
    Materializer.layer,
    Inventory.layer.pipe(Layer.provide(ActivePrompts.layerEmpty)),
    Executor.layer.pipe(
      Layer.provide(Startup.layer),
      Layer.provide(Layer.succeed(Startup.SkillOperationExecutorConfig, { startupInspectors: {} })),
    ),
  ).pipe(Layer.provideMerge(core));

  const setup = Effect.gen(function* () {
    const lib = yield* Library.PackageLibrary;
    const materializer = yield* Materializer.LibraryMaterializer;
    const worker = yield* Worker.SkillMutationWorker;
    const excludes = yield* Excludes.GitSkillExcludes;
    const published = new Set<string>();
    yield* Effect.addFinalizer(() =>
      Effect.forEach(published, (dir) => fs.chmod(dir, 0o700), { discard: true }).pipe(
        Effect.orDie,
      ),
    );
    let materializations = 0;
    let inspections = 0;
    let syncs = 0;
    const journal = yield* Journal.SkillOperationJournal;
    const { stateDir } = yield* Config.ServerConfig;
    const cutWorker = {
      ...worker,
      removeLink: Effect.fn("skillLink.testRemoveCut")(function* (proof, expected) {
        const removed = yield* worker.removeLink(proof, expected);
        if (liveCut === "remove")
          return yield* new Worker.SkillMutationWorkerError({ reason: "io" });
        return removed;
      }),
      placeLink: Effect.fn("skillLink.testPlaceCut")(function* (proof, expected, literal) {
        const placed = yield* worker.placeLink(proof, expected, literal);
        if (liveCut === "foreign") {
          yield* fs.remove(entry).pipe(Effect.orDie);
          yield* fs.makeDirectory(entry).pipe(Effect.orDie);
          yield* fs.writeFileString(path.join(entry, "keep"), "foreign data").pipe(Effect.orDie);
          return placed;
        }
        if (liveCut === "postimage")
          return yield* new Worker.SkillMutationWorkerError({ reason: "io" });
        return placed;
      }),
    } satisfies Worker.SkillMutationWorker["Service"];
    const deps = {
      journal,
      sql: yield* SqlClient.SqlClient,
      targets: yield* Target.SkillMutationTarget,
      worker: unsupported
        ? {
            ...worker,
            replaceLink: () =>
              Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" })),
          }
        : liveCut
          ? cutWorker
          : worker,
      excludes: {
        ...excludes,
        inspect: (input: Parameters<typeof excludes.inspect>[0]) =>
          Effect.sync(() => inspections++).pipe(Effect.andThen(excludes.inspect(input))),
        sync: (input: Parameters<typeof excludes.sync>[0]) =>
          Effect.sync(() => syncs++).pipe(Effect.andThen(excludes.sync(input))),
      },
      placementStore: yield* SkillPlacementStore,
      reviews: yield* Reviews.SkillOperationReviews,
      executor: yield* Executor.SkillOperationExecutor,
      materializer: {
        materialize: (ref: SkillPlacementLibraryRef) =>
          Effect.sync(() => materializations++).pipe(
            Effect.andThen(materializer.materialize(ref)),
            Effect.tap((result) => Effect.sync(() => published.add(result.directory))),
          ),
      },
    };
    yield* deps.executor.classifyOnStart();
    const importSkill = Effect.fn("skillLink.testImport")(function* (description: string) {
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "link-package-" });
      yield* fs.makeDirectory(path.join(dir, "skills/demo"), { recursive: true });
      yield* fs.writeFileString(
        path.join(dir, "skills/demo/SKILL.md"),
        `---\nname: demo\ndescription: ${description}\n---\n`,
      );
      yield* fs.writeFileString(
        path.join(dir, "t3-package.json"),
        JSON.stringify({
          schemaVersion: 1,
          packageId: "link-package",
          version: "1.0.0",
          components: [{ id: "demo", kind: "skill", path: "skills/demo" }],
        }),
      );
      const { revision } = yield* lib.importDirectory({ sourcePath: dir });
      return {
        packageId: revision.packageId,
        revisionId: revision.revisionId,
        componentId: "demo",
      } as SkillPlacementLibraryRef;
    });
    const first = yield* importSkill("First");
    const second = yield* importSkill("Second");
    const destination = { kind: "registered", projectId } as const;
    const install = { kind: "install-link", leaf, source: first, destination } as const;
    const preview = (action: Action) => previewLink(deps, { ...call, action });
    let requests = 0;
    const execute = Effect.fn("skillLink.testExecute")(function* (action: Action, services = deps) {
      const review = yield* preview(action);
      if (review.status !== "ready") return assert.fail(`Link preview refused: ${review.reason}`);
      const result = yield* applyLink(services, {
        ...call,
        reviewId: review.reviewId,
        requestId: SkillOperationRequestId.make(`link-${++requests}`),
      });
      return result.operation;
    });
    const installId = Effect.fn("skillLink.testInstallId")(function* (action: Action = install) {
      const operation = yield* execute(action);
      assert.strictEqual(operation.status, "applied");
      assert.lengthOf(operation.steps, 1);
      const envelope = Option.getOrThrow(decodeOperationEnvelope(operation.planJson));
      const plan = Option.getOrThrow(decodeLinkPlan(envelope.plan));
      return plan.placementId;
    });
    const worktree = Effect.fn("skillLink.testWorktree")(function* (
      name: string,
      marked = true,
      owner = projectId,
    ) {
      const checkout = path.join(root, name);
      git(repo, "worktree", "add", "-q", "--detach", checkout);
      const dir = git(checkout, "rev-parse", "--absolute-git-dir").trim();
      if (marked) yield* fs.writeFileString(path.join(dir, T3_WORKTREE_MARKER), "t3\n");
      const entry = path.join(checkout, relative);
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      const threadId = ThreadId.make(name);
      threads.set(threadId, {
        id: threadId,
        projectId: owner,
        worktreePath: checkout,
        deletedAt: null,
      } as OrchestrationV2AppThread);
      return { checkout, entry, threadId, closeThread: () => threads.delete(threadId) };
    });
    const inventory = yield* Inventory.SkillInventory;
    return {
      worktree,
      inventory,
      fs,
      path,
      journal,
      stateDir,
      repo,
      home,
      leaf,
      relative,
      entry,
      personal,
      deps,
      install,
      second,
      preview,
      execute,
      installId,
      materializations: () => materializations,
      inspections: () => inspections,
      syncs: () => syncs,
    };
  });
  return {
    use: <A, E, R>(test: (fx: Effect.Success<typeof setup>) => Effect.Effect<A, E, R>) =>
      setup.pipe(Effect.flatMap(test), Effect.provide(runtime)),
  };
});

const live = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (isSupportedWorkerHost(yield* HostProcess.Platform, yield* HostProcess.Architecture))
      yield* test;
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.live("applies every forward Link action and keeps a rule referenced by another active row", () =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          const { deps, preview, execute, fs, entry, repo, relative } = h;
          const installPreview = yield* preview(h.install);
          if (installPreview.status !== "ready") return assert.fail(installPreview.reason);
          assert.strictEqual(installPreview.wirePreview.targets[0]?.reason, "claude-alias-missing");
          assert.deepStrictEqual(installPreview.wirePreview.readiness, []);
          assert.strictEqual(h.inspections(), 0);
          assert.strictEqual(h.materializations(), 0);
          const placementId = yield* h.installId();
          const firstLink = yield* fs.readLink(entry);
          assert.strictEqual(
            (yield* execute({ kind: "update", mode: "link", placementId, source: h.second }))
              .status,
            "applied",
          );
          assert.notStrictEqual(yield* fs.readLink(entry), firstLink);
          assert.include(
            yield* preview({ kind: "update", mode: "link", placementId, source: h.second }),
            {
              status: "refused",
              reason: "already-current",
            },
          );
          const forget = { kind: "forget", placementId } as const;
          const unlink = { kind: "unlink", placementId } as const;
          const relink = { kind: "relink", placementId } as const;
          assert.include(yield* preview(forget), {
            status: "refused",
            correctiveAction: "Unlink first",
          });
          assert.include(
            yield* preview({
              ...relink,
              checkout: {
                kind: "checkout",
                projectId,
                threadId: ThreadId.make("missing-thread"),
              },
            }),
            { status: "refused", reason: "wrong-checkout" },
          );

          git(repo, "add", "-f", relative);
          const id = "e".repeat(32);
          yield* deps.sql`
        INSERT INTO skill_placements (placement_id, scope_kind, root_kind, leaf, leaf_key, mode,
          package_id, revision_id, component_id, intent, materialized_tree_digest, row_version, created_at, updated_at)
        SELECT ${id}, 'environment', root_kind, leaf, leaf_key, 'link', package_id, revision_id,
          component_id, 'active', materialized_tree_digest, 1, 0, 0
        FROM skill_placements WHERE placement_id = ${placementId}
      `;
          yield* deps.sql`
        INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind, checkout_locator_json,
          owned_root_id, leaf, leaf_key, literal_target, revision_id, observed_state)
        SELECT ${id}, 'environment', alias_kind, checkout_locator_json, 'other-root', leaf, leaf_key,
          literal_target, revision_id, 'missing'
        FROM skill_realizations WHERE placement_id = ${placementId}
      `;
          yield* deps.sql.unsafe(`
        CREATE TRIGGER assert_kept_in_settlement BEFORE UPDATE OF status ON skill_operations
        WHEN NEW.operation_kind = 'unlink' AND NEW.status = 'applied'
        AND (json_extract(NEW.finish_details_json, '$.targets[0].reason') IS NOT 'ignore-rule-kept'
          OR (SELECT intent FROM skill_placements WHERE placement_id = '${placementId}') IS NOT 'unlinked')
        BEGIN SELECT RAISE(ABORT, 'missing kept-rule finish detail or placement transition'); END
      `).unprepared;
          const beforeRemoval = h.materializations();
          const keptPreview = yield* preview(unlink);
          if (keptPreview.status !== "ready") return assert.fail(keptPreview.reason);
          assert.strictEqual(keptPreview.wirePreview.targets[0]?.gitEffect, "protected-link");
          const removed = yield* execute(unlink);
          assert.strictEqual(removed.status, "applied");
          assert.strictEqual(removed.finishDetails?.targets[0]?.reason, "ignore-rule-kept");
          yield* deps.sql`DROP TRIGGER assert_kept_in_settlement`;
          yield* deps.sql`DELETE FROM skill_placements WHERE placement_id = ${id}`;
          git(repo, "rm", "--cached", relative);
          assert.strictEqual(h.materializations(), beforeRemoval);

          const driftedReview = yield* preview(relink);
          if (driftedReview.status !== "ready") return assert.fail(driftedReview.reason);
          yield* deps.sql`UPDATE skill_placements SET row_version = row_version + 1 WHERE placement_id = ${placementId}`;
          const drifted = yield* Effect.result(
            applyLink(deps, {
              ...call,
              reviewId: driftedReview.reviewId,
              requestId: SkillOperationRequestId.make("link-drift"),
            }),
          );
          assert.isTrue(Result.isFailure(drifted));
          if (Result.isFailure(drifted)) {
            assert.instanceOf(drifted.failure, SkillOperationExecutorError);
            assert.strictEqual(drifted.failure.reason, "changed");
          }
          yield* deps.sql`UPDATE skill_placements SET row_version = row_version - 1 WHERE placement_id = ${placementId}`;

          assert.strictEqual((yield* execute(relink)).status, "applied");
          yield* fs.remove(entry);
          yield* deps.sql`UPDATE skill_realizations SET observed_state='missing' WHERE placement_id=${placementId}`;
          assert.strictEqual((yield* execute(relink)).status, "applied");
          yield* fs.remove(entry);
          const beforeAbsent = h.materializations();
          const droppedPreview = yield* preview(unlink);
          if (droppedPreview.status !== "ready") return assert.fail(droppedPreview.reason);
          assert.strictEqual(droppedPreview.wirePreview.targets[0]?.gitEffect, "leaf-rule-removal");
          assert.strictEqual((yield* execute(unlink)).status, "applied");
          assert.strictEqual(h.materializations(), beforeAbsent);

          yield* fs.symlink(firstLink, entry);
          assert.include(yield* preview(forget), {
            status: "refused",
            reason: "target-occupied",
            correctiveAction: "Remove .agents/skills/demo",
          });
          yield* fs.remove(entry);

          yield* fs.writeFileString(entry, "foreign entry");
          git(repo, "add", "-f", relative);
          const forgotten = yield* execute(forget);
          assert.strictEqual(forgotten.status, "applied");
          const envelope = Option.getOrThrow(decodeOperationEnvelope(forgotten.planJson));
          const forgotPlan = Option.getOrThrow(decodeLinkPlan(envelope.plan));
          assert.exists(forgotPlan.forgetSnapshot);
          assert.strictEqual(h.materializations(), beforeAbsent);
          assert.strictEqual(yield* fs.readFileString(entry), "foreign entry");
          assert.isTrue(Option.isNone(yield* deps.placementStore.findPlacementById(placementId)));

          git(repo, "rm", "--cached", relative);
          yield* fs.remove(entry);
          if (forgotPlan.witness.git.kind === "owned") {
            const copyOpId = "c".repeat(32);
            const busyPlan = JSON.stringify({
              plan: { witness: { git: { commonDirPath: forgotPlan.witness.git.commonDirPath } } },
            });
            yield* deps.sql`
              INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
                operation_kind, schema_version, status, precondition_digest, plan_json, reserved_bytes, created_at, finished_at)
              VALUES (${copyOpId}, 'session', 'copy-busy', 'target', 'update', 1, 'repair-required', 'digest', ${busyPlan}, 0, 0, 1)
            `;
            const busyOp = yield* execute(h.install);
            assert.strictEqual(busyOp.status, "conflict");
            assert.strictEqual(busyOp.finishDetails?.reason, "git-exclude-busy");
            yield* deps.sql`DELETE FROM skill_operations WHERE op_id = ${copyOpId}`;
          }
        }),
      );
    }),
  ),
);

it.live("reports personal Git effect and permits removal inside an enclosing repository", () =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          const install = { ...h.install, destination: { kind: "environment" } } as const;
          const preview = yield* h.preview(install);
          if (preview.status !== "ready") return assert.fail(preview.reason);
          assert.strictEqual(preview.wirePreview.targets[0]?.gitEffect, "none");
          const placementId = yield* h.installId(install);
          init(h.home);
          assert.include(yield* h.preview({ ...install, leaf: "other" }), {
            status: "refused",
            reason: "link-requires-owned-git",
            correctiveAction: "Use Copy",
          });
          for (const kind of ["unlink", "forget"] as const) {
            const removal = yield* h.preview({ kind, placementId });
            if (removal.status !== "ready") return assert.fail(removal.reason);
            assert.strictEqual(removal.wirePreview.targets[0]?.gitEffect, "none");
            assert.strictEqual((yield* h.execute({ kind, placementId })).status, "applied");
          }
          assert.strictEqual(h.inspections(), 0);
          assert.strictEqual(h.materializations(), 1);
        }),
      );
    }),
  ),
);

it.live(
  "refuses a tracked leaf and a foreign entry, and reports unavailable revision through the executor",
  () =>
    live(
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.use(
          Effect.fn(function* (h) {
            yield* h.fs.writeFileString(h.entry, "foreign entry");
            assert.include(yield* h.preview(h.install), {
              status: "refused",
              reason: "target-occupied",
            });
            git(h.repo, "add", h.relative);
            assert.include(yield* h.preview(h.install), {
              status: "refused",
              reason: "tracked-managed-link",
              correctiveAction: `git rm --cached ${h.relative}`,
            });
            git(h.repo, "rm", "--cached", h.relative);
            yield* h.fs.remove(h.entry);
            const source = {
              ...h.install.source,
              revisionId: `sha256:${"f".repeat(64)}` as SkillPlacementLibraryRef["revisionId"],
            };
            const review = yield* h.preview({ ...h.install, source });
            if (review.status !== "ready") return assert.fail(review.reason);
            const applied = yield* Effect.result(
              applyLink(h.deps, {
                ...call,
                reviewId: review.reviewId,
                requestId: SkillOperationRequestId.make("missing-revision"),
              }),
            );
            assert.isTrue(Result.isFailure(applied));
            if (Result.isSuccess(applied)) return;
            assert.instanceOf(applied.failure, SkillOperationExecutorError);
            assert.strictEqual(applied.failure.reason, "revision-unavailable");
          }),
        );
      }),
    ),
);

it.live("closes unsupported atomic replacement as conflict and leaves the original link", () =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture(true);
      yield* fx.use(
        Effect.fn(function* (h) {
          const placementId = yield* h.installId();
          const before = yield* h.fs.readLink(h.entry);
          const operation = yield* h.execute({
            kind: "update",
            mode: "link",
            placementId,
            source: h.second,
          });
          assert.strictEqual(operation.status, "conflict");
          assert.strictEqual(operation.finishDetails?.reason, "unsupported-platform");
          assert.strictEqual(yield* h.fs.readLink(h.entry), before);
        }),
      );
    }),
  ),
);

it.live.each(["postimage", "foreign"] as const)(
  "settles a live Link install with %s at its leaf",
  (cut) =>
    live(
      Effect.gen(function* () {
        const fx = yield* fixture(false, cut);
        yield* fx.use(
          Effect.fn(function* (h) {
            const op = yield* h.execute(h.install);
            const envelope = Option.getOrThrow(decodeOperationEnvelope(op.planJson));
            const plan = Option.getOrThrow(decodeLinkPlan(envelope.plan));
            const row = yield* h.deps.placementStore.findPlacementById(plan.placementId);
            if (cut === "postimage") {
              assert.strictEqual(op.status, "applied");
              assert.strictEqual(op.steps[0]?.receipt?.kind, "link");
              assert.strictEqual(yield* h.fs.readLink(h.entry), plan.plannedLiteral);
              assert.strictEqual(Option.getOrThrow(row).placement.lastOperationId, op.opId);
            } else {
              assert.strictEqual(op.status, "conflict");
              assert.strictEqual(op.finishDetails?.reason, "postimage-mismatch");
              assert.isTrue(Option.isNone(row));
              assert.strictEqual(
                yield* h.fs.readFileString(h.path.join(h.entry, "keep")),
                "foreign data",
              );
            }
          }),
        );
      }),
    ),
);

it.live("records a real pending Git Link publication on startup", () =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          const { fs, deps, journal, path } = h;
          const original = yield* h.execute(h.install);
          assert.strictEqual(original.status, "applied");
          const envelope = Option.getOrThrow(decodeOperationEnvelope(original.planJson));
          const plan = Option.getOrThrow(decodeLinkPlan(envelope.plan));
          const destination = h.install.destination;
          const leaf = "after-cut";
          const proof = yield* deps.targets.proveDestination(call.session, destination, leaf, {
            observeLink: true,
          });
          const witness = proof.checkoutWitness;
          if (!witness) return assert.fail("Expected checkout witness");
          const placementId = SkillPlacementId.make("c".repeat(32));
          const planned = { ...plan, leaf, witness, placementId };
          const requestId = SkillOperationRequestId.make("startup-install-cut");
          const { operation } = yield* journal.reserve(
            {
              issuerSessionId: call.session.sessionId,
              requestId,
              targetIdentity: proof.targetIdentity,
              kind: "install-link",
              preconditionDigest: sha256Digest("startup-install-cut").slice(7),
              plan: { ...envelope, plan: planned },
              steps: [{ preimage: "absent", postimage: original.steps[0]!.postimage, undo: null }],
            },
            {
              projectId,
              claims: buildSkillRootClaims({
                ...witness,
                boundaryIdentity: proof.boundary.identity,
                leafKey: skillLeafKey(leaf),
                rootFamilies: ["neutral"],
              }),
              checkLive: Effect.succeed(true),
            },
          );
          const nextEntry = path.join(proof.parent.path, leaf);
          const exclude = path.join(h.repo, ".git/info/exclude");
          yield* fs.writeFileString(
            exclude,
            (yield* fs.readFileString(exclude)) + "\n/.agents/skills/after-cut\n",
          );
          git(h.repo, "check-ignore", nextEntry);
          yield* deps.worker.placeLink(proof, { kind: "absent" }, planned.plannedLiteral);
          const startupLayer = Startup.layer.pipe(
            Layer.fresh,
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(Startup.SkillOperationExecutorConfig, {
                  startupInspectors: {
                    "install-link": makeLinkObserver({
                      ...deps,
                      path,
                      stateDir: yield* fs.realPath(h.stateDir),
                    }),
                  },
                }),
                Layer.succeed(SqlClient.SqlClient, deps.sql),
                Layer.succeed(Journal.SkillOperationJournal, journal),
                Layer.succeed(Worker.SkillMutationWorker, deps.worker),
              ),
            ),
          );
          const report = yield* Startup.SkillOperationStartup.use((startup) =>
            startup.classifyOnStart(),
          ).pipe(Effect.provide(startupLayer));
          assert.deepStrictEqual(report.outcomes, [{ opId: operation.opId, status: "applied" }]);
          const live = yield* deps.worker.observeLink(proof);
          assert.strictEqual(linkImage(live), original.steps[0]?.postimage);
          const row = Option.getOrThrow(yield* deps.placementStore.findPlacementById(placementId));
          assert.strictEqual(row.placement.lastOperationId, operation.opId);
          assert.strictEqual(row.realizations[0]?.literalTarget, yield* fs.readLink(nextEntry));
        }),
      );
    }),
  ),
);

it.live.each([
  "install",
  "update",
  "unlink",
  "absent unlink",
  "relink",
  "forget",
  "occupied forget",
  "interrupted install",
] as const)("undoes Link %s with the real worker and Git", (scenario) =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture(false, scenario === "interrupted install" ? "remove" : undefined);
      yield* fx.use(
        Effect.fn(function* (h) {
          const { deps, fs, entry, execute, journal, repo, relative } = h;
          const installed = yield* execute(h.install);
          const envelope = Option.getOrThrow(decodeOperationEnvelope(installed.planJson));
          const { placementId, plannedLiteral } = Option.getOrThrow(decodeLinkPlan(envelope.plan));
          const unlink = { kind: "unlink", placementId } as const;
          const installation = scenario === "install" || scenario === "interrupted install";
          const forget = scenario === "forget" || scenario === "occupied forget";
          let original = installed;
          if (scenario === "update") {
            original = yield* execute({
              kind: "update",
              mode: "link",
              placementId,
              source: h.second,
            });
            assert.notStrictEqual(yield* fs.readLink(entry), plannedLiteral);
          } else if (!installation) {
            if (scenario === "absent unlink") yield* fs.remove(entry);
            original = yield* execute(unlink);
            if (scenario === "relink") original = yield* execute({ kind: "relink", placementId });
            if (forget) {
              if (scenario === "occupied forget") {
                yield* fs.writeFileString(entry, "foreign");
                git(repo, "add", "-f", relative);
              }
              original = yield* execute({ kind: "forget", placementId });
            }
          }
          assert.strictEqual(original.status, "applied");
          const materializations = h.materializations();
          const inspections = h.inspections();
          const syncs = h.syncs();
          const review = yield* previewLinkUndo(deps, { ...call, opId: original.opId });
          if (review.status !== "ready") return assert.fail(review.reason);
          const reopensLink = scenario === "update" || scenario === "unlink";
          const metadataOnly = forget || scenario === "absent unlink";
          if (metadataOnly) assert.strictEqual(review.wirePreview.targets[0]?.gitEffect, "none");
          const undo = yield* applyLinkUndo(deps, {
            ...call,
            reviewId: review.reviewId,
            requestId: SkillOperationRequestId.make("undo-link"),
          });
          assert.strictEqual(undo.operation.status, "applied");
          assert.strictEqual(undo.operation.undoOfOpId, original.opId);
          assert.strictEqual(
            (yield* journal.findById(original.opId, { includePaths: false }))?.undoneByOpId,
            undo.operation.opId,
          );
          assert.strictEqual(h.materializations(), materializations + Number(reopensLink));
          if (metadataOnly) {
            assert.strictEqual(h.inspections(), inspections);
            assert.strictEqual(h.syncs(), syncs);
          }
          if (reopensLink) {
            assert.strictEqual(yield* fs.readLink(entry), plannedLiteral);
          } else if (scenario === "occupied forget") {
            assert.strictEqual(yield* fs.readFileString(entry), "foreign");
          } else {
            assert.isFalse(yield* fs.exists(entry));
          }
          if (installation || scenario === "relink")
            assert.notInclude(
              yield* fs.readFileString(h.path.join(repo, ".git/info/exclude")),
              `/${relative}\n`,
            );
          const found = yield* deps.placementStore.findPlacementById(placementId);
          if (installation) {
            assert.isTrue(Option.isNone(found));
          } else {
            const {
              placement,
              realizations: [realization],
            } = Option.getOrThrow(found);
            assert.strictEqual(
              placement.intent,
              reopensLink || scenario === "absent unlink" ? "active" : "unlinked",
            );
            assert.strictEqual(placement.revisionId, h.install.source.revisionId);
            assert.strictEqual(placement.lastOperationId, undo.operation.opId);
            assert.strictEqual(realization?.literalTarget, plannedLiteral);
            assert.strictEqual(realization?.observedState, reopensLink ? "present" : "missing");
            if (!reopensLink) assert.isNull(realization?.entryIdentity);
          }
          assert.include(yield* previewLinkUndo(deps, { ...call, opId: original.opId }), {
            status: "refused",
            reason: "already-undone",
          });
          assert.include(yield* previewLinkUndo(deps, { ...call, opId: undo.operation.opId }), {
            status: "refused",
            reason: "undo-unavailable",
          });
        }),
      );
    }),
  ),
);

it.live.each([
  "replaced link",
  "row version",
  "foreign disk drift",
  "replaced foreign file",
  "later Link",
  "existing placement",
] as const)("refuses Link Undo after %s", (drift) =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          const { deps, fs, entry, execute } = h;
          const installed = yield* execute(h.install);
          const envelope = Option.getOrThrow(decodeOperationEnvelope(installed.planJson));
          const { placementId, plannedLiteral } = Option.getOrThrow(decodeLinkPlan(envelope.plan));
          let original = installed;
          if (drift === "replaced link") {
            yield* fs.rename(entry, entry + ".old");
            yield* fs.symlink(plannedLiteral, entry);
          } else if (drift === "row version") {
            yield* deps.sql`UPDATE skill_placements SET row_version = row_version + 1 WHERE placement_id = ${placementId}`;
          } else {
            yield* execute({ kind: "unlink", placementId });
            if (drift === "replaced foreign file") yield* fs.writeFileString(entry, "foreign");
            original = yield* execute({ kind: "forget", placementId });
            if (drift === "replaced foreign file") {
              yield* fs.rename(entry, entry + ".old");
              yield* fs.writeFileString(entry, "foreign");
            }
            if (drift === "foreign disk drift") yield* fs.writeFileString(entry, "foreign");
            if (drift === "later Link") {
              yield* h.installId();
              yield* fs.remove(entry);
            }
            if (drift === "existing placement") {
              const forgotten = Option.getOrThrow(decodeOperationEnvelope(original.planJson));
              const { forgetSnapshot, expectedRowVersion } = Option.getOrThrow(
                decodeLinkPlan(forgotten.plan),
              );
              yield* deps.placementStore.transitionLinkPlacementCas(
                { placementId, expectedRowVersion, lastOperationId: null },
                { kind: "restore", snapshot: forgetSnapshot! },
              );
            }
          }
          assert.include(yield* previewLinkUndo(deps, { ...call, opId: original.opId }), {
            status: "refused",
            reason: "undo-unavailable",
          });
        }),
      );
    }),
  ),
);

it.live.each(["update", "unlink"] as const)(
  "rejects an Undo %s materialization with a different tree digest",
  (kind) =>
    live(
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.use(
          Effect.fn(function* (h) {
            const placementId = yield* h.installId();
            const original = yield* h.execute(
              kind === "update"
                ? { kind, mode: "link", source: h.second, placementId }
                : { kind, placementId },
            );
            const { deps } = h;
            const review = yield* previewLinkUndo(deps, { ...call, opId: original.opId });
            if (review.status !== "ready") return assert.fail(review.reason);
            const changedCache = {
              materialize: (ref: SkillPlacementLibraryRef) =>
                deps.materializer.materialize(ref).pipe(
                  Effect.map((cached) => ({
                    ...cached,
                    treeDigest: sha256Digest("different tree"),
                  })),
                ),
            };
            const result = yield* Effect.result(
              applyLinkUndo(
                { ...deps, materializer: changedCache },
                {
                  ...call,
                  reviewId: review.reviewId,
                  requestId: SkillOperationRequestId.make("undo-cache-drift"),
                },
              ),
            );
            assert.isTrue(Result.isFailure(result));
            if (Result.isFailure(result)) assert.strictEqual(result.failure.reason, "changed");
          }),
        );
      }),
    ),
);

it.live.each(["install", "update", "unlink", "relink", "forget"] as const)(
  "applies and undoes project %s in marked worktrees",
  (action) =>
    live(
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.use(
          Effect.fn(function* (h) {
            const { deps, fs } = h;
            const a = yield* h.worktree("marked-a");
            const b = yield* h.worktree("marked-b");
            const user = yield* h.worktree("user", false);
            const cached = yield* deps.materializer.materialize(h.install.source);
            yield* fs.symlink(cached.directory, a.entry);
            const placements: string[] = [];
            const worker: Worker.SkillMutationWorker["Service"] = {
              ...deps.worker,
              placeLink: Effect.fn("skillLink.testPlace")(function* (proof, expected, literal) {
                placements.push(proof.boundary.path);
                return yield* deps.worker.placeLink(proof, expected, literal);
              }),
            };
            const review = yield* h.preview(h.install);
            if (review.status !== "ready") return assert.fail(review.reason);
            const installed = yield* h.execute(h.install, { ...deps, worker });
            assert.strictEqual(installed.status, "applied");
            assert.sameMembers(placements, [h.repo, b.checkout]);
            assert.sameMembers(
              review.wirePreview.targets.map((target) => target.path),
              [h.entry, a.entry, b.entry],
            );
            const envelope = Option.getOrThrow(decodeOperationEnvelope(installed.planJson));
            const { placementId } = Option.getOrThrow(decodeLinkPlan(envelope.plan));
            const stored = Option.getOrThrow(
              yield* deps.placementStore.findPlacementById(placementId),
            );
            assert.lengthOf(stored.realizations, 3);
            const unlink = { kind: "unlink", placementId } as const;
            let original = installed;
            if (action === "update") {
              original = yield* h.execute({
                kind: "update",
                mode: "link",
                placementId,
                source: h.second,
              });
              const next = yield* fs.readLink(h.entry);
              assert.notEqual(next, cached.directory);
              for (const tree of [a, b]) assert.strictEqual(yield* fs.readLink(tree.entry), next);
            }
            if (action === "unlink" || action === "relink" || action === "forget") {
              original = yield* h.execute(unlink);
              for (const tree of [a, b]) assert.isFalse(yield* fs.exists(tree.entry));
            }
            if (action === "relink") {
              original = yield* h.execute({ kind: "relink", placementId });
              for (const tree of [a, b])
                assert.strictEqual(yield* fs.readLink(tree.entry), cached.directory);
            }
            if (action === "forget") original = yield* h.execute({ kind: "forget", placementId });
            assert.strictEqual(original.status, "applied");
            const undo = yield* previewLinkUndo(deps, { ...call, opId: original.opId });
            if (undo.status !== "ready") return assert.fail(undo.reason);
            const applied = yield* applyLinkUndo(deps, {
              ...call,
              reviewId: undo.reviewId,
              requestId: SkillOperationRequestId.make("undo-project-link"),
            });
            assert.strictEqual(applied.operation.status, "applied");
            for (const tree of [a, b]) {
              if (action === "update" || action === "unlink") {
                assert.strictEqual(yield* fs.readLink(tree.entry), cached.directory);
              } else {
                assert.isFalse(yield* fs.exists(tree.entry));
              }
            }
            assert.isFalse(yield* fs.exists(user.entry));
          }),
        );
      }),
    ),
);

it.live.each([false, true])(
  "unlinks an unrecorded exact worktree link with retained foreign entry = %s",
  (foreign) =>
    live(
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.use(
          Effect.fn(function* (h) {
            const { deps, fs, path } = h;
            const second = yield* h.worktree("second");
            const placementId = yield* h.installId();
            const cached = yield* fs.readLink(h.entry);
            const unrecorded = yield* h.worktree("unrecorded");
            yield* fs.symlink(cached, unrecorded.entry);
            if (foreign) {
              yield* fs.remove(second.entry, { force: true });
              yield* fs.makeDirectory(second.entry);
            }
            const unlink = { kind: "unlink", placementId } as const;
            const review = yield* h.preview(unlink);
            if (review.status !== "ready") return assert.fail(review.reason);
            assert.strictEqual(
              review.wirePreview.targets[0]?.gitEffect,
              foreign ? "protected-link" : "leaf-rule-removal",
            );
            const excludesFile = path.join(h.repo, ".git/info/exclude");
            const rule = `/${h.relative}\n`;
            const worker: Worker.SkillMutationWorker["Service"] = {
              ...deps.worker,
              removeLink: Effect.fn("skillLink.testRemove")(function* (proof, expected) {
                assert.include(yield* fs.readFileString(excludesFile).pipe(Effect.orDie), rule);
                if (proof.boundary.path === h.repo)
                  assert.isFalse(yield* fs.exists(unrecorded.entry).pipe(Effect.orDie));
                return yield* deps.worker.removeLink(proof, expected);
              }),
            };
            assert.strictEqual((yield* h.execute(unlink, { ...deps, worker })).status, "applied");
            assert.isFalse(yield* fs.exists(unrecorded.entry));
            assert.strictEqual((yield* fs.readFileString(excludesFile)).includes(rule), foreign);
            if (foreign) {
              assert.strictEqual((yield* fs.stat(second.entry)).type, "Directory");
              assert.include(yield* h.preview({ kind: "forget", placementId }), {
                status: "refused",
                reason: "target-occupied",
                correctiveAction: "Unlink first",
              });
            } else {
              assert.strictEqual(
                (yield* h.execute({ kind: "forget", placementId })).status,
                "applied",
              );
            }
          }),
        );
      }),
    ),
);

it.live(
  "reports present, missing, and conflict in worktree inventory after a foreign entry is skipped",
  () =>
    live(
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.use(
          Effect.fn(function* (h) {
            const a = yield* h.worktree("present");
            const b = yield* h.worktree("conflict");
            yield* h.fs.makeDirectory(b.entry);
            const placementId = yield* h.installId();
            const c = yield* h.worktree("missing");
            for (const [tree, observed] of [
              [a, "present"],
              [b, "conflict"],
              [c, "missing"],
            ] as const) {
              const page = yield* h.inventory.listInventory(
                {
                  target: { kind: "thread", threadId: tree.threadId },
                  includePlacements: true,
                  refresh: true,
                },
                call.session,
              );
              assert.include(
                page.placements?.find((row) => row.placementId === placementId),
                {
                  observation: observed,
                },
              );
            }
            assert.strictEqual((yield* h.fs.stat(b.entry)).type, "Directory");
          }),
        );
      }),
    ),
);

it.live.each(["install", "unlink"] as const)(
  "settles a project %s with a worktree worker failure",
  (action) =>
    live(
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.use(
          Effect.fn(function* (h) {
            const { deps, fs } = h;
            const a = yield* h.worktree("a");
            const b = yield* h.worktree("b");
            const calls: string[] = [];
            const fail = Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" }));
            const worker: Worker.SkillMutationWorker["Service"] = {
              ...deps.worker,
              placeLink: Effect.fn("skillLink.testFailPlace")(function* (proof, expected, literal) {
                if (proof.boundary.path !== h.repo && calls.push(proof.boundary.path) === 2)
                  return yield* fail;
                return yield* deps.worker.placeLink(proof, expected, literal);
              }),
              removeLink: Effect.fn("skillLink.testFailRemove")(function* (proof, expected) {
                if (proof.boundary.path !== h.repo && calls.push(proof.boundary.path) === 2)
                  return yield* fail;
                return yield* deps.worker.removeLink(proof, expected);
              }),
            };
            const services = { ...deps, worker };
            if (action === "install") {
              const operation = yield* h.execute(h.install, services);
              assert.strictEqual(operation.status, "applied");
              const stored = Option.getOrThrow(
                yield* deps.placementStore.findPlacementByLastOperationId(operation.opId),
              );
              assert.lengthOf(stored.realizations, 2);
              assert.sameMembers(calls, [a.checkout, b.checkout]);
            } else {
              const placementId = yield* h.installId();
              const unlink = { kind: "unlink", placementId } as const;
              assert.strictEqual((yield* h.execute(unlink, services)).status, "conflict");
              assert.isTrue(yield* fs.exists(h.entry));
              const stored = Option.getOrThrow(
                yield* deps.placementStore.findPlacementById(placementId),
              );
              assert.strictEqual(stored.placement.intent, "active");
              assert.strictEqual((yield* h.execute(unlink)).status, "applied");
              for (const tree of [a, b]) assert.isFalse(yield* fs.exists(tree.entry));
            }
          }),
        );
      }),
    ),
);

it.live("invalidates the project Install review when a marked worktree is added", () =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          const preview = yield* h.preview(h.install);
          if (preview.status !== "ready") return assert.fail(preview.reason);
          yield* h.worktree("new");
          const result = yield* Effect.result(
            applyLink(h.deps, {
              ...call,
              reviewId: preview.reviewId,
              requestId: SkillOperationRequestId.make("new-worktree"),
            }),
          );
          if (Result.isSuccess(result)) return assert.fail("Stale review applied");
          assert.strictEqual(result.failure.reason, "changed");
        }),
      );
    }),
  ),
);

it.live("refuses a project Link with 64 other checkouts", () =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          for (let i = 0; i < 64; i++) yield* h.worktree(`worktree-${i}`);
          assert.include(yield* h.preview(h.install), { status: "refused", reason: "limit" });
        }),
      );
    }),
  ),
);

it.live("refuses Forget while an unlinked placement still has a present worktree realization", () =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          const { deps, fs } = h;
          const placementId = yield* h.installId();
          const literal = yield* fs.readLink(h.entry);
          const tree = yield* h.worktree("leftover");
          yield* fs.symlink(literal, tree.entry);
          const proof = yield* deps.targets.proveProjectCheckout(projectId, tree.checkout, h.leaf);
          const seen = yield* deps.worker.observeLink(proof);
          if (seen.kind !== "link") return assert.fail("Expected a worktree link");
          const stored = Option.getOrThrow(
            yield* deps.placementStore.findPlacementById(placementId),
          );
          const { revisionId, materializedTreeDigest } = stored.placement;
          yield* deps.placementStore.writeLinkRealizations(
            placementId,
            { revisionId, materializedTreeDigest: materializedTreeDigest! },
            [
              {
                checkoutKey: proof.checkoutKey!,
                checkoutLocator: proof.checkoutWitness!,
                ownedRootId: skillPhysicalRootKey({
                  rootFamily: "neutral",
                  boundaryIdentity: proof.boundary.identity,
                }),
                revisionId,
                literalTarget: literal,
                observedState: "present",
                entryIdentity: seen.identity,
              },
            ],
          );
          yield* fs.remove(h.entry);
          yield* deps.sql`UPDATE skill_placements SET intent = 'unlinked' WHERE placement_id = ${placementId}`;
          yield* deps.sql`UPDATE skill_realizations SET observed_state = 'missing', entry_identity = NULL
            WHERE placement_id = ${placementId} AND checkout_key = 'registered'`;
          assert.include(yield* h.preview({ kind: "forget", placementId }), {
            status: "refused",
            reason: "target-occupied",
            correctiveAction: "Unlink first",
          });
        }),
      );
    }),
  ),
);

it.live("clears a deleted worktree realization on Unlink so exclude drops and Forget applies", () =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          const w = yield* h.worktree("deleted");
          const placementId = yield* h.installId();
          git(h.repo, "worktree", "remove", "--force", w.checkout);
          const unlink = { kind: "unlink", placementId } as const;
          const preview = yield* h.preview(unlink);
          if (preview.status !== "ready") return assert.fail(preview.reason);
          assert.strictEqual(preview.wirePreview.targets[0]?.gitEffect, "leaf-rule-removal");
          assert.strictEqual((yield* h.execute(unlink)).status, "applied");
          const excludes = yield* h.fs.readFileString(h.path.join(h.repo, ".git/info/exclude"));
          assert.isFalse(excludes.includes(`/${h.relative}\n`));
          assert.strictEqual((yield* h.execute({ kind: "forget", placementId })).status, "applied");
        }),
      );
    }),
  ),
);

it.live("skips an unreadable worktree in project Preview instead of refusing all checkouts", () =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          const { deps } = h;
          const broken = yield* h.worktree("broken");
          const worker: Worker.SkillMutationWorker["Service"] = {
            ...deps.worker,
            observeLink: Effect.fn("skillLink.testFailObserve")(function* (proof) {
              if (proof.boundary.path === broken.checkout)
                return yield* new Worker.SkillMutationWorkerError({ reason: "io" });
              return yield* deps.worker.observeLink(proof);
            }),
          };
          const preview = yield* previewLink({ ...deps, worker }, { ...call, action: h.install });
          assert.strictEqual(preview.status, "ready");
          if (preview.status === "ready") {
            assert.sameMembers(
              preview.wirePreview.targets.map((target) => target.path),
              [h.entry],
            );
          }
        }),
      );
    }),
  ),
);

it.live.each([
  ["absent", ["place"]],
  ["missing", ["place"]],
  ["older", ["replace"]],
  ["exact", []],
  ["worker cut", ["place"]],
  ["project update", ["place"]],
] as const)("relinks a single worktree with %s state and guards its Undo", ([state, writes]) =>
  live(
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.fn(function* (h) {
          const { deps, fs } = h;
          const placementId = yield* h.installId();
          const read = Effect.map(
            deps.placementStore.findPlacementById(placementId),
            Option.getOrThrow,
          );
          const oldPlacement = (yield* read).placement;
          const oldLiteral = yield* fs.readLink(h.entry);
          const update = {
            kind: "update",
            mode: "link",
            placementId,
            source: h.second,
          } as const;
          if (state === "older") assert.strictEqual((yield* h.execute(update)).status, "applied");
          const original = (yield* read).placement;
          const literal = yield* fs.readLink(h.entry);
          const tree = yield* h.worktree("relink-leaf", state === "missing");
          const sibling = yield* h.worktree("marked-sibling");
          const action = {
            kind: "relink",
            placementId,
            checkout: { kind: "checkout", projectId, threadId: tree.threadId },
          } as const;
          if (state === "exact") yield* fs.symlink(literal, tree.entry);
          if (state === "older" || state === "missing") {
            if (state === "older") yield* fs.symlink(oldLiteral, tree.entry);
            const proof = yield* deps.targets.proveProjectCheckout(
              projectId,
              tree.checkout,
              h.leaf,
            );
            const seen = yield* deps.worker.observeLink(proof);
            const { revisionId, materializedTreeDigest } = original;
            yield* deps.placementStore.writeLinkRealizations(
              placementId,
              { revisionId, materializedTreeDigest: materializedTreeDigest! },
              [
                {
                  checkoutKey: proof.checkoutKey!,
                  checkoutLocator: proof.checkoutWitness!,
                  ownedRootId: skillPhysicalRootKey({
                    rootFamily: "neutral",
                    boundaryIdentity: proof.boundary.identity,
                  }),
                  revisionId: oldPlacement.revisionId,
                  literalTarget: oldLiteral,
                  ...(seen.kind === "link"
                    ? { observedState: "present", entryIdentity: seen.identity }
                    : { observedState: "missing", entryIdentity: null }),
                },
              ],
            );
          }
          const mutations: string[] = [];
          const cut = new Worker.SkillMutationWorkerError({ reason: "io" });
          const worker: Worker.SkillMutationWorker["Service"] = {
            ...deps.worker,
            placeLink: Effect.fn("skillLink.testCheckoutPlace")(function* (...args) {
              mutations.push("place");
              const result = yield* deps.worker.placeLink(...args);
              if (state === "worker cut") return yield* cut;
              return result;
            }),
            replaceLink: Effect.fn("skillLink.testCheckoutReplace")(function* (...args) {
              mutations.push("replace");
              return yield* deps.worker.replaceLink(...args);
            }),
            removeLink: Effect.fn("skillLink.testCheckoutRemove")(function* (...args) {
              const result = yield* deps.worker.removeLink(...args);
              if (state === "worker cut") return yield* cut;
              return result;
            }),
          };
          const preview = yield* h.preview(action);
          if (preview.status !== "ready") return assert.fail(preview.reason);
          assert.deepInclude(preview.wirePreview, {
            action: { kind: "relink" },
            direction: "forward",
          });
          assert.deepStrictEqual(
            preview.wirePreview.targets.map(({ path }) => path),
            [tree.entry],
          );
          const applied = yield* h.execute(action, { ...deps, worker });
          assert.strictEqual(applied.status, "applied");
          assert.deepStrictEqual(mutations, [...writes]);
          assert.strictEqual(yield* fs.readLink(tree.entry), literal);
          assert.isFalse(yield* fs.exists(sibling.entry));
          const after = yield* read;
          assert.deepStrictEqual(after.placement, original);
          const realized = after.realizations.find(
            (r) => r.checkoutLocator.boundaryPath === tree.checkout,
          );
          assert.include(realized, {
            observedState: "present",
            literalTarget: literal,
            revisionId: original.revisionId,
          });
          assert.deepStrictEqual(realized?.checkoutLocator.requested, {
            kind: "registered",
            projectId,
          });
          assert.include(yield* h.preview(action), {
            status: "refused",
            reason: "already-current",
          });
          tree.closeThread();
          const undoInput = { ...call, opId: applied.opId };
          const undo = yield* previewLinkUndo(deps, undoInput);
          if (undo.status !== "ready") return assert.fail(undo.reason);
          assert.deepInclude(undo.wirePreview, { action: { kind: "relink" }, direction: "undo" });
          assert.deepStrictEqual(
            undo.wirePreview.targets.map(({ path }) => path),
            [tree.entry],
          );
          assert.strictEqual(undo.wirePreview.targets[0]?.gitEffect, "protected-link");
          if (state === "project update") {
            assert.strictEqual((yield* h.execute(update)).status, "applied");
            assert.include(yield* previewLinkUndo(deps, undoInput), {
              status: "refused",
              reason: "undo-unavailable",
            });
            return;
          }
          const inverse = yield* applyLinkUndo(
            { ...deps, worker },
            {
              ...call,
              reviewId: undo.reviewId,
              requestId: SkillOperationRequestId.make("undo-checkout-relink"),
            },
          );
          assert.strictEqual(inverse.operation.status, "applied");
          assert.isFalse(yield* fs.exists(tree.entry));
          assert.strictEqual(yield* fs.readLink(h.entry), literal);
          assert.strictEqual(git(tree.checkout, "check-ignore", tree.entry).trim(), tree.entry);
          const undone = yield* read;
          assert.deepStrictEqual(undone.placement, original);
          assert.include(
            undone.realizations.find((r) => r.checkoutKey === realized?.checkoutKey),
            {
              observedState: "missing",
              entryIdentity: null,
            },
          );
          assert.include(yield* previewLinkUndo(deps, undoInput), {
            status: "refused",
            reason: "already-undone",
          });
        }),
      );
    }),
  ),
);

it.live.each(["placement-unavailable", "wrong-checkout", "target-occupied"] as const)(
  "refuses checkout Relink with %s",
  (reason) =>
    live(
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.use(
          Effect.fn(function* (h) {
            const placementId = yield* h.installId();
            const owner = reason === "wrong-checkout" ? otherProjectId : projectId;
            const tree = yield* h.worktree("refused", false, owner);
            if (reason === "placement-unavailable")
              assert.strictEqual(
                (yield* h.execute({ kind: "unlink", placementId })).status,
                "applied",
              );
            if (reason === "target-occupied")
              yield* h.fs.writeFileString(tree.entry, "foreign entry");
            assert.include(
              yield* h.preview({
                kind: "relink",
                placementId,
                checkout: { kind: "checkout", projectId: owner, threadId: tree.threadId },
              }),
              { status: "refused", reason },
            );
          }),
        );
      }),
    ),
);
