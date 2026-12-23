// @effect-diagnostics nodeBuiltinImport:off - Fixtures create real Git worktrees and exchange their directory entries.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitCheckoutBinding from "./GitCheckoutBinding.ts";

const project = ProjectId.make("binding-project");

const fixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = NodeFS.realpathSync.native(
    yield* fileSystem.makeTempDirectoryScoped({
      directory: process.cwd(),
      prefix: ".git-binding-test-",
    }),
  );
  const main = NodePath.join(dir, "main");
  const child = NodePath.join(dir, "child");
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-c", "core.hooksPath=" + dir, ...args], {
      cwd: dir,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: NodePath.join(dir, "no-config"),
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdio: "pipe",
    }).toString();
  git("init", "--template=", "-q", "-b", "main", main);
  git(
    "-C",
    main,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
    "--allow-empty",
  );
  const db = () =>
    Layer.fresh(SqlitePersistence.layerFromPath(NodePath.join(dir, "bindings.sqlite")));
  const use = <A, E, R>(
    run: (service: GitCheckoutBinding.GitCheckoutBinding["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    GitCheckoutBinding.GitCheckoutBinding.pipe(
      Effect.flatMap(run),
      Effect.provide(GitCheckoutBinding.layer.pipe(Layer.provideMerge(db()))),
    );
  return { dir, main, child, git, db, use };
});

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "git-checkout-binding-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(layerTest)(
  "GitCheckoutBinding against a workspace writer with no access to server state",
  (it) => {
    it.effect(
      "pins each registered root and its admin across restart and requires confirmation for a replacement",
      () =>
        Effect.gen(function* () {
          const fx = yield* fixture;
          const plain = NodePath.join(fx.dir, "plain");
          const nested = NodePath.join(plain, "nested");
          fx.git("init", "--template=", "-q", nested);
          const original = yield* fx.use((service) =>
            Effect.gen(function* () {
              yield* service.registerProject(project, [plain, nested, fx.main], true);
              assert.strictEqual((yield* service.verify(project, plain)).status, "not-git");
              assert.strictEqual((yield* service.verify(project, nested)).status, "verified");
              return yield* service.verify(project, fx.main);
            }),
          );
          assert.strictEqual(original.status, "verified");
          const old = NodePath.join(fx.dir, "old");
          NodeFS.renameSync(fx.main, old);
          fx.git("init", "--template=", "-q", fx.main);
          yield* fx.use((service) =>
            Effect.gen(function* () {
              yield* service.registerProject(project, [plain, nested, fx.main], true);
              assert.strictEqual(
                (yield* service.verify(project, fx.main)).status,
                "needs-verification",
              );
              NodeFS.renameSync(fx.main, NodePath.join(fx.dir, "replacement"));
              NodeFS.renameSync(old, fx.main);
              assert.deepStrictEqual(yield* service.verify(project, fx.main), original);
              NodeFS.renameSync(
                NodePath.join(fx.main, ".git"),
                NodePath.join(fx.dir, "original-admin"),
              );
              assert.strictEqual(
                (yield* service.verify(project, fx.main)).status,
                "needs-verification",
              );
              NodeFS.renameSync(
                NodePath.join(fx.dir, "replacement", ".git"),
                NodePath.join(fx.main, ".git"),
              );
              assert.strictEqual(
                (yield* service.verify(project, fx.main)).status,
                "needs-verification",
              );
              const replacement = yield* service.confirm(project, fx.main, {
                root: fx.main,
                admin: NodePath.join(fx.main, ".git"),
                common: NodePath.join(fx.main, ".git"),
              });
              assert.strictEqual(replacement.status, "verified");
              if (replacement.status === "verified" && original.status === "verified") {
                assert.strictEqual(replacement.checkoutId, original.checkoutId);
                assert.strictEqual(replacement.generation, original.generation + 1);
                assert.notStrictEqual(replacement.repositoryId, original.repositoryId);
              }
            }),
          );
        }),
    );

    it.effect(
      "inherits the admitted common directory and rechecks both relative links before returning the same identities",
      () =>
        Effect.gen(function* () {
          const fx = yield* fixture;
          fx.git("-C", fx.main, "worktree", "add", "-q", "--detach", fx.child);
          const admin = NodePath.join(fx.main, ".git", "worktrees", "child");
          const gitfile = NodePath.join(fx.child, ".git");
          const backlink = NodePath.join(admin, "gitdir");
          const common = NodePath.join(admin, "commondir");
          NodeFS.writeFileSync(gitfile, "gitdir: " + NodePath.relative(fx.child, admin) + "\n");
          NodeFS.writeFileSync(backlink, NodePath.relative(admin, gitfile) + "\n");
          yield* fx.use((service) =>
            Effect.gen(function* () {
              yield* service.registerProject(project, [fx.main], true);
              const parent = yield* service.verify(project, fx.main);
              assert.strictEqual(parent.status, "verified");
              yield* service.recordCreated(fx.main, fx.child);
              const child = yield* service.verify(project, fx.child);
              assert.strictEqual(child.status, "verified");
              if (parent.status !== "verified" || child.status !== "verified") return;
              assert.strictEqual(child.repositoryId, parent.repositoryId);
              assert.notStrictEqual(child.checkoutId, parent.checkoutId);
              assert.strictEqual(child.admin, admin);
              for (const [file, contents] of [
                [gitfile, "gitdir: ../unknown"],
                [backlink, "../other/.git"],
                [common, ".."],
                [gitfile, "gitdir: " + "x".repeat(8192)],
                [backlink, "missing\0path"],
              ] as const) {
                const saved = NodeFS.readFileSync(file);
                NodeFS.writeFileSync(file, contents);
                assert.strictEqual(
                  (yield* service.verify(project, fx.child)).status,
                  "needs-verification",
                );
                yield* service.recordCreated(fx.main, fx.child);
                NodeFS.writeFileSync(file, saved);
                assert.deepStrictEqual(yield* service.verify(project, fx.child), child);
              }
              const retire = yield* service.prepareRetirement(fx.main, fx.child);
              yield* retire;
              yield* service.recordCreated(fx.main, fx.child);
              yield* retire;
              assert.strictEqual((yield* service.verify(project, fx.child)).status, "verified");
              yield* service.registerProject(project, [], true, "all");
              assert.strictEqual(
                (yield* service.verify(project, fx.child)).status,
                "needs-verification",
              );
            }),
          );
        }),
    );
    it.effect(
      "adopts only prior project roots with anchored evidence when a workspace writer supplies aliases or a separate admin directory",
      () =>
        Effect.gen(function* () {
          const fx = yield* fixture;
          const separate = NodePath.join(fx.dir, "separate");
          const admin = NodePath.join(fx.dir, "admin");
          fx.git("init", "--template=", "-q", "--separate-git-dir", admin, separate);
          const alias = NodePath.join(fx.dir, "alias");
          NodeFS.symlinkSync(fx.main, alias, "junction");
          const raw = NodeSqliteClient.layer({
            filename: NodePath.join(fx.dir, "bindings.sqlite"),
          });
          yield* Effect.gen(function* () {
            yield* runMigrations({ toMigrationInclusive: 131 });
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO projection_projects(project_id, title, workspace_root, scripts_json, tracked_folders_json, created_at, updated_at)
            VALUES (${project}, 'Fixture', ${fx.main}, '[]', ${JSON.stringify([alias, separate].map((p) => ({ path: p, name: "Tracked" })))}, '2026-01-01', '2026-01-01')`;
          }).pipe(Effect.provide(raw));
          yield* fx.use((service) =>
            Effect.gen(function* () {
              assert.strictEqual((yield* service.verify(project, fx.main)).status, "verified");
              for (const root of [alias, separate, NodePath.join(fx.main, "nested")])
                assert.strictEqual(
                  (yield* service.verify(project, root)).status,
                  "needs-verification",
                );
              const wrong = yield* service.confirm(project, separate, {
                root: separate,
                admin: fx.main,
                common: admin,
              });
              assert.strictEqual(wrong.status, "needs-verification");
              const result = yield* service.confirm(project, separate, {
                root: separate,
                admin,
                common: admin,
              });
              assert.strictEqual(result.status, "verified");
              assert.deepStrictEqual(yield* service.verify(project, separate), result);
            }),
          );
        }),
    );
    it.effect(
      "releases only the generation created by T3 when a workspace writer shares an admitted repository",
      () =>
        Effect.gen(function* () {
          const fx = yield* fixture;
          yield* fx.use((service) =>
            Effect.gen(function* () {
              yield* service.registerProject(project, [fx.main], true);
              const git = yield* makeGitVcsDriverCore().pipe(
                Effect.provideService(GitCheckoutBinding.GitCheckoutBinding, service),
              );
              yield* git.createWorktree({
                cwd: fx.main,
                path: fx.child,
                refName: "main",
                newRefName: "child",
              });
              const child = yield* service.verify(project, fx.child);
              assert.strictEqual(child.status, "verified");
              yield* git.removeWorktree({ cwd: fx.main, path: fx.child });
              const gone = yield* service.verify(project, fx.child);
              assert.strictEqual(gone.status, "needs-verification");
              if (gone.status === "needs-verification") assert.isNull(gone.observed);
            }),
          );
        }),
    );

    it.effect(
      "discards a warm proof retired while the workspace writer's directory entry is being inspected",
      () =>
        Effect.gen(function* () {
          const fx = yield* fixture;
          const fileSystem = yield* FileSystem.FileSystem;
          const opened = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let hold = false;
          yield* fx
            .use((service) =>
              Effect.gen(function* () {
                yield* service.registerProject(project, [fx.main], true);
                hold = true;
                const checking = yield* service.verify(project, fx.main).pipe(Effect.forkChild);
                yield* Deferred.await(opened);
                yield* service.registerProject(project, [], false, "all");
                yield* Deferred.succeed(release, undefined);
                assert.strictEqual((yield* Fiber.join(checking)).status, "needs-verification");
              }),
            )
            .pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fileSystem,
                lstat: (p) =>
                  hold && p === NodePath.join(fx.main, ".git")
                    ? Deferred.succeed(opened, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.andThen(fileSystem.lstat(p)),
                      )
                    : fileSystem.lstat(p),
              }),
            );
        }),
    );
  },
);
