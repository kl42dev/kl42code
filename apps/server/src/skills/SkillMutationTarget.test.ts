// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local Git fixture setup.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  ProjectId,
  ThreadId,
  type OrchestrationV2AppThread,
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
import * as Result from "effect/Result";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { resolveSkillPathAncestry } from "../workspace/SkillCheckoutTarget.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import { makeIsInsideWorkTree, makeIsTrackedSkillName } from "./skillGitIndex.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import {
  alterParkStats,
  parkIdentityReader,
  withoutParkBirthTime,
} from "./skillParkIdentity.fixture.ts";
import * as Native from "./skillTreeNative.ts";
import type { SkillTreeSummary } from "./skillTreeObservation.ts";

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

const expectRefusal = Effect.fn(function* (
  proof: Effect.Effect<unknown, { readonly reason: string }>,
  reason: string,
) {
  const result = yield* Effect.result(proof);
  assert.strictEqual(result._tag === "Failure" ? result.failure.reason : "accepted", reason);
});

function overrideProcessEnv(overrides: Record<string, string>): () => void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, previous] of saved) {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
  };
}

const fixture = Effect.fn(function* (
  inspectGit?: (input: VcsProcess.VcsProcessInput) => void,
  terminalGuard?: boolean,
) {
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
  };
  const storeReads = { project: 0, thread: 0 };
  const guardedFs: FileSystem.FileSystem = {
    ...fs,
    realPath: (candidate) => {
      if (
        candidate === path.join(repo, ".agents", "skills", "foreign") ||
        candidate === path.join(repo, ".agents", "skills", "dangling")
      )
        return Effect.die("Terminal link was resolved");
      return fs.realPath(candidate);
    },
  };
  const configLayer = ServerConfig.layerTest(root, baseDir);
  const proofConfig = terminalGuard
    ? Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({
          ...config,
          secretsDir: path.join(repo, ".agents", "skills", "protected-leaf"),
        })),
      ).pipe(Layer.provide(configLayer))
    : configLayer;
  const deps = Layer.mergeAll(
    proofConfig,
    Layer.succeed(HostProcess.HomeDirectory, home),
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
  ).pipe(Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, terminalGuard ? guardedFs : fs)));
  const use = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provide(Target.layer.pipe(Layer.provideMerge(deps))));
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
    skill,
    init,
    worktree,
  };
});

