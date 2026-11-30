// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local Git fixture setup.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ServerProvider,
  type ServerProviderSkill,
  type SkillInventoryTarget,
  type TaskFolder,
} from "@t3tools/contracts";
import { SkillOperationRequestId } from "@t3tools/contracts/skillOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ActivePrompts from "../provider/ActivePrompts.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as Inventory from "../provider/SkillInventory.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Target from "./SkillMutationTarget.ts";

const PROJECT = ProjectId.make("project");
const THREAD = ThreadId.make("thread");
const REGISTERED = { kind: "registered", projectId: PROJECT } as const;
const CHECKOUT = { kind: "checkout", projectId: PROJECT, threadId: THREAD } as const;
const ENVIRONMENT = { kind: "environment" } as const;
const SESSION = {
  sessionId: AuthSessionId.make("session-a"),
  scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
  authority: "ordinary",
} as const;
const AT = "2026-11-30T12:00:00.000Z";
const heldProvider = (skills: ReadonlyArray<ServerProviderSkill>): ServerProvider => ({
  installed: true,
  enabled: true,
  status: "ready",
  auth: { status: "authenticated" },
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  checkedAt: AT,
  version: null,
  models: [],
  slashCommands: [],
  skills: [...skills],
});

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.test",
    },
  }).trim();

