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
  type SkillInventoryPage,
  type SkillInventoryTarget,
  type TaskFolder,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ActivePrompts from "../provider/ActivePrompts.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as Inventory from "../provider/SkillInventory.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import * as Source from "./SkillMutationSource.ts";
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

const sourceRef = (page: SkillInventoryPage, row = page.rows[0]!) => ({
  snapshotId: page.snapshotId,
  copyId: row.copyId,
  aliasId: row.aliases[0]!.aliasId,
});

const expectRefusal = Effect.fn(function* (
  proof: Effect.Effect<unknown, { readonly reason: string }>,
  reason: string,
) {
  const result = yield* Effect.result(proof);
  assert.strictEqual(result._tag === "Failure" ? result.failure.reason : "accepted", reason);
});

const fixture = Effect.fn(function* (inspectGit?: (input: VcsProcess.VcsProcessInput) => void) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-c2b1-src-" }));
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
    snoozedUntil: null,
    snoozedAt: null,
    lastSnoozeWakeAt: null,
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
  const lowerDeps = Layer.mergeAll(
    ServerConfig.layerTest(root, baseDir),
    Layer.succeed(HostProcess.HomeDirectory, home),
    Layer.succeed(HostProcess.Environment, { HOME: home }),
    Layer.succeed(HostProcess.Platform, platform),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (id) =>
        Effect.sync(() => (id === PROJECT ? Option.fromNullishOr(rows.project) : Option.none())),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findThread: (id) => Effect.sync(() => (id === THREAD ? rows.thread : null)),
    }),
    Layer.mock(TaskFolderStore)({
      findContaining: (cwd) =>
        Effect.sync(() => (cwd.startsWith(rows.task?.root ?? "\0") ? rows.task : null)),
    }),
    inspectGit === undefined
      ? VcsProcess.layer
      : Layer.effect(
          VcsProcess.VcsProcess,
          Effect.map(VcsProcess.VcsProcess, (vcs) =>
            VcsProcess.VcsProcess.of({
              run: (input) =>
                Effect.sync(() => inspectGit(input)).pipe(Effect.andThen(vcs.run(input))),
              runGit: (input) =>
                Effect.sync(() => inspectGit({ ...input, command: "git" })).pipe(
                  Effect.andThen(vcs.runGit(input)),
                ),
            }),
          ),
        ).pipe(Layer.provide(VcsProcess.layer)),
  );
  const upperDeps = Layer.mergeAll(
    lowerDeps,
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
  );
  const target = Target.layer.pipe(Layer.provide(lowerDeps));
  const inventory = Inventory.layer.pipe(Layer.provide(upperDeps));
  const snapshot = Effect.fn(function* (
    target: SkillInventoryTarget = { kind: "project", projectId: PROJECT },
  ) {
    const inventory = yield* Inventory.SkillInventory;
    return yield* inventory.listInventory({ target, refresh: true }, SESSION);
  });
  const use = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(
        Source.layer.pipe(
          Layer.provideMerge(target),
          Layer.provideMerge(inventory),
          Layer.provideMerge(upperDeps),
        ),
      ),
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
    use,
    neutral,
    snapshot,
    skill,
    init,
    worktree,
  };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("SkillMutationSource", (it) => {
  it.effect("requires live read scopes and an ordinary destination route", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      yield* fx.use(
        Effect.gen(function* () {
          const source = yield* Source.SkillMutationSource;
          const ref = {
            snapshotId: "0".repeat(32),
            copyId: "0".repeat(32),
            aliasId: "0".repeat(32),
          };
          for (const [authority, reason] of [
            ["viewer", "team-host"],
            ["trusted-operator", "team-host"],
            ["peer-link", "route-forbidden"],
          ] as const) {
            assert.strictEqual(
              (yield* Effect.flip(source.proveSource({ ...SESSION, authority }, ref, ENVIRONMENT)))
                .reason,
              reason,
            );
          }
          assert.strictEqual(
            (yield* Effect.flip(
              source.proveSource(
                { ...SESSION, scopes: [AuthOrchestrationReadScope] },
                ref,
                ENVIRONMENT,
              ),
            )).reason,
            "scope-required",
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
          const source = yield* Source.SkillMutationSource;
          const proofs = yield* Target.SkillMutationTarget;
          const page = yield* fx.snapshot({ kind: "thread", threadId: THREAD });
          const ref = sourceRef(page);
          const { proved: before, generation } = yield* source.proveSourceWithGeneration(
            SESSION,
            ref,
            CHECKOUT,
          );
          assert.strictEqual(generation.privateBinding?.isCurrent, generation.isCurrent);
          assert.deepStrictEqual(before.operationClasses, ["filesystem"]);
          const old = fx.path.join(fx.root, "old");
          yield* fx.fs.rename(fx.repo, old);
          yield* fx.fs.makeDirectory(fx.repo);
          yield* fx.fs.rename(fx.path.join(old, ".git"), fx.path.join(fx.repo, ".git"));
          yield* expectRefusal(source.proveSource(SESSION, ref, CHECKOUT), "changed");
          fx.rows.project = null;
          const after = yield* Effect.result(source.proveSource(SESSION, ref, CHECKOUT));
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
          const source = yield* Source.SkillMutationSource;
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
          yield* expectRefusal(source.proveSource(SESSION, alternate[0]!, REGISTERED), "symlink");
          git(fx.repo, "add", "--", ".claude/skills");
          git(fx.repo, "commit", "-qm", "Track Claude alias");
          const targets = yield* Effect.forEach(refs, (ref) =>
            source.proveSource(SESSION, ref, REGISTERED),
          );
          const first = targets[0]!;
          assert.strictEqual(first.parent.path, fx.path.dirname(direct));
          assert.strictEqual(targets[1]!.targetIdentity, first.targetIdentity);
          assert.strictEqual(proofs.sameTarget(first, targets[1]!)._tag, "Success");

          yield* fx.fs.writeFileString(fx.path.join(direct, "SKILL.md"), "edited in place");
          const reproof = yield* source.proveSource(SESSION, refs[0]!, REGISTERED);
          assert.strictEqual(reproof.targetIdentity, first.targetIdentity);
          assert.strictEqual(proofs.sameTarget(first, reproof)._tag, "Success");
          const wrong = yield* Effect.flip(source.proveSource(SESSION, refs[0]!, CHECKOUT));
          assert.strictEqual(wrong.reason, "wrong-checkout");
          yield* fx.fs.writeFileString(fx.path.join(claude, ".git"), "gitdir: outside");
          yield* expectRefusal(
            source.proveSource(SESSION, alternate[0]!, REGISTERED),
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
          const source = yield* Source.SkillMutationSource;
          const page = yield* fx.snapshot();
          assert.lengthOf(page.rows, scopes.length);
          for (const row of page.rows) {
            assert.lengthOf(row.aliases, 2);
            for (const { aliasId } of row.aliases) {
              const error = yield* Effect.flip(
                source.proveSource(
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
          const source = yield* Source.SkillMutationSource;
          for (const [name, reason] of [
            ["alternate", "alternate-parent"],
            ["arbitrary", "protected"],
          ] as const) {
            const row = page.rows.find((row) => row.name === name)!;
            const ref = sourceRef(page, row);
            assert.strictEqual(
              (yield* Effect.flip(source.proveSource(SESSION, ref, REGISTERED))).reason,
              reason,
            );
          }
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
            const source = yield* Source.SkillMutationSource;
            const page = yield* fx.snapshot();
            if (component === ".agents")
              yield* fx.fs.symlink("missing", fx.path.join(nested, ".git"));
            else yield* fx.init(nested);
            yield* expectRefusal(
              source.proveSource(SESSION, sourceRef(page), REGISTERED),
              "unowned-repository",
            );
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
          const source = yield* Source.SkillMutationSource;
          const { snapshotId, rows } = yield* fx.snapshot();
          const row = rows[0]!;
          for (const { aliasId } of row.aliases) {
            const ref = { snapshotId, copyId: row.copyId, aliasId };
            if ((yield* Inventory.readSkillMutationBinding(SESSION, ref)).lexicalPath === file) {
              yield* source.proveSource(SESSION, ref, REGISTERED);
            }
          }
          assert.lengthOf(reads, 2);
          const nullDevice = (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null";
          for (const request of reads) {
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
          }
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
            const source = yield* Source.SkillMutationSource;
            const keys = [];
            for (const [target, intent] of [
              [ENVIRONMENT, ENVIRONMENT],
              [{ kind: "project", projectId: PROJECT }, REGISTERED],
              [{ kind: "thread", threadId: THREAD }, CHECKOUT],
            ] as const) {
              const page = yield* fx.snapshot(target);
              const ref = sourceRef(
                page,
                page.rows.find((row) => row.provenance === "neutral")!,
              );
              const proved = yield* source.proveSource(SESSION, ref, ENVIRONMENT);
              keys.push(proved.targetIdentity);
              if (intent.kind !== "environment") {
                yield* expectRefusal(source.proveSource(SESSION, ref, intent), "alternate-parent");
                const workspace = page.rows.find((row) => row.provenance === "workspace")!;
                yield* expectRefusal(
                  source.proveSource(SESSION, sourceRef(page, workspace), ENVIRONMENT),
                  "wrong-checkout",
                );
              }
              const other = { ...SESSION, sessionId: AuthSessionId.make("session-b") };
              yield* expectRefusal(
                source.proveSource(other, ref, ENVIRONMENT),
                "snapshot-mismatch",
              );
            }
            assert.strictEqual(new Set(keys).size, 1);
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: fx.home };
            const overlapping = sourceRef(yield* fx.snapshot());
            yield* expectRefusal(
              source.proveSource(SESSION, overlapping, REGISTERED),
              "alternate-parent",
            );
            assert.strictEqual(
              (yield* source.proveSource(SESSION, overlapping, ENVIRONMENT)).targetIdentity,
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
          const source = yield* Source.SkillMutationSource;
          const ref = sourceRef(yield* fx.snapshot());
          yield* source.proveSource(SESSION, ref, REGISTERED);
          if (change === "definition inode replaced") {
            yield* fx.fs.rename(file, fx.path.join(fx.root, "old-file"));
            yield* fx.fs.writeFileString(file, "replacement");
          } else {
            const old = fx.path.join(fx.root, "old-parent");
            yield* fx.fs.rename(fx.neutral(fx.repo), old);
            yield* fx.fs.makeDirectory(skill, { recursive: true });
            yield* fx.fs.link(fx.path.join(old, "a", "SKILL.md"), file);
          }
          yield* expectRefusal(source.proveSource(SESSION, ref, REGISTERED), "changed");
        }),
      );
    }),
  );
});