it.live("seals Park to the real source, literal inverse, checkout and session", () =>
  Effect.gen(function* () {
    const readParkIdentity = yield* parkIdentityReader;
    const fx = yield* fixture();
    yield* fx.init(fx.repo);
    const { cwd } = yield* fx.worktree("park-worktree");
    yield* fx.fs.remove(fx.path.join(cwd, ".agents"), { recursive: true });
    const folder = fx.path.join(cwd, ".opencode/skills/Straße");
    const file = fx.path.join(folder, "sKiLl.MD");
    yield* fx.fs.makeDirectory(folder, { recursive: true });
    yield* fx.fs.writeFileString(file, "definition");
    const location = {
      destination: CHECKOUT,
      originalRoot: ".opencode/skills",
      leaf: "Straße",
    } as const;
    const stat = yield* fx.fs.stat(file);
    const root = yield* fx.fs.stat(cwd);
    const registered = yield* fx.fs.stat(fx.repo);
    const { ancestry } = yield* resolveSkillPathAncestry(file);
    yield* fx.use(
      Effect.gen(function* () {
        const proofs = yield* Target.SkillMutationTarget;
        const source = yield* proofs.proveSourceBinding(
          SESSION,
          {
            lexicalPath: file,
            canonicalPath: file,
            ancestry: ancestry!,
            stat: { dev: stat.dev, ino: Option.getOrThrow(stat.ino) },
            logicalTargetKey: "thread:thread",
            verifiedCheckout: {
              resolved: { kind: "worktree" },
              cwd,
              identity: { dev: root.dev, ino: Option.getOrThrow(root.ino) },
              registration: {
                projectId: PROJECT,
                path: fx.repo,
                stat: { dev: registered.dev, ino: Option.getOrThrow(registered.ino) },
              },
            },
          },
          CHECKOUT,
        );
        const request = { direction: "park", destination: CHECKOUT, source } as const;
        const prove = proofs.proveParkMove(SESSION, request);
        const parent = yield* proofs.proveParkParent(SESSION, CHECKOUT);
        assert.deepStrictEqual(parent.parkedParents, [null, null]);
        const endpoints = yield* proofs.proveParkEndpoints(SESSION, location);
        assert.deepStrictEqual(endpoints.parkedParents, parent.parkedParents);
        assert.deepStrictEqual(yield* proofs.proveParkEndpointsRecovery(endpoints), endpoints);
        yield* expectRefusal(prove, "parent-missing");
        const off = fx.path.join(cwd, ".agents/skills-off");
        const worker = yield* Worker.SkillMutationWorker;
        const agents = yield* worker.createParkParent(parent, [null, null]);
        const second = yield* proofs.proveParkParent(SESSION, CHECKOUT);
        const created = yield* worker.createParkParent(second, agents);
        assert.deepStrictEqual(yield* worker.observeParkParent(endpoints), created);
        assert.deepStrictEqual(created, [
          readParkIdentity(fx.path.dirname(off)),
          readParkIdentity(off),
        ]);
        assert.isFalse(yield* fx.fs.exists(fx.neutral(cwd)));
        const move = yield* prove;
        assert.strictEqual(move.originalRoot, source.rootKind);
        assert.deepStrictEqual(source.sourceDefinition, {
          name: move.sourceDefinition.name,
          identity: withoutParkBirthTime(readParkIdentity(file)),
        });
        assert.deepStrictEqual(move.sourceDefinition.identity, readParkIdentity(file));
        assert.deepStrictEqual(move.sourceIdentity, readParkIdentity(folder));
        assert.deepStrictEqual(move.boundary.identity, readParkIdentity(cwd));
        assert.deepStrictEqual(
          source.boundary.identity,
          withoutParkBirthTime(move.boundary.identity),
        );
        for (const dir of [...move.originalParents, ...move.parkedParents]) {
          assert.deepStrictEqual(dir!.identity, readParkIdentity(dir!.path));
        }
        assert.strictEqual(proofs.sameParkMove(move, yield* prove)._tag, "Success");
        yield* expectRefusal(
          proofs.proveParkMove({ ...SESSION, sessionId: AuthSessionId.make("different") }, request),
          "changed",
        );
        yield* expectRefusal(
          proofs.proveParkMove(SESSION, { ...request, destination: REGISTERED }),
          "changed",
        );
        yield* fx.fs.makeDirectory(fx.path.join(off, "STRASSE"));
        assert.strictEqual((yield* Effect.flip(prove)).parkReason, "collision");
        yield* fx.fs.rename(fx.path.join(off, "STRASSE"), fx.path.join(off, "independent"));
        const secondDefinition = fx.path.join(folder, "SKILL.md");
        if (!(yield* fx.fs.exists(secondDefinition))) {
          yield* fx.fs.writeFileString(secondDefinition, "second definition");
          assert.strictEqual((yield* Effect.flip(prove)).parkReason, "collision");
          yield* fx.fs.rename(secondDefinition, fx.path.join(cwd, "saved-definition"));
        }
        const before = yield* worker.observeParkEndpoints(move);
        if (before.original.kind !== "tree-summary") assert.fail("Expected the real legacy skill");
        assert.deepStrictEqual(before.original.identity, move.sourceIdentity);
        const moveThroughWorker = Effect.fnUntraced(function* (
          proof: Target.ProvedParkMove,
          expected: SkillTreeSummary,
        ) {
          const { identity } = expected;
          if (identity.birthtimeNs !== undefined) {
            const stale = { ...identity, birthtimeNs: identity.birthtimeNs + 1n };
            const failure = yield* Effect.flip(
              worker.moveParkTree(proof, { ...expected, identity: stale }),
            );
            assert.strictEqual(failure.reason, "conflict");
          }
          assert.deepStrictEqual(yield* worker.moveParkTree(proof, expected), expected);
        });
        yield* moveThroughWorker(move, before.original);
        const recovery = yield* proofs.proveParkEndpointsRecovery(endpoints);
        const after = yield* worker.observeParkEndpoints(recovery);
        assert.deepStrictEqual(after, { original: { kind: "absent" }, parked: before.original });
        const reverse = {
          direction: "restore",
          recorded: move,
          sourceIdentity: move.sourceIdentity,
        } as const;
        const restore = yield* proofs.proveParkMove(SESSION, reverse);
        assert.deepStrictEqual(restore.sourceDefinition, move.sourceDefinition);
        assert.notStrictEqual(restore.observedAt, move.observedAt);
        assert.strictEqual(proofs.sameParkMove(move, restore)._tag, "Failure");
        const otherSession = yield* proofs.proveParkMove(
          { ...SESSION, sessionId: AuthSessionId.make("different") },
          reverse,
        );
        assert.strictEqual(proofs.sameParkMove(restore, otherSession)._tag, "Failure");
        const parkedFile = fx.path.join(off, location.leaf, "sKiLl.MD");
        yield* fx.fs.writeFileString(parkedFile + ".new", "replacement");
        yield* fx.fs.rename(parkedFile + ".new", parkedFile);
        const edited = yield* proofs.proveParkMove(SESSION, reverse);
        assert.strictEqual(proofs.sameParkMove(restore, edited)._tag, "Failure");
        yield* fx.fs.rename(fx.path.join(cwd, ".opencode"), fx.path.join(cwd, ".old-opencode"));
        yield* fx.fs.makeDirectory(fx.path.dirname(folder), { recursive: true });
        yield* expectRefusal(proofs.proveParkMove(SESSION, reverse), "changed");
        yield* fx.fs.rename(fx.path.join(cwd, ".opencode"), fx.path.join(cwd, ".other-opencode"));
        yield* fx.fs.rename(fx.path.join(cwd, ".old-opencode"), fx.path.join(cwd, ".opencode"));
        const current = yield* worker.observeParkEndpoints(edited);
        if (current.parked.kind !== "tree-summary") assert.fail("Expected the edited parked skill");
        yield* moveThroughWorker(edited, current.parked);
        assert.strictEqual(yield* fx.fs.readFileString(file), "replacement");
        fx.rows.thread = { ...fx.rows.thread!, worktreePath: null };
        yield* expectRefusal(proofs.proveParkEndpointsRecovery(move), "changed");
      }).pipe(Effect.provide(Worker.layer)),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.live("detects tracked Link names and enclosing or unreadable personal Git worktrees", () =>
  Effect.gen(function* () {
    const fx = yield* fixture();
    const isInsideWorkTree = yield* makeIsInsideWorkTree;
    const isTrackedSkillName = yield* makeIsTrackedSkillName;
    assert.isFalse(yield* isInsideWorkTree(fx.neutral(fx.home)));
    yield* fx.init(fx.root);
    assert.isTrue(yield* isInsideWorkTree(fx.neutral(fx.home)));
    yield* fx.fs.writeFileString(fx.path.join(fx.root, ".git", "config"), "[broken");
    assert.isTrue(yield* isInsideWorkTree(fx.neutral(fx.home)));

    yield* fx.init(fx.repo);
    const gitDir = fx.path.join(fx.repo, ".git");
    const location = { repoRoot: fx.repo, gitDir, commonDir: gitDir };
    const relative = ".agents/skills/review";
    const slot = fx.path.join(fx.repo, relative);
    assert.isFalse(yield* isTrackedSkillName(location, relative));

    yield* fx.fs.writeFileString(slot, "tracked");
    git(fx.repo, "add", "--", relative);
    yield* fx.fs.remove(slot);
    assert.isTrue(yield* isTrackedSkillName(location, relative), "index only");

    git(fx.repo, "commit", "-qm", "Track leaf");
    git(fx.repo, "rm", "--cached", "--", relative);
    assert.isTrue(yield* isTrackedSkillName(location, relative), "HEAD only");

    git(fx.repo, "commit", "-qm", "Remove tracked leaf");
    yield* fx.skill(fx.repo, "review");
    git(fx.repo, "add", "--", relative);
    assert.isTrue(yield* isTrackedSkillName(location, relative), "descendant");
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.live("lists marked worktrees of the registered project without a thread", () =>
  Effect.gen(function* () {
    const fx = yield* fixture();
    yield* fx.init(fx.repo);
    const marked = yield* fx.worktree("marked");
    yield* fx.worktree("manual");
    yield* fx.fs.writeFileString(fx.path.join(marked.gitDir, T3_WORKTREE_MARKER), "T3");
    fx.rows.thread = null;
    yield* fx.use(
      Effect.gen(function* () {
        const targets = yield* Target.SkillMutationTarget;
        assert.deepStrictEqual(yield* targets.listProjectWorktrees(PROJECT), [marked.cwd]);
        assert.strictEqual(fx.storeReads.thread, 0);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.live("proves and recovers project worktrees by path without consulting a thread", () =>
  Effect.gen(function* () {
    const fx = yield* fixture();
    yield* fx.init(fx.repo);
    const marked = yield* fx.worktree("marked");
    const manual = yield* fx.worktree("manual");
    const other = fx.path.join(fx.root, "other");
    yield* fx.init(other);
    const foreign = yield* fx.worktree("foreign", other);
    const symlink = fx.path.join(fx.root, "symlink");
    yield* fx.fs.symlink(marked.cwd, symlink);
    yield* fx.fs.writeFileString(fx.path.join(marked.gitDir, T3_WORKTREE_MARKER), "T3");
    fx.rows.thread = null;

    yield* fx.use(
      Effect.gen(function* () {
        const targets = yield* Target.SkillMutationTarget;
        const proved = yield* targets.proveProjectCheckout(PROJECT, marked.cwd, "example");
        assert.strictEqual(proved.projectWideLink, "t3-worktree");
        assert.strictEqual(proved.checkoutWitness?.scope, "worktree");
        assert.deepStrictEqual(proved.checkoutWitness?.requested, REGISTERED);
        assert.strictEqual(
          (yield* targets.proveProjectCheckout(PROJECT, manual.cwd, "example")).projectWideLink,
          "owned-realization-only",
        );
        for (const checkout of [foreign.cwd, symlink]) {
          yield* expectRefusal(
            targets.proveProjectCheckout(PROJECT, checkout, "example"),
            "wrong-checkout",
          );
        }
        const registered = yield* targets.proveDestination(SESSION, REGISTERED, "example");
        for (const original of [proved, registered]) {
          assert.isDefined(original.checkoutWitness);
          const recovered = yield* targets.proveDestinationRecovery(
            original.checkoutWitness,
            original.targetIdentity,
            original.leaf,
          );
          assert.deepStrictEqual(recovered.checkoutWitness, original.checkoutWitness);
          assert.deepStrictEqual(recovered.boundary, original.boundary);
        }
        assert.strictEqual(fx.storeReads.thread, 0);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("SkillMutationTarget", (it) => {
  it.effect.each(["park", "restore"] as const)(
    "compares native birth times in %s proofs and falls back when either observation lacks one",
    (direction) =>
      Effect.gen(function* () {
        if (!isSupportedWorkerHost(yield* HostProcess.Platform, yield* HostProcess.Architecture))
          return;
        const readParkIdentity = yield* parkIdentityReader;
        const fx = yield* fixture();
        const location = {
          destination: ENVIRONMENT,
          originalRoot: ".claude/skills",
          leaf: "example",
        } as const;
        const originalParent = fx.path.join(fx.home, location.originalRoot);
        const parkedParent = fx.path.join(fx.home, ".agents/skills-off");
        const source = fx.path.join(
          direction === "park" ? originalParent : parkedParent,
          location.leaf,
        );
        const definition = fx.path.join(source, "SKILL.md");
        for (const path of [originalParent, parkedParent, source])
          yield* fx.fs.makeDirectory(path, { recursive: true });
        yield* fx.fs.writeFileString(definition, "skill");
        const sourceIdentity = readParkIdentity(source);
        const openNative = Native.openSkillTreeNative;
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const observe = proofs.proveParkEndpoints(SESSION, location);
            const parent = proofs.proveParkParent(SESSION, ENVIRONMENT);
            const prove = (recorded: Target.ProvedParkEndpoints) =>
              proofs.proveParkMove(SESSION, {
                direction,
                recorded,
                sourceIdentity: withoutParkBirthTime(sourceIdentity),
              });
            const recorded = yield* observe;
            const original = yield* prove(recorded);
            const originalParentProof = yield* parent;
            for (const [site, path] of Object.entries({
              boundary: fx.home,
              originalParent,
              parkedParent,
              source,
              definition,
            })) {
              const identity = readParkIdentity(path);
              const substituteBirthTime = (birthtimeNs: bigint | undefined, onlyOpened = false) =>
                vi.spyOn(Native, "openSkillTreeNative").mockImplementation((platform, arch) => {
                  const lib = openNative(platform, arch);
                  return {
                    ...lib,
                    native: alterParkStats(lib.native, (stat, _fd, name) => {
                      if (
                        (onlyOpened && name !== undefined) ||
                        stat.dev !== identity.dev ||
                        stat.ino !== identity.ino
                      )
                        return stat;
                      return birthtimeNs === undefined
                        ? withoutParkBirthTime(stat)
                        : { ...stat, birthtimeNs };
                    }),
                  };
                });
              const reobserve = Effect.fnUntraced(function* (birthtimeNs: bigint | undefined) {
                using _native = substituteBirthTime(birthtimeNs);
                return {
                  move: yield* prove(yield* observe),
                  parent: yield* parent,
                  fromRecord: yield* Effect.result(
                    proofs.proveParkMove(SESSION, { direction, recorded, sourceIdentity }),
                  ),
                  recovery: yield* Effect.result(proofs.proveParkEndpointsRecovery(recorded)),
                };
              });
              const other = yield* reobserve((identity.birthtimeNs ?? 0n) + 1n);
              const unknown = yield* reobserve(undefined);
              assert.strictEqual(other.move.targetIdentity, original.targetIdentity, site);
              assert.notStrictEqual(other.move.observedAt, original.observedAt, site);
              if (site === "boundary" || site === "parkedParent")
                assert.notStrictEqual(
                  other.parent.observedAt,
                  originalParentProof.observedAt,
                  site,
                );
              const known = identity.birthtimeNs !== undefined;
              assert.strictEqual(
                proofs.sameParkMove(original, other.move)._tag,
                known ? "Failure" : "Success",
                site,
              );
              assert.strictEqual(
                proofs.sameParkMove(other.move, unknown.move)._tag,
                "Success",
                site,
              );
              assert.strictEqual(
                proofs.sameParkMove(unknown.move, other.move)._tag,
                "Success",
                site,
              );
              assert.strictEqual(
                other.fromRecord._tag,
                known && site !== "definition" ? "Failure" : "Success",
                site,
              );
              if (Result.isFailure(other.fromRecord))
                assert.strictEqual(other.fromRecord.failure.reason, "changed", site);
              assert.strictEqual(
                other.recovery._tag,
                known && site === "boundary" ? "Failure" : "Success",
                site,
              );
              assert.strictEqual(unknown.fromRecord._tag, "Success", site);
              if (site === "source" || site === "definition") {
                using _native = substituteBirthTime((identity.birthtimeNs ?? 0n) + 1n, true);
                const split = yield* Effect.result(prove(recorded));
                assert.strictEqual(split._tag, known ? "Failure" : "Success", site);
                if (Result.isFailure(split))
                  assert.strictEqual(split.failure.reason, "changed", site);
              }
            }
          }),
        );
      }),
  );
  it.effect("requires live read scopes and an ordinary destination route", () =>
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
          yield* expectRefusal(
            proofs.proveDestination(SESSION, missingThread, "a"),
            "wrong-checkout",
          );
          const original = fx.rows.thread!;
          fx.rows.thread = { ...original, projectId: ProjectId.make("other") };
          yield* expectRefusal(proofs.proveDestination(SESSION, CHECKOUT, "a"), "wrong-checkout");
          fx.rows.thread = { ...original, deletedAt: DateTime.makeUnsafe(AT) };
          yield* expectRefusal(proofs.proveDestination(SESSION, CHECKOUT, "a"), "wrong-checkout");
          fx.rows.thread = original;
          const project = fx.rows.project!;
          fx.rows.project = null;
          yield* expectRefusal(
            proofs.proveDestination(SESSION, CHECKOUT, "a"),
            "target-unavailable",
          );
          fx.rows.project = { ...project, deletedAt: AT };
          yield* expectRefusal(
            proofs.proveDestination(SESSION, REGISTERED, "a"),
            "target-unavailable",
          );
          const scratch = fx.path.join(fx.baseDir, "scratch");
          yield* fx.fs.makeDirectory(fx.neutral(scratch), { recursive: true });
          fx.rows.project = { ...project, workspaceRoot: scratch };
          yield* expectRefusal(proofs.proveDestination(SESSION, CHECKOUT, "a"), "scratch");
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
            yield* expectRefusal(prove, "wrong-checkout");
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
          yield* expectRefusal(prove, "wrong-checkout");
          yield* fx.fs.writeFileString(dotGit, recordedGitDir);
          yield* fx.fs.rename(real.cwd, fx.path.join(fx.root, "removed"));
          yield* expectRefusal(prove, "checkout-fallback");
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
          yield* expectRefusal(prove, "read-only-task");
          place(inside);
          assert.deepStrictEqual((yield* prove).git, { kind: "none", reason: "task-folder" });
          const nested = fx.path.join(inside, "project");
          yield* fx.fs.makeDirectory(fx.neutral(nested), { recursive: true });
          place(inside, nested);
          fx.rows.thread = { ...fx.rows.thread!, worktreePath: inside };
          yield* expectRefusal(prove, "wrong-checkout");
          place(inside);
          yield* fx.init(inside);
          yield* expectRefusal(prove, "unowned-repository");
        }),
      );
    }),
  );

  it.effect("refuses a modern submodule and owns its old-layout repository", () =>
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
          yield* expectRefusal(proofs.proveDestination(SESSION, CHECKOUT, "a"), "wrong-checkout");
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: sub };
          yield* expectRefusal(
            proofs.proveDestination(SESSION, REGISTERED, "a"),
            "registered-git-file",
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
          const embedded = yield* proofs.proveDestination(SESSION, REGISTERED, "a");
          assert(embedded.git.kind === "owned");
          assert.strictEqual(embedded.git.commonDir.path, dotGit);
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

  it.effect("refuses unauthorized links into materialized state", () =>
    Effect.gen(function* () {
      const fx = yield* fixture(undefined, true);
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
          const proofs = yield* Target.SkillMutationTarget;
          yield* expectRefusal(
            proofs.proveDestination(SESSION, REGISTERED, "arbitrary"),
            "symlink",
          );

          const foreignTarget = fx.path.join(config.baseDir, "private-keys");
          yield* fx.fs.makeDirectory(foreignTarget);
          yield* fx.fs.symlink(foreignTarget, fx.path.join(fx.neutral(fx.repo), "foreign"));
          const observed = yield* proofs.proveDestination(SESSION, REGISTERED, "foreign", {
            observeLink: true,
          });
          assert.include(observed.entry, { type: "SymbolicLink", linkTarget: foreignTarget });

          yield* fx.fs.symlink("missing", fx.path.join(fx.neutral(fx.repo), "dangling"));
          const dangling = yield* proofs.proveDestination(SESSION, REGISTERED, "dangling", {
            observeLink: true,
          });
          assert.include(dangling.entry, { type: "SymbolicLink", linkTarget: "missing" });
          yield* expectRefusal(
            proofs.proveDestination(SESSION, REGISTERED, "protected-leaf", {
              observeLink: true,
            }),
            "protected",
          );

          const aboveState = fx.path.join(fx.root, "above-state");
          yield* fx.fs.symlink(config.baseDir, aboveState);
          const target = fx.path.join(aboveState, fx.path.relative(config.baseDir, library));
          yield* fx.fs.makeDirectory(fx.neutral(library), { recursive: true });
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: target };
          yield* expectRefusal(proofs.proveDestination(SESSION, REGISTERED, "new"), "protected");

          const privateKeysRoot = fx.path.join(config.baseDir, "private-keys");
          yield* fx.fs.makeDirectory(fx.neutral(privateKeysRoot), { recursive: true });
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: privateKeysRoot };
          yield* expectRefusal(proofs.proveDestination(SESSION, REGISTERED, "new"), "protected");

          const rollbackRoot = fx.path.join(config.baseDir, "backup-rollback-1");
          yield* fx.fs.makeDirectory(fx.neutral(rollbackRoot), { recursive: true });
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: rollbackRoot };
          yield* expectRefusal(proofs.proveDestination(SESSION, REGISTERED, "new"), "protected");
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
            yield* expectRefusal(prove(decomposed), "invalid-leaf");
          }
          yield* expectRefusal(prove("../Alpha"), "invalid-leaf");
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
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: fx.home };
          yield* expectRefusal(prove, "alternate-parent");
          const personal = yield* proofs.proveSetupParents(SESSION, ENVIRONMENT);
          assert.strictEqual(personal.boundary.path, fx.home);
        }),
      );
    }),
  );

  it.effect(
    "restricts Park roots, reserved spellings, nested repositories and personal overlap",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.init(fx.repo);
        yield* fx.init(fx.home);
        const legacy = fx.path.join(fx.home, ".opencode/skills/example");
        yield* fx.fs.makeDirectory(legacy, { recursive: true });
        yield* fx.fs.writeFileString(fx.path.join(legacy, "SKILL.md"), "skill");
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const where = {
              destination: REGISTERED,
              originalRoot: ".opencode/skills",
              leaf: "example",
            } as const;
            for (const leaf of [".GiT", ".t3-skill-stage-bad", "../escape", "é".normalize("NFD")]) {
              yield* expectRefusal(
                proofs.proveParkEndpoints(SESSION, { ...where, leaf }),
                "invalid-leaf",
              );
            }
            yield* expectRefusal(
              proofs.proveParkEndpoints(SESSION, { ...where, destination: ENVIRONMENT }),
              "alternate-parent",
            );
            yield* expectRefusal(
              proofs.proveParkEndpoints(SESSION, {
                ...where,
                originalRoot: ".config/opencode/skills",
              }),
              "alternate-parent",
            );
            const claudeRoot = fx.path.join(fx.repo, ".claude/skills");
            const parked = fx.path.join(fx.repo, ".agents/skills-off/example");
            yield* fx.fs.makeDirectory(claudeRoot, { recursive: true });
            yield* fx.fs.makeDirectory(parked, { recursive: true });
            yield* fx.fs.writeFileString(fx.path.join(parked, "SKILL.md"), "parked");
            const recorded = yield* proofs.proveParkEndpoints(SESSION, {
              ...where,
              originalRoot: ".claude/skills",
            });
            const stat = yield* fx.fs.stat(parked);
            yield* fx.fs.rename(claudeRoot, claudeRoot + "-saved");
            yield* fx.fs.symlink("../.agents/skills", claudeRoot);
            git(fx.repo, "add", ".claude/skills");
            yield* expectRefusal(
              proofs.proveParkMove(SESSION, {
                direction: "restore",
                recorded,
                sourceIdentity: { dev: stat.dev, ino: Option.getOrThrow(stat.ino) },
              }),
              "symlink",
            );
            assert.strictEqual(yield* fx.fs.readLink(claudeRoot), "../.agents/skills");
            assert.strictEqual(
              yield* fx.fs.readFileString(fx.path.join(parked, "SKILL.md")),
              "parked",
            );
            yield* fx.fs.makeDirectory(fx.path.join(fx.repo, ".agents/skills-off/.git"), {
              recursive: true,
            });
            yield* expectRefusal(proofs.proveParkParent(SESSION, REGISTERED), "unowned-repository");
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: fx.home };
            yield* expectRefusal(proofs.proveParkParent(SESSION, REGISTERED), "alternate-parent");
            yield* expectRefusal(proofs.proveParkEndpoints(SESSION, where), "alternate-parent");
            const file = fx.path.join(legacy, "SKILL.md");
            const definition = yield* fx.fs.stat(file);
            const root = yield* fx.fs.stat(fx.home);
            const identity = { dev: root.dev, ino: Option.getOrThrow(root.ino) };
            const { ancestry } = yield* resolveSkillPathAncestry(file);
            const source = yield* proofs.proveSourceBinding(
              SESSION,
              {
                lexicalPath: file,
                canonicalPath: file,
                ancestry: ancestry!,
                stat: { dev: definition.dev, ino: Option.getOrThrow(definition.ino) },
                logicalTargetKey: "project:project",
                verifiedCheckout: {
                  resolved: { kind: "registered" },
                  cwd: fx.home,
                  identity,
                  registration: { projectId: PROJECT, path: fx.home, stat: identity },
                },
              },
              REGISTERED,
            );
            yield* expectRefusal(
              proofs.proveParkMove(SESSION, { direction: "park", destination: REGISTERED, source }),
              "alternate-parent",
            );
            yield* expectRefusal(
              proofs.proveParkParent({ ...SESSION, authority: "peer-link" }, ENVIRONMENT),
              "route-forbidden",
            );
          }),
        );
      }),
  );

  it.effect(
    "recovers a registered Park through the project and binds the literal recorded locator",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.init(fx.repo);
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const byThread = yield* proofs.proveParkEndpoints(SESSION, {
              destination: CHECKOUT,
              originalRoot: ".agents/skills",
              leaf: "Review",
            });
            yield* expectRefusal(
              proofs.proveParkEndpointsRecovery({ ...byThread, leaf: "review" }),
              "changed",
            );
            yield* expectRefusal(
              proofs.proveParkEndpointsRecovery({ ...byThread, destination: REGISTERED }),
              "changed",
            );
            fx.rows.thread = null;
            assert.deepStrictEqual(yield* proofs.proveParkEndpointsRecovery(byThread), byThread);
            yield* expectRefusal(
              proofs.proveParkMove(SESSION, {
                direction: "restore",
                recorded: byThread,
                sourceIdentity: byThread.boundary.identity,
              }),
              "wrong-checkout",
            );
          }),
        );
      }),
  );

  it.effect("can observe the literal link without granting rights over it", () =>
    Effect.gen(function* () {
      const fx = yield* fixture();
      const parent = fx.neutral(fx.repo);
      yield* fx.fs.makeDirectory(parent, { recursive: true });
      const actual = "Owned-Link";
      const query = actual.toLowerCase();
      yield* fx.fs.symlink("missing", fx.path.join(parent, actual));
      const lookup = yield* Effect.result(fx.fs.lstat(fx.path.join(parent, query)));
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const proof = yield* proofs.proveDestination(
            SESSION,
            REGISTERED,
            lookup._tag === "Success" ? query : actual,
            { observeLink: true },
          );
          assert.strictEqual(proof.leaf, actual);
          const exact = yield* proofs.proveDestination(SESSION, REGISTERED, actual, {
            observeLink: true,
          });
          assert.strictEqual(proof.observedAt, exact.observedAt);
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
            if (component === ".agents")
              yield* fx.fs.symlink("missing", fx.path.join(nested, ".git"));
            else yield* fx.init(nested);
            const dest = proofs.proveDestination(
              SESSION,
              REGISTERED,
              component.endsWith("example") ? "example" : "new",
            );
            yield* expectRefusal(dest, "unowned-repository");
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
          yield* expectRefusal(
            proofs.proveDestination(SESSION, CHECKOUT, "a"),
            "unowned-repository",
          );
        }),
      );
    }),
  );

  it.effect.each(["absent case variants", "personal and HOME project destinations"] as const)(
    "one reservation covers %s, including pending and repair-required",
    (scenario) =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        const personal = scenario === "personal and HOME project destinations";
        if (personal) {
          yield* fx.init(fx.home);
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: fx.home };
        }
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const first = yield* proofs.proveDestination(
              SESSION,
              personal ? ENVIRONMENT : REGISTERED,
              "AbsentSkill",
            );
            assert.strictEqual(first.leaf, "AbsentSkill");
            const sql = NodeSqliteClient.layer({ filename: ":memory:" });
            const migrated = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sql));
            yield* Effect.gen(function* () {
              const journal = yield* Journal.SkillOperationJournal;
              const reserve = (request: string, proof: typeof first) =>
                journal.reserve({
                  issuerSessionId: SESSION.sessionId,
                  requestId: SkillOperationRequestId.make(request),
                  targetIdentity: proof.targetIdentity,
                  kind: "install-copy",
                  preconditionDigest: "a".repeat(64),
                  plan: { leaf: proof.leaf },
                  steps: [{ preimage: "absent", postimage: "copied", undo: null }],
                });
              const attempt = Effect.fn(function* (
                request: string,
                intent: typeof REGISTERED | typeof CHECKOUT,
              ) {
                const proof = yield* Effect.result(
                  proofs.proveDestination(SESSION, intent, personal ? first.leaf : "absentskill"),
                );
                if (proof._tag === "Failure") return proof.failure.reason;
                assert.strictEqual(proof.success.parent.path, first.parent.path);
                if (!personal) assert.strictEqual(proof.success.leaf, "absentskill");
                const result = yield* Effect.result(reserve(request, proof.success));
                if (result._tag === "Failure")
                  return result.failure._tag === "SkillOperationJournalRefused"
                    ? result.failure.reason
                    : "sql-error";
                yield* journal.finish(result.success.operation.opId, "conflict");
                return "accepted";
              });
              const pending = yield* reserve("first", first);
              const whilePending = yield* attempt("project-pending", REGISTERED);
              yield* journal.finish(pending.operation.opId, "repair-required");
              const whileRepair = yield* attempt("project-repair", REGISTERED);
              const throughThread = yield* attempt("thread-repair", CHECKOUT);
              const expected = personal ? "alternate-parent" : "target-conflict";
              assert.deepStrictEqual(
                [whilePending, whileRepair, throughThread],
                [expected, expected, expected],
              );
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
            yield* expectRefusal(prove, "unreadable");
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
          yield* expectRefusal(prove, "unreadable");
          yield* fx.fs.writeFileString(dotGit, pointer);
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
          const direct = proofs.proveDestination(SESSION, REGISTERED, "a");
          yield* expectRefusal(direct, "unowned-repository");
          const linked = yield* proofs.proveDestination(SESSION, CHECKOUT, "a");
          assert(linked.git.kind === "owned");
          assert.strictEqual(linked.git.commonDir.path, bare);
          for (const name of ["HEAD", "objects", "refs"]) {
            const entry = fx.path.join(bare, name);
            const saved = entry + "-saved";
            yield* fx.fs.rename(entry, saved);
            yield* fx.fs.symlink(saved, entry);
            yield* expectRefusal(proofs.proveDestination(SESSION, REGISTERED, "a"), "unreadable");
            yield* fx.fs.remove(entry);
            yield* fx.fs.rename(saved, entry);
            if ((yield* HostProcess.Platform) !== "win32") {
              const { mode } = yield* fx.fs.lstat(entry);
              yield* fx.fs.chmod(entry, 0);
              yield* Effect.gen(function* () {
                if (yield* Effect.isFailure(fx.fs.access(entry, { readable: true })))
                  yield* expectRefusal(direct, "unreadable");
              }).pipe(Effect.ensuring(fx.fs.chmod(entry, mode).pipe(Effect.orDie)));
            }
          }
          fx.rows.project = { ...fx.rows.project!, workspaceRoot: wt.cwd };
          yield* expectRefusal(
            proofs.proveDestination(SESSION, REGISTERED, "a"),
            "registered-git-file",
          );
        }),
      );
    }),
  );

  it.effect.each([
    "dotfiles",
    "fake bare shadow",
    "sibling head folder",
    "plain project head folder",
    "plain project objects link",
  ] as const)("proves the registered root with %s", (layout) =>
    Effect.gen(function* () {
      const reads: VcsProcess.VcsProcessInput[] = [];
      const fx = yield* fixture((request) => reads.push(request));
      const parent = fx.path.join(fx.home, "vendor");
      const project = fx.path.join(parent, "app");
      if (layout === "dotfiles" || layout === "fake bare shadow") yield* fx.init(fx.home);
      const plain =
        layout === "plain project head folder" || layout === "plain project objects link";
      if (!plain) yield* fx.init(project);
      yield* fx.fs.makeDirectory(fx.neutral(project), { recursive: true });
      switch (layout) {
        case "fake bare shadow": {
          for (const dir of ["objects", "refs"]) {
            yield* fx.fs.makeDirectory(fx.path.join(parent, dir));
            yield* fx.fs.writeFileString(fx.path.join(parent, dir, ".keep"), "");
          }
          yield* fx.fs.writeFileString(fx.path.join(parent, "HEAD"), "ref: refs/heads/main");
          git(
            fx.home,
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${git(project, "rev-parse", "HEAD")},vendor/app`,
          );
          yield* fx.fs.copyFile(
            fx.path.join(fx.home, ".git", "index"),
            fx.path.join(parent, "index"),
          );
          git(
            fx.home,
            "add",
            "vendor/HEAD",
            "vendor/objects/.keep",
            "vendor/refs/.keep",
            "vendor/index",
          );
          git(fx.home, "commit", "-qm", "Track fake bare markers");
          break;
        }
        case "sibling head folder":
        case "plain project head folder": {
          const cwd = layout === "sibling head folder" ? parent : project;
          yield* fx.fs.makeDirectory(fx.path.join(cwd, "head"));
          if (!(yield* fx.fs.exists(fx.path.join(cwd, "HEAD"))))
            yield* fx.fs.makeDirectory(fx.path.join(cwd, "HEAD"));
          break;
        }
        case "plain project objects link": {
          yield* fx.fs.makeDirectory(fx.path.join(project, "build"));
          yield* fx.fs.symlink(fx.path.join(project, "build"), fx.path.join(project, "objects"));
          break;
        }
      }
      fx.rows.project = { ...fx.rows.project!, workspaceRoot: project };
      yield* fx.use(
        Effect.gen(function* () {
          const proofs = yield* Target.SkillMutationTarget;
          const result = yield* Effect.result(proofs.proveDestination(SESSION, REGISTERED, "a"));
          const gitOwner =
            result._tag === "Failure"
              ? result.failure.reason
              : result.success.git.kind === "owned"
                ? result.success.git.commonDir.path
                : result.success.git.reason;
          assert.strictEqual(gitOwner, plain ? "no-repository" : fx.path.join(project, ".git"));
          assert.lengthOf(reads, 0);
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
            yield* expectRefusal(
              proofs.proveDestination(SESSION, REGISTERED, "a"),
              "registered-git-file",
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
            yield* expectRefusal(
              proofs.proveDestination(SESSION, CHECKOUT, "a"),
              "subdirectory-worktree",
            );
          }
        }),
      );
    }),
  );

  it.effect("keeps lower Skills transitive imports clear of upper services and runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const skillsDir = yield* path.fromFileUrl(new URL(".", import.meta.url));
      const serverSrc = path.resolve(skillsDir, "..");

      const stripComments = (source: string) => {
        let out = "";
        let quote: string | null = null;
        for (let i = 0; i < source.length; i += 1) {
          const ch = source[i]!;
          const next = source[i + 1];
          if (quote !== null) {
            out += ch;
            if (ch === "\\") {
              if (next !== undefined) {
                out += next;
                i += 1;
              }
            } else if (ch === quote) {
              quote = null;
            }
            continue;
          }
          if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
            out += ch;
          } else if (ch === "/" && next === "/") {
            while (i < source.length && source[i] !== "\n") i += 1;
            out += "\n";
          } else if (ch === "/" && next === "*") {
            i += 2;
            while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
            i += 1;
            out += " ";
          } else {
            out += ch;
          }
        }
        return out;
      };

      const relativeSpecifiers = (source: string) => {
        const clean = stripComments(source);
        const found: string[] = [];
        const pattern =
          /\b(?:import|export)\s+(?:type\s+)?[^;]*?\bfrom\s*["'](\.[^"']+)["']|\bimport\s*["'](\.[^"']+)["']|\b(?:import|require)\s*\(\s*["'`](\.[^"'`$]+)["'`]\s*\)/gu;
        for (const match of clean.matchAll(pattern)) {
          const spec = match[1] ?? match[2] ?? match[3];
          if (spec !== undefined) found.push(spec);
        }
        return found;
      };
      assert.deepStrictEqual(relativeSpecifiers("await import(`./a.ts`); require('./b.ts')"), [
        "./a.ts",
        "./b.ts",
      ]);

      const resolveImport = Effect.fn(function* (fromFile: string, spec: string) {
        const base = path.resolve(path.dirname(fromFile), spec);
        const candidates = [
          base,
          `${base}.ts`,
          `${base}.tsx`,
          `${base}.mts`,
          path.join(base, "index.ts"),
          ...(base.endsWith(".js") ? [`${base.slice(0, -3)}.ts`] : []),
        ];
        for (const candidate of candidates) {
          if (yield* fs.exists(candidate)) {
            const info = yield* fs.stat(candidate);
            if (info.type === "File") return candidate;
          }
        }
        return null;
      });

      const transitiveImports = Effect.fn(function* (entryFile: string) {
        const seen = new Set<string>();
        const queue = [entryFile];
        while (queue.length > 0) {
          const current = queue.shift()!;
          if (seen.has(current)) continue;
          seen.add(current);
          if (!current.endsWith(".ts") && !current.endsWith(".tsx") && !current.endsWith(".mts"))
            continue;
          const content = yield* fs.readFileString(current);
          for (const spec of relativeSpecifiers(content)) {
            const resolved = yield* resolveImport(current, spec);
            if (resolved !== null && !seen.has(resolved)) queue.push(resolved);
          }
        }
        return new Set(
          [...seen].map((file) => path.relative(serverSrc, file).split(path.sep).join("/")),
        );
      });

      const forbidden = [
        "provider/SkillInventory.ts",
        "provider/ActivePrompts.ts",
        "git/GitManager.ts",
        "workspace/TaskFolders.ts",
        "project/ProjectService.ts",
        "skills/SkillMutationSource.ts",
        "orchestration-v2/runtimeLayer.ts",
        "orchestration-v2/Orchestrator.ts",
        "orchestration-v2/EffectWorker.ts",
        "orchestration-v2/ProviderSessionManager.ts",
        "orchestration-v2/RunExecutionService.ts",
        "orchestration-v2/ThreadManagementService.ts",
        "orchestration-v2/ThreadLaunchService.ts",
        "server.ts",
        "ws.ts",
      ] as const;

      for (const lowerEntry of [
        "SkillMutationTarget.ts",
        "SkillOperationJournal.ts",
        "SkillOperationObservation.ts",
        "SkillOperationStartup.ts",
        "SkillOperationExecutor.ts",
        "skillOperationClaims.ts",
        "skillSetupRecovery.ts",
        "skillSetupForward.ts",
        "skillSetupUndo.ts",
        "skillSetup.ts",
        "SkillMutationWorker.ts",
        "GitSkillExcludes.ts",
        "SkillPlacementStore.ts",
        "skillCheckoutWitness.ts",
        "skillCopyDecisions.ts",
        "skillCopyProvenance.ts",
        "skillCopyRecovery.ts",
        "skillCopySteps.ts",
        "skillOperationRepairDecisions.ts",
        "skillOperationRepair.ts",
        "skillMaintenanceDecisions.ts",
      ] as const) {
        const reachable = yield* transitiveImports(path.join(skillsDir, lowerEntry));
        for (const blocked of forbidden) {
          assert.isFalse(
            reachable.has(blocked),
            `${lowerEntry} must not transitively import ${blocked}`,
          );
        }
        assert.deepStrictEqual(
          [...reachable].filter((file) => file.startsWith("orchestration-v2/Adapters/")),
          [],
          `${lowerEntry} must not transitively import orchestration adapters`,
        );
      }

      const targetReachable = yield* transitiveImports(
        path.join(skillsDir, "SkillMutationTarget.ts"),
      );
      assert.isTrue(targetReachable.has("workspace/TaskFolderStore.ts"));
      assert.isTrue(targetReachable.has("orchestration-v2/ProjectStore.ts"));
      assert.isTrue(targetReachable.has("orchestration-v2/ProjectionStore.ts"));
      assert.isTrue(targetReachable.has("vcs/VcsProcess.ts"));

      // Control: the same walker sees the upper modules from SkillMutationSource.
      const sourceReachable = yield* transitiveImports(
        path.join(skillsDir, "SkillMutationSource.ts"),
      );
      assert.isTrue(sourceReachable.has("provider/SkillInventory.ts"));
      assert.isTrue(sourceReachable.has("provider/ActivePrompts.ts"));
      assert.isTrue(sourceReachable.has("skills/SkillMutationTarget.ts"));
    }),
  );

  it.effect(
    "proveSetup inspects neutral parents, worktree exclusion, subdirectory no-Git, and Claude alias / Git state",
    () =>
      Effect.gen(function* () {
        const gitCalls: VcsProcess.VcsProcessInput[] = [];
        const fx = yield* fixture((input) => gitCalls.push(input));
        yield* fx.init(fx.repo);
        yield* fx.fs.remove(fx.path.join(fx.repo, ".agents"), { recursive: true });

        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;

            // Environment neutral proof includes filesystem class.
            const envProof = yield* proofs.proveSetup(SESSION, ENVIRONMENT);
            assert.strictEqual(envProof.scope, "environment");
            assert.deepStrictEqual(envProof.operationClasses, ["filesystem"]);
            assert.strictEqual(envProof.projectId, null);
            assert.strictEqual(envProof.claude, null);

            // Registered owned-Git checkout with Claude inspection.
            const regEmpty = yield* proofs.proveSetup(SESSION, REGISTERED, { includeClaude: true });
            assert.strictEqual(regEmpty.scope, "registered");
            assert.deepStrictEqual(regEmpty.operationClasses, ["filesystem"]);
            assert.strictEqual(regEmpty.git.kind, "owned");
            assert.strictEqual(regEmpty.workspaceRoot, fx.repo);
            assert.deepStrictEqual(regEmpty.parents, [null, null]);
            assert.isNotNull(regEmpty.claude);
            assert.strictEqual(regEmpty.claude.parent, null);
            assert.strictEqual(regEmpty.claude.alias.kind, "absent");
            assert.deepStrictEqual(regEmpty.claude.git, {
              kind: "checked",
              coreSymlinks: true,
              indexStatus: "absent",
              headPresent: false,
            });

            // core.symlinks = false is reported; malformed value fails closed.
            git(fx.repo, "config", "core.symlinks", "false");
            const symlinksOff = yield* proofs.proveSetup(SESSION, REGISTERED, {
              includeClaude: true,
            });
            assert.strictEqual(symlinksOff.claude?.git.kind, "checked");
            if (symlinksOff.claude?.git.kind === "checked") {
              assert.strictEqual(symlinksOff.claude.git.coreSymlinks, false);
            }
            git(fx.repo, "config", "core.symlinks", "not-a-bool");
            yield* expectRefusal(
              proofs.proveSetup(SESSION, REGISTERED, { includeClaude: true }),
              "unreadable",
            );
            git(fx.repo, "config", "--unset", "core.symlinks");

            // Symlink .claude is refused without following.
            const claudeDir = fx.path.join(fx.repo, ".claude");
            const outside = fx.path.join(fx.root, "outside-claude");
            yield* fx.fs.makeDirectory(outside);
            yield* fx.fs.symlink(outside, claudeDir);
            yield* expectRefusal(
              proofs.proveSetup(SESSION, REGISTERED, { includeClaude: true }),
              "symlink",
            );
            // Neutral-only proveSetup does not inspect .claude.
            const neutralOnly = yield* proofs.proveSetup(SESSION, REGISTERED);
            assert.strictEqual(neutralOnly.claude, null);
            yield* fx.fs.remove(claudeDir);

            // .claude/.git is refused as unowned-repository.
            yield* fx.fs.makeDirectory(claudeDir);
            yield* fx.fs.makeDirectory(fx.path.join(claudeDir, ".git"));
            yield* expectRefusal(
              proofs.proveSetup(SESSION, REGISTERED, { includeClaude: true }),
              "unowned-repository",
            );
            yield* fx.fs.remove(fx.path.join(claudeDir, ".git"), { recursive: true });

            // Conflicting real directory at .claude/skills.
            const claudeSkills = fx.path.join(claudeDir, "skills");
            yield* fx.fs.makeDirectory(claudeSkills);
            const conflictDir = yield* proofs.proveSetup(SESSION, REGISTERED, {
              includeClaude: true,
            });
            assert.strictEqual(conflictDir.claude?.alias.kind, "conflict-directory");
            yield* fx.fs.remove(claudeSkills, { recursive: true });

            // Foreign symlink at .claude/skills.
            yield* fx.fs.symlink("../other/skills", claudeSkills);
            const foreign = yield* proofs.proveSetup(SESSION, REGISTERED, { includeClaude: true });
            assert.strictEqual(foreign.claude?.alias.kind, "foreign-link");
            yield* fx.fs.remove(claudeSkills);

            // Untracked matching symlink, then tracked matching (dangling because .agents/skills is absent!).
            yield* fx.fs.symlink("../.agents/skills", claudeSkills);
            const untracked = yield* proofs.proveSetup(SESSION, REGISTERED, {
              includeClaude: true,
            });
            assert.strictEqual(untracked.claude?.alias.kind, "untracked-match");
            git(fx.repo, "add", "--", ".claude/skills");
            const tracked = yield* proofs.proveSetup(SESSION, REGISTERED, { includeClaude: true });
            assert.strictEqual(tracked.claude?.alias.kind, "tracked-match");
            assert.strictEqual(
              tracked.claude?.git.kind === "checked" ? tracked.claude.git.indexStatus : null,
              "matching-alias",
            );

            // Committed then staged deletion leaves headPresent: true while disk & index are absent.
            git(fx.repo, "commit", "-qm", "Track claude alias");
            git(fx.repo, "rm", "-q", "--", ".claude/skills");
            const stagedDelete = yield* proofs.proveSetup(SESSION, REGISTERED, {
              includeClaude: true,
            });
            assert.strictEqual(stagedDelete.claude?.alias.kind, "absent");
            assert.deepStrictEqual(stagedDelete.claude?.git, {
              kind: "checked",
              coreSymlinks: true,
              indexStatus: "absent",
              headPresent: true,
            });

            // Staged incompatible alias (file at .claude/skills).
            yield* fx.fs.makeDirectory(claudeDir, { recursive: true });
            yield* fx.fs.writeFileString(claudeSkills, "not a link");
            git(fx.repo, "add", "--", ".claude/skills");
            const stagedFile = yield* proofs.proveSetup(SESSION, REGISTERED, {
              includeClaude: true,
            });
            assert.strictEqual(stagedFile.claude?.alias.kind, "wrong-type");
            assert.strictEqual(
              stagedFile.claude?.git.kind === "checked" ? stagedFile.claude.git.indexStatus : null,
              "incompatible",
            );

            // Worktree checkout has empty operationClasses and skips Claude/Git proof even if .claude is a file.
            const worktree = fx.path.join(fx.root, "wt-setup");
            git(fx.repo, "worktree", "add", "-q", "-b", "wt-setup-branch", worktree);
            yield* fx.fs.remove(fx.path.join(worktree, ".claude"), {
              recursive: true,
              force: true,
            });
            yield* fx.fs.writeFileString(fx.path.join(worktree, ".claude"), "not a directory");
            fx.rows.thread = { ...fx.rows.thread!, worktreePath: worktree };
            const gitCallsBeforeWorktree = gitCalls.length;
            const wtProof = yield* proofs.proveSetup(SESSION, CHECKOUT, { includeClaude: true });
            assert.strictEqual(wtProof.scope, "worktree");
            assert.deepStrictEqual(wtProof.operationClasses, []);
            assert.deepStrictEqual(wtProof.parents, [null, null]);
            assert.isNull(wtProof.claude);
            assert.strictEqual(gitCalls.length, gitCallsBeforeWorktree);

            // Registered subdirectory of an outer repo has git: none and never invokes Git.
            const sub = fx.path.join(fx.repo, "packages", "sub");
            yield* fx.fs.makeDirectory(sub, { recursive: true });
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: sub };
            const gitCallsBefore = gitCalls.length;
            const subProof = yield* proofs.proveSetup(SESSION, REGISTERED, { includeClaude: true });
            assert.strictEqual(subProof.git.kind, "none");
            assert.strictEqual(subProof.claude?.git.kind, "not-applicable");
            assert.strictEqual(gitCalls.length, gitCallsBefore);
          }),
        );
      }),
  );

  it.effect(
    "proveSetupRecovery verifies recorded boundary and target identity without a session",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.fs.remove(fx.path.join(fx.repo, ".agents"), { recursive: true });
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const initial = yield* proofs.proveSetup(SESSION, REGISTERED);
            const recovered = yield* proofs.proveSetupRecovery({
              kind: "registered",
              projectId: PROJECT,
              boundaryIdentity: initial.boundary.identity,
              targetIdentity: initial.targetIdentity,
            });
            assert.strictEqual(recovered.boundary.path, initial.boundary.path);
            assert.deepStrictEqual(recovered.boundary.identity, initial.boundary.identity);
            assert.strictEqual(recovered.targetIdentity, initial.targetIdentity);

            // Wrong boundary identity fails closed.
            yield* expectRefusal(
              proofs.proveSetupRecovery({
                kind: "registered",
                projectId: PROJECT,
                boundaryIdentity: {
                  dev: initial.boundary.identity.dev,
                  ino: initial.boundary.identity.ino + 1n,
                },
                targetIdentity: initial.targetIdentity,
              }),
              "changed",
            );

            // Deleted project fails closed.
            fx.rows.project = { ...fx.rows.project!, deletedAt: AT };
            yield* expectRefusal(
              proofs.proveSetupRecovery({
                kind: "registered",
                projectId: PROJECT,
                boundaryIdentity: initial.boundary.identity,
                targetIdentity: initial.targetIdentity,
              }),
              "target-unavailable",
            );
          }),
        );
      }),
  );

  it.effect(
    "isolates ownership Git reads from global config and includes while scrubbing ambient config and protocols",
    () =>
      Effect.gen(function* () {
        const gitCalls: VcsProcess.VcsProcessInput[] = [];
        const fx = yield* fixture((input) => gitCalls.push(input));
        yield* fx.init(fx.repo);
        yield* fx.fs.remove(fx.path.join(fx.repo, ".agents"), { recursive: true });

        // Ensure no local core.symlinks key exists in .git/config, and attach an external include setting core.symlinks=false.
        NodeChildProcess.spawnSync("git", [
          "-C",
          fx.repo,
          "config",
          "--local",
          "--unset-all",
          "core.symlinks",
        ]);
        const globalConfigPath = fx.path.join(fx.root, "global.gitconfig");
        const includedConfigPath = fx.path.join(fx.root, "included.gitconfig");
        yield* fx.fs.writeFileString(globalConfigPath, "[core]\n\tsymlinks = false\n");
        yield* fx.fs.writeFileString(includedConfigPath, "[core]\n\tsymlinks = false\n");
        git(fx.repo, "config", "--local", "include.path", includedConfigPath);

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            overrideProcessEnv({
              GIT_CONFIG_GLOBAL: globalConfigPath,
              GIT_CONFIG_PARAMETERS: "'core.symlinks=false'",
            }),
          ),
          (restore) => Effect.sync(restore),
        );

        const nullDevice = (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null";
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            gitCalls.length = 0;

            const isolated = yield* proofs.proveSetup(SESSION, REGISTERED, { includeClaude: true });
            assert.deepStrictEqual(isolated.claude?.git, {
              kind: "checked",
              coreSymlinks: true,
              indexStatus: "absent",
              headPresent: false,
            });

            const ownershipCalls = gitCalls.filter((call) =>
              call.operation.startsWith("SkillMutationTarget.readGit"),
            );
            assert.isAtLeast(ownershipCalls.length, 3);
            for (const call of ownershipCalls) {
              assert.isTrue(
                call.args.includes("core.fsmonitor=false"),
                `${call.operation} disables fsmonitor`,
              );
              assert.isTrue(
                call.args.includes(`core.hooksPath=${nullDevice}`),
                `${call.operation} disables hooks`,
              );
              assert.isTrue(
                call.args.includes("core.pager=cat"),
                `${call.operation} disables pager`,
              );
              assert.strictEqual(call.env?.GIT_CONFIG_GLOBAL, nullDevice, call.operation);
              assert.strictEqual(call.env?.GIT_CONFIG_NOSYSTEM, "1", call.operation);
              assert.strictEqual(call.env?.GIT_OPTIONAL_LOCKS, "0", call.operation);
              assert.strictEqual(call.env?.GIT_NO_LAZY_FETCH, "1", call.operation);
              assert.strictEqual(call.env?.GIT_ALLOW_PROTOCOL, "", call.operation);
              assert.strictEqual(call.env?.GIT_TERMINAL_PROMPT, "0", call.operation);
              assert.strictEqual(call.env?.GIT_PAGER, "cat", call.operation);
              assert.strictEqual(call.env?.PAGER, "cat", call.operation);
              assert.isTrue(
                "GIT_CONFIG" in (call.env ?? {}) && call.env?.GIT_CONFIG === undefined,
                `${call.operation} scrubs GIT_CONFIG`,
              );
              assert.isTrue(
                "GIT_CONFIG_PARAMETERS" in (call.env ?? {}) &&
                  call.env?.GIT_CONFIG_PARAMETERS === undefined,
                `${call.operation} scrubs GIT_CONFIG_PARAMETERS`,
              );
              assert.isTrue(
                "GIT_CONFIG_COUNT" in (call.env ?? {}) && call.env?.GIT_CONFIG_COUNT === undefined,
                `${call.operation} scrubs GIT_CONFIG_COUNT`,
              );
              assert.isTrue(
                "GIT_EXTERNAL_DIFF" in (call.env ?? {}) &&
                  call.env?.GIT_EXTERNAL_DIFF === undefined,
                `${call.operation} scrubs GIT_EXTERNAL_DIFF`,
              );
            }

            const coreSymlinksCall = ownershipCalls.find(
              (call) => call.operation === "SkillMutationTarget.readGitCoreSymlinks",
            );
            assert.isDefined(coreSymlinksCall);
            assert.isTrue(coreSymlinksCall?.args.includes("--local"));
            assert.isTrue(coreSymlinksCall?.args.includes("--no-includes"));

            // Local core.symlinks = false is still honored.
            git(fx.repo, "config", "--local", "core.symlinks", "false");
            const localFalse = yield* proofs.proveSetup(SESSION, REGISTERED, {
              includeClaude: true,
            });
            assert.strictEqual(
              localFalse.claude?.git.kind === "checked" ? localFalse.claude.git.coreSymlinks : null,
              false,
            );
          }),
        );
      }),
  );

  it.effect(
    "classifies mutation-only structural refusals strictly without consulting outer Git index and exposes link-requires-owned-git",
    () =>
      Effect.gen(function* () {
        const reads: VcsProcess.VcsProcessInput[] = [];
        const fx = yield* fixture((request) => reads.push(request));
        yield* fx.init(fx.repo);
        const wt = yield* fx.worktree("linked-sub");
        const sub = fx.path.join(fx.repo, "packages", "sub");
        const wtSub = fx.path.join(wt.cwd, "packages", "sub");
        const wtOther = fx.path.join(wt.cwd, "packages", "other");
        const plainDir = fx.path.join(fx.root, "plain-project");
        const symlinkGitDir = fx.path.join(fx.root, "symlink-git-project");
        for (const dir of [sub, wtSub, wtOther, plainDir, symlinkGitDir]) {
          yield* fx.fs.makeDirectory(fx.neutral(dir), { recursive: true });
        }
        yield* fx.fs.symlink(fx.path.join(fx.repo, ".git"), fx.path.join(symlinkGitDir, ".git"));

        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;

            // Symlink .git stays generic unowned-repository rather than registered-git-file.
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: symlinkGitDir };
            yield* expectRefusal(
              proofs.proveDestination(SESSION, REGISTERED, "a"),
              "unowned-repository",
            );

            // Registered subdirectory proves with git:none for Copy, and fails Link preflight with link-requires-owned-git.
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: sub };
            const subCopyTarget = yield* proofs.proveDestination(SESSION, REGISTERED, "a");
            assert.deepStrictEqual(subCopyTarget.git, { kind: "none", reason: "no-repository" });
            const linkCheckSub = proofs.proveLinkPreflight(subCopyTarget);
            assert.isTrue(Result.isFailure(linkCheckSub));
            if (Result.isFailure(linkCheckSub)) {
              assert.strictEqual(linkCheckSub.failure.reason, "link-requires-owned-git");
            }

            // Plain non-Git folder also refuses Link preflight with link-requires-owned-git.
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: plainDir };
            const plainTarget = yield* proofs.proveDestination(SESSION, REGISTERED, "a");
            const linkCheckPlain = proofs.proveLinkPreflight(plainTarget);
            assert.isTrue(Result.isFailure(linkCheckPlain));
            if (Result.isFailure(linkCheckPlain)) {
              assert.strictEqual(linkCheckPlain.failure.reason, "link-requires-owned-git");
            }

            // Environment and owned-Git project targets pass Link preflight.
            const envTarget = yield* proofs.proveDestination(SESSION, { kind: "environment" }, "a");
            assert.isTrue(Result.isSuccess(proofs.proveLinkPreflight(envTarget)));
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: fx.repo };
            const ownedTarget = yield* proofs.proveDestination(SESSION, REGISTERED, "a");
            assert.isTrue(Result.isSuccess(proofs.proveLinkPreflight(ownedTarget)));

            // Subdirectory worktree with mismatched relative path or broken backlink keeps generic wrong-checkout.
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: sub };
            fx.rows.thread = { ...fx.rows.thread!, worktreePath: wtOther };
            yield* expectRefusal(proofs.proveDestination(SESSION, CHECKOUT, "a"), "wrong-checkout");

            fx.rows.thread = { ...fx.rows.thread!, worktreePath: wtSub };
            yield* expectRefusal(
              proofs.proveDestination(SESSION, CHECKOUT, "a"),
              "subdirectory-worktree",
            );
            // Break the worktree backlink: cannot positively prove subdirectory-worktree -> generic wrong-checkout.
            const wtGitFile = yield* fx.fs.readFileString(fx.path.join(wt.cwd, ".git"));
            const wtGitDir = wtGitFile.replace(/^gitdir:\s*/u, "").trim();
            yield* fx.fs.writeFileString(fx.path.join(wtGitDir, "gitdir"), "/nonexistent/.git\n");
            yield* expectRefusal(proofs.proveDestination(SESSION, CHECKOUT, "a"), "wrong-checkout");

            // Structural refusal diagnosis never spawns Git or reads the outer Git index.
            assert.lengthOf(reads, 0);
          }),
        );
      }),
  );

  it.effect(
    "proves destination recovery without a session and rejects changed identity, deleted project, or fallback",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.init(fx.repo);
        const wt = yield* fx.worktree("recover-wt");
        yield* fx.fs.writeFileString(fx.path.join(wt.gitDir, T3_WORKTREE_MARKER), "t3\n");
        yield* fx.fs.makeDirectory(fx.neutral(wt.cwd), { recursive: true });

        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            fx.rows.thread = { ...fx.rows.thread!, worktreePath: wt.cwd };

            const proved = yield* proofs.proveDestination(SESSION, CHECKOUT, "demo");
            assert.strictEqual(proved.scope, "worktree");
            assert.strictEqual(proved.workspaceRoot, fx.repo);
            assert.strictEqual(proved.git.kind, "owned");
            assert.isDefined(proved.checkoutWitness);
            if (proved.git.kind !== "owned" || proved.checkoutWitness === undefined) return;
            const witness = proved.checkoutWitness;

            const recovered = yield* proofs.proveDestinationRecovery(
              witness,
              proved.targetIdentity,
              "demo",
            );
            assert.strictEqual(recovered.targetIdentity, proved.targetIdentity);
            assert.deepStrictEqual(recovered.entry, { kind: "absent" });

            // Foreign symlink at leaf is observed (observeLink: true) rather than failing proof.
            yield* fx.fs.symlink(fx.root, fx.path.join(fx.neutral(wt.cwd), "demo"));
            const withForeignLink = yield* proofs.proveDestinationRecovery(
              witness,
              proved.targetIdentity,
              "demo",
            );
            assert.strictEqual(withForeignLink.entry.kind, "present");
            if (withForeignLink.entry.kind === "present") {
              assert.strictEqual(withForeignLink.entry.type, "SymbolicLink");
            }
            yield* fx.fs.remove(fx.path.join(fx.neutral(wt.cwd), "demo"));

            // Changed boundary identity fails with changed.
            yield* expectRefusal(
              proofs.proveDestinationRecovery(
                {
                  ...witness,
                  boundaryIdentity: {
                    dev: witness.boundaryIdentity.dev,
                    ino: (BigInt(witness.boundaryIdentity.ino) + 1n).toString(),
                  },
                },
                proved.targetIdentity,
                "demo",
              ),
              "changed",
            );

            // Thread without a worktree resolves to registered scope while preserving thread binding in recovery.
            fx.rows.thread = { ...fx.rows.thread!, worktreePath: null };
            const noWtProved = yield* proofs.proveDestination(SESSION, CHECKOUT, "demo");
            assert.strictEqual(noWtProved.scope, "registered");
            assert.deepStrictEqual(noWtProved.checkoutWitness?.requested, CHECKOUT);
            const noWtRecovered = yield* proofs.proveDestinationRecovery(
              noWtProved.checkoutWitness!,
              noWtProved.targetIdentity,
              "demo",
            );
            assert.strictEqual(noWtRecovered.targetIdentity, noWtProved.targetIdentity);
            // Switching the thread onto a worktree or deleting it invalidates recovery.
            fx.rows.thread = { ...fx.rows.thread!, worktreePath: wt.cwd };
            yield* expectRefusal(
              proofs.proveDestinationRecovery(
                noWtProved.checkoutWitness!,
                noWtProved.targetIdentity,
                "demo",
              ),
              "changed",
            );
            fx.rows.thread = {
              ...fx.rows.thread!,
              worktreePath: null,
              deletedAt: DateTime.makeUnsafe(AT),
            };
            yield* expectRefusal(
              proofs.proveDestinationRecovery(
                noWtProved.checkoutWitness!,
                noWtProved.targetIdentity,
                "demo",
              ),
              "wrong-checkout",
            );
            fx.rows.thread = { ...fx.rows.thread!, worktreePath: wt.cwd, deletedAt: null };

            // Cleaned-up worktree fails with checkout-fallback (never falls back to registered).
            yield* fx.fs.remove(wt.cwd, { recursive: true });
            yield* expectRefusal(
              proofs.proveDestinationRecovery(witness, proved.targetIdentity, "demo"),
              "checkout-fallback",
            );

            // Deleted project fails with target-unavailable.
            fx.rows.project = { ...fx.rows.project!, deletedAt: "2026-12-01T00:00:00.000Z" };
            yield* expectRefusal(
              proofs.proveDestinationRecovery(witness, proved.targetIdentity, "demo"),
              "target-unavailable",
            );
          }),
        );
      }),
  );

  it.effect(
    "detects case-folded sibling occupancy in proveDestination even when lstat misses the requested spelling (R-70)",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        const siblingDir = yield* fx.skill(fx.repo, "Example");
        const siblingContentBefore = yield* fx.fs.readFileString(
          fx.path.join(siblingDir, "SKILL.md"),
        );
        const neutralDir = fx.neutral(fx.repo);
        const requestedPath = fx.path.join(neutralDir, "example");
        const missingPath = fx.path.join(neutralDir, "__missing_r70_probe__");

        // Simulate a case-sensitive filesystem deterministically on macOS APFS: lstat("example") misses
        // while readDirectory lists "Example" and lstat("Example") succeeds.
        const caseSensitiveFs: FileSystem.FileSystem = {
          ...fx.fs,
          lstat: (targetPath) =>
            targetPath === requestedPath ? fx.fs.lstat(missingPath) : fx.fs.lstat(targetPath),
        };

        yield* fx
          .use(
            Effect.gen(function* () {
              const proofs = yield* Target.SkillMutationTarget;
              const proved = yield* proofs.proveDestination(SESSION, REGISTERED, "example", {
                observeLink: true,
              });
              assert.strictEqual(proved.entry.kind, "present");
              assert.strictEqual(proved.leaf, "Example");
              assert.deepStrictEqual(proved.operationClasses, []);
            }),
          )
          .pipe(Effect.provideService(FileSystem.FileSystem, caseSensitiveFs));

        assert.strictEqual(
          yield* fx.fs.readFileString(fx.path.join(siblingDir, "SKILL.md")),
          siblingContentBefore,
        );
      }),
  );

  it.effect(
    "proveOwnedDestination grants filesystem authority only when recorded checkout and owned directory identity match",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.init(fx.repo);
        const skillDir = yield* fx.skill(fx.repo, "Owned-Copy");
        const skillStat = yield* fx.fs.lstat(skillDir);
        const ownedIdentity = { dev: skillStat.dev, ino: Option.getOrThrow(skillStat.ino) };

        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            // Obtain recorded checkout witness from an absent sibling probe.
            const absentProbe = yield* proofs.proveDestination(SESSION, REGISTERED, "other-leaf", {
              observeLink: true,
            });
            const witness = absentProbe.checkoutWitness!;

            // Exact owned directory grants filesystem class, whereas proveDestination denies occupied leaves.
            const arbitraryOccupied = yield* proofs.proveDestination(
              SESSION,
              REGISTERED,
              "Owned-Copy",
              { observeLink: true },
            );
            assert.deepStrictEqual(arbitraryOccupied.operationClasses, []);

            const owned = yield* proofs.proveOwnedDestination(
              SESSION,
              witness,
              "Owned-Copy",
              ownedIdentity,
            );
            assert.strictEqual(owned.entry.kind, "present");
            assert.strictEqual(owned.leaf, "Owned-Copy");
            assert.deepStrictEqual(owned.operationClasses, ["filesystem"]);

            // Different expected identity (replacement) yields empty operationClasses without failing.
            const replaced = yield* proofs.proveOwnedDestination(SESSION, witness, "Owned-Copy", {
              dev: ownedIdentity.dev,
              ino: ownedIdentity.ino + 1n,
            });
            assert.strictEqual(replaced.entry.kind, "present");
            assert.deepStrictEqual(replaced.operationClasses, []);

            // Absent leaf yields absent entry and empty operationClasses.
            const absent = yield* proofs.proveOwnedDestination(
              SESSION,
              witness,
              "Missing-Copy",
              ownedIdentity,
            );
            assert.strictEqual(absent.entry.kind, "absent");
            assert.deepStrictEqual(absent.operationClasses, []);

            // Symlink at leaf is observed without following and receives empty operationClasses.
            const symlinkPath = fx.path.join(fx.neutral(fx.repo), "Symlink-Copy");
            yield* fx.fs.symlink(skillDir, symlinkPath);
            const symlinkStat = yield* fx.fs.lstat(symlinkPath);
            const symlinkId = { dev: symlinkStat.dev, ino: Option.getOrThrow(symlinkStat.ino) };
            const symlinked = yield* proofs.proveOwnedDestination(
              SESSION,
              witness,
              "Symlink-Copy",
              symlinkId,
            );
            assert.strictEqual(symlinked.entry.kind, "present");
            if (symlinked.entry.kind === "present") {
              assert.strictEqual(symlinked.entry.type, "SymbolicLink");
            }
            assert.deepStrictEqual(symlinked.operationClasses, []);

            // Changed boundary identity in witness refuses with changed.
            yield* expectRefusal(
              proofs.proveOwnedDestination(
                SESSION,
                { ...witness, boundaryIdentity: { dev: "999999", ino: "999999" } },
                "Owned-Copy",
                ownedIdentity,
              ),
              "changed",
            );
          }),
        );
      }),
  );

  it.effect(
    "proveDestinationRecoveryOrGone and proveRepairDestination positively prove gone checkouts and refuse replacements, symlink ancestors, unreadable parents, detached volumes, and protected paths (C4 part 3)",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.init(fx.repo);
        yield* fx.fs.makeDirectory(fx.path.join(fx.root, "worktrees"), { recursive: true });
        const wt = yield* fx.worktree("worktrees/wt-gone", fx.repo);
        yield* fx.fs.makeDirectory(fx.neutral(wt.cwd), { recursive: true });
        yield* fx.fs.makeDirectory(fx.neutral(fx.repo), { recursive: true });
        yield* fx.fs.makeDirectory(fx.neutral(fx.home), { recursive: true });
        fx.rows.thread = { ...fx.rows.thread!, worktreePath: wt.cwd, deletedAt: null };

        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;

            const wtProved = yield* proofs.proveDestination(SESSION, CHECKOUT, "demo");
            const wtWitness = wtProved.checkoutWitness!;
            const regProved = yield* proofs.proveDestination(SESSION, REGISTERED, "demo");
            const regWitness = regProved.checkoutWitness!;
            const envProved = yield* proofs.proveDestination(
              SESSION,
              { kind: "environment" },
              "demo",
            );
            const envWitness = envProved.checkoutWitness!;

            // 1. Present checkout returns { kind: "present" }.
            const presentRes = yield* proofs.proveRepairDestination(
              SESSION,
              wtWitness,
              wtProved.targetIdentity,
              "demo",
            );
            assert.strictEqual(presentRes.kind, "present");

            // Authority gate enforced on proveRepairDestination.
            yield* expectRefusal(
              proofs.proveRepairDestination(
                { ...SESSION, authority: "viewer" },
                wtWitness,
                wtProved.targetIdentity,
                "demo",
              ),
              "team-host",
            );
            yield* expectRefusal(
              proofs.proveRepairDestination(
                { ...SESSION, scopes: [] },
                wtWitness,
                wtProved.targetIdentity,
                "demo",
              ),
              "scope-required",
            );

            // 2. Missing .agents/skills inside still-present checkout is parent-missing, NEVER verified-gone!
            yield* fx.fs.remove(fx.neutral(wt.cwd), { recursive: true });
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
              "parent-missing",
            );

            // Pre-create replacement staging directory before removing wt.cwd so ext4 cannot reuse the deleted inode in step 6.
            const wtReplacementStaging = fx.path.join(fx.root, "wt-gone-replacement-staging");
            yield* fx.fs.makeDirectory(wtReplacementStaging, { recursive: true });
            // 3. Delete worktree directory -> verified-gone with active thread AND with deleted thread.
            yield* fx.fs.remove(wt.cwd, { recursive: true });
            const wtGoneActive = yield* proofs.proveDestinationRecoveryOrGone(
              wtWitness,
              wtProved.targetIdentity,
              "demo",
            );
            assert.strictEqual(wtGoneActive.kind, "verified-gone");
            if (wtGoneActive.kind === "verified-gone") {
              assert.strictEqual(wtGoneActive.boundaryPath, wtWitness.boundaryPath);
              assert.strictEqual(wtGoneActive.missingPath, wtWitness.boundaryPath);
            }

            fx.rows.thread = {
              ...fx.rows.thread!,
              deletedAt: DateTime.makeUnsafe(AT),
            };
            const wtGoneDeletedThread = yield* proofs.proveDestinationRecoveryOrGone(
              wtWitness,
              wtProved.targetIdentity,
              "demo",
            );
            assert.strictEqual(wtGoneDeletedThread.kind, "verified-gone");
            fx.rows.thread = { ...fx.rows.thread!, deletedAt: null };

            // 4. Detached-volume witness (boundaryIdentity.dev differs from containing directory dev) -> target-unavailable.
            const detachedWitness = {
              ...wtWitness,
              boundaryIdentity: {
                dev: (BigInt(wtWitness.boundaryIdentity.dev) + 999n).toString(),
                ino: wtWitness.boundaryIdentity.ino,
              },
            };
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(
                detachedWitness,
                wtProved.targetIdentity,
                "demo",
              ),
              "target-unavailable",
            );

            // 5. Repointed active project workspaceRoot refuses target-unavailable.
            const originalWorkspaceRoot = fx.rows.project!.workspaceRoot;
            fx.rows.project = {
              ...fx.rows.project!,
              workspaceRoot: fx.path.join(fx.root, "other-repo"),
            };
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
              "target-unavailable",
            );
            fx.rows.project = { ...fx.rows.project!, workspaceRoot: originalWorkspaceRoot };

            // 6. Replacement directory inode at wt.cwd MUST refuse changed, NEVER verified-gone.
            yield* fx.fs.rename(wtReplacementStaging, wt.cwd);
            assert.notStrictEqual(
              Option.getOrThrow((yield* fx.fs.lstat(wt.cwd)).ino).toString(),
              wtWitness.boundaryIdentity.ino,
            );
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
              "changed",
            );
            yield* fx.fs.remove(wt.cwd, { recursive: true });

            // 7. File or symlink at wt.cwd MUST refuse changed.
            yield* fx.fs.writeFileString(wt.cwd, "not-a-checkout");
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
              "changed",
            );
            yield* fx.fs.remove(wt.cwd);

            const decoyDir = fx.path.join(fx.root, "decoy-dir");
            yield* fx.fs.makeDirectory(decoyDir, { recursive: true });
            yield* fx.fs.symlink(decoyDir, wt.cwd);
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
              "changed",
            );
            yield* fx.fs.remove(wt.cwd);

            // 8. Switched symlink ancestor pointing to an empty directory MUST refuse changed.
            const wtContainer = fx.path.dirname(wt.cwd);
            const wtContainerBackup = `${wtContainer}-backup`;
            yield* fx.fs.rename(wtContainer, wtContainerBackup);
            yield* fx.fs.symlink(decoyDir, wtContainer);
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
              "changed",
            ).pipe(
              Effect.ensuring(
                fx.fs
                  .remove(wtContainer)
                  .pipe(
                    Effect.andThen(fx.fs.rename(wtContainerBackup, wtContainer)),
                    Effect.ignore,
                  ),
              ),
            );

            // 9. Denied (0o000) or execute-only unreadable (0o111) containing directory refuses unreadable (non-root POSIX).
            const hostPlatform = yield* HostProcess.Platform;
            if (
              hostPlatform !== "win32" &&
              typeof process.getuid === "function" &&
              process.getuid() !== 0
            ) {
              for (const mode of [0o000, 0o111] as const) {
                yield* fx.fs.chmod(wtContainer, mode);
                yield* expectRefusal(
                  proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
                  "unreadable",
                ).pipe(Effect.ensuring(fx.fs.chmod(wtContainer, 0o755).pipe(Effect.ignore)));
              }
            }

            // 10. Protected path in witness refuses protected.
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(
                {
                  ...wtWitness,
                  boundaryPath: fx.path.join(fx.baseDir, "userdata", "missing-checkout"),
                },
                wtProved.targetIdentity,
                "demo",
              ),
              "protected",
            );

            // 11. Deleted registered checkout -> verified-gone (even if project row is also marked deleted).
            yield* fx.fs.remove(fx.repo, { recursive: true });
            const regGone = yield* proofs.proveDestinationRecoveryOrGone(
              regWitness,
              regProved.targetIdentity,
              "demo",
            );
            assert.strictEqual(regGone.kind, "verified-gone");

            fx.rows.project = { ...fx.rows.project!, deletedAt: AT };
            const regGoneDeletedProject = yield* proofs.proveDestinationRecoveryOrGone(
              regWitness,
              regProved.targetIdentity,
              "demo",
            );
            assert.strictEqual(regGoneDeletedProject.kind, "verified-gone");

            // 12. Deleted environment root -> verified-gone.
            yield* fx.fs.remove(fx.home, { recursive: true });
            const envGone = yield* proofs.proveDestinationRecoveryOrGone(
              envWitness,
              envProved.targetIdentity,
              "demo",
            );
            assert.strictEqual(envGone.kind, "verified-gone");
          }),
        );
      }),
  );

  it.effect(
    "proves present-unregistered when recorded boundary identity still exists on disk but registration no longer resolves, while replacement inodes stay changed (R-90)",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.init(fx.repo);
        yield* fx.fs.makeDirectory(fx.path.join(fx.root, "worktrees"), { recursive: true });
        const wt = yield* fx.worktree("worktrees/wt-unreg", fx.repo);
        const wtOther = yield* fx.worktree("worktrees/wt-other", fx.repo);
        const otherRepo = fx.path.join(fx.root, "other-repo");
        yield* fx.init(otherRepo);
        yield* fx.fs.makeDirectory(fx.neutral(wt.cwd), { recursive: true });
        yield* fx.fs.makeDirectory(fx.neutral(wtOther.cwd), { recursive: true });
        yield* fx.fs.makeDirectory(fx.neutral(fx.repo), { recursive: true });
        yield* fx.fs.makeDirectory(fx.neutral(otherRepo), { recursive: true });
        fx.rows.thread = { ...fx.rows.thread!, worktreePath: wt.cwd, deletedAt: null };

        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const wtProved = yield* proofs.proveDestination(SESSION, CHECKOUT, "demo");
            const wtWitness = wtProved.checkoutWitness!;
            const regProved = yield* proofs.proveDestination(SESSION, REGISTERED, "demo");
            const regWitness = regProved.checkoutWitness!;
            const envProved = yield* proofs.proveDestination(SESSION, ENVIRONMENT, "demo");
            const envWitness = envProved.checkoutWitness!;

            const savedProject = fx.rows.project!;
            const savedThread = fx.rows.thread!;

            // Prove a registered-scope witness requested through a thread (worktreePath: null).
            fx.rows.thread = { ...savedThread, worktreePath: null };
            const threadRootProved = yield* proofs.proveDestination(SESSION, CHECKOUT, "demo");
            assert.strictEqual(threadRootProved.scope, "registered");
            assert.strictEqual(threadRootProved.targetIdentity, regProved.targetIdentity);
            const threadRootWitness = threadRootProved.checkoutWitness!;
            fx.rows.thread = savedThread;

            // Table of who registers the directory x what happened to it -> proof kind (R-90 / A.29).
            const matrix: ReadonlyArray<{
              readonly label: string;
              readonly witness: NonNullable<Target.ProvedTarget["checkoutWitness"]>;
              readonly targetIdentity: Target.ProvedTarget["targetIdentity"];
              readonly project: typeof fx.rows.project | null;
              readonly thread: typeof fx.rows.thread | null;
              readonly expected: Target.RepairDestinationProof["kind"];
            }> = [
              // Project registered root (requested directly via registered)
              {
                label: "registered-direct / active",
                witness: regWitness,
                targetIdentity: regProved.targetIdentity,
                project: savedProject,
                thread: savedThread,
                expected: "present",
              },
              {
                label: "registered-direct / project soft-deleted",
                witness: regWitness,
                targetIdentity: regProved.targetIdentity,
                project: { ...savedProject, deletedAt: AT },
                thread: savedThread,
                expected: "present-unregistered",
              },
              {
                label: "registered-direct / project hard-deleted",
                witness: regWitness,
                targetIdentity: regProved.targetIdentity,
                project: null,
                thread: savedThread,
                expected: "present-unregistered",
              },
              {
                label: "registered-direct / project repointed",
                witness: regWitness,
                targetIdentity: regProved.targetIdentity,
                project: { ...savedProject, workspaceRoot: otherRepo },
                thread: savedThread,
                expected: "present-unregistered",
              },
              // Project registered root (requested through a root thread: project is the registration)
              {
                label: "registered-via-thread / thread active on root",
                witness: threadRootWitness,
                targetIdentity: threadRootProved.targetIdentity,
                project: savedProject,
                thread: { ...savedThread, worktreePath: null },
                expected: "present",
              },
              {
                label: "registered-via-thread / thread soft-deleted",
                witness: threadRootWitness,
                targetIdentity: threadRootProved.targetIdentity,
                project: savedProject,
                thread: { ...savedThread, worktreePath: null, deletedAt: DateTime.makeUnsafe(AT) },
                expected: "present",
              },
              {
                label: "registered-via-thread / thread hard-deleted",
                witness: threadRootWitness,
                targetIdentity: threadRootProved.targetIdentity,
                project: savedProject,
                thread: null,
                expected: "present",
              },
              {
                label: "registered-via-thread / thread moved to worktree",
                witness: threadRootWitness,
                targetIdentity: threadRootProved.targetIdentity,
                project: savedProject,
                thread: { ...savedThread, worktreePath: wt.cwd },
                expected: "present",
              },
              {
                label: "registered-via-thread / thread moved to other project",
                witness: threadRootWitness,
                targetIdentity: threadRootProved.targetIdentity,
                project: savedProject,
                thread: { ...savedThread, projectId: ProjectId.make("other-project") },
                expected: "present",
              },
              {
                label: "registered-via-thread / project soft-deleted",
                witness: threadRootWitness,
                targetIdentity: threadRootProved.targetIdentity,
                project: { ...savedProject, deletedAt: AT },
                thread: { ...savedThread, worktreePath: null },
                expected: "present-unregistered",
              },
              {
                label: "registered-via-thread / project hard-deleted",
                witness: threadRootWitness,
                targetIdentity: threadRootProved.targetIdentity,
                project: null,
                thread: { ...savedThread, worktreePath: null },
                expected: "present-unregistered",
              },
              {
                label: "registered-via-thread / project repointed",
                witness: threadRootWitness,
                targetIdentity: threadRootProved.targetIdentity,
                project: { ...savedProject, workspaceRoot: otherRepo },
                thread: { ...savedThread, worktreePath: null },
                expected: "present-unregistered",
              },
              // Thread worktree (thread is the registration, anchored in project)
              {
                label: "worktree / thread and project active",
                witness: wtWitness,
                targetIdentity: wtProved.targetIdentity,
                project: savedProject,
                thread: savedThread,
                expected: "present",
              },
              {
                label: "worktree / thread soft-deleted",
                witness: wtWitness,
                targetIdentity: wtProved.targetIdentity,
                project: savedProject,
                thread: { ...savedThread, deletedAt: DateTime.makeUnsafe(AT) },
                expected: "present-unregistered",
              },
              {
                label: "worktree / thread hard-deleted",
                witness: wtWitness,
                targetIdentity: wtProved.targetIdentity,
                project: savedProject,
                thread: null,
                expected: "present-unregistered",
              },
              {
                label: "worktree / thread repointed to other worktree",
                witness: wtWitness,
                targetIdentity: wtProved.targetIdentity,
                project: savedProject,
                thread: { ...savedThread, worktreePath: wtOther.cwd },
                expected: "present-unregistered",
              },
              {
                label: "worktree / thread repointed to null (root)",
                witness: wtWitness,
                targetIdentity: wtProved.targetIdentity,
                project: savedProject,
                thread: { ...savedThread, worktreePath: null },
                expected: "present-unregistered",
              },
              {
                label: "worktree / thread moved to other project",
                witness: wtWitness,
                targetIdentity: wtProved.targetIdentity,
                project: savedProject,
                thread: { ...savedThread, projectId: ProjectId.make("other-project") },
                expected: "present-unregistered",
              },
              {
                label: "worktree / project soft-deleted",
                witness: wtWitness,
                targetIdentity: wtProved.targetIdentity,
                project: { ...savedProject, deletedAt: AT },
                thread: savedThread,
                expected: "present-unregistered",
              },
              {
                label: "worktree / project hard-deleted",
                witness: wtWitness,
                targetIdentity: wtProved.targetIdentity,
                project: null,
                thread: savedThread,
                expected: "present-unregistered",
              },
              {
                label: "worktree / project repointed",
                witness: wtWitness,
                targetIdentity: wtProved.targetIdentity,
                project: { ...savedProject, workspaceRoot: otherRepo },
                thread: savedThread,
                expected: "present-unregistered",
              },
              // Environment (never present-unregistered while home exists)
              {
                label: "environment / home present",
                witness: envWitness,
                targetIdentity: envProved.targetIdentity,
                project: null,
                thread: null,
                expected: "present",
              },
            ];

            for (const row of matrix) {
              fx.rows.project = row.project;
              fx.rows.thread = row.thread;
              const proof = yield* proofs.proveDestinationRecoveryOrGone(
                row.witness,
                row.targetIdentity,
                "demo",
              );
              assert.strictEqual(proof.kind, row.expected, row.label);
            }
            fx.rows.project = savedProject;
            fx.rows.thread = savedThread;

            // R-89 (A.29): failed lookup of a thread's worktree path refuses unreadable, NEVER present-unregistered.
            const loopA = fx.path.join(fx.root, "wt-loop-a");
            const loopB = fx.path.join(fx.root, "wt-loop-b");
            yield* fx.fs.symlink(loopB, loopA);
            yield* fx.fs.symlink(loopA, loopB);
            fx.rows.thread = { ...savedThread, worktreePath: loopA };
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
              "unreadable",
            );
            const blockingFile = fx.path.join(fx.root, "not-a-dir-file");
            yield* fx.fs.writeFileString(blockingFile, "not a dir\n");
            fx.rows.thread = {
              ...savedThread,
              worktreePath: fx.path.join(blockingFile, "nested-wt"),
            };
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
              "unreadable",
            );
            const hostPlatform = yield* HostProcess.Platform;
            if (
              hostPlatform !== "win32" &&
              typeof process.getuid === "function" &&
              process.getuid() !== 0
            ) {
              const deniedDir = fx.path.join(fx.root, "denied-wt-parent");
              yield* fx.fs.makeDirectory(deniedDir, { recursive: true });
              yield* fx.fs.chmod(deniedDir, 0o000);
              fx.rows.thread = {
                ...savedThread,
                worktreePath: fx.path.join(deniedDir, "nested-wt"),
              };
              yield* expectRefusal(
                proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
                "unreadable",
              ).pipe(Effect.ensuring(fx.fs.chmod(deniedDir, 0o755).pipe(Effect.ignore)));
            }
            fx.rows.thread = savedThread;

            // Negative: boundary replaced by a different directory inode stays changed even while thread/project is deleted.
            fx.rows.project = null;
            fx.rows.thread = null;
            const wtReplacedStaging = fx.path.join(fx.root, "worktrees", "wt-unreg-replacement");
            yield* fx.fs.makeDirectory(wtReplacedStaging, { recursive: true });
            yield* fx.fs.remove(wt.cwd, { recursive: true });
            yield* fx.fs.rename(wtReplacedStaging, wt.cwd);
            yield* expectRefusal(
              proofs.proveDestinationRecoveryOrGone(wtWitness, wtProved.targetIdentity, "demo"),
              "changed",
            );
          }),
        );
      }),
  );

  it.effect(
    "proves verified-gone for moved checkout, replaced parent, and moved .git without full readDirectory of the container (R-91)",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture();
        yield* fx.init(fx.repo);
        const wtContainer = fx.path.join(fx.root, "worktrees");
        yield* fx.fs.makeDirectory(wtContainer, { recursive: true });
        const wt = yield* fx.worktree("worktrees/wt-r91", fx.repo);
        yield* fx.fs.makeDirectory(fx.neutral(wt.cwd), { recursive: true });
        fx.rows.thread = { ...fx.rows.thread!, worktreePath: wt.cwd, deletedAt: null };

        let wtWitness!: NonNullable<Target.ProvedTarget["checkoutWitness"]>;
        let wtTargetId!: Target.ProvedTarget["targetIdentity"];
        yield* fx.use(
          Effect.gen(function* () {
            const proofs = yield* Target.SkillMutationTarget;
            const wtProved = yield* proofs.proveDestination(SESSION, CHECKOUT, "demo");
            wtWitness = wtProved.checkoutWitness!;
            wtTargetId = wtProved.targetIdentity;
          }),
        );

        // Wrap FileSystem so full fs.readDirectory on wtContainer throws if ever called by verifyCheckoutGone.
        let containerReadDirectoryCalls = 0;
        const noContainerReadDirFs: FileSystem.FileSystem = {
          ...fx.fs,
          readDirectory: (targetPath, options) => {
            if (targetPath === wtContainer) {
              containerReadDirectoryCalls += 1;
              return Effect.die(
                new Error(`unexpected unbounded fs.readDirectory on container ${targetPath}`),
              );
            }
            return fx.fs.readDirectory(targetPath, options);
          },
        };

        yield* fx
          .use(
            Effect.gen(function* () {
              const proofs = yield* Target.SkillMutationTarget;

              // Probe 1: checkout renamed in place -> verified-gone (bounded readability check, no readDirectory).
              const movedWt = fx.path.join(wtContainer, "wt-r91-moved");
              yield* fx.fs.rename(wt.cwd, movedWt);
              const movedRes = yield* proofs.proveDestinationRecoveryOrGone(
                wtWitness,
                wtTargetId,
                "demo",
              );
              assert.strictEqual(movedRes.kind, "verified-gone");
              assert.strictEqual(containerReadDirectoryCalls, 0);
              yield* fx.fs.rename(movedWt, wt.cwd);

              // Probe 2: parent directory renamed away and replaced by fresh empty directory -> verified-gone.
              const oldContainer = fx.path.join(fx.root, "worktrees-old");
              yield* fx.fs.rename(wtContainer, oldContainer);
              yield* fx.fs.makeDirectory(wtContainer, { recursive: true });
              const replacedParentRes = yield* proofs.proveDestinationRecoveryOrGone(
                wtWitness,
                wtTargetId,
                "demo",
              );
              assert.strictEqual(replacedParentRes.kind, "verified-gone");
              assert.strictEqual(containerReadDirectoryCalls, 0);
              yield* fx.fs.remove(wtContainer, { recursive: true });
              yield* fx.fs.rename(oldContainer, wtContainer);

              // Probe 3a: worktree and repository .git both moved aside -> verified-gone.
              const gitDir = fx.path.join(fx.repo, ".git");
              const movedGitDir = fx.path.join(fx.root, "repo-git-moved");
              yield* fx.fs.rename(wt.cwd, movedWt);
              yield* fx.fs.rename(gitDir, movedGitDir);
              const movedBothRes = yield* proofs.proveDestinationRecoveryOrGone(
                wtWitness,
                wtTargetId,
                "demo",
              );
              assert.strictEqual(movedBothRes.kind, "verified-gone");
              assert.strictEqual(containerReadDirectoryCalls, 0);

              // Probe 3b: .git replaced by a new directory -> changed.
              yield* fx.fs.makeDirectory(gitDir, { recursive: true });
              yield* expectRefusal(
                proofs.proveDestinationRecoveryOrGone(wtWitness, wtTargetId, "demo"),
                "changed",
              );
              yield* fx.fs.remove(gitDir, { recursive: true });
              yield* fx.fs.rename(movedGitDir, gitDir);

              // Bounded readability check still catches 0o000 / 0o111 unreadable container on non-root POSIX.
              const hostPlatform = yield* HostProcess.Platform;
              if (
                hostPlatform !== "win32" &&
                typeof process.getuid === "function" &&
                process.getuid() !== 0
              ) {
                for (const mode of [0o000, 0o111] as const) {
                  yield* fx.fs.chmod(wtContainer, mode);
                  yield* expectRefusal(
                    proofs.proveDestinationRecoveryOrGone(wtWitness, wtTargetId, "demo"),
                    "unreadable",
                  ).pipe(Effect.ensuring(fx.fs.chmod(wtContainer, 0o755).pipe(Effect.ignore)));
                }
              }
              assert.strictEqual(containerReadDirectoryCalls, 0);
            }),
          )
          .pipe(Effect.provideService(FileSystem.FileSystem, noContainerReadDirFs));
      }),
  );
});
