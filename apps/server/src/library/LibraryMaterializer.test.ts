// @effect-diagnostics nodeBuiltinImport:off -- tests inspect real POSIX modes/inodes and interpose helper IPC.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  isPortablePackagePath,
  type LibraryComponentId,
  type LibraryPackageId,
  type LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as LibraryMaterializer from "./LibraryMaterializer.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import { LibraryRevisionNotFoundError } from "./libraryErrors.ts";
import { makeStagingTree } from "./libraryProjectionStaging.ts";
import { buildRevision, sha256Digest } from "./libraryRevision.ts";
import { SKILL_MATERIALIZATION_LIMITS } from "./librarySkillMaterializationPlan.ts";

const spawnHook = vi.hoisted(() => ({
  current: undefined as ((child: NodeChildProcess.ChildProcess) => void) | undefined,
  sourcePrefix: undefined as string | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const nextArgs = [...args] as Parameters<typeof actual.spawn>;
    if (
      spawnHook.sourcePrefix !== undefined &&
      Array.isArray(nextArgs[1]) &&
      nextArgs[1][0] === "-e" &&
      typeof nextArgs[1][1] === "string"
    ) {
      nextArgs[1] = ["-e", `${spawnHook.sourcePrefix}${nextArgs[1][1]}`];
    }
    const child = actual.spawn(...nextArgs);
    spawnHook.current?.(child);
    return child;
  };
  return { ...actual, spawn: spawn as typeof actual.spawn };
});

const PACKAGE_ID = "acme.skill-kit" as LibraryPackageId;
const encoder = new TextEncoder();
const join = NodePath.join;
const {
  chmodSync: chmod,
  existsSync: exists,
  lstatSync: lstat,
  mkdirSync: mkdir,
  readdirSync: readdir,
  readFileSync: readText,
  unlinkSync: unlink,
  writeFileSync: writeFile,
} = NodeFS;

const statIdentity = (p: string) => {
  try {
    const s = NodeFS.statSync(p, { bigint: true });
    return { dev: s.dev, ino: s.ino };
  } catch {
    return null;
  }
};

const nearestRealPath = (targetPath: string): string | null => {
  for (let cursor = NodePath.resolve(targetPath); ;) {
    try {
      return NodeFS.realpathSync(cursor);
    } catch {
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) return null;
      cursor = parent;
    }
  }
};