const fixture = Effect.fn(function* (inspectGit?: (input: VcsProcess.VcsProcessInput) => void) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-b2-" }));
  const home = path.join(root, "home");
  const baseDir = path.join(root, "t3");
  const platform = yield* HostProcess.Platform;
  const repo = path.join(root, "repo");
  const project: ProjectStore.ProjectRow = {
    projectId: PROJECT,
    title: "Project",
    hasCustomTitle: false,
    workspaceRoot: repo,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: AT,
    updatedAt: AT,
    deletedAt: null,
  };
  const rows = {
    project: project as ProjectStore.ProjectRow | null,
    thread: {
      id: THREAD,
      projectId: PROJECT,
      worktreePath: null,
      deletedAt: null,
    } as OrchestrationV2AppThread | null,
    task: null as TaskFolder | null,
    providers: [] as ReadonlyArray<ServerProvider>,
  };
  const storeReads = { project: 0, thread: 0 };
  const deps = Layer.mergeAll(
    ServerConfig.layerTest(root, baseDir),
    Layer.succeed(HostProcess.HomeDirectory, home),
    Layer.succeed(HostProcess.Environment, { HOME: home }),
    Layer.succeed(HostProcess.Platform, platform),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (id) =>
        Effect.sync(() => {
          storeReads.project += 1;
          return id === PROJECT ? Option.fromNullishOr(rows.project) : Option.none();
        }),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findThread: (id) =>
        Effect.sync(() => {
          storeReads.thread += 1;
          return id === THREAD ? rows.thread : null;
        }),
    }),
    Layer.mock(TaskFolderStore)({
      findContaining: (cwd) =>
        Effect.sync(() => (cwd.startsWith(rows.task?.root ?? "\0") ? rows.task : null)),
    }),
    Layer.mock(ProviderRegistry)({
      getProviders: Effect.sync(() => rows.providers),
      workspaceSkillInventory: (input) =>
        Effect.succeed(
          input.cwd === null
            ? { outcome: "unsupported" }
            : { outcome: "current", snapshot: undefined },
        ),
    }),
    ActivePrompts.layerEmpty,
    inspectGit === undefined
      ? VcsProcess.layer
      : Layer.effect(
          VcsProcess.VcsProcess,
          Effect.map(VcsProcess.VcsProcess, (vcs) =>
            VcsProcess.VcsProcess.of({
              run: (input) =>
                Effect.sync(() => inspectGit(input)).pipe(Effect.andThen(vcs.run(input))),
            }),
          ),
        ).pipe(Layer.provide(VcsProcess.layer)),
  );
  const inventory = Inventory.layer.pipe(Layer.provide(deps));
  const snapshot = Effect.fn(function* (
    target: SkillInventoryTarget = { kind: "project", projectId: PROJECT },
  ) {
    const inventory = yield* Inventory.SkillInventory;
    return yield* inventory.listInventory({ target, refresh: true }, SESSION);
  });
  const use = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(Target.layer.pipe(Layer.provideMerge(inventory), Layer.provideMerge(deps))),
    );
  const neutral = (cwd: string) => path.join(cwd, ".agents", "skills");
  const skill = Effect.fn(function* (cwd: string, leaf: string) {
    const dir = path.join(neutral(cwd), leaf);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, "SKILL.md"), "---\nname: example\n---\nSkill");
    return dir;
  });
  const registerThread = (worktreePath: string | null) => {
    rows.thread = { ...rows.thread!, worktreePath };
  };
  const init = Effect.fn(function* (cwd: string) {
    yield* fs.makeDirectory(cwd, { recursive: true });
    git(cwd, "init", "-q");
    git(cwd, "commit", "-q", "--allow-empty", "-m", "root");
  });
  const worktree = Effect.fn(function* (name: string, from = repo) {
    const cwd = path.join(root, name);
    git(from, "worktree", "add", "-q", "--detach", cwd);
    yield* fs.makeDirectory(neutral(cwd), { recursive: true });
    registerThread(cwd);
    return { cwd, gitDir: git(cwd, "rev-parse", "--absolute-git-dir") };
  });
  yield* fs.makeDirectory(neutral(home), { recursive: true });
  yield* fs.makeDirectory(neutral(repo), { recursive: true });
  return {
    fs,
    path,
    root,
    home,
    repo,
    baseDir,
    rows,
    storeReads,
    use,
    neutral,
    snapshot,
    skill,
    init,
    worktree,
  };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("SkillMutationTarget", (it) => {
  it.effect("requires live read scopes and an ordinary destination route for both entries", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          for (const [authority, reason] of [
            ["viewer", "team-host"],
            ["trusted-operator", "team-host"],
            ["peer-link", "route-forbidden"],
          ] as const) {
            assert.strictEqual(
              (yield* Effect.flip(
                proofs.proveDestination({ ...SESSION, authority }, ENVIRONMENT, "a"),
              )).reason,
              reason,
            );
            const ref = {
              snapshotId: "0".repeat(32),
              copyId: "0".repeat(32),
              aliasId: "0".repeat(32),
            };
            assert.strictEqual(
              (yield* Effect.flip(proofs.proveSource({ ...SESSION, authority }, ref, ENVIRONMENT)))
                .reason,
              reason,
            );
          }
          assert.strictEqual(
            (yield* Effect.flip(
              proofs.proveDestination(
                { ...SESSION, scopes: [AuthOrchestrationReadScope] },
                ENVIRONMENT,
                "a",
              ),
            )).reason,
            "scope-required",
          );
        }),
      );
    }),
  );

  it.effect("requires an exact live thread and its active project, and refuses scratch", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const missingThread = { ...CHECKOUT, threadId: ThreadId.make("missing") };
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, missingThread, "a"))).reason,
            "wrong-checkout",
          );
          const original = fx.rows.thread!;
          fx.rows.thread = { ...original, projectId: ProjectId.make("other") };
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, CHECKOUT, "a"))).reason,
            "wrong-checkout",
          );
          fx.rows.thread = { ...original, deletedAt: DateTime.makeUnsafe(AT) };
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, CHECKOUT, "a"))).reason,
            "wrong-checkout",
          );
          fx.rows.thread = original;
          const project = fx.rows.project!;
          fx.rows.project = null;
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, CHECKOUT, "a"))).reason,
            "target-unavailable",
          );
          fx.rows.project = { ...project, deletedAt: AT };
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, REGISTERED, "a"))).reason,
            "target-unavailable",
          );
          const scratch = fx.path.join(fx.baseDir, "scratch");
          yield* fx.fs.makeDirectory(fx.neutral(scratch), { recursive: true });
          fx.rows.project = { ...project, workspaceRoot: scratch };
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, CHECKOUT, "a"))).reason,
            "scratch",
          );
        }),
      );
    }),
  );

  it.effect("reproves recorded root identity and reports deletion between proofs as changed", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.init(fx.repo);
      const { cwd } = yield* fx.worktree("proof");
      yield* fx.skill(cwd, "a");
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const page = yield* fx.snapshot({ kind: "thread", threadId: THREAD });
          const row = page.rows[0]!;
          const ref = {
            snapshotId: page.snapshotId,
            copyId: row.copyId,
            aliasId: row.aliases[0]!.aliasId,
          };
          const before = yield* proofs.proveSource(SESSION, ref, CHECKOUT);
          assert.deepStrictEqual(before.operationClasses, ["filesystem"]);
          const old = fx.path.join(fx.root, "old");
          yield* fx.fs.rename(fx.repo, old);
          yield* fx.fs.makeDirectory(fx.repo);
          yield* fx.fs.rename(fx.path.join(old, ".git"), fx.path.join(fx.repo, ".git"));
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveSource(SESSION, ref, CHECKOUT))).reason,
            "changed",
          );
          fx.rows.project = null;
          const after = yield* Effect.result(proofs.proveSource(SESSION, ref, CHECKOUT));
          const comparison = proofs.sameTarget(before, after);
          assert(comparison._tag === "Failure");
          assert.strictEqual(comparison.failure.reason, "changed");
        }),
      );
    }),
  );

  it.effect("requires the common directory and each direction of Git worktree registration", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.init(fx.repo);
      const real = yield* fx.worktree("work");
      const other = fx.path.join(fx.root, "other");
      yield* fx.init(other);
      const common = fx.path.join(real.gitDir, "commondir");
      const backlink = fx.path.join(real.gitDir, "gitdir");
      const dotGit = fx.path.join(real.cwd, ".git");
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const prove = proofs.proveDestination(SESSION, CHECKOUT, "a");
          const proved = yield* prove;
          assert.strictEqual(proved.parent.path, fx.neutral(real.cwd));
          assert.strictEqual(proved.git.kind, "owned");
          assert.deepStrictEqual(proved.operationClasses, ["filesystem"]);
          assert.strictEqual(proved.projectWideLink, "owned-realization-only");
          assert.deepStrictEqual(fx.storeReads, { project: 1, thread: 1 });
          yield* fx.fs.writeFileString(fx.path.join(real.gitDir, T3_WORKTREE_MARKER), "T3\n");
          assert.strictEqual((yield* prove).projectWideLink, "t3-worktree");

          for (const [file, invalid] of [
            [backlink, fx.path.join(fx.repo, ".git") + "\n"],
            [common, fx.path.join(other, ".git") + "\n"],
            [dotGit, `gitdir: ${fx.path.join(other, ".git")}\n`],
          ] as const) {
            const valid = yield* fx.fs.readFileString(file);
            yield* fx.fs.writeFileString(file, invalid);
            assert.strictEqual((yield* Effect.flip(prove)).reason, "wrong-checkout");
            yield* fx.fs.writeFileString(file, valid);
          }
          const rogue = fx.path.join(fx.root, "unregistered");
          yield* fx.fs.makeDirectory(rogue);
          yield* fx.fs.writeFileString(
            fx.path.join(rogue, "commondir"),
            fx.path.join(fx.repo, ".git") + "\n",
          );
          yield* fx.fs.writeFileString(fx.path.join(rogue, "gitdir"), dotGit + "\n");
          const recordedGitDir = yield* fx.fs.readFileString(dotGit);
          yield* fx.fs.writeFileString(dotGit, `gitdir: ${rogue}\n`);
          assert.strictEqual((yield* Effect.flip(prove)).reason, "wrong-checkout");
          yield* fx.fs.writeFileString(dotGit, recordedGitDir);
          yield* fx.fs.rename(real.cwd, fx.path.join(fx.root, "removed"));
          assert.strictEqual((yield* Effect.flip(prove)).reason, "checkout-fallback");
        }),
      );
    }),
  );

  it.effect("accepts only the exact task association inside the legacy guard", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      const outside = fx.path.join(fx.root, "outside-task");
      const inside = fx.path.join(fx.repo, "inside-task");
      const place = (root: string, projectPath = root) => {
        fx.rows.thread = { ...fx.rows.thread!, worktreePath: projectPath };
        fx.rows.task = {
          root,
          projectId: PROJECT,
          projectRoot: fx.repo,
          anchor: fx.repo,
          projectPath,
          projectIsWorktree: false,
          repositories: [],
        };
      };
      for (const cwd of [outside, inside])
        yield* fx.fs.makeDirectory(fx.neutral(cwd), { recursive: true });
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const prove = proofs.proveDestination(SESSION, CHECKOUT, "a");
          place(outside);
          assert.strictEqual((yield* Effect.flip(prove)).reason, "read-only-task");
          place(inside);
          assert.deepStrictEqual((yield* prove).git, { kind: "none", reason: "task-folder" });
          const nested = fx.path.join(inside, "project");
          yield* fx.fs.makeDirectory(fx.neutral(nested), { recursive: true });
          place(inside, nested);
          fx.rows.thread = { ...fx.rows.thread!, worktreePath: inside };
          assert.strictEqual((yield* Effect.flip(prove)).reason, "wrong-checkout");
          place(inside);
          yield* fx.init(inside);
          assert.strictEqual((yield* Effect.flip(prove)).reason, "unowned-repository");
        }),
      );
    }),
  );

  it.effect("refuses a registered submodule and an unrelated alternate checkout", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.init(fx.repo);
      const source = fx.path.join(fx.root, "submodule-source");
      yield* fx.init(source);
      git(fx.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
      const sub = fx.path.join(fx.repo, "sub");
      yield* fx.fs.makeDirectory(fx.neutral(sub), { recursive: true });
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          fx.rows.thread = { ...fx.rows.thread!, worktreePath: source };
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, CHECKOUT, "a"))).reason,
            "wrong-checkout",
          );
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: sub };
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, REGISTERED, "a"))).reason,
            "unowned-repository",
          );
          const embeddedGitDir = git(
            fx.repo,
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "modules/sub",
          );
          const dotGit = fx.path.join(sub, ".git");
          yield* fx.fs.rename(dotGit, fx.path.join(fx.root, "submodule-gitfile"));
          yield* fx.fs.rename(embeddedGitDir, dotGit);
          git(
            fx.root,
            "config",
            "--file",
            fx.path.join(dotGit, "config"),
            "--unset",
            "core.worktree",
          );
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, REGISTERED, "a"))).reason,
            "unowned-repository",
          );
        }),
      );
    }),
  );

  it.effect(
    "canonicalizes above the root and refuses aliases below it, including a replaced parent",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        const physical = fx.path.join(fx.root, "physical");
        yield* fx.fs.makeDirectory(physical);
        yield* fx.fs.rename(fx.repo, fx.path.join(physical, "repo"));
        const alias = fx.path.join(fx.root, "above");
        yield* fx.fs.symlink(physical, alias);
        fx.rows.project = { ...fx.rows.project!, workspaceRoot: fx.path.join(alias, "repo") };
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const prove = proofs.proveDestination(SESSION, REGISTERED, "a");
            const before = yield* prove;
            assert.strictEqual(before.parent.path, fx.neutral(fx.path.join(physical, "repo")));
            const moved = fx.path.join(fx.path.dirname(before.parent.path), "moved");
            yield* fx.fs.rename(before.parent.path, moved);
            yield* fx.fs.symlink(moved, before.parent.path);
            const after = yield* Effect.result(prove);
            assert(after._tag === "Failure");
            assert.strictEqual(after.failure.reason, "symlink");
            const comparison = proofs.sameTarget(before, after);
            assert(comparison._tag === "Failure");
            assert.strictEqual(comparison.failure.reason, "changed");
          }),
        );
      }),
  );

  it.effect("uses the same physical key through the tracked Claude root and the neutral root", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.init(fx.repo);
      const direct = yield* fx.skill(fx.repo, "alias");
      const claude = fx.path.join(fx.repo, ".claude");
      yield* fx.fs.makeDirectory(claude);
      const link = fx.path.join(claude, "skills");
      yield* fx.fs.symlink("../.agents/skills", link);
      const providerPath = fx.path.join(link, "alias", "SKILL.md");
      fx.rows.providers = [
        heldProvider([{ name: "alias", path: providerPath, enabled: true, scope: "user" }]),
      ];

      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const page = yield* fx.snapshot();
          const row = page.rows[0]!;
          assert.lengthOf(row.aliases, 2);
          const refs = row.aliases.map(({ aliasId }) => ({
            snapshotId: page.snapshotId,
            copyId: row.copyId,
            aliasId,
          }));
          const alternate = [];
          for (const ref of refs) {
            const bound = yield* Inventory.readSkillMutationBinding(SESSION, ref);
            if (bound.lexicalPath === providerPath) alternate.push(ref);
          }
          assert.lengthOf(alternate, 1);
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveSource(SESSION, alternate[0]!, REGISTERED))).reason,
            "symlink",
          );
          git(fx.repo, "add", "--", ".claude/skills");
          git(fx.repo, "commit", "-qm", "Track Claude alias");
          const targets = yield* Effect.forEach(refs, (ref) =>
            proofs.proveSource(SESSION, ref, REGISTERED),
          );
          const first = targets[0]!;
          assert.strictEqual(first.parent.path, fx.path.dirname(direct));
          assert.strictEqual(targets[1]!.targetIdentity, first.targetIdentity);
          assert.strictEqual(proofs.sameTarget(first, targets[1]!)._tag, "Success");

          yield* fx.fs.writeFileString(fx.path.join(direct, "SKILL.md"), "edited in place");
          const reproof = yield* proofs.proveSource(SESSION, refs[0]!, REGISTERED);
          assert.strictEqual(reproof.targetIdentity, first.targetIdentity);
          assert.strictEqual(proofs.sameTarget(first, reproof)._tag, "Success");
          const wrong = yield* Effect.flip(proofs.proveSource(SESSION, refs[0]!, CHECKOUT));
          assert.strictEqual(wrong.reason, "wrong-checkout");
          yield* fx.fs.writeFileString(fx.path.join(claude, ".git"), "gitdir: outside");
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveSource(SESSION, alternate[0]!, REGISTERED))).reason,
            "unowned-repository",
          );
        }),
      );
    }),
  );

  it.effect("refuses all protected classifications even from a neutral alias", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      const protectedSkills: ServerProviderSkill[] = [];
      const scopes = ["system", "admin", "managed", "plugin", "account-synced", "trash"];
      for (const scope of scopes) {
        const dir = yield* fx.skill(fx.repo, scope);
        const alias = fx.path.join(fx.root, scope);
        yield* fx.fs.symlink(dir, alias);
        protectedSkills.push({
          name: scope,
          path: fx.path.join(alias, "SKILL.md"),
          enabled: true,
          scope,
        });
      }
      fx.rows.providers = [heldProvider(protectedSkills)];
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const page = yield* fx.snapshot();
          assert.lengthOf(page.rows, scopes.length);
          for (const row of page.rows) {
            assert.lengthOf(row.aliases, 2);
            for (const { aliasId } of row.aliases) {
              const error = yield* Effect.flip(
                proofs.proveSource(
                  SESSION,
                  { snapshotId: page.snapshotId, copyId: row.copyId, aliasId },
                  REGISTERED,
                ),
              );
              assert.strictEqual(error.reason, "protected");
            }
          }
        }),
      );
    }),
  );

  it.effect("refuses alternate parents and unauthorized links into materialized state", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      const foreign = fx.path.join(fx.repo, ".custom", "skills", "alternate");
      yield* fx.fs.makeDirectory(foreign, { recursive: true });
      yield* fx.fs.writeFileString(fx.path.join(foreign, "SKILL.md"), "foreign");
      yield* fx.use(
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const library = fx.path.join(
            config.stateDir,
            "library",
            "materialized",
            "v1",
            "pkg",
            "revision",
            "component",
          );
          yield* fx.fs.makeDirectory(library, { recursive: true });
          yield* fx.fs.writeFileString(fx.path.join(library, "SKILL.md"), "managed");
          const arbitrary = fx.path.join(fx.neutral(fx.repo), "arbitrary");
          yield* fx.fs.symlink(library, arbitrary);
          fx.rows.providers = [
            heldProvider([
              {
                name: "alternate",
                path: fx.path.join(foreign, "SKILL.md"),
                enabled: true,
                scope: "user",
              },
              {
                name: "arbitrary",
                path: fx.path.join(arbitrary, "SKILL.md"),
                enabled: true,
                scope: "user",
              },
            ]),
          ];
          const page = yield* fx.snapshot();
          const proofs = yield* Target.SkillMutationTarget;
          for (const [name, reason] of [
            ["alternate", "alternate-parent"],
            ["arbitrary", "protected"],
          ] as const) {
            const row = page.rows.find((row) => row.name === name)!;
            const ref = {
              snapshotId: page.snapshotId,
              copyId: row.copyId,
              aliasId: row.aliases[0]!.aliasId,
            };
            assert.strictEqual(
              (yield* Effect.flip(proofs.proveSource(SESSION, ref, REGISTERED))).reason,
              reason,
            );
          }
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, REGISTERED, "arbitrary"))).reason,
            "symlink",
          );

          const aboveState = fx.path.join(fx.root, "above-state");
          yield* fx.fs.symlink(config.baseDir, aboveState);
          const target = fx.path.join(aboveState, fx.path.relative(config.baseDir, library));
          yield* fx.fs.makeDirectory(fx.neutral(library), { recursive: true });
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: target };
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, REGISTERED, "new"))).reason,
            "protected",
          );
        }),
      );
    }),
  );

  it.effect(
    "observes absent and occupied entries and invalidates a preview after authority changes",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const first = yield* proofs.proveDestination(SESSION, ENVIRONMENT, "a");
            assert.deepStrictEqual(first.entry, { kind: "absent" });
            assert.deepStrictEqual(first.operationClasses, ["filesystem"]);
            assert.strictEqual(first.parent.path, fx.neutral(fx.home));
            const differentGrant = yield* proofs.proveDestination(
              {
                ...SESSION,
                scopes: [...SESSION.scopes, "filesystem:write"],
              },
              ENVIRONMENT,
              "a",
            );
            assert.strictEqual(proofs.sameTarget(first, differentGrant)._tag, "Failure");
            yield* fx.skill(fx.home, "a");
            const occupied = yield* proofs.proveDestination(SESSION, ENVIRONMENT, "a");
            assert.strictEqual(first.targetIdentity, occupied.targetIdentity);
            assert.strictEqual(occupied.entry.kind, "present");
            assert.deepStrictEqual(occupied.operationClasses, []);
            assert.strictEqual(proofs.sameTarget(first, occupied)._tag, "Failure");
          }),
        );
      }),
  );

  it.effect("folds reservation keys while retaining the native spelling", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.skill(fx.repo, "Alpha");
      yield* fx.skill(fx.repo, "Éclair");
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const prove = (leaf: string) => proofs.proveDestination(SESSION, REGISTERED, leaf);
          const alpha = yield* prove("Alpha");
          const reordered = yield* proofs.proveDestination(
            SESSION,
            { projectId: PROJECT, kind: "registered" },
            "Alpha",
          );
          assert.strictEqual(proofs.sameTarget(alpha, reordered)._tag, "Success");
          if (yield* fx.fs.exists(fx.path.join(fx.neutral(fx.repo), "alpha"))) {
            assert.strictEqual((yield* prove("alpha")).targetIdentity, alpha.targetIdentity);
          } else {
            yield* fx.skill(fx.repo, "alpha");
            assert.strictEqual((yield* prove("alpha")).targetIdentity, alpha.targetIdentity);
          }
          const accent = yield* prove("Éclair");
          assert.notStrictEqual(accent.targetIdentity, alpha.targetIdentity);
          const decomposed = "Éclair".normalize("NFD");
          if (yield* fx.fs.exists(fx.path.join(fx.neutral(fx.repo), decomposed))) {
            assert.strictEqual((yield* prove(decomposed)).targetIdentity, accent.targetIdentity);
          } else {
            yield* fx.skill(fx.repo, decomposed);
            assert.strictEqual((yield* Effect.flip(prove(decomposed))).reason, "invalid-leaf");
          }
          assert.strictEqual((yield* Effect.flip(prove("../Alpha"))).reason, "invalid-leaf");
          assert.strictEqual(
            (yield* proofs.proveDestination(SESSION, CHECKOUT, "Alpha")).targetIdentity,
            alpha.targetIdentity,
          );
          assert.deepStrictEqual(alpha.operationClasses, []);
        }),
      );
    }),
  );

  it.effect("proves the exact existing prefix of the neutral Setup parents", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      const agents = fx.path.join(fx.repo, ".agents");
      yield* fx.fs.remove(agents, { recursive: true });
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const prove = proofs.proveSetupParents(SESSION, REGISTERED);
          const missing = yield* prove;
          assert.deepStrictEqual(missing.parents, [null, null]);
          assert.strictEqual(missing.boundary.path, fx.repo);
          yield* fx.fs.makeDirectory(agents);
          const partial = yield* prove;
          assert.strictEqual(partial.parents[0]?.path, agents);
          assert.strictEqual(partial.parents[1], null);
          assert.strictEqual(partial.targetIdentity, missing.targetIdentity);
          yield* fx.fs.symlink("missing", fx.path.join(agents, ".git"));
          assert.strictEqual((yield* Effect.flip(prove)).reason, "unowned-repository");
        }),
      );
    }),
  );

  it.effect("can observe the literal link without granting rights over it", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      const parent = fx.neutral(fx.repo);
      yield* fx.fs.makeDirectory(parent, { recursive: true });
      yield* fx.fs.symlink("missing", fx.path.join(parent, "owned-link"));
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const proof = yield* proofs.proveDestination(SESSION, REGISTERED, "owned-link", {
            observeLink: true,
          });
          if (proof.entry.kind !== "present") assert.fail("Expected the link entry");
          assert.strictEqual(proof.entry.type, "SymbolicLink");
          assert.strictEqual(proof.entry.linkTarget, "missing");
          assert.deepStrictEqual(proof.operationClasses, []);
          assert.strictEqual(proof.parents.length, 2);
        }),
      );
    }),
  );

  it.effect.each([".agents", ".agents/skills", ".agents/skills/example"] as const)(
    "refuses a repository boundary at %s",
    (component) =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.init(fx.repo);
        yield* fx.skill(fx.repo, "example");
        const nested = fx.path.join(fx.repo, component);
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const { snapshotId, rows } = yield* fx.snapshot();
            if (component === ".agents")
              yield* fx.fs.symlink("missing", fx.path.join(nested, ".git"));
            else yield* fx.init(nested);
            const dest = proofs.proveDestination(
              SESSION,
              REGISTERED,
              component.endsWith("example") ? "example" : "new",
            );
            const error = yield* Effect.result(dest);
            assert.strictEqual(
              error._tag === "Failure" ? error.failure.reason : "accepted",
              "unowned-repository",
            );
            const row = rows[0]!;
            const source = yield* Effect.result(
              proofs.proveSource(
                SESSION,
                { snapshotId, copyId: row.copyId, aliasId: row.aliases[0]!.aliasId },
                REGISTERED,
              ),
            );
            assert.strictEqual(
              source._tag === "Failure" ? source.failure.reason : "accepted",
              "unowned-repository",
            );
          }),
        );
      }),
  );

  it.effect("refuses a task inside an intermediate repository", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      const nested = fx.path.join(fx.repo, "nested");
      const task = fx.path.join(nested, "task");
      yield* fx.init(nested);
      yield* fx.fs.makeDirectory(fx.neutral(task), { recursive: true });
      fx.rows.thread = { ...fx.rows.thread!, worktreePath: task };
      fx.rows.task = {
        root: task,
        projectPath: task,
        projectId: PROJECT,
        projectRoot: fx.repo,
        anchor: fx.repo,
        projectIsWorktree: false,
        repositories: [],
      };
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const result = yield* Effect.result(proofs.proveDestination(SESSION, CHECKOUT, "a"));
          assert.strictEqual(
            result._tag === "Failure" ? result.failure.reason : "accepted",
            "unowned-repository",
          );
        }),
      );
    }),
  );

  it.effect(
    "one reservation covers absent case variants, including pending and repair-required",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const first = yield* proofs.proveDestination(SESSION, REGISTERED, "AbsentSkill");
            const lower = yield* proofs.proveDestination(SESSION, REGISTERED, "absentskill");
            assert.deepStrictEqual([first.leaf, lower.leaf], ["AbsentSkill", "absentskill"]);
            const sql = NodeSqliteClient.layer({ filename: ":memory:" });
            const migrated = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sql));
            yield* Effect.gen(function* () {
              const journal = yield* Journal.SkillOperationJournal;
              const reserve = (request: string, proof: typeof first) =>
                journal.reserve({
                  issuerSessionId: SESSION.sessionId,
                  requestId: SkillOperationRequestId.make(request),
                  targetIdentity: proof.targetIdentity,
                  kind: "install-link",
                  preconditionDigest: "a".repeat(64),
                  plan: { leaf: proof.leaf },
                  steps: [{ preimage: "absent", postimage: "linked", undo: null }],
                });
              const pending = yield* reserve("first", first);
              const parallel = yield* Effect.result(reserve("parallel", lower));
              if (parallel._tag === "Success")
                yield* journal.finish(parallel.success.operation.opId, "conflict");
              yield* journal.finish(pending.operation.opId, "repair-required");
              const duringRepair = yield* Effect.result(reserve("repair", lower));
              assert.deepStrictEqual(
                [parallel, duringRepair].map((r) =>
                  r._tag === "Failure" && r.failure._tag === "SkillOperationJournalRefused"
                    ? r.failure.reason
                    : "accepted",
                ),
                ["target-conflict", "target-conflict"],
              );
              assert.strictEqual(first.targetIdentity, lower.targetIdentity);
            }).pipe(Effect.provide(Journal.layer.pipe(Layer.provide(migrated))));
          }),
        );
      }),
  );

  it.effect("accepts above-root Git aliases and refuses metadata symlinks", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.init(fx.repo);
      const wt = yield* fx.worktree("above-git");
      const above = fx.path.join(fx.root, "above");
      yield* fx.fs.symlink(fx.root, above);
      const dotGit = fx.path.join(wt.cwd, ".git");
      const pointer = `gitdir: ${fx.path.join(above, fx.path.relative(fx.root, wt.gitDir))}
`;
      const common = fx.path.join(wt.gitDir, "commondir");
      yield* fx.fs.writeFileString(dotGit, pointer);
      yield* fx.fs.writeFileString(common, fx.path.join(above, "repo", ".git") + "\n");
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const prove = proofs.proveDestination(SESSION, CHECKOUT, "a");
          const good = yield* Effect.result(prove);
          assert.strictEqual(
            good._tag === "Success" ? good.success.git.kind : good.failure.reason,
            "owned",
          );
          for (const locator of [wt.gitDir, fx.path.dirname(wt.gitDir), dotGit]) {
            const renamed = locator + "-saved";
            yield* fx.fs.rename(locator, renamed);
            yield* fx.fs.symlink(renamed, locator);
            assert.strictEqual((yield* Effect.flip(prove)).reason, "unreadable");
            yield* fx.fs.remove(locator);
            yield* fx.fs.rename(renamed, locator);
          }
          const sideways = fx.path.join(fx.root, "registration-alias");
          yield* fx.fs.symlink(fx.path.dirname(wt.gitDir), sideways);
          yield* fx.fs.writeFileString(
            dotGit,
            `gitdir: ${fx.path.join(sideways, fx.path.basename(wt.gitDir))}
`,
          );
          const hidden = yield* Effect.result(prove);
          assert.strictEqual(
            hidden._tag === "Failure" ? hidden.failure.reason : "accepted",
            "unreadable",
          );
          yield* fx.fs.writeFileString(dotGit, pointer);
          const nested = fx.path.join(wt.cwd, "nested");
          yield* fx.init(nested);
          yield* fx.fs.makeDirectory(fx.neutral(nested), { recursive: true });
          git(
            wt.cwd,
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${git(nested, "rev-parse", "HEAD")},nested`,
          );
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: nested };
          const outer = proofs.proveDestination(SESSION, REGISTERED, "a");
          assert.strictEqual((yield* Effect.flip(outer)).reason, "unowned-repository");
          yield* fx.fs.writeFileString(
            dotGit,
            `gitdir: ${sideways}
`,
          );
          assert.strictEqual((yield* Effect.flip(outer)).reason, "unreadable");
        }),
      );
    }),
  );

  it.effect("a bare registration admits its worktree but refuses direct files", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.init(fx.repo);
      const bare = fx.path.join(fx.root, "bare.git");
      git(fx.root, "clone", "-q", "--bare", "--no-hardlinks", fx.repo, bare);
      const wt = yield* fx.worktree("bare-worktree", bare);
      yield* fx.fs.makeDirectory(fx.neutral(bare), { recursive: true });
      fx.rows.project = { ...fx.rows.project!, workspaceRoot: bare };
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const direct = yield* Effect.result(proofs.proveDestination(SESSION, REGISTERED, "a"));
          const linked = yield* Effect.result(proofs.proveDestination(SESSION, CHECKOUT, "a"));
          assert.deepStrictEqual(
            [
              direct._tag === "Failure" ? direct.failure.reason : "accepted",
              linked._tag === "Success" && linked.success.git.kind === "owned"
                ? linked.success.git.commonDir.path
                : "refused",
            ],
            ["unowned-repository", bare],
          );
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: wt.cwd };
          assert.strictEqual(
            (yield* Effect.flip(proofs.proveDestination(SESSION, REGISTERED, "a"))).reason,
            "unowned-repository",
          );
        }),
      );
    }),
  );

  it.effect("owns an embedded repository until the outer index marks it as a gitlink", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.init(fx.home);
      const nested = fx.path.join(fx.home, "project");
      yield* fx.init(nested);
      yield* fx.fs.makeDirectory(fx.neutral(nested), { recursive: true });
      fx.rows.project = { ...fx.rows.project!, workspaceRoot: nested };
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const prove = proofs.proveDestination(SESSION, REGISTERED, "a");
          const first = yield* Effect.result(prove);
          assert.strictEqual(
            first._tag === "Success" && first.success.git.kind === "owned"
              ? first.success.git.commonDir.path
              : "refused",
            fx.path.join(nested, ".git"),
          );
          const oid = git(nested, "rev-parse", "HEAD");
          git(fx.home, "update-index", "--add", "--cacheinfo", `160000,${oid},project`);
          assert.strictEqual((yield* Effect.flip(prove)).reason, "unowned-repository");
        }),
      );
    }),
  );

  it.effect.each([
    "registered linked worktree",
    "linked worktree of a registered repository subdirectory",
  ] as const)("keeps %s refused", (shape) =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.init(fx.repo);
      const wt = yield* fx.worktree("linked");
      const sub = fx.path.join(fx.repo, "packages", "sub");
      yield* fx.fs.makeDirectory(fx.neutral(sub), { recursive: true });
      yield* fx.fs.makeDirectory(fx.neutral(fx.path.join(wt.cwd, "packages", "sub")), {
        recursive: true,
      });
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          if (shape === "registered linked worktree") {
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: wt.cwd };
            assert.strictEqual(
              (yield* Effect.flip(proofs.proveDestination(SESSION, REGISTERED, "a"))).reason,
              "unowned-repository",
            );
          } else {
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: sub };
            fx.rows.thread = {
              ...fx.rows.thread!,
              worktreePath: fx.path.join(wt.cwd, "packages", "sub"),
            };
            assert.deepStrictEqual((yield* proofs.proveDestination(SESSION, REGISTERED, "a")).git, {
              kind: "none",
              reason: "no-repository",
            });
            assert.strictEqual(
              (yield* Effect.flip(proofs.proveDestination(SESSION, CHECKOUT, "a"))).reason,
              "wrong-checkout",
            );
          }
        }),
      );
    }),
  );

  it.effect("isolates and bounds the Git index process", () =>
    Effect.gen(function* () {
      const reads: VcsProcess.VcsProcessInput[] = [];
      const fx = yield* fixture((input) => reads.push(input));
      yield* fx.init(fx.repo);
      yield* fx.skill(fx.repo, "alias");
      const claude = fx.path.join(fx.repo, ".claude");
      yield* fx.fs.makeDirectory(claude);
      yield* fx.fs.symlink("../.agents/skills", fx.path.join(claude, "skills"));
      git(fx.repo, "add", "--", ".claude/skills");
      const file = fx.path.join(claude, "skills", "alias", "SKILL.md");
      fx.rows.providers = [
        heldProvider([{ name: "alias", path: file, enabled: true, scope: "user" }]),
      ];
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const { snapshotId, rows } = yield* fx.snapshot();
          const row = rows[0]!;
          for (const { aliasId } of row.aliases) {
            const ref = { snapshotId, copyId: row.copyId, aliasId };
            if ((yield* Inventory.readSkillMutationBinding(SESSION, ref)).lexicalPath === file) {
              yield* proofs.proveSource(SESSION, ref, REGISTERED);
            }
          }
          assert.lengthOf(reads, 1);
          const request = reads[0]!;
          const nullDevice = (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null";
          assert.deepStrictEqual(
            [
              request.env?.GIT_CONFIG_GLOBAL,
              request.env?.GIT_CONFIG_NOSYSTEM,
              request.args.includes(`core.hooksPath=${nullDevice}`),
              request.timeoutMs,
              request.outputMode,
            ],
            [nullDevice, "1", true, 5_000, "error"],
          );
        }),
      );
    }),
  );

  it.effect(
    "proves personal rows from environment, project and thread snapshots only with environment intent",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.skill(fx.home, "personal");
        yield* fx.skill(fx.repo, "workspace");
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const keys = [];
            for (const [target, intent] of [
              [ENVIRONMENT, ENVIRONMENT],
              [{ kind: "project", projectId: PROJECT }, REGISTERED],
              [{ kind: "thread", threadId: THREAD }, CHECKOUT],
            ] as const) {
              const { snapshotId, rows } = yield* fx.snapshot(target);
              const row = rows.find((row) => row.provenance === "neutral")!;
              const ref = { snapshotId, copyId: row.copyId, aliasId: row.aliases[0]!.aliasId };
              const proved = yield* proofs.proveSource(SESSION, ref, ENVIRONMENT);
              keys.push(proved.targetIdentity);
              if (intent.kind !== "environment") {
                assert.strictEqual(
                  (yield* Effect.flip(proofs.proveSource(SESSION, ref, intent))).reason,
                  "alternate-parent",
                );
                const workspace = rows.find((row) => row.provenance === "workspace")!;
                assert.strictEqual(
                  (yield* Effect.flip(
                    proofs.proveSource(
                      SESSION,
                      {
                        snapshotId,
                        copyId: workspace.copyId,
                        aliasId: workspace.aliases[0]!.aliasId,
                      },
                      ENVIRONMENT,
                    ),
                  )).reason,
                  "wrong-checkout",
                );
              }
              const other = { ...SESSION, sessionId: AuthSessionId.make("session-b") };
              assert.strictEqual(
                (yield* Effect.flip(proofs.proveSource(other, ref, ENVIRONMENT))).reason,
                "snapshot-mismatch",
              );
            }
            assert.strictEqual(new Set(keys).size, 1);
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: fx.home };
            const { snapshotId, rows } = yield* fx.snapshot();
            const row = rows[0]!;
            const overlapping = {
              snapshotId,
              copyId: row.copyId,
              aliasId: row.aliases[0]!.aliasId,
            };
            assert.strictEqual(
              (yield* Effect.flip(proofs.proveSource(SESSION, overlapping, REGISTERED))).reason,
              "alternate-parent",
            );
            assert.strictEqual(
              (yield* proofs.proveSource(SESSION, overlapping, ENVIRONMENT)).targetIdentity,
              keys[0],
            );
          }),
        );
      }),
  );

  it.effect.each([
    "definition inode replaced",
    "ancestor swapped with definition inode preserved",
  ] as const)("rejects a stale source when its %s", (change) =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      const skill = yield* fx.skill(fx.repo, "a");
      const file = fx.path.join(skill, "SKILL.md");
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const { snapshotId, rows } = yield* fx.snapshot();
          const row = rows[0]!;
          const ref = { snapshotId, copyId: row.copyId, aliasId: row.aliases[0]!.aliasId };
          yield* proofs.proveSource(SESSION, ref, REGISTERED);
          if (change === "definition inode replaced") {
            yield* fx.fs.rename(file, fx.path.join(fx.root, "old-file"));
            yield* fx.fs.writeFileString(file, "replacement");
          } else {
            const old = fx.path.join(fx.root, "old-parent");
            yield* fx.fs.rename(fx.neutral(fx.repo), old);
            yield* fx.fs.makeDirectory(skill, { recursive: true });
            yield* fx.fs.link(fx.path.join(old, "a", "SKILL.md"), file);
          }
          const result = yield* Effect.result(proofs.proveSource(SESSION, ref, REGISTERED));
          assert.strictEqual(
            result._tag === "Failure" ? result.failure.reason : "accepted",
            "changed",
          );
        }),
      );
    }),
  );
});