function assertPathOutsideDirectory(targetPath: string, forbiddenRoot: string): void {
  const root = NodePath.resolve(forbiddenRoot);
  const rootId = statIdentity(root);
  const resolved = NodePath.resolve(targetPath);
  const fail = () => {
    throw new Error(
      `Refusing to write inside ~/.t3 in tests: '${targetPath}' resolves under '${root}'. Set TMPDIR="$(getconf DARWIN_USER_TEMP_DIR)" (the system temporary directory).`,
    );
  };
  if (rootId !== null) {
    const existing = nearestRealPath(resolved);
    if (existing !== null) {
      for (let cursor = existing; ;) {
        const id = statIdentity(cursor);
        if (id !== null && id.dev === rootId.dev && id.ino === rootId.ino) fail();
        const parent = NodePath.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
  }
  if (resolved === root || resolved.startsWith(`${root}${NodePath.sep}`)) fail();
}

const assertPathOutsideHomeT3 = (p: string) =>
  assertPathOutsideDirectory(p, NodePath.resolve(NodeOS.homedir(), ".t3"));

type SourceTree = Record<string, string | { readonly contents: string; readonly mode: number }>;

const skillMd = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: Inert ${name} skill.\n${extra}---\nUse references/deep/guide.md.\n`;

const refOf = (
  revisionId: LibraryRevisionId,
  componentId: string,
  packageId: LibraryPackageId = PACKAGE_ID,
) => ({ packageId, revisionId, componentId: componentId as LibraryComponentId });

const revDirOf = (stateDir: string, ref: LibraryMaterializer.LibraryMaterializeRef) =>
  join(
    stateDir,
    "library",
    "materialized",
    "v1",
    ref.packageId,
    ref.revisionId.slice("sha256:".length),
  );

const failReason = (
  exit: Exit.Exit<
    LibraryMaterializer.LibraryMaterializedSkill,
    LibraryMaterializer.LibraryMaterializerError
  >,
) =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
    ? exit.cause.reasons[0].error.reason
    : Exit.isSuccess(exit)
      ? "ok"
      : "other";

const singleSkillTree = (
  componentId: string,
  extras: SourceTree = {},
  packageId: string = PACKAGE_ID,
): SourceTree => ({
  "t3-package.json": JSON.stringify({
    schemaVersion: 1,
    packageId,
    components: [{ id: componentId, kind: "skill", path: `skills/${componentId}` }],
  }),
  [`skills/${componentId}/SKILL.md`]: skillMd(componentId),
  ...Object.fromEntries(
    Object.entries(extras).map(([rel, val]) => [`skills/${componentId}/${rel}`, val]),
  ),
});

const defaultSourceTree = (): SourceTree => ({
  "t3-package.json": JSON.stringify({
    schemaVersion: 1,
    packageId: PACKAGE_ID,
    version: "1.0.0",
    components: [
      { id: "foo", kind: "skill", path: "skills/foo", dependsOn: ["foo-refs"] },
      { id: "foo-refs", kind: "support", path: "skills/foo/references" },
      { id: "foo.ready", kind: "skill", path: "skills/foo-dot-ready" },
      { id: "shared", kind: "support", path: "shared" },
      { id: "external-dep", kind: "skill", path: "skills/external-dep", dependsOn: ["shared"] },
      { id: "embedded-hooks", kind: "skill", path: "skills/embedded-hooks" },
      { id: "unsafe-skill", kind: "skill", path: "skills/unsafe-skill" },
      { id: "tracker", kind: "mcp-server", path: "mcp/tracker.json" },
    ],
  }),
  "skills/foo/SKILL.md": skillMd("foo"),
  "skills/foo/references/deep/guide.md": "# Guide\nRead carefully.\n",
  "skills/foo/scripts/run.sh": { contents: "#!/bin/sh\necho inert\n", mode: 0o755 },
  "skills/foo/hooks/notes.md": "Ordinary support folder named hooks.\n",
  "skills/foo-dot-ready/SKILL.md": skillMd("foo.ready"),
  "skills/foo-dot-ready/data.txt": "dot component payload\n",
  "shared/checklist.md": "- shared outside skill\n",
  "skills/external-dep/SKILL.md": skillMd("external-dep"),
  "skills/embedded-hooks/SKILL.md": skillMd("embedded-hooks", "hooks:\n  PreToolUse: []\n"),
  "skills/unsafe-skill/SKILL.md": skillMd("unsafe-skill"),
  "skills/unsafe-skill/.claude/settings.json": '{"bad":true}\n',
  "mcp/tracker.json": '{"command":"node"}\n',
});

const modeOf = (p: string) => lstat(p).mode & 0o7777;

const withWritable = (dir: string, run: () => void) => {
  chmod(dir, 0o700);
  run();
  chmod(dir, 0o500);
};

const rewriteReadOnlyFile = (file: string, content: string) => {
  chmod(file, 0o600);
  writeFile(file, content);
  chmod(file, 0o400);
};

const chmodTreeWritableForCleanup = (root: string) => {
  const walk = (current: string) => {
    try {
      if (!lstat(current).isDirectory()) return;
      chmod(current, 0o700);
      for (const name of readdir(current)) walk(join(current, name));
    } catch {}
  };
  walk(root);
};

const makeSafeTempDir = Effect.fn("makeSafeTempDir")(function* (prefix: string) {
  assertPathOutsideHomeT3(NodeOS.tmpdir());
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  assertPathOutsideHomeT3(dir);
  // LIFO finalizer restores 0700 on 0500 published trees before makeTempDirectoryScoped deletes them.
  yield* Effect.addFinalizer(() => Effect.sync(() => chmodTreeWritableForCleanup(dir)));
  return dir;
});

const importFixture = Effect.fn("importFixture")(function* (
  tree: SourceTree = defaultSourceTree(),
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const library = yield* PackageLibrary.PackageLibrary;
  const sourceDir = yield* makeSafeTempDir("t3-materializer-source-");
  for (const [rel, entry] of Object.entries(tree)) {
    const target = path.join(sourceDir, rel);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, typeof entry === "string" ? entry : entry.contents);
    if (typeof entry !== "string") yield* fs.chmod(target, entry.mode);
  }
  return (yield* library.importDirectory({ sourcePath: sourceDir })).revision.revisionId;
});

const importSingleSkill = (
  componentId: string,
  pkgId: string = PACKAGE_ID,
  extras: SourceTree = {},
) =>
  Effect.map(importFixture(singleSkillTree(componentId, extras, pkgId)), (revId) =>
    refOf(revId, componentId, pkgId as LibraryPackageId),
  );

const freshMaterializer = (baseDir: string) =>
  Effect.map(Layer.build(Layer.fresh(makeMaterializerEnv(baseDir))), (services) =>
    Context.get(services, LibraryMaterializer.LibraryMaterializer),
  );

const makeMaterializerEnv = (baseDir?: string) => {
  const configLayer = Layer.unwrap(
    baseDir === undefined
      ? Effect.map(makeSafeTempDir("t3-materializer-test-"), (dir) =>
          ServerConfig.layerTest(process.cwd(), dir),
        )
      : Effect.sync(() => {
          assertPathOutsideHomeT3(baseDir);
          return ServerConfig.layerTest(process.cwd(), baseDir);
        }),
  );
  return LibraryMaterializer.layer.pipe(
    Layer.provideMerge(PackageLibrary.layer.pipe(Layer.provideMerge(configLayer))),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const makeStubMaterializerLayer = (
  baseDir: string,
  openRevision: PackageLibrary.PackageLibrary["Service"]["openRevision"],
) =>
  Layer.fresh(LibraryMaterializer.layer).pipe(
    Layer.provide(
      Layer.succeed(PackageLibrary.PackageLibrary, {
        ...({} as PackageLibrary.PackageLibrary["Service"]),
        openRevision,
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );

const buildStubService = (
  scope: Scope.Closeable,
  baseDir: string,
  openRevision: PackageLibrary.PackageLibrary["Service"]["openRevision"],
) =>
  Effect.map(
    Layer.buildWithScope(makeStubMaterializerLayer(baseDir, openRevision), scope),
    (services) => Context.get(services, LibraryMaterializer.LibraryMaterializer),
  );

const stubRef = (i: number) =>
  refOf(`sha256:${i.toString(16).padStart(64, "0")}` as LibraryRevisionId, `distinct-${i}`);

const makeManualScheduler = (yieldEveryOp: boolean) => {
  const q: Array<{ readonly task: () => void; readonly priority: number }> = [];
  const dispatcher: Scheduler.SchedulerDispatcher & { readonly flush: () => void } = {
    scheduleTask: (task, priority) => void q.push({ task, priority }),
    flush() {
      while (q.length > 0) {
        q.sort((a, b) => a.priority - b.priority);
        q.shift()!.task();
      }
    },
  };
  const scheduler: Scheduler.Scheduler = {
    executionMode: "sync",
    shouldYield: (fiber) => yieldEveryOp && fiber.currentOpCount >= 1,
    makeDispatcher: () => dispatcher,
  };
  const run = <A, E>(eff: Effect.Effect<A, E>) =>
    eff.pipe(
      Effect.provideService(Scheduler.Scheduler, scheduler),
      Effect.forkChild({ startImmediately: true }),
    );
  return { dispatcher, scheduler, run };
};

const closeScopeWith = (scope: Scope.Closeable, dispatcher: { readonly flush: () => void }) =>
  Effect.gen(function* () {
    const closing = yield* Scope.close(scope, Exit.void).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    dispatcher.flush();
    yield* Fiber.join(closing);
  });

interface InterposeMessage {
  readonly op: string;
  readonly name?: string;
  readonly from?: string;
  readonly to?: string;
}

function interposeStaging(hook: {
  readonly op: string;
  readonly matches?: (msg: InterposeMessage) => boolean;
  readonly before: (
    child: NodeChildProcess.ChildProcess,
    msg: InterposeMessage,
  ) => Promise<"drop" | void> | "drop" | void;
}) {
  let fired = false;
  let spawns = 0;
  const answered = Promise.withResolvers<void>();
  spawnHook.current = (child) => {
    spawns += 1;
    const send = child.send.bind(child) as (
      m: unknown,
      cb?: (err: Error | null) => void,
    ) => boolean;
    child.send = ((msg: InterposeMessage, cb?: (err: Error | null) => void) => {
      if (fired || msg.op !== hook.op || !(hook.matches?.(msg) ?? true)) return send(msg, cb);
      fired = true;
      void Promise.resolve(hook.before(child, msg)).then((action) => {
        if (action === "drop") return answered.resolve();
        child.prependOnceListener("message", () => answered.resolve());
        send(msg, cb);
      });
      return true;
    }) as typeof child.send;
  };
  return {
    fired: () => fired,
    spawns: () => spawns,
    answered: answered.promise,
    [Symbol.dispose]: () => void (spawnHook.current = undefined),
  };
}

function pauseStaging(
  op: string,
  matches: (msg: InterposeMessage) => boolean,
  onEnter?: () => void,
) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const hook = interposeStaging({
    op,
    matches,
    before: async () => {
      onEnter?.();
      entered.resolve();
      await release.promise;
    },
  });
  return { ...hook, entered: entered.promise, release: () => release.resolve() };
}

describe("LibraryMaterializer", () => {
  it.effect(
    "refuses test paths under ~/.t3 including case aliases and names the system temp directory",
    () =>
      Effect.gen(function* () {
        const forbidden = join(NodeOS.homedir(), ".t3", "userdata", "state");
        expect(() => assertPathOutsideHomeT3(forbidden)).toThrow(/DARWIN_USER_TEMP_DIR/);
        expect(() => assertPathOutsideHomeT3(forbidden)).not.toThrow(/inside the worktree/);

        const homeT3 = join(NodeOS.homedir(), ".t3");
        const homeUpper = join(NodeOS.homedir(), ".T3");
        if (
          exists(homeT3) &&
          exists(homeUpper) &&
          NodeFS.statSync(homeT3).ino === NodeFS.statSync(homeUpper).ino
        ) {
          expect(() => assertPathOutsideHomeT3(join(homeUpper, "nonexistent", "child"))).toThrow(
            /Refusing to write inside ~\/\.t3/,
          );
        }

        const probe = yield* makeSafeTempDir("t3-materializer-guard-");
        const root = join(probe, ".example");
        const child = join(root, "userdata");
        const rootLink = join(probe, "via-link");
        const childLink = join(probe, "via-child-link");
        mkdir(child, { recursive: true });
        NodeFS.symlinkSync(root, rootLink);
        NodeFS.symlinkSync(child, childLink);
        for (const candidate of [
          join(rootLink, "missing", "child"),
          childLink,
          join(childLink, "missing", "child"),
        ]) {
          expect(() => assertPathOutsideDirectory(candidate, root), candidate).toThrow(
            /DARWIN_USER_TEMP_DIR/,
          );
        }
        const upper = join(probe, ".EXAMPLE");
        if (exists(upper) && NodeFS.statSync(upper).ino === NodeFS.statSync(root).ino) {
          expect(() => assertPathOutsideDirectory(join(upper, "missing", "child"), root)).toThrow(
            /DARWIN_USER_TEMP_DIR/,
          );
        }
        const missingRoot = join(probe, ".missing-root");
        expect(() =>
          assertPathOutsideDirectory(join(missingRoot, "userdata"), missingRoot),
        ).toThrow(/DARWIN_USER_TEMP_DIR/);
        expect(() => assertPathOutsideDirectory(join(probe, "safe", "child"), root)).not.toThrow();
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "materializes owner-only trees with leading-dot receipts, avoids dot-id collisions, and reuses after restart",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const fooRef = refOf(revisionId, "foo");
        const dotRef = refOf(revisionId, "foo.ready");

        const first = yield* materializer.materialize(fooRef);
        const dotSkill = yield* materializer.materialize(dotRef);
        const revDir = revDirOf(config.stateDir, fooRef);

        expect(first.reused).toBe(false);
        expect(first.ref).toEqual(fooRef);
        expect(first.directory).toBe(join(revDir, "foo"));
        expect(first.skillFile).toBe(join(first.directory, "SKILL.md"));
        expect(first.fileCount).toBe(4);
        expect(first.treeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(dotSkill.reused).toBe(false);
        expect(dotSkill.fileCount).toBe(2);

        expect(readdir(revDir).toSorted()).toEqual([
          ".ready.foo",
          ".ready.foo.ready",
          "foo",
          "foo.ready",
        ]);
        for (const sub of [
          join(config.stateDir, "library", "materialized"),
          join(config.stateDir, "library", "materialized", "v1"),
          revDir,
        ]) {
          expect(modeOf(sub)).toBe(0o700);
        }
        for (const sub of ["", "references", "references/deep", "scripts", "hooks"]) {
          expect(modeOf(join(first.directory, sub))).toBe(0o500);
        }
        const runSh = join(first.directory, "scripts", "run.sh");
        const fooReceipt = join(revDir, ".ready.foo");
        expect([modeOf(first.skillFile), lstat(first.skillFile).nlink]).toEqual([0o400, 1]);
        expect([modeOf(runSh), lstat(runSh).nlink]).toEqual([0o500, 1]);
        expect([modeOf(fooReceipt), lstat(fooReceipt).nlink]).toEqual([0o400, 1]);
        expect(readText(fooReceipt, "utf8")).toBe(`v1 ${first.treeDigest}\n`);
        expect(readText(join(revDir, ".ready.foo.ready"), "utf8")).toBe(
          `v1 ${dotSkill.treeDigest}\n`,
        );

        const initialIno = lstat(first.directory).ino;
        expect(yield* materializer.materialize(fooRef)).toEqual({ ...first, reused: true });
        expect(lstat(first.directory).ino).toBe(initialIno);

        const fresh = yield* freshMaterializer(config.baseDir);
        expect(fresh).not.toBe(materializer);
        expect(yield* fresh.materialize(fooRef)).toEqual({ ...first, reused: true });
        expect(lstat(first.directory).ino).toBe(initialIno);
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "maps revision, planner, platform, and size-cap errors cleanly without leaking filesystem paths",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const check = (
          error: LibraryMaterializer.LibraryMaterializerError,
          reason: LibraryMaterializer.LibraryMaterializerErrorReason,
        ) => {
          expect(error).toBeInstanceOf(LibraryMaterializer.LibraryMaterializerError);
          expect(error.reason).toBe(reason);
          expect(error.message).not.toContain(config.stateDir);
          expect(error.message).not.toContain(config.baseDir);
        };

        check(
          yield* materializer
            .materialize(refOf(revisionId, "foo"))
            .pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.flip),
          "unsupported-platform",
        );
        expect(exists(join(config.stateDir, "library", "materialized"))).toBe(false);

        for (const [ref, expected] of [
          [refOf(`sha256:${"0".repeat(64)}` as LibraryRevisionId, "foo"), "revision-unavailable"],
          [refOf(revisionId, "missing"), "component-not-found"],
          [refOf(revisionId, "shared"), "not-skill"],
          [refOf(revisionId, "tracker"), "not-skill"],
          [refOf(revisionId, "external-dep"), "unsupported-layout"],
          [refOf(revisionId, "embedded-hooks"), "unsupported-layout"],
          [refOf(revisionId, "unsafe-skill"), "unsafe-path"],
          [refOf(revisionId, "../escape"), "unsafe-path"],
        ] as const) {
          check(yield* materializer.materialize(ref).pipe(Effect.flip), expected);
        }

        const guideHex = sha256Digest("# Guide\nRead carefully.\n").slice("sha256:".length);
        writeFile(
          join(config.stateDir, "library", "blobs", "sha256", guideHex.slice(0, 2), guideHex),
          "corrupt blob bytes",
        );
        check(
          yield* materializer.materialize(refOf(revisionId, "foo")).pipe(Effect.flip),
          "revision-unavailable",
        );

        // Refuse >8 MiB SKILL.md before calling opened.readFile.
        const manifestBytes = encoder.encode(
          JSON.stringify({
            schemaVersion: 1,
            packageId: PACKAGE_ID,
            components: [{ id: "huge", kind: "skill", path: "skills/huge" }],
          }),
        );
        const built = buildRevision({
          files: [
            {
              path: "t3-package.json",
              size: manifestBytes.byteLength,
              executable: false,
              sha256: sha256Digest(manifestBytes),
            },
            {
              path: "skills/huge/SKILL.md",
              size: SKILL_MATERIALIZATION_LIMITS.maxFileBytes + 1,
              executable: false,
              sha256: sha256Digest("placeholder"),
            },
          ],
          manifestBytes,
        });
        if (!built.ok) throw new Error("unexpected manifest failure");
        let readFileCalled = false;
        const hugeScope = yield* Scope.make();
        const stubSvc = yield* buildStubService(hugeScope, config.baseDir, () =>
          Effect.succeed({
            revision: built.revision,
            blobsDir: `${config.stateDir}/library/blobs/sha256`,
            readFile: () => {
              readFileCalled = true;
              return Effect.die("readFile must not run for >8 MiB SKILL.md");
            },
          }),
        );
        expect(
          (yield* stubSvc.materialize(refOf(built.revision.revisionId, "huge")).pipe(Effect.flip))
            .reason,
        ).toBe("limit");
        expect(readFileCalled).toBe(false);
        yield* Scope.close(hugeScope, Exit.void);
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "recovers from interruptions and crashes before/after publication and adopts verified receiptless trees",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const fooRef = refOf(revisionId, "foo");
        const dotRef = refOf(revisionId, "foo.ready");
        const revDir = revDirOf(config.stateDir, fooRef);

        const interruptAt = Effect.fn("interruptAt")(function* (
          ref: LibraryMaterializer.LibraryMaterializeRef,
          op: string,
          matches: (msg: InterposeMessage) => boolean,
          onEnter?: () => void,
        ) {
          using gate = pauseStaging(op, matches, onEnter);
          const fiber = yield* Effect.forkChild(materializer.materialize(ref));
          yield* Effect.promise(() => gate.entered);
          const interrupting = yield* Fiber.interrupt(fiber).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          gate.release();
          yield* Effect.promise(() => gate.answered);
          yield* Fiber.join(interrupting);
          expect(gate.fired()).toBe(true);
          expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
        });

        const killAt = Effect.fn("killAt")(function* (
          ref: LibraryMaterializer.LibraryMaterializeRef,
          op: string,
          matches: (msg: InterposeMessage) => boolean,
          onKill?: (msg: InterposeMessage) => void,
        ) {
          using hook = interposeStaging({
            op,
            matches,
            before: (child, msg) => {
              onKill?.(msg);
              child.kill("SIGKILL");
              return "drop";
            },
          });
          expect((yield* materializer.materialize(ref).pipe(Effect.flip)).reason).toBe("io");
          expect(hook.fired()).toBe(true);
        });

        // FP-1: mid-write before chmod.
        yield* interruptAt(fooRef, "create", (msg) => msg.name === "guide.md");
        expect(readdir(revDir)).toEqual([]);

        // FP-2: right before rename, AFTER nested subdirs and .staging-* are already 0500 (no EACCES).
        let [stagingMode, nestedMode] = [0, 0];
        yield* interruptAt(
          fooRef,
          "fsyncDirectory",
          () => {
            const name = readdir(revDir).find((n) => n.startsWith(".staging-"));
            return name !== undefined && modeOf(join(revDir, name)) === 0o500;
          },
          () => {
            const stagingDir = join(
              revDir,
              readdir(revDir).find((n) => n.startsWith(".staging-"))!,
            );
            stagingMode = modeOf(stagingDir);
            nestedMode = modeOf(join(stagingDir, "references", "deep"));
          },
        );
        expect([stagingMode, nestedMode]).toEqual([0o500, 0o500]);
        expect(readdir(revDir)).toEqual([]);

        // FP-3: SIGKILL before rename discards 0500 staging; an orphaned 0500 .staging-* does not brick reuse.
        let stagingName = "";
        yield* killAt(
          fooRef,
          "rename",
          (msg) => msg.to === "foo",
          (msg) => {
            stagingName = msg.from!;
          },
        );
        expect(exists(join(revDir, stagingName))).toBe(false);
        expect(exists(join(revDir, "foo"))).toBe(false);

        const orphan = join(revDir, ".staging-deadbeef01234567");
        mkdir(orphan, { mode: 0o700 });
        writeFile(join(orphan, "SKILL.md"), "stale", { mode: 0o400 });
        chmod(orphan, 0o500);

        // FP-5: SIGKILL after .ready.foo written -> next call reuses.
        yield* killAt(fooRef, "fsyncDirectory", () => exists(join(revDir, ".ready.foo")));
        expect(exists(orphan)).toBe(true);
        expect((yield* materializer.materialize(fooRef)).reused).toBe(true);

        // FP-4 (R-2b): SIGKILL inside receipt creation (after open before write; after write before fchmod; before create) leaves no temp files; retry repairs cleanly.
        const killInsideReceiptCreate = Effect.fn("killInsideReceiptCreate")(function* (
          componentId: string,
          pkgId: string,
          killBefore: "writeSync" | "fchmodSync",
        ) {
          const ref = yield* importSingleSkill(componentId, pkgId);
          const dir = revDirOf(config.stateDir, ref);
          const rcpt = join(dir, `.ready.${componentId}`);
          spawnHook.sourcePrefix = `(()=>{const _fs=process.getBuiltinModule("node:fs"),_o=_fs.openSync,_t=_fs.${killBefore};let _fd=-1;_fs.openSync=(p,f,m)=>{const r=_o(p,f,m);if(p===${JSON.stringify(`.ready.${componentId}`)}&&(f&_fs.constants.O_CREAT))_fd=r;return r;};_fs.${killBefore}=(fd,...a)=>{if(fd===_fd){_fd=-1;process.kill(process.pid,"SIGKILL");}return _t(fd,...a);};})();`;
          try {
            expect((yield* materializer.materialize(ref).pipe(Effect.flip)).reason).toBe("io");
          } finally {
            spawnHook.sourcePrefix = undefined;
          }
          const compDir = join(dir, componentId);
          expect(readdir(dir).toSorted()).toEqual([`.ready.${componentId}`, componentId]);
          const compIno = lstat(compDir).ino;
          const adopted = yield* materializer.materialize(ref);
          expect([adopted.reused, lstat(compDir).ino, modeOf(rcpt)]).toEqual([
            true,
            compIno,
            0o400,
          ]);
          expect(readText(rcpt, "utf8")).toBe(`v1 ${adopted.treeDigest}\n`);
          expect(readdir(dir).toSorted()).toEqual([`.ready.${componentId}`, componentId]);
        });
        yield* killInsideReceiptCreate("rcpt-open", "acme.rcpt-open", "writeSync");
        yield* killInsideReceiptCreate("rcpt-mode", "acme.rcpt-mode", "fchmodSync");

        yield* killAt(dotRef, "create", (msg) => msg.name === ".ready.foo.ready");
        const dotDir = join(revDir, "foo.ready");
        const dotReceipt = join(revDir, ".ready.foo.ready");
        expect([exists(dotDir), exists(dotReceipt)]).toEqual([true, false]);
        const dotIno = lstat(dotDir).ino;
        const adopted = yield* materializer.materialize(dotRef);
        expect([adopted.reused, lstat(dotDir).ino, modeOf(dotReceipt)]).toEqual([
          true,
          dotIno,
          0o400,
        ]);
        expect(readText(dotReceipt, "utf8")).toBe(`v1 ${adopted.treeDigest}\n`);

        // R-2b: Two receipt writers overlapping deterministically at exclusive create -> both succeed, winner kept, no extra files.
        {
          const raceRef = yield* importSingleSkill("rcpt-race", "acme.rcpt-race");
          const raceRevDir = revDirOf(config.stateDir, raceRef);
          const raceReceipt = join(raceRevDir, ".ready.rcpt-race");
          using gate = pauseStaging("create", (msg) => msg.name === ".ready.rcpt-race");
          const writer1 = yield* Effect.forkChild(materializer.materialize(raceRef));
          yield* Effect.promise(() => gate.entered);
          const writer2 = yield* (yield* freshMaterializer(config.baseDir)).materialize(raceRef);
          expect(writer2.reused).toBe(true);
          const winnerIno = lstat(raceReceipt).ino;
          gate.release();
          yield* Effect.promise(() => gate.answered);
          expect(yield* Fiber.join(writer1)).toEqual({ ...writer2, reused: false });
          expect([lstat(raceReceipt).ino, modeOf(raceReceipt)]).toEqual([winnerIno, 0o400]);
          expect(readdir(raceRevDir).toSorted()).toEqual([".ready.rcpt-race", "rcpt-race"]);
        }

        // R-2: Sole waiter interrupted after rename and before receipt -> retry adopts cleanly.
        const cancelRef = yield* importSingleSkill("cancel", "acme.cancel-pack");
        const cancelRevDir = revDirOf(config.stateDir, cancelRef);
        const cancelDir = join(cancelRevDir, "cancel");
        const cancelReceipt = join(cancelRevDir, ".ready.cancel");
        yield* interruptAt(cancelRef, "fsyncDirectory", () => exists(cancelDir));
        expect([exists(cancelDir), exists(cancelReceipt)]).toEqual([true, false]);
        expect((yield* materializer.materialize(cancelRef)).reused).toBe(true);
        expect(readdir(cancelRevDir).toSorted()).toEqual([".ready.cancel", "cancel"]);

        // R-2a: Wrong-mode, partial, oversized, hard-linked, and disagreeing receipts beside a good tree are replaced.
        const replaceableReceipts: ReadonlyArray<
          readonly [string, (r: string, d: string) => void]
        > = [
          ["wrong mode (0600)", (r) => chmod(r, 0o600)],
          ["wrong mode (0444)", (r) => chmod(r, 0o444)],
          ["partial bytes", (r) => rewriteReadOnlyFile(r, "v1 sha256:dead")],
          ["oversized (> 256 bytes)", (r) => rewriteReadOnlyFile(r, "x".repeat(300))],
          ["disagreeing digest", (r) => rewriteReadOnlyFile(r, `v1 sha256:${"f".repeat(64)}\n`)],
          ["hard-linked (nlink > 1)", (r, d) => NodeFS.linkSync(r, join(d, "hl-rcpt"))],
        ];
        for (const [label, corrupt] of replaceableReceipts) {
          const prev = yield* materializer.materialize(fooRef);
          const rcpt = join(revDir, ".ready.foo");
          corrupt(rcpt, revDir);
          const repaired = yield* materializer.materialize(fooRef);
          expect(repaired.reused, label).toBe(true);
          expect(modeOf(rcpt), label).toBe(0o400);
          expect(lstat(rcpt).nlink, label).toBe(1);
          expect(readText(rcpt, "utf8"), label).toBe(`v1 ${prev.treeDigest}\n`);
          if (exists(join(revDir, "hl-rcpt"))) unlink(join(revDir, "hl-rcpt"));
        }

        // R-2b (P2-2): Readable foreign-owned regular receipt beside a verified tree is replaced; unreadable foreign-owned stays cache-conflict.
        {
          const rcpt = join(revDir, ".ready.foo");
          const prev = yield* materializer.materialize(fooRef);
          const foreignIno = lstat(rcpt, { bigint: true }).ino;
          chmod(rcpt, 0o444);
          const spoofForeign = (targetIno: bigint) =>
            `(()=>{const _fs=process.getBuiltinModule("node:fs"),_l=_fs.lstatSync,_f=_fs.fstatSync,_w=(s)=>s&&BigInt(s.ino)===${targetIno}n?Object.assign(Object.create(Object.getPrototypeOf(s)),s,{uid:typeof s.uid==="bigint"?0n:0}):s;_fs.lstatSync=(...a)=>_w(_l(...a));_fs.fstatSync=(...a)=>_w(_f(...a));})();`;
          spawnHook.sourcePrefix = spoofForeign(foreignIno);
          try {
            const repaired = yield* materializer.materialize(fooRef);
            expect(repaired.reused).toBe(true);
            expect(lstat(rcpt, { bigint: true }).ino).not.toBe(foreignIno);
            expect([modeOf(rcpt), lstat(rcpt).nlink]).toEqual([0o400, 1]);
            expect(readText(rcpt, "utf8")).toBe(`v1 ${prev.treeDigest}\n`);
            const blockedIno = lstat(rcpt, { bigint: true }).ino;
            chmod(rcpt, 0);
            spawnHook.sourcePrefix = spoofForeign(blockedIno);
            expect((yield* materializer.materialize(fooRef).pipe(Effect.flip)).reason).toBe(
              "cache-conflict",
            );
          } finally {
            spawnHook.sourcePrefix = undefined;
            if (exists(rcpt)) chmod(rcpt, 0o400);
          }
        }
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "coalesces same-process requests, reuses concurrent cross-process winners, and never overwrites an empty dir",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const fooRef = refOf(revisionId, "foo");
        const dotRef = refOf(revisionId, "foo.ready");

        // 1. Same-process coalescing + interrupting one of multiple waiters.
        {
          using gate = pauseStaging(
            "makeDirectory",
            (msg) => msg.name?.startsWith(".staging-") ?? false,
          );
          const f1 = yield* Effect.forkChild(materializer.materialize(fooRef));
          yield* Effect.promise(() => gate.entered);
          const f2 = yield* materializer
            .materialize(fooRef)
            .pipe(Effect.forkChild({ startImmediately: true }));
          const f3 = yield* materializer
            .materialize(fooRef)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Fiber.interrupt(f1);
          gate.release();
          yield* Effect.promise(() => gate.answered);
          const [r2, r3] = yield* Effect.all([Fiber.join(f2), Fiber.join(f3)]);
          expect(gate.spawns()).toBe(1);
          expect(r2).toEqual(r3);
          expect(r2.reused).toBe(false);
        }

        // 2. Cross-process rename collision -> loser discards read-only staging and reuses winner.
        {
          using gate = pauseStaging("rename", (msg) => msg.to === "foo.ready");
          const loserFiber = yield* Effect.forkChild(materializer.materialize(dotRef));
          yield* Effect.promise(() => gate.entered);
          const winner = yield* (yield* freshMaterializer(config.baseDir)).materialize(dotRef);
          const winnerIno = lstat(winner.directory).ino;
          gate.release();
          yield* Effect.promise(() => gate.answered);
          expect(yield* Fiber.join(loserFiber)).toEqual({ ...winner, reused: true });
          expect(lstat(winner.directory).ino).toBe(winnerIno);
          expect(
            readdir(revDirOf(config.stateDir, dotRef)).filter((n) => n.startsWith(".staging-")),
          ).toEqual([]);
        }

        // 3. Foreign empty directory appearing concurrently -> cache-conflict, never overwritten.
        const soloRef = yield* importSingleSkill("solo", "acme.other-pack", {
          "sub/note.md": "note\n",
        });
        const soloRevDir = revDirOf(config.stateDir, soloRef);
        let foreignIno = 0n;
        using hook = interposeStaging({
          op: "rename",
          matches: (msg) => msg.to === "solo",
          before: () => {
            const target = join(soloRevDir, "solo");
            mkdir(target, { mode: 0o700 });
            foreignIno = lstat(target, { bigint: true }).ino;
          },
        });
        expect((yield* materializer.materialize(soloRef).pipe(Effect.flip)).reason).toBe(
          "cache-conflict",
        );
        expect(hook.fired()).toBe(true);
        expect(lstat(join(soloRevDir, "solo"), { bigint: true }).ino).toBe(foreignIno);
        expect(readdir(join(soloRevDir, "solo"))).toEqual([]);
        expect(readdir(soloRevDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);

        // 4. P1-1 (R-2b): Process A sees no tree, pauses before readSmallFile while Process B publishes both -> A rechecks and reuses.
        {
          const raceRef = yield* importSingleSkill("obs-race", "acme.obs-race");
          using gate = pauseStaging("readSmallFile", (msg) => msg.name === ".ready.obs-race");
          const readerFiber = yield* Effect.forkChild(materializer.materialize(raceRef));
          yield* Effect.promise(() => gate.entered);
          const published = yield* (yield* freshMaterializer(config.baseDir)).materialize(raceRef);
          gate.release();
          yield* Effect.promise(() => gate.answered);
          expect(yield* Fiber.join(readerFiber)).toEqual({ ...published, reused: true });
        }
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "enforces queue bounds and slot release, atomic admission under forced yields, ref reservation during cancel, and shutdown settlement",
    () =>
      Effect.gen(function* () {
        const baseDir = yield* makeSafeTempDir("t3-materializer-lifecycle-");

        // 1. Max 2 executing + max 8 queued, same-ref coalescing when full (executing & queued), and freeing interrupted queued slots.
        {
          const scope = yield* Scope.make();
          const [entered0, entered1, release] = [
            yield* Deferred.make<void>(),
            yield* Deferred.make<void>(),
            yield* Deferred.make<void>(),
          ];
          let openCount = 0;
          const mat = yield* buildStubService(scope, baseDir, (ref) =>
            Effect.gen(function* () {
              const call = (openCount += 1);
              if (call === 1 || call === 2) {
                Deferred.doneUnsafe(call === 1 ? entered0 : entered1, Exit.void);
                yield* Deferred.await(release);
              }
              return yield* new LibraryRevisionNotFoundError(ref);
            }),
          );
          const fork = (i: number) =>
            mat.materialize(stubRef(i)).pipe(Effect.forkChild({ startImmediately: true }));
          const [exec0, exec1] = [yield* fork(0), yield* fork(1)];
          yield* Deferred.await(entered0);
          yield* Deferred.await(entered1);
          const queued = yield* Effect.forEach(
            Array.from({ length: 8 }, (_, i) => i + 2),
            fork,
          );
          expect((yield* mat.materialize(stubRef(10)).pipe(Effect.flip)).reason).toBe("limit");
          const [coalescedExec, coalescedQueued] = [yield* fork(0), yield* fork(2)];
          yield* Fiber.interrupt(queued.pop()!);
          const admitted10 = yield* fork(10);
          expect((yield* mat.materialize(stubRef(9)).pipe(Effect.flip)).reason).toBe("limit");

          Deferred.doneUnsafe(release, Exit.void);
          const exits = yield* Effect.forEach(
            [exec0, exec1, coalescedExec, coalescedQueued, admitted10, ...queued],
            Fiber.await,
          );
          yield* Scope.close(scope, Exit.void);
          expect(exits.map(failReason).every((r) => r === "revision-unavailable")).toBe(true);
          expect(openCount).toBe(10);
        }

        // 2. P1-7: Forced yield on every op -> 2 active, 8 queued, excess limit, 1 run per ref.
        {
          const scope = yield* Scope.make();
          const release = yield* Deferred.make<void>();
          const entered: Array<string> = [];
          let activeNow = 0;
          let maxActive = 0;
          const service = yield* buildStubService(scope, baseDir, (ref) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                entered.push(ref.revisionId);
                maxActive = Math.max(maxActive, (activeNow += 1));
              }),
              () =>
                Deferred.await(release).pipe(
                  Effect.andThen(Effect.fail(new LibraryRevisionNotFoundError(ref))),
                ),
              () => Effect.sync(() => void (activeNow -= 1)),
            ),
          );
          const { dispatcher, run } = makeManualScheduler(true);
          const refs = Array.from({ length: 11 }, (_, i) => stubRef(i));
          const fibers = yield* Effect.forEach([refs[0]!, ...refs], (ref) =>
            run(service.materialize(ref)),
          );
          dispatcher.flush();
          const init = [
            entered.length,
            maxActive,
            fibers.filter((f) => f.pollUnsafe() !== undefined).length,
          ];
          const ref0Init = entered.filter((id) => id === refs[0]!.revisionId).length;
          Deferred.doneUnsafe(release, Exit.void);
          dispatcher.flush();
          const exits = yield* Effect.forEach(fibers, Fiber.await);
          yield* closeScopeWith(scope, dispatcher);

          expect(init).toEqual([2, 2, 1]);
          expect(ref0Init).toBeLessThanOrEqual(1);
          expect(exits.map(failReason).filter((r) => r === "limit")).toHaveLength(1);
          expect(exits.map(failReason).filter((r) => r === "revision-unavailable")).toHaveLength(
            11,
          );
          expect(entered).toHaveLength(10);
          expect(entered.filter((id) => id === refs[0]!.revisionId)).toHaveLength(1);
          expect(maxActive).toBe(2);
        }

        // 3. P1-5 remainder: ref stays reserved during interrupted worker cleanup; retry succeeds cleanly.
        {
          const scope = yield* Scope.make();
          const allowCleanup = yield* Deferred.make<void>();
          let [openCount, active, maxActive, cleanupEntered] = [0, 0, 0, false];
          const service = yield* buildStubService(scope, baseDir, (ref) =>
            (openCount += 1) === 1
              ? Effect.acquireUseRelease(
                  Effect.sync(() => void (maxActive = Math.max(maxActive, (active += 1)))),
                  () => Effect.never,
                  () =>
                    Effect.gen(function* () {
                      cleanupEntered = true;
                      yield* Deferred.await(allowCleanup);
                      active -= 1;
                    }),
                )
              : Effect.sync(() => {
                  maxActive = Math.max(maxActive, (active += 1));
                  active -= 1;
                }).pipe(Effect.andThen(Effect.fail(new LibraryRevisionNotFoundError(ref)))),
          );
          const { dispatcher, run } = makeManualScheduler(false);
          const first = yield* run(service.materialize(stubRef(99)));
          dispatcher.flush();
          const interrupting = yield* run(Fiber.interrupt(first));
          dispatcher.flush();
          const retry = yield* run(service.materialize(stubRef(99)));
          dispatcher.flush();
          const during = [openCount, maxActive];

          Deferred.doneUnsafe(allowCleanup, Exit.void);
          dispatcher.flush();
          yield* Fiber.join(interrupting);
          const retryExit = yield* Fiber.await(retry);
          yield* closeScopeWith(scope, dispatcher);

          expect([cleanupEntered, ...during, openCount, maxActive]).toEqual([true, 1, 1, 2, 1]);
          expect(failReason(retryExit)).toBe("revision-unavailable");
        }

        // 4. P1-2: Interrupting caller before detached worker's first dispatched task leaks neither ref nor slot.
        {
          const scope = yield* Scope.make();
          const release = yield* Deferred.make<void>();
          let [active, maxActive] = [0, 0];
          const service = yield* buildStubService(scope, baseDir, (ref) =>
            Effect.gen(function* () {
              maxActive = Math.max(maxActive, (active += 1));
              if (ref.revisionId !== stubRef(80).revisionId) yield* Deferred.await(release);
              active -= 1;
              return yield* new LibraryRevisionNotFoundError(ref);
            }),
          );
          const { dispatcher, run } = makeManualScheduler(false);
          const first = yield* run(service.materialize(stubRef(80)));
          const interrupting = yield* run(Fiber.interrupt(first));
          dispatcher.flush();
          const retry = yield* run(service.materialize(stubRef(80)));
          dispatcher.flush();
          const retryExit = retry.pollUnsafe();

          const [slotA, slotB] = [
            yield* run(service.materialize(stubRef(81))),
            yield* run(service.materialize(stubRef(82))),
          ];
          dispatcher.flush();
          const bothActive = maxActive;
          Deferred.doneUnsafe(release, Exit.void);
          dispatcher.flush();
          yield* closeScopeWith(scope, dispatcher);
          const retryAfterClose = retry.pollUnsafe();
          const cleanup = yield* run(Fiber.interruptAll([interrupting, retry, slotA, slotB]));
          dispatcher.flush();
          yield* Fiber.await(cleanup);

          expect(retryExit).toBeDefined();
          expect(retryExit ? failReason(retryExit) : undefined).toBe("revision-unavailable");
          expect(bothActive).toBe(2);
          expect(retryAfterClose).toBeDefined();
        }

        // 5. P2-4: Scope close blocks promotion before active workers exit and settles every waiter.
        {
          const scope = yield* Scope.make();
          const twoActive = yield* Deferred.make<void>();
          let enteredCount = 0;
          const service = yield* buildStubService(scope, baseDir, () =>
            Effect.sync(() => {
              if ((enteredCount += 1) === 2) Deferred.doneUnsafe(twoActive, Exit.void);
            }).pipe(Effect.andThen(Effect.never)),
          );
          const fork = (i: number) =>
            service.materialize(stubRef(i)).pipe(Effect.forkChild({ startImmediately: true }));
          const [active1, active2] = [yield* fork(20), yield* fork(21)];
          yield* Deferred.await(twoActive);
          const [queued1, queued2] = [yield* fork(22), yield* fork(23)];

          yield* Scope.close(scope, Exit.void);
          const settled = [active1, active2, queued1, queued2].map((f) => f.pollUnsafe());
          yield* Fiber.interruptAll([active1, active2, queued1, queued2]);

          expect(enteredCount).toBe(2);
          for (const exit of settled) {
            expect(exit !== undefined && Exit.hasInterrupts(exit)).toBe(true);
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  type TamperCtx = {
    dir: string;
    revDir: string;
    stateDir: string;
    receipt: string;
    skill: string;
  };
  const chm = (dir: string, file: string, mode: number) =>
    withWritable(dir, () => chmod(file, mode));
  const flipSkill = (c: TamperCtx) =>
    withWritable(c.dir, () =>
      rewriteReadOnlyFile(c.skill, `X${readText(c.skill, "utf8").slice(1)}`),
    );
  const addStray = (c: TamperCtx) =>
    withWritable(c.dir, () => writeFile(join(c.dir, "stray.txt"), "s", { mode: 0o400 }));
  const replaceReceipt = (c: TamperCtx, make: (r: string) => void) => {
    unlink(c.receipt);
    make(c.receipt);
  };
  const rmDir = (dir: string) => {
    chmodTreeWritableForCleanup(dir);
    NodeFS.rmSync(dir, { recursive: true });
  };

  it.effect.each<readonly [string, (c: TamperCtx) => void, boolean?]>([
    ["tampered file bytes (same length)", flipSkill],
    ["wrong file mode on SKILL.md (0444)", (c) => chm(c.dir, c.skill, 0o444)],
    ["wrong file mode on non-exec file (0500)", (c) => chm(c.dir, c.skill, 0o500)],
    [
      "wrong file mode on exec script (0400)",
      (c) => chm(join(c.dir, "scripts"), join(c.dir, "scripts", "run.sh"), 0o400),
    ],
    ["wrong dir mode on component root (0555)", (c) => chmod(c.dir, 0o555)],
    ["wrong dir mode on nested subdir (0700)", (c) => chmod(join(c.dir, "references"), 0o700)],
    [
      "wrong mode on materialized parent (0755)",
      (c) => chmod(join(c.stateDir, "library", "materialized"), 0o755),
    ],
    [
      "hard-linked skill file (nlink > 1)",
      (c) => NodeFS.linkSync(c.skill, join(c.revDir, "hl-skill")),
    ],
    ["extra unexpected file inside tree", addStray],
    [
      "extra empty directory inside tree",
      (c) => withWritable(c.dir, () => mkdir(join(c.dir, "empty-extra"), { mode: 0o500 })),
    ],
    [
      "missing expected file inside tree",
      (c) => withWritable(join(c.dir, "scripts"), () => unlink(join(c.dir, "scripts", "run.sh"))),
    ],
    ["receiptless tree differing by one byte", flipSkill, true],
    ["receiptless tree differing by one mode", (c) => chm(c.dir, c.skill, 0o444), true],
    ["receiptless tree with one extra entry", addStray, true],
    [
      "tampered tree with disagreeing receipt",
      (c) => {
        flipSkill(c);
        rewriteReadOnlyFile(c.receipt, `v1 sha256:${"f".repeat(64)}\n`);
      },
    ],
    ["orphaned receipt without component dir", (c) => rmDir(c.dir)],
    ["unreadable receipt (0000)", (c) => chmod(c.receipt, 0)],
    ["unreadable published root (0000)", (c) => chmod(c.dir, 0)],
    ["readable non-searchable published root (0400)", (c) => chmod(c.dir, 0o400)],
    ["unreadable cached SKILL.md (0000)", (c) => chm(c.dir, c.skill, 0)],
    [
      "directory occupying receipt path",
      (c) => replaceReceipt(c, (r) => mkdir(r, { mode: 0o700 })),
    ],
    [
      "FIFO occupying receipt path",
      (c) => replaceReceipt(c, (r) => NodeChildProcess.execFileSync("mkfifo", [r])),
    ],
    [
      "regular file occupying component path",
      (c) => {
        rmDir(c.dir);
        writeFile(c.dir, "x", { mode: 0o400 });
      },
    ],
  ])("refuses tampered/corrupt cache without overwriting: $0", ([_label, tamper, unlinkReceipt]) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const materializer = yield* LibraryMaterializer.LibraryMaterializer;
      const fooRef = refOf(yield* importFixture(), "foo");
      const published = yield* materializer.materialize(fooRef);
      const revDir = NodePath.dirname(published.directory);
      const receipt = join(revDir, ".ready.foo");
      if (unlinkReceipt) unlink(receipt);

      tamper({
        dir: published.directory,
        revDir,
        stateDir: config.stateDir,
        receipt,
        skill: published.skillFile,
      });
      const receiptBefore =
        !unlinkReceipt &&
        exists(receipt) &&
        lstat(receipt).isFile() &&
        (modeOf(receipt) & 0o400) !== 0
          ? readText(receipt, "utf8")
          : null;
      expect((yield* materializer.materialize(fooRef).pipe(Effect.flip)).reason).toBe(
        "cache-conflict",
      );
      if (unlinkReceipt) expect(exists(receipt)).toBe(false);
      if (receiptBefore !== null) expect(readText(receipt, "utf8")).toBe(receiptBefore);
    }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "canonicalizes symlinked stateDir once and refuses symlinks anywhere below stateDir",
    () =>
      Effect.gen(function* () {
        const realBase = yield* makeSafeTempDir("t3-materializer-real-base-");
        const linkBase = yield* makeSafeTempDir("t3-materializer-link-base-");
        const linkedRoot = join(linkBase, "via-link");
        NodeFS.symlinkSync(realBase, linkedRoot);

        const canonicalResult = yield* Effect.gen(function* () {
          const materializer = yield* LibraryMaterializer.LibraryMaterializer;
          return yield* materializer.materialize(refOf(yield* importFixture(), "foo"));
        }).pipe(Effect.provide(makeMaterializerEnv(linkedRoot)));
        expect(canonicalResult.directory.startsWith(realBase)).toBe(true);

        const outside = yield* makeSafeTempDir("t3-materializer-outside-");
        let counter = 0;
        const linkDirOutside = (target: string) => {
          chmodTreeWritableForCleanup(target);
          NodeFS.rmSync(target, { recursive: true });
          NodeFS.symlinkSync(outside, target);
        };
        const moveAndLink = (target: string, modeAfter?: number) => {
          const moved = join(outside, `moved-${(counter += 1)}`);
          NodeFS.renameSync(target, moved);
          if (modeAfter !== undefined) chmod(moved, modeAfter);
          NodeFS.symlinkSync(moved, target);
        };

        const levels: ReadonlyArray<readonly [string, (s: string, r: string, d: string) => void]> =
          [
            ["library", (s) => moveAndLink(join(s, "library"))],
            ["materialized", (s) => linkDirOutside(join(s, "library", "materialized"))],
            ["v1", (s) => linkDirOutside(join(s, "library", "materialized", "v1"))],
            ["revisionDir", (_s, r) => linkDirOutside(r)],
            [
              "component",
              (_s, _r, d) => {
                chmod(d, 0o700);
                moveAndLink(d, 0o500);
              },
            ],
            ["receipt", (_s, r) => moveAndLink(join(r, ".ready.foo"))],
            ["SKILL.md", (_s, _r, d) => withWritable(d, () => moveAndLink(join(d, "SKILL.md")))],
          ];
        for (const [label, replace] of levels) {
          yield* Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const mat = yield* LibraryMaterializer.LibraryMaterializer;
            const fooRef = refOf(yield* importFixture(), "foo");
            const first = yield* mat.materialize(fooRef);
            replace(config.stateDir, NodePath.dirname(first.directory), first.directory);
            expect((yield* mat.materialize(fooRef).pipe(Effect.flip)).reason, label).toBe(
              "cache-conflict",
            );
          }).pipe(Effect.provide(makeMaterializerEnv()));
        }
        expect(exists(join(outside, "v1"))).toBe(false);
        expect(exists(join(outside, PACKAGE_ID))).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces path-length bounds, volume EEXIST classification, and strict listing verification",
    () =>
      Effect.gen(function* () {
        // 1. P2-2: exact platform absolute path length boundary (padding lives in baseDir so package stays valid on Linux too).
        const maxPathBytes = (yield* HostProcess.Platform) === "darwin" ? 1023 : 4095;
        const buildPathFixture = (tempRoot: string, componentId: string, targetBytes: number) => {
          const rel = "data/file.txt";
          const tail = join(
            "userdata",
            "library",
            "materialized",
            "v1",
            PACKAGE_ID,
            "0".repeat(64),
            componentId,
            rel,
          );
          let rem = targetBytes - Buffer.byteLength(join(tempRoot, tail));
          const segs: Array<string> = [];
          while (rem > 0) {
            const len = Math.min(200, rem - 1);
            if (len < 1) break;
            segs.push("d".repeat(len));
            rem -= len + 1;
          }
          if (rem > 0) segs[segs.length - 1] = `${segs.at(-1)!}${"e".repeat(rem)}`;
          const baseDir = join(tempRoot, ...segs);
          return { baseDir, rel, expectedPath: join(baseDir, tail) };
        };
        for (const boundary of [1023, 4095]) {
          const sample = buildPathFixture("/tmp/t3-path-probe", "a".repeat(32), boundary);
          expect(isPortablePackagePath(`skills/${"a".repeat(32)}/${sample.rel}`)).toBe(true);
          expect(sample.rel.split("/").length - 1).toBeLessThanOrEqual(
            SKILL_MATERIALIZATION_LIMITS.maxDepth,
          );
          expect(Buffer.byteLength(sample.expectedPath)).toBe(boundary);
        }
        const runPathCase = (componentId: string, targetBytes: number) =>
          Effect.gen(function* () {
            const tempRoot = yield* makeSafeTempDir("t3-materializer-path-");
            const { baseDir, rel, expectedPath } = buildPathFixture(
              tempRoot,
              componentId,
              targetBytes,
            );
            expect(Buffer.byteLength(expectedPath)).toBe(targetBytes);
            mkdir(baseDir, { recursive: true });
            return yield* Effect.gen(function* () {
              const config = yield* ServerConfig.ServerConfig;
              const mat = yield* LibraryMaterializer.LibraryMaterializer;
              const revId = yield* importFixture(singleSkillTree(componentId, { [rel]: "ok" }));
              const exit = yield* Effect.exit(mat.materialize(refOf(revId, componentId)));
              return { exit, rel, stateDir: config.stateDir };
            }).pipe(Effect.provide(makeMaterializerEnv(baseDir)));
          });

        const exact = yield* runPathCase("a".repeat(32), maxPathBytes);
        expect(Exit.isSuccess(exact.exit)).toBe(true);
        if (Exit.isSuccess(exact.exit)) {
          expect(Buffer.byteLength(join(exact.exit.value.directory, exact.rel))).toBe(maxPathBytes);
        }
        const over = yield* runPathCase("b".repeat(32), maxPathBytes + 1);
        expect(failReason(over.exit)).toBe("limit");
        expect(exists(join(over.stateDir, "library", "materialized"))).toBe(false);

        // 2. P2-1: volume EEXIST collision during staging -> typed unsafe-path.
        yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const library = yield* PackageLibrary.PackageLibrary;
          const mat = yield* LibraryMaterializer.LibraryMaterializer;
          const probe = yield* makeSafeTempDir("t3-materializer-casefold-");
          writeFile(join(probe, "σ.txt"), "a");
          if (exists(join(probe, "ς.txt"))) {
            const manifest = encoder.encode(
              JSON.stringify({
                schemaVersion: 1,
                packageId: PACKAGE_ID,
                components: [{ id: "sigma", kind: "skill", path: "skills/sigma" }],
              }),
            );
            const mk = (p: string, b: Uint8Array) => ({
              file: { path: p, size: b.byteLength, executable: false, sha256: sha256Digest(b) },
              contentBase64: Buffer.from(b).toString("base64"),
            });
            const portableFiles = [
              mk("t3-package.json", manifest),
              mk("skills/sigma/SKILL.md", encoder.encode(skillMd("sigma"))),
              mk("skills/sigma/σ.txt", encoder.encode("sigma")),
              mk("skills/sigma/ς.txt", encoder.encode("final sigma")),
            ];
            const built = buildRevision({
              files: portableFiles.map((f) => f.file),
              manifestBytes: manifest,
            });
            if (!built.ok) throw new Error("unexpected portable revision failure");
            const revId = built.revision.revisionId;
            yield* library.importPortable({
              packageId: PACKAGE_ID,
              revisionId: revId,
              revision: {
                schemaVersion: 1,
                packageId: PACKAGE_ID,
                revisionId: revId,
                files: portableFiles,
              },
            });
            const sigmaRef = refOf(revId, "sigma");
            expect((yield* mat.materialize(sigmaRef).pipe(Effect.flip)).reason).toBe("unsafe-path");
            expect(readdir(revDirOf(config.stateDir, sigmaRef))).toEqual([]);
          } else {
            const revId = yield* importFixture();
            using hook = interposeStaging({
              op: "create",
              matches: (m) => m.name === "data.txt",
              before: (child) => {
                child.emit("message", {
                  ok: false,
                  code: "EEXIST",
                  message: "EEXIST",
                  unsafe: false,
                });
                return "drop";
              },
            });
            expect(
              (yield* mat.materialize(refOf(revId, "foo.ready")).pipe(Effect.flip)).reason,
            ).toBe("unsafe-path");
            expect(hook.fired()).toBe(true);
          }
        }).pipe(Effect.provide(makeMaterializerEnv()));

        // 3. P1-4: duplicate directory listing + non-UTF-8 entry names fail strict verification.
        const rootPath = yield* makeSafeTempDir("t3-materializer-strict-list-");
        const launch = {
          executable: yield* HostProcess.ExecutablePath,
          isExecutable: yield* HostProcess.IsExecutable,
          environment: yield* HostProcess.Environment,
        };
        const skillBytes = encoder.encode(skillMd("dup"));
        const otherBytes = encoder.encode("other");
        let sawDuplicateList = false;
        spawnHook.current = (child) => {
          const origEmit = child.emit.bind(child);
          child.emit = ((event: string | symbol, ...args: Array<unknown>) => {
            const reply =
              event === "message"
                ? (args[0] as { ok?: boolean; value?: { entries?: Array<{ name: string }> } })
                : null;
            if (reply?.ok && reply.value?.entries?.[0]?.name === "SKILL.md") {
              sawDuplicateList = true;
              reply.value = {
                ...reply.value,
                entries: [reply.value.entries[0], reply.value.entries[0]],
              };
            }
            return origEmit(event, ...args);
          }) as typeof child.emit;
        };
        const expectEntry = (b: Uint8Array) => ({
          size: b.byteLength,
          sha256: sha256Digest(b),
          executable: false,
        });
        const tree = makeStagingTree(yield* HostProcess.Platform, launch)!;
        const matched = yield* Effect.promise(async () => {
          const root = await tree.openRoot(rootPath);
          const written = await tree.writeFile(root, "SKILL.md", skillBytes, 0o400, {
            fsync: true,
            unpublished: false,
          });
          await tree.fsyncFile(root, "SKILL.md", written);
          chmod(rootPath, 0o500);
          return tree.matches(
            root,
            new Map([
              ["SKILL.md", expectEntry(skillBytes)],
              ["other.txt", expectEntry(otherBytes)],
            ]),
            {
              directoryMode: 0o500,
              fileModes: { regular: 0o400, executable: 0o500 },
              requireSingleLink: true,
              strictDirectories: true,
              maxEntriesPerDirectory: 16,
            },
          );
        }).pipe(
          Effect.ensuring(
            Effect.promise(async () => {
              spawnHook.current = undefined;
              chmod(rootPath, 0o700);
              await tree.close();
            }),
          ),
        );
        expect([sawDuplicateList, matched]).toEqual([true, false]);

        const helperDir = yield* makeSafeTempDir("t3-materializer-utf8-");
        let sawInvalidName = false;
        spawnHook.sourcePrefix = `(()=>{const _fs=process.getBuiltinModule("node:fs"),_od=_fs.opendirSync,_ls=_fs.lstatSync;_fs.opendirSync=(p,o)=>{const d=_od(p,o);let n=0;return{readSync:()=>n++?null:{name:o?.encoding==="buffer"?Buffer.from([0x61,0xff]):"a\\ufffd"},closeSync:()=>d.closeSync()};};_fs.lstatSync=(_,o)=>_ls(".",o);})();`;
        spawnHook.current = (child) =>
          void child.on("message", (m: { ok?: boolean; value?: { invalidName?: boolean } }) => {
            if (m.ok && m.value?.invalidName) sawInvalidName = true;
          });
        const utf8Tree = makeStagingTree(yield* HostProcess.Platform, launch)!;
        const utf8Matched = yield* Effect.promise(async () =>
          utf8Tree.matches(
            await utf8Tree.openRoot(helperDir),
            new Map([["a", { size: 1, sha256: sha256Digest("x"), executable: false }]]),
            { maxEntriesPerDirectory: 4 },
          ),
        ).pipe(
          Effect.ensuring(
            Effect.promise(async () => {
              spawnHook.sourcePrefix = undefined;
              spawnHook.current = undefined;
              await utf8Tree.close();
            }),
          ),
        );
        expect([sawInvalidName, utf8Matched]).toEqual([true, false]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
