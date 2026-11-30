// @effect-diagnostics nodeBuiltinImport:off -- tests inspect real POSIX modes/inodes and interpose helper IPC.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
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
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...args);
    spawnHook.current?.(child);
    return child;
  };
  return { ...actual, spawn: spawn as typeof actual.spawn };
});

const PACKAGE_ID = "acme.skill-kit" as LibraryPackageId;
const encoder = new TextEncoder();

function resolveHomeT3Roots(): ReadonlyArray<string> {
  const lexical = NodePath.resolve(NodeOS.homedir(), ".t3");
  const roots = [lexical];
  try {
    const canonical = NodeFS.realpathSync(lexical);
    if (canonical !== lexical) roots.push(canonical);
  } catch {
    // ~/.t3 may not exist on a clean test host.
  }
  return roots;
}

function assertPathOutsideHomeT3(targetPath: string): void {
  const candidates = [NodePath.resolve(targetPath)];
  try {
    const canonical = NodeFS.realpathSync(targetPath);
    if (!candidates.includes(canonical)) candidates.push(canonical);
  } catch {
    // Target may not exist yet; lexical check still runs.
  }
  for (const homeT3 of resolveHomeT3Roots()) {
    const prefix = `${homeT3}${NodePath.sep}`;
    for (const candidate of candidates) {
      if (candidate === homeT3 || candidate.startsWith(prefix)) {
        throw new Error(
          `Refusing to write inside ~/.t3 in tests: '${targetPath}' resolves under '${homeT3}'. Set TMPDIR inside the worktree.`,
        );
      }
    }
  }
}

type SourceTree = Record<string, string | { readonly contents: string; readonly mode: number }>;

const skillMd = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: Inert ${name} skill.\n${extra}---\nUse references/deep/guide.md.\n`;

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

const makeSafeTempDir = Effect.fn("makeSafeTempDir")(function* (prefix: string) {
  assertPathOutsideHomeT3(NodeOS.tmpdir());
  const fileSystem = yield* FileSystem.FileSystem;
  const created = yield* fileSystem.makeTempDirectoryScoped({ prefix });
  const canonical = yield* fileSystem.realPath(created);
  assertPathOutsideHomeT3(canonical);
  // LIFO finalizer restores 0700 on 0500 published trees before makeTempDirectoryScoped deletes them.
  yield* Effect.addFinalizer(() => Effect.sync(() => chmodTreeWritableForCleanup(canonical)));
  return canonical;
});

const writeSourceTree = Effect.fn("writeSourceTree")(function* (root: string, tree: SourceTree) {
  assertPathOutsideHomeT3(root);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [relativePath, entry] of Object.entries(tree)) {
    const target = path.join(root, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    if (typeof entry === "string") {
      yield* fileSystem.writeFileString(target, entry);
    } else {
      yield* fileSystem.writeFileString(target, entry.contents);
      yield* fileSystem.chmod(target, entry.mode);
    }
  }
});

const makeMaterializerEnv = (baseDir?: string) => {
  const configLayer =
    baseDir === undefined
      ? Layer.unwrap(
          Effect.gen(function* () {
            const dir = yield* makeSafeTempDir("t3-materializer-test-");
            return ServerConfig.layerTest(process.cwd(), dir);
          }),
        )
      : Layer.unwrap(
          Effect.sync(() => {
            assertPathOutsideHomeT3(baseDir);
            return ServerConfig.layerTest(process.cwd(), baseDir);
          }),
        );
  const packageLayer = PackageLibrary.layer.pipe(Layer.provideMerge(configLayer));
  return LibraryMaterializer.layer.pipe(
    Layer.provideMerge(packageLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const importFixture = Effect.fn("importFixture")(function* (
  tree: SourceTree = defaultSourceTree(),
) {
  const library = yield* PackageLibrary.PackageLibrary;
  const sourceDir = yield* makeSafeTempDir("t3-materializer-source-");
  yield* writeSourceTree(sourceDir, tree);
  const ingested = yield* library.importDirectory({ sourcePath: sourceDir });
  return ingested.revision.revisionId;
});

const modeOf = (targetPath: string) => NodeFS.lstatSync(targetPath).mode & 0o7777;

const chmodTreeWritableForCleanup = (root: string) => {
  const walk = (current: string) => {
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(current);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      try {
        NodeFS.chmodSync(current, 0o700);
      } catch {
        return;
      }
      for (const name of NodeFS.readdirSync(current)) {
        walk(NodePath.join(current, name));
      }
    }
  };
  walk(root);
};

interface InterposeMessage {
  readonly op: string;
  readonly name?: string;
  readonly path?: string;
  readonly from?: string;
  readonly to?: string;
}

/**
 * Intercepts staging-helper IPC messages matching `predicate` on the `nth` occurrence (1-based).
 * Returning `"drop"` prevents forwarding `message` (e.g. when `before` killed the child).
 */
function interposeStaging(hook: {
  readonly op: string;
  readonly matches?: (message: InterposeMessage) => boolean;
  readonly nth?: number;
  readonly before: (
    child: NodeChildProcess.ChildProcess,
    message: InterposeMessage,
  ) => Promise<"drop" | void> | "drop" | void;
  readonly after?: () => void;
}) {
  let seen = 0;
  let fired = false;
  let spawns = 0;
  const targetNth = hook.nth ?? 1;
  const answered = Promise.withResolvers<void>();
  spawnHook.current = (child) => {
    spawns += 1;
    const send = child.send.bind(child) as (
      message: unknown,
      callback?: (error: Error | null) => void,
    ) => boolean;
    child.send = ((message: InterposeMessage, callback?: (error: Error | null) => void) => {
      if (fired || message.op !== hook.op || !(hook.matches?.(message) ?? true)) {
        return send(message, callback);
      }
      seen += 1;
      if (seen !== targetNth) return send(message, callback);
      fired = true;
      void Promise.resolve(hook.before(child, message)).then((action) => {
        if (action === "drop") {
          answered.resolve();
          return;
        }
        child.prependOnceListener("message", () => {
          hook.after?.();
          answered.resolve();
        });
        send(message, callback);
      });
      return true;
    }) as typeof child.send;
  };
  return {
    fired: () => fired,
    spawns: () => spawns,
    answered: answered.promise,
    [Symbol.dispose]: () => {
      spawnHook.current = undefined;
    },
  };
}

describe("LibraryMaterializer", () => {
  it("refuses any test path located under ~/.t3", () => {
    const forbidden = NodePath.join(NodeOS.homedir(), ".t3", "userdata", "state");
    expect(() => assertPathOutsideHomeT3(forbidden)).toThrow(/Refusing to write inside ~\/\.t3/);
  });

  it.effect(
    "materializes owner-only trees with leading-dot receipts, avoids dot-id collisions, and reuses after restart",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const revisionHex = revisionId.slice("sha256:".length);

        const fooRef = {
          packageId: PACKAGE_ID,
          revisionId,
          componentId: "foo" as LibraryComponentId,
        };
        const dotRef = {
          packageId: PACKAGE_ID,
          revisionId,
          componentId: "foo.ready" as LibraryComponentId,
        };

        const first = yield* materializer.materialize(fooRef);
        const dotSkill = yield* materializer.materialize(dotRef);

        const revisionDir = NodePath.join(
          config.stateDir,
          "library",
          "materialized",
          "v1",
          PACKAGE_ID,
          revisionHex,
        );
        expect(first.reused).toBe(false);
        expect(first.ref).toEqual(fooRef);
        expect(first.directory).toBe(NodePath.join(revisionDir, "foo"));
        expect(first.skillFile).toBe(NodePath.join(first.directory, "SKILL.md"));
        expect(first.fileCount).toBe(4);
        expect(first.treeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

        expect(dotSkill.reused).toBe(false);
        expect(dotSkill.directory).toBe(NodePath.join(revisionDir, "foo.ready"));
        expect(dotSkill.fileCount).toBe(2);

        // Verify exact on-disk layout and owner-only modes.
        expect(NodeFS.readdirSync(revisionDir).toSorted()).toEqual([
          ".ready.foo",
          ".ready.foo.ready",
          "foo",
          "foo.ready",
        ]);
        expect(modeOf(NodePath.join(config.stateDir, "library", "materialized"))).toBe(0o700);
        expect(modeOf(NodePath.join(config.stateDir, "library", "materialized", "v1"))).toBe(0o700);
        expect(modeOf(revisionDir)).toBe(0o700);

        expect(modeOf(first.directory)).toBe(0o500);
        expect(modeOf(NodePath.join(first.directory, "references"))).toBe(0o500);
        expect(modeOf(NodePath.join(first.directory, "references", "deep"))).toBe(0o500);
        expect(modeOf(NodePath.join(first.directory, "scripts"))).toBe(0o500);
        expect(modeOf(NodePath.join(first.directory, "hooks"))).toBe(0o500);

        const skillStat = NodeFS.lstatSync(first.skillFile);
        expect(skillStat.mode & 0o7777).toBe(0o400);
        expect(skillStat.nlink).toBe(1);
        const scriptStat = NodeFS.lstatSync(NodePath.join(first.directory, "scripts", "run.sh"));
        expect(scriptStat.mode & 0o7777).toBe(0o500);
        expect(scriptStat.nlink).toBe(1);

        const fooReceipt = NodePath.join(revisionDir, ".ready.foo");
        const receiptStat = NodeFS.lstatSync(fooReceipt);
        expect(receiptStat.mode & 0o7777).toBe(0o400);
        expect(receiptStat.nlink).toBe(1);
        expect(NodeFS.readFileSync(fooReceipt, "utf8")).toBe(`v1 ${first.treeDigest}\n`);
        expect(NodeFS.readFileSync(NodePath.join(revisionDir, ".ready.foo.ready"), "utf8")).toBe(
          `v1 ${dotSkill.treeDigest}\n`,
        );

        // Same-instance reuse and fresh-instance (restart) reuse both verify and reuse without rewriting.
        const initialIno = NodeFS.lstatSync(first.directory).ino;
        const second = yield* materializer.materialize(fooRef);
        expect(second).toEqual({ ...first, reused: true });
        expect(NodeFS.lstatSync(first.directory).ino).toBe(initialIno);

        const freshServices = yield* Layer.build(Layer.fresh(makeMaterializerEnv(config.baseDir)));
        const freshMaterializer = Context.get(
          freshServices,
          LibraryMaterializer.LibraryMaterializer,
        );
        expect(freshMaterializer).not.toBe(materializer);
        const restarted = yield* freshMaterializer.materialize(fooRef);
        expect(restarted).toEqual({ ...first, reused: true });
        expect(NodeFS.lstatSync(first.directory).ino).toBe(initialIno);
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "maps revision, planner, platform, and size-cap errors cleanly without leaking filesystem paths",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const refOf = (componentId: string) => ({
          packageId: PACKAGE_ID,
          revisionId,
          componentId: componentId as LibraryComponentId,
        });

        const checkError = (
          error: LibraryMaterializer.LibraryMaterializerError,
          expectedReason: LibraryMaterializer.LibraryMaterializerErrorReason,
        ) => {
          expect(error).toBeInstanceOf(LibraryMaterializer.LibraryMaterializerError);
          expect(error.reason).toBe(expectedReason);
          expect(error.message).not.toContain(config.stateDir);
          expect(error.message).not.toContain(config.baseDir);
        };

        checkError(
          yield* materializer
            .materialize(refOf("foo"))
            .pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.flip),
          "unsupported-platform",
        );
        expect(NodeFS.existsSync(NodePath.join(config.stateDir, "library", "materialized"))).toBe(
          false,
        );

        checkError(
          yield* materializer
            .materialize({
              packageId: PACKAGE_ID,
              revisionId: `sha256:${"0".repeat(64)}` as LibraryRevisionId,
              componentId: "foo" as LibraryComponentId,
            })
            .pipe(Effect.flip),
          "revision-unavailable",
        );
        checkError(
          yield* materializer.materialize(refOf("missing")).pipe(Effect.flip),
          "component-not-found",
        );
        checkError(yield* materializer.materialize(refOf("shared")).pipe(Effect.flip), "not-skill");
        checkError(
          yield* materializer.materialize(refOf("tracker")).pipe(Effect.flip),
          "not-skill",
        );
        checkError(
          yield* materializer.materialize(refOf("external-dep")).pipe(Effect.flip),
          "unsupported-layout",
        );
        checkError(
          yield* materializer.materialize(refOf("embedded-hooks")).pipe(Effect.flip),
          "unsupported-layout",
        );
        checkError(
          yield* materializer.materialize(refOf("unsafe-skill")).pipe(Effect.flip),
          "unsafe-path",
        );
        checkError(
          yield* materializer.materialize(refOf("../escape")).pipe(Effect.flip),
          "unsafe-path",
        );

        // Corrupt a stored blob in PackageLibrary -> revision-unavailable.
        const guideDigest = sha256Digest("# Guide\nRead carefully.\n").slice("sha256:".length);
        const blobFile = NodePath.join(
          config.stateDir,
          "library",
          "blobs",
          "sha256",
          guideDigest.slice(0, 2),
          guideDigest,
        );
        NodeFS.writeFileSync(blobFile, "tampered bytes of wrong len");
        checkError(
          yield* materializer.materialize(refOf("foo")).pipe(Effect.flip),
          "revision-unavailable",
        );
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect("refuses SKILL.md exceeding 8 MiB before reading its bytes from PackageLibrary", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeSafeTempDir("t3-materializer-oversize-");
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
      const stubLibrary = PackageLibrary.PackageLibrary.of({
        ...({} as PackageLibrary.PackageLibrary["Service"]),
        openRevision: () =>
          Effect.succeed({
            revision: built.revision,
            readFile: () => {
              readFileCalled = true;
              return Effect.die("readFile must not run for >8 MiB SKILL.md");
            },
          }),
      });

      const error = yield* Effect.gen(function* () {
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        return yield* materializer
          .materialize({
            packageId: PACKAGE_ID,
            revisionId: built.revision.revisionId,
            componentId: "huge" as LibraryComponentId,
          })
          .pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          LibraryMaterializer.layer.pipe(
            Layer.provide(Layer.succeed(PackageLibrary.PackageLibrary, stubLibrary)),
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      expect(error.reason).toBe("limit");
      expect(readFileCalled).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "recovers cleanly from interruption before publication, including after chmod 0500 (no EACCES)",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const revisionHex = revisionId.slice("sha256:".length);
        const revisionDir = NodePath.join(
          config.stateDir,
          "library",
          "materialized",
          "v1",
          PACKAGE_ID,
          revisionHex,
        );
        const fooRef = {
          packageId: PACKAGE_ID,
          revisionId,
          componentId: "foo" as LibraryComponentId,
        };

        // FP-1: Interrupt mid-write before chmod.
        {
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          using hook = interposeStaging({
            op: "create",
            matches: (message) => message.name === "guide.md",
            before: async () => {
              entered.resolve();
              await release.promise;
            },
          });
          const fiber = yield* Effect.forkChild(materializer.materialize(fooRef));
          yield* Effect.promise(() => entered.promise);
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
          release.resolve();
          yield* Effect.promise(() => hook.answered);
          yield* Fiber.join(interrupting);
          expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
          expect(NodeFS.readdirSync(revisionDir)).toEqual([]);
        }

        // FP-2: Interrupt right before rename, AFTER nested subdirs and .staging-* are already 0500.
        {
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          let observedStagingMode = 0;
          let observedNestedMode = 0;
          using hook = interposeStaging({
            op: "fsyncDirectory",
            matches: () => {
              const name = NodeFS.readdirSync(revisionDir).find((item) =>
                item.startsWith(".staging-"),
              );
              return name !== undefined && modeOf(NodePath.join(revisionDir, name)) === 0o500;
            },
            before: async () => {
              const name = NodeFS.readdirSync(revisionDir).find((item) =>
                item.startsWith(".staging-"),
              )!;
              const stagingDir = NodePath.join(revisionDir, name);
              observedStagingMode = modeOf(stagingDir);
              observedNestedMode = modeOf(NodePath.join(stagingDir, "references", "deep"));
              entered.resolve();
              await release.promise;
            },
          });
          const fiber = yield* Effect.forkChild(materializer.materialize(fooRef));
          yield* Effect.promise(() => entered.promise);
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
          release.resolve();
          yield* Effect.promise(() => hook.answered);
          yield* Fiber.join(interrupting);
          expect(hook.fired()).toBe(true);
          expect(observedStagingMode).toBe(0o500);
          expect(observedNestedMode).toBe(0o500);
          expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
          expect(NodeFS.readdirSync(revisionDir)).toEqual([]);
        }

        // Subsequent call succeeds cleanly after both pre-publish interruptions.
        const result = yield* materializer.materialize(fooRef);
        expect(result.reused).toBe(false);
        expect(NodeFS.readdirSync(revisionDir).toSorted()).toEqual([".ready.foo", "foo"]);
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "handles hard crash before publication, between publication and receipt, and after receipt",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const revisionHex = revisionId.slice("sha256:".length);
        const revisionDir = NodePath.join(
          config.stateDir,
          "library",
          "materialized",
          "v1",
          PACKAGE_ID,
          revisionHex,
        );
        const fooRef = {
          packageId: PACKAGE_ID,
          revisionId,
          componentId: "foo" as LibraryComponentId,
        };
        const dotRef = {
          packageId: PACKAGE_ID,
          revisionId,
          componentId: "foo.ready" as LibraryComponentId,
        };

        // FP-3: Helper SIGKILL right before rename cleans up 0500 staging via close(); an orphaned
        // 0500 .staging-* left by a dead server process also does not brick subsequent materialization.
        {
          let stagingName = "";
          using hook = interposeStaging({
            op: "rename",
            matches: (message) => message.to === "foo",
            before: (child, message) => {
              stagingName = message.from!;
              child.kill("SIGKILL");
              return "drop";
            },
          });
          const err = yield* materializer.materialize(fooRef).pipe(Effect.flip);
          expect(hook.fired()).toBe(true);
          expect(err.reason).toBe("io");
          expect(NodeFS.existsSync(NodePath.join(revisionDir, stagingName))).toBe(false);
          expect(NodeFS.existsSync(NodePath.join(revisionDir, "foo"))).toBe(false);
        }
        const orphanStaging = NodePath.join(revisionDir, ".staging-deadbeef01234567");
        NodeFS.mkdirSync(orphanStaging, { mode: 0o700 });
        NodeFS.writeFileSync(NodePath.join(orphanStaging, "SKILL.md"), "stale", { mode: 0o400 });
        NodeFS.chmodSync(orphanStaging, 0o500);

        // FP-5: Hard crash AFTER .ready.foo is written & fsynced (before 2nd parent fsyncDirectory).
        {
          using hook = interposeStaging({
            op: "fsyncDirectory",
            matches: () => NodeFS.existsSync(NodePath.join(revisionDir, ".ready.foo")),
            before: (child) => {
              child.kill("SIGKILL");
              return "drop";
            },
          });
          const err = yield* materializer.materialize(fooRef).pipe(Effect.flip);
          expect(hook.fired()).toBe(true);
          expect(err.reason).toBe("io");
          expect(NodeFS.existsSync(NodePath.join(revisionDir, "foo"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(revisionDir, ".ready.foo"))).toBe(true);
          expect(NodeFS.existsSync(orphanStaging)).toBe(true);
        }
        // Next call verifies and reuses the published tree + receipt cleanly!
        const reusedAfterCrash = yield* materializer.materialize(fooRef);
        expect(reusedAfterCrash.reused).toBe(true);

        // FP-4: Hard crash BETWEEN rename and writing .ready.foo.ready -> next call verifies and adopts it.
        {
          using hook = interposeStaging({
            op: "create",
            matches: (message) => message.name === ".ready.foo.ready",
            before: (child) => {
              child.kill("SIGKILL");
              return "drop";
            },
          });
          const err = yield* materializer.materialize(dotRef).pipe(Effect.flip);
          expect(hook.fired()).toBe(true);
          expect(err.reason).toBe("io");
        }
        const dotDir = NodePath.join(revisionDir, "foo.ready");
        const dotReceipt = NodePath.join(revisionDir, ".ready.foo.ready");
        expect(NodeFS.existsSync(dotDir)).toBe(true);
        expect(NodeFS.existsSync(dotReceipt)).toBe(false);
        const dotInoBefore = NodeFS.lstatSync(dotDir).ino;

        const adopted = yield* materializer.materialize(dotRef);
        expect(adopted.reused).toBe(true);
        expect(NodeFS.lstatSync(dotDir).ino).toBe(dotInoBefore);
        expect(NodeFS.existsSync(dotReceipt)).toBe(true);
        expect(modeOf(dotReceipt)).toBe(0o400);
        expect(NodeFS.readFileSync(dotReceipt, "utf8")).toBe(`v1 ${adopted.treeDigest}\n`);

        // Sole waiter interrupted after rename and before receipt -> retry verifies and adopts cleanly.
        const cancelTree: SourceTree = {
          "t3-package.json": JSON.stringify({
            schemaVersion: 1,
            packageId: "acme.cancel-pack",
            components: [{ id: "cancel", kind: "skill", path: "skills/cancel" }],
          }),
          "skills/cancel/SKILL.md": skillMd("cancel"),
        };
        const cancelRevId = yield* importFixture(cancelTree);
        const cancelRef = {
          packageId: "acme.cancel-pack" as LibraryPackageId,
          revisionId: cancelRevId,
          componentId: "cancel" as LibraryComponentId,
        };
        const cancelRevDir = NodePath.join(
          config.stateDir,
          "library",
          "materialized",
          "v1",
          "acme.cancel-pack",
          cancelRevId.slice("sha256:".length),
        );
        const cancelDir = NodePath.join(cancelRevDir, "cancel");
        const cancelReceipt = NodePath.join(cancelRevDir, ".ready.cancel");
        {
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          using hook = interposeStaging({
            op: "fsyncDirectory",
            matches: () => NodeFS.existsSync(cancelDir),
            before: async () => {
              entered.resolve();
              await release.promise;
            },
          });
          const waiter = yield* Effect.forkChild(materializer.materialize(cancelRef));
          yield* Effect.promise(() => entered.promise);
          const interrupting = yield* Fiber.interrupt(waiter).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          release.resolve();
          yield* Effect.promise(() => hook.answered);
          yield* Fiber.join(interrupting);
          expect(Exit.hasInterrupts(yield* Fiber.await(waiter))).toBe(true);
          expect(NodeFS.existsSync(cancelDir)).toBe(true);
          expect(NodeFS.existsSync(cancelReceipt)).toBe(false);
        }
        const retried = yield* materializer.materialize(cancelRef);
        expect(retried.reused).toBe(true);
        expect(NodeFS.existsSync(cancelReceipt)).toBe(true);

        chmodTreeWritableForCleanup(NodePath.join(config.stateDir, "library", "materialized"));
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "coalesces same-process requests and survives interrupting one of multiple waiters",
    () =>
      Effect.gen(function* () {
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const fooRef = {
          packageId: PACKAGE_ID,
          revisionId,
          componentId: "foo" as LibraryComponentId,
        };

        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        using hook = interposeStaging({
          op: "makeDirectory",
          matches: (message) => message.name?.startsWith(".staging-") ?? false,
          before: async () => {
            entered.resolve();
            await release.promise;
          },
        });
        const f1 = yield* Effect.forkChild(materializer.materialize(fooRef));
        yield* Effect.promise(() => entered.promise);
        const f2 = yield* materializer
          .materialize(fooRef)
          .pipe(Effect.forkChild({ startImmediately: true }));
        const f3 = yield* materializer
          .materialize(fooRef)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(f1);
        release.resolve();
        yield* Effect.promise(() => hook.answered);
        const [r2, r3] = yield* Effect.all([Fiber.join(f2), Fiber.join(f3)]);
        expect(hook.spawns()).toBe(1);
        expect(r2).toEqual(r3);
        expect(r2.reused).toBe(false);
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "discards read-only staging and reuses a valid concurrent cross-process winner on rename collision",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const revisionId = yield* importFixture();
        const revisionHex = revisionId.slice("sha256:".length);
        const revisionDir = NodePath.join(
          config.stateDir,
          "library",
          "materialized",
          "v1",
          PACKAGE_ID,
          revisionHex,
        );
        const dotRef = {
          packageId: PACKAGE_ID,
          revisionId,
          componentId: "foo.ready" as LibraryComponentId,
        };

        const atRename = Promise.withResolvers<void>();
        const releaseRename = Promise.withResolvers<void>();
        using hook = interposeStaging({
          op: "rename",
          matches: (message) => message.to === "foo.ready",
          before: async () => {
            atRename.resolve();
            await releaseRename.promise;
          },
        });
        const processBFiber = yield* Effect.forkChild(materializer.materialize(dotRef));
        yield* Effect.promise(() => atRename.promise);

        // Simulate another process with its own LibraryMaterializer instance publishing first.
        const otherServices = yield* Layer.build(Layer.fresh(makeMaterializerEnv(config.baseDir)));
        const otherProcess = Context.get(otherServices, LibraryMaterializer.LibraryMaterializer);
        expect(otherProcess).not.toBe(materializer);
        const winner = yield* otherProcess.materialize(dotRef);
        expect(winner.reused).toBe(false);
        const winnerIno = NodeFS.lstatSync(winner.directory).ino;

        releaseRename.resolve();
        yield* Effect.promise(() => hook.answered);
        const processBResult = yield* Fiber.join(processBFiber);
        expect(processBResult).toEqual({ ...winner, reused: true });
        expect(NodeFS.lstatSync(winner.directory).ino).toBe(winnerIno);
        expect(
          NodeFS.readdirSync(revisionDir).filter((name) => name.startsWith(".staging-")),
        ).toEqual([]);
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "never overwrites an empty directory appearing concurrently and discards read-only staging cleanly",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const materializer = yield* LibraryMaterializer.LibraryMaterializer;
        const otherTree: SourceTree = {
          "t3-package.json": JSON.stringify({
            schemaVersion: 1,
            packageId: "acme.other-pack",
            components: [{ id: "solo", kind: "skill", path: "skills/solo" }],
          }),
          "skills/solo/SKILL.md": skillMd("solo"),
          "skills/solo/sub/note.md": "note\n",
        };
        const soloRevisionId = yield* importFixture(otherTree);
        const soloHex = soloRevisionId.slice("sha256:".length);
        const soloRevDir = NodePath.join(
          config.stateDir,
          "library",
          "materialized",
          "v1",
          "acme.other-pack",
          soloHex,
        );
        const soloRef = {
          packageId: "acme.other-pack" as LibraryPackageId,
          revisionId: soloRevisionId,
          componentId: "solo" as LibraryComponentId,
        };

        let foreignIno = 0n;
        using hook = interposeStaging({
          op: "rename",
          matches: (message) => message.to === "solo",
          before: () => {
            const target = NodePath.join(soloRevDir, "solo");
            NodeFS.mkdirSync(target, { mode: 0o700 });
            foreignIno = NodeFS.lstatSync(target, { bigint: true }).ino;
          },
        });
        const conflict = yield* materializer.materialize(soloRef).pipe(Effect.flip);
        expect(hook.fired()).toBe(true);
        expect(conflict.reason).toBe("cache-conflict");
        expect(NodeFS.lstatSync(NodePath.join(soloRevDir, "solo"), { bigint: true }).ino).toBe(
          foreignIno,
        );
        expect(NodeFS.readdirSync(NodePath.join(soloRevDir, "solo"))).toEqual([]);
        expect(
          NodeFS.readdirSync(soloRevDir).filter((name) => name.startsWith(".staging-")),
        ).toEqual([]);
      }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "enforces max 2 executing and max 8 queued, coalesces same-ref when full, and frees interrupted queue slots",
    () =>
      Effect.gen(function* () {
        const baseDir = yield* makeSafeTempDir("t3-materializer-queue-");
        const components = Array.from({ length: 11 }, (_, index) => ({
          id: `skill-${index}`,
          kind: "skill",
          path: `skills/skill-${index}`,
        }));
        const files: SourceTree = {
          "t3-package.json": JSON.stringify({
            schemaVersion: 1,
            packageId: PACKAGE_ID,
            components,
          }),
        };
        for (let index = 0; index < 11; index += 1) {
          files[`skills/skill-${index}/SKILL.md`] = skillMd(`skill-${index}`);
        }

        const entered0 = yield* Deferred.make<void>();
        const entered1 = yield* Deferred.make<void>();
        const releaseExec = yield* Deferred.make<void>();
        let openCount = 0;

        const baseLayer = PackageLibrary.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const revisionId = yield* importFixture(files).pipe(Effect.provide(baseLayer));

        const gatedLibraryLayer = Layer.effect(
          PackageLibrary.PackageLibrary,
          Effect.gen(function* () {
            const real = yield* PackageLibrary.PackageLibrary;
            return PackageLibrary.PackageLibrary.of({
              ...real,
              openRevision: (input) =>
                Effect.gen(function* () {
                  const call = (openCount += 1);
                  if (call === 1) {
                    Deferred.doneUnsafe(entered0, Exit.void);
                    yield* Deferred.await(releaseExec);
                  } else if (call === 2) {
                    Deferred.doneUnsafe(entered1, Exit.void);
                    yield* Deferred.await(releaseExec);
                  }
                  return yield* real.openRevision(input);
                }),
            });
          }),
        ).pipe(Layer.provide(baseLayer));

        const testLayer = LibraryMaterializer.layer.pipe(
          Layer.provideMerge(gatedLibraryLayer),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const refOf = (index: number) => ({
          packageId: PACKAGE_ID,
          revisionId,
          componentId: `skill-${index}` as LibraryComponentId,
        });

        yield* Effect.gen(function* () {
          const materializer = yield* LibraryMaterializer.LibraryMaterializer;

          // Fill both executing slots.
          const exec0 = yield* materializer
            .materialize(refOf(0))
            .pipe(Effect.forkChild({ startImmediately: true }));
          const exec1 = yield* materializer
            .materialize(refOf(1))
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(entered0);
          yield* Deferred.await(entered1);

          // Fill all 8 queued slots (skill-2 .. skill-9).
          const queuedFibers: Array<
            Fiber.Fiber<
              LibraryMaterializer.LibraryMaterializedSkill,
              LibraryMaterializer.LibraryMaterializerError
            >
          > = [];
          for (let index = 2; index < 10; index += 1) {
            queuedFibers.push(
              yield* materializer
                .materialize(refOf(index))
                .pipe(Effect.forkChild({ startImmediately: true })),
            );
          }

          // 11th distinct ref fails immediately with retryable `limit`.
          const limitErr = yield* materializer.materialize(refOf(10)).pipe(Effect.flip);
          expect(limitErr.reason).toBe("limit");

          // Same-ref coalesces BEFORE consuming a slot, both for executing (0) and queued (2) refs.
          const coalescedExec = yield* materializer
            .materialize(refOf(0))
            .pipe(Effect.forkChild({ startImmediately: true }));
          const coalescedQueued = yield* materializer
            .materialize(refOf(2))
            .pipe(Effect.forkChild({ startImmediately: true }));

          // Interrupting queued sole waiter (skill-9) frees a slot so skill-10 can now enter.
          const lastQueued = queuedFibers.pop()!;
          yield* Fiber.interrupt(lastQueued);
          const admitted10 = yield* materializer
            .materialize(refOf(10))
            .pipe(Effect.forkChild({ startImmediately: true }));

          // Queue is full again (2..8 + 10 = 8 queued), so skill-9 now gets `limit`.
          const fullAgain = yield* materializer.materialize(refOf(9)).pipe(Effect.flip);
          expect(fullAgain.reason).toBe("limit");

          // Release executing fibers and verify everything completes cleanly.
          Deferred.doneUnsafe(releaseExec, Exit.void);
          const results = yield* Effect.all([
            Fiber.join(exec0),
            Fiber.join(exec1),
            Fiber.join(coalescedExec),
            Fiber.join(coalescedQueued),
            Fiber.join(admitted10),
            ...queuedFibers.map((fiber) => Fiber.join(fiber)),
          ]);
          expect(results[0]).toEqual(results[2]);
          expect(results[3]).toEqual(results[5]);
          expect(openCount).toBe(10);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  const makeStubMaterializerLayer = (
    baseDir: string,
    openRevision: PackageLibrary.PackageLibrary["Service"]["openRevision"],
  ) =>
    LibraryMaterializer.layer.pipe(
      Layer.provide(
        Layer.succeed(
          PackageLibrary.PackageLibrary,
          PackageLibrary.PackageLibrary.of({
            ...({} as PackageLibrary.PackageLibrary["Service"]),
            openRevision,
          }),
        ),
      ),
      Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    );

  const stubMaterializeRef = (index: number) => ({
    packageId: PACKAGE_ID,
    revisionId: `sha256:${index.toString(16).padStart(64, "0")}` as LibraryRevisionId,
    componentId: `distinct-${index}` as LibraryComponentId,
  });

  const makeManualScheduler = (yieldEveryOp: boolean) => {
    const dispatchQueue: Array<{ readonly task: () => void; readonly priority: number }> = [];
    const dispatcher: Scheduler.SchedulerDispatcher & { readonly flush: () => void } = {
      scheduleTask(task, priority) {
        dispatchQueue.push({ task, priority });
      },
      flush() {
        while (dispatchQueue.length > 0) {
          dispatchQueue.sort((left, right) => left.priority - right.priority);
          dispatchQueue.shift()!.task();
        }
      },
    };
    const scheduler: Scheduler.Scheduler = {
      executionMode: "sync",
      shouldYield: (fiber) => yieldEveryOp && fiber.currentOpCount >= 1,
      makeDispatcher: () => dispatcher,
    };
    return { scheduler, dispatcher };
  };

  it.effect(
    "reserves admission map and execution/queue slots atomically under a forced-yield scheduler",
    () =>
      Effect.gen(function* () {
        const baseDir = yield* makeSafeTempDir("t3-materializer-forced-yield-");
        const scope = yield* Scope.make();
        const release = yield* Deferred.make<void>();
        const entered: Array<string> = [];
        let activeNow = 0;
        let maxActive = 0;
        const services = yield* Layer.buildWithScope(
          makeStubMaterializerLayer(baseDir, (ref) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                entered.push(ref.revisionId);
                activeNow += 1;
                if (activeNow > maxActive) maxActive = activeNow;
              }),
              () =>
                Deferred.await(release).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new LibraryRevisionNotFoundError({
                        packageId: ref.packageId,
                        revisionId: ref.revisionId,
                      }),
                    ),
                  ),
                ),
              () =>
                Effect.sync(() => {
                  activeNow -= 1;
                }),
            ),
          ),
          scope,
        );
        const service = Context.get(services, LibraryMaterializer.LibraryMaterializer);
        const { scheduler, dispatcher } = makeManualScheduler(true);

        const refs = Array.from({ length: 11 }, (_, index) => stubMaterializeRef(index));
        const fibers = yield* Effect.forEach([refs[0]!, ...refs], (ref) =>
          service
            .materialize(ref)
            .pipe(
              Effect.provideService(Scheduler.Scheduler, scheduler),
              Effect.forkChild({ startImmediately: true }),
            ),
        );
        dispatcher.flush();
        const enteredInitial = entered.length;
        const maxActiveInitial = maxActive;
        const ref0Initial = entered.filter((id) => id === refs[0]!.revisionId).length;
        const immediateExits = fibers
          .map((fiber) => fiber.pollUnsafe())
          .filter((exit) => exit !== undefined);

        Deferred.doneUnsafe(release, Exit.void);
        dispatcher.flush();
        const exits = yield* Effect.all(fibers.map((fiber) => Fiber.await(fiber)));
        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        dispatcher.flush();
        yield* Fiber.join(closeFiber);

        expect(enteredInitial).toBe(2);
        expect(maxActiveInitial).toBe(2);
        expect(ref0Initial).toBeLessThanOrEqual(1);
        expect(immediateExits.length).toBe(1);
        expect(Exit.isFailure(immediateExits[0]!)).toBe(true);
        const reasons = exits.map((exit) =>
          Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
            ? exit.cause.reasons[0].error.reason
            : "ok",
        );
        expect(reasons.filter((reason) => reason === "limit").length).toBe(1);
        expect(reasons.filter((reason) => reason === "revision-unavailable").length).toBe(11);
        expect(entered.length).toBe(10);
        expect(entered.filter((id) => id === refs[0]!.revisionId).length).toBe(1);
        expect(maxActive).toBe(2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps a ref reserved until its interrupted worker settles and lets a retry succeed cleanly",
    () =>
      Effect.gen(function* () {
        const baseDir = yield* makeSafeTempDir("t3-materializer-reserve-");
        const scope = yield* Scope.make();
        const allowCleanup = yield* Deferred.make<void>();
        let openCount = 0;
        let activeForRef = 0;
        let maxActiveForRef = 0;
        let cleanupEntered = false;
        const services = yield* Layer.buildWithScope(
          makeStubMaterializerLayer(baseDir, (ref) => {
            const call = (openCount += 1);
            if (call === 1) {
              return Effect.acquireUseRelease(
                Effect.sync(() => {
                  activeForRef += 1;
                  if (activeForRef > maxActiveForRef) maxActiveForRef = activeForRef;
                }),
                () => Effect.never,
                () =>
                  Effect.gen(function* () {
                    cleanupEntered = true;
                    yield* Deferred.await(allowCleanup);
                    activeForRef -= 1;
                  }),
              );
            }
            return Effect.sync(() => {
              activeForRef += 1;
              if (activeForRef > maxActiveForRef) maxActiveForRef = activeForRef;
              activeForRef -= 1;
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new LibraryRevisionNotFoundError({
                    packageId: ref.packageId,
                    revisionId: ref.revisionId,
                  }),
                ),
              ),
            );
          }),
          scope,
        );
        const service = Context.get(services, LibraryMaterializer.LibraryMaterializer);
        const { scheduler, dispatcher } = makeManualScheduler(false);
        const targetRef = stubMaterializeRef(99);

        const first = yield* service
          .materialize(targetRef)
          .pipe(
            Effect.provideService(Scheduler.Scheduler, scheduler),
            Effect.forkChild({ startImmediately: true }),
          );
        dispatcher.flush();

        const interrupting = yield* Fiber.interrupt(first).pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild({ startImmediately: true }),
        );
        dispatcher.flush();

        const retry = yield* service
          .materialize(targetRef)
          .pipe(
            Effect.provideService(Scheduler.Scheduler, scheduler),
            Effect.forkChild({ startImmediately: true }),
          );
        dispatcher.flush();
        const openCountDuringCleanup = openCount;
        const maxActiveDuringCleanup = maxActiveForRef;

        Deferred.doneUnsafe(allowCleanup, Exit.void);
        dispatcher.flush();
        yield* Fiber.join(interrupting);
        const retryExit = yield* Fiber.await(retry);
        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        dispatcher.flush();
        yield* Fiber.join(closeFiber);

        expect(cleanupEntered).toBe(true);
        expect(openCountDuringCleanup).toBe(1);
        expect(maxActiveDuringCleanup).toBe(1);
        expect(
          Exit.isFailure(retryExit) && retryExit.cause.reasons[0]?._tag === "Fail"
            ? retryExit.cause.reasons[0].error.reason
            : "other",
        ).toBe("revision-unavailable");
        expect(openCount).toBe(2);
        expect(maxActiveForRef).toBe(1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "closes admission before active workers can promote queued entries and settles all waiters on layer shutdown",
    () =>
      Effect.gen(function* () {
        const baseDir = yield* makeSafeTempDir("t3-materializer-shutdown-");
        const scope = yield* Scope.make();
        const twoActive = yield* Deferred.make<void>();
        let enteredCount = 0;
        const services = yield* Layer.buildWithScope(
          makeStubMaterializerLayer(baseDir, () =>
            Effect.sync(() => {
              enteredCount += 1;
              if (enteredCount === 2) Deferred.doneUnsafe(twoActive, Exit.void);
            }).pipe(Effect.andThen(Effect.never)),
          ),
          scope,
        );
        const service = Context.get(services, LibraryMaterializer.LibraryMaterializer);
        const active1 = yield* service
          .materialize(stubMaterializeRef(20))
          .pipe(Effect.forkChild({ startImmediately: true }));
        const active2 = yield* service
          .materialize(stubMaterializeRef(21))
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(twoActive);
        const queued1 = yield* service
          .materialize(stubMaterializeRef(22))
          .pipe(Effect.forkChild({ startImmediately: true }));
        const queued2 = yield* service
          .materialize(stubMaterializeRef(23))
          .pipe(Effect.forkChild({ startImmediately: true }));

        yield* Scope.close(scope, Exit.void);
        const settled = [active1, active2, queued1, queued2].map((fiber) => fiber.pollUnsafe());
        yield* Fiber.interruptAll([active1, active2, queued1, queued2]);

        expect(enteredCount).toBe(2);
        for (const exit of settled) {
          expect(exit).toBeDefined();
          expect(exit !== undefined && Exit.hasInterrupts(exit)).toBe(true);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      label: "tampered file bytes (same length)",
      tamper: (dir: string) => {
        NodeFS.chmodSync(dir, 0o700);
        const file = NodePath.join(dir, "SKILL.md");
        const original = NodeFS.readFileSync(file, "utf8");
        NodeFS.chmodSync(file, 0o600);
        NodeFS.writeFileSync(file, `X${original.slice(1)}`);
        NodeFS.chmodSync(file, 0o400);
        NodeFS.chmodSync(dir, 0o500);
      },
    },
    {
      label: "wrong file mode on SKILL.md (0444)",
      tamper: (dir: string) => {
        NodeFS.chmodSync(dir, 0o700);
        NodeFS.chmodSync(NodePath.join(dir, "SKILL.md"), 0o444);
        NodeFS.chmodSync(dir, 0o500);
      },
    },
    {
      label: "wrong file mode on non-exec file (0500)",
      tamper: (dir: string) => {
        NodeFS.chmodSync(dir, 0o700);
        NodeFS.chmodSync(NodePath.join(dir, "SKILL.md"), 0o500);
        NodeFS.chmodSync(dir, 0o500);
      },
    },
    {
      label: "wrong file mode on executable script (0400)",
      tamper: (dir: string) => {
        const scriptsDir = NodePath.join(dir, "scripts");
        NodeFS.chmodSync(scriptsDir, 0o700);
        NodeFS.chmodSync(NodePath.join(scriptsDir, "run.sh"), 0o400);
        NodeFS.chmodSync(scriptsDir, 0o500);
      },
    },
    {
      label: "wrong directory mode on component root (0555)",
      tamper: (dir: string) => {
        NodeFS.chmodSync(dir, 0o555);
      },
    },
    {
      label: "wrong directory mode on nested subdir (0700)",
      tamper: (dir: string) => {
        NodeFS.chmodSync(NodePath.join(dir, "references"), 0o700);
      },
    },
    {
      label: "wrong mode on materialized parent (0755)",
      tamper: (_dir: string, _revDir: string, stateDir: string) => {
        NodeFS.chmodSync(NodePath.join(stateDir, "library", "materialized"), 0o755);
      },
    },
    {
      label: "hard-linked skill file (nlink > 1)",
      tamper: (dir: string, revDir: string) => {
        NodeFS.linkSync(NodePath.join(dir, "SKILL.md"), NodePath.join(revDir, "hardlink-copy"));
      },
    },
    {
      label: "hard-linked receipt (nlink > 1)",
      tamper: (_dir: string, revDir: string) => {
        NodeFS.linkSync(NodePath.join(revDir, ".ready.foo"), NodePath.join(revDir, "receipt-link"));
      },
    },
    {
      label: "extra unexpected file inside component tree",
      tamper: (dir: string) => {
        NodeFS.chmodSync(dir, 0o700);
        NodeFS.writeFileSync(NodePath.join(dir, "stray.txt"), "stray", { mode: 0o400 });
        NodeFS.chmodSync(dir, 0o500);
      },
    },
    {
      label: "extra empty directory inside component tree",
      tamper: (dir: string) => {
        NodeFS.chmodSync(dir, 0o700);
        NodeFS.mkdirSync(NodePath.join(dir, "empty-extra"), { mode: 0o500 });
        NodeFS.chmodSync(dir, 0o500);
      },
    },
    {
      label: "missing expected file inside component tree",
      tamper: (dir: string) => {
        const scriptsDir = NodePath.join(dir, "scripts");
        NodeFS.chmodSync(scriptsDir, 0o700);
        NodeFS.unlinkSync(NodePath.join(scriptsDir, "run.sh"));
        NodeFS.chmodSync(scriptsDir, 0o500);
      },
    },
    {
      label: "receiptless tree differing by one byte",
      tamper: (dir: string, revDir: string) => {
        NodeFS.unlinkSync(NodePath.join(revDir, ".ready.foo"));
        NodeFS.chmodSync(dir, 0o700);
        const file = NodePath.join(dir, "SKILL.md");
        const original = NodeFS.readFileSync(file, "utf8");
        NodeFS.chmodSync(file, 0o600);
        NodeFS.writeFileSync(file, `X${original.slice(1)}`);
        NodeFS.chmodSync(file, 0o400);
        NodeFS.chmodSync(dir, 0o500);
      },
      expectNoReceipt: true,
    },
    {
      label: "receiptless tree differing by one mode",
      tamper: (dir: string, revDir: string) => {
        NodeFS.unlinkSync(NodePath.join(revDir, ".ready.foo"));
        NodeFS.chmodSync(dir, 0o700);
        NodeFS.chmodSync(NodePath.join(dir, "SKILL.md"), 0o444);
        NodeFS.chmodSync(dir, 0o500);
      },
      expectNoReceipt: true,
    },
    {
      label: "receiptless tree with one extra entry",
      tamper: (dir: string, revDir: string) => {
        NodeFS.unlinkSync(NodePath.join(revDir, ".ready.foo"));
        NodeFS.chmodSync(dir, 0o700);
        NodeFS.writeFileSync(NodePath.join(dir, "stray.txt"), "stray", { mode: 0o400 });
        NodeFS.chmodSync(dir, 0o500);
      },
      expectNoReceipt: true,
    },
    {
      label: "orphaned receipt without component directory",
      tamper: (dir: string) => {
        chmodTreeWritableForCleanup(dir);
        NodeFS.rmSync(dir, { recursive: true });
      },
    },
    {
      label: "corrupt receipt digest",
      tamper: (_dir: string, revDir: string) => {
        const receipt = NodePath.join(revDir, ".ready.foo");
        NodeFS.chmodSync(receipt, 0o600);
        NodeFS.writeFileSync(receipt, `v1 sha256:${"f".repeat(64)}\n`);
        NodeFS.chmodSync(receipt, 0o400);
      },
    },
    {
      label: "oversized receipt (> 256 bytes)",
      tamper: (_dir: string, revDir: string) => {
        const receipt = NodePath.join(revDir, ".ready.foo");
        NodeFS.chmodSync(receipt, 0o600);
        NodeFS.writeFileSync(receipt, "x".repeat(300));
        NodeFS.chmodSync(receipt, 0o400);
      },
    },
    {
      label: "wrong receipt mode (0444)",
      tamper: (_dir: string, revDir: string) => {
        NodeFS.chmodSync(NodePath.join(revDir, ".ready.foo"), 0o444);
      },
    },
    {
      label: "regular file occupying component path",
      tamper: (dir: string) => {
        chmodTreeWritableForCleanup(dir);
        NodeFS.rmSync(dir, { recursive: true });
        NodeFS.writeFileSync(dir, "not a directory", { mode: 0o400 });
      },
    },
  ])("refuses tampered/corrupt cache without overwriting: $label", ({ tamper, expectNoReceipt }) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const materializer = yield* LibraryMaterializer.LibraryMaterializer;
      const revisionId = yield* importFixture();
      const fooRef = {
        packageId: PACKAGE_ID,
        revisionId,
        componentId: "foo" as LibraryComponentId,
      };
      const published = yield* materializer.materialize(fooRef);
      const revDir = NodePath.dirname(published.directory);

      tamper(published.directory, revDir, config.stateDir);
      const conflict = yield* materializer.materialize(fooRef).pipe(Effect.flip);
      expect(conflict.reason).toBe("cache-conflict");
      if (expectNoReceipt) {
        expect(NodeFS.existsSync(NodePath.join(revDir, ".ready.foo"))).toBe(false);
      }

      chmodTreeWritableForCleanup(NodePath.join(config.stateDir, "library", "materialized"));
    }).pipe(Effect.provide(makeMaterializerEnv())),
  );

  it.effect(
    "canonicalizes symlinked stateDir once and refuses symlinks anywhere below stateDir",
    () =>
      Effect.gen(function* () {
        // 1. A symlinked stateDir itself works when canonicalized via realPath.
        const realBase = yield* makeSafeTempDir("t3-materializer-real-base-");
        const linkBase = yield* makeSafeTempDir("t3-materializer-link-base-");
        const linkedRoot = NodePath.join(linkBase, "via-link");
        NodeFS.symlinkSync(realBase, linkedRoot);

        const canonicalResult = yield* Effect.gen(function* () {
          const materializer = yield* LibraryMaterializer.LibraryMaterializer;
          const revisionId = yield* importFixture();
          return yield* materializer.materialize({
            packageId: PACKAGE_ID,
            revisionId,
            componentId: "foo" as LibraryComponentId,
          });
        }).pipe(Effect.provide(makeMaterializerEnv(linkedRoot)));
        expect(canonicalResult.directory.startsWith(realBase)).toBe(true);
        chmodTreeWritableForCleanup(realBase);

        // 2. Symlinks at any segment below stateDir are refused and never followed outside.
        const outside = yield* makeSafeTempDir("t3-materializer-outside-");
        let movedCounter = 0;
        const nextOutsidePath = (prefix: string) =>
          NodePath.join(outside, `${prefix}-${(movedCounter += 1)}`);
        const symlinkLevels: ReadonlyArray<{
          readonly label: string;
          readonly replace: (stateDir: string, revDir: string, dir: string) => void;
        }> = [
          {
            label: "library symlink",
            replace: (stateDir) => {
              const target = NodePath.join(stateDir, "library");
              const saved = nextOutsidePath("saved-lib");
              NodeFS.renameSync(target, saved);
              NodeFS.symlinkSync(saved, target);
            },
          },
          {
            label: "library/materialized symlink",
            replace: (stateDir) => {
              const target = NodePath.join(stateDir, "library", "materialized");
              chmodTreeWritableForCleanup(target);
              NodeFS.rmSync(target, { recursive: true });
              NodeFS.symlinkSync(outside, target);
            },
          },
          {
            label: "materialized/v1 symlink",
            replace: (stateDir) => {
              const target = NodePath.join(stateDir, "library", "materialized", "v1");
              chmodTreeWritableForCleanup(target);
              NodeFS.rmSync(target, { recursive: true });
              NodeFS.symlinkSync(outside, target);
            },
          },
          {
            label: "revision directory symlink",
            replace: (_stateDir, revDir) => {
              chmodTreeWritableForCleanup(revDir);
              NodeFS.rmSync(revDir, { recursive: true });
              NodeFS.symlinkSync(outside, revDir);
            },
          },
          {
            label: "component directory replaced by symlink to moved valid tree",
            replace: (_stateDir, _revDir, dir) => {
              const moved = nextOutsidePath("moved");
              NodeFS.chmodSync(dir, 0o700);
              NodeFS.renameSync(dir, moved);
              NodeFS.chmodSync(moved, 0o500);
              NodeFS.symlinkSync(moved, dir);
            },
          },
          {
            label: "receipt replaced by symlink to moved valid receipt",
            replace: (_stateDir, revDir) => {
              const receipt = NodePath.join(revDir, ".ready.foo");
              const moved = nextOutsidePath("rcpt");
              NodeFS.renameSync(receipt, moved);
              NodeFS.symlinkSync(moved, receipt);
            },
          },
          {
            label: "nested file replaced by symlink",
            replace: (_stateDir, _revDir, dir) => {
              NodeFS.chmodSync(dir, 0o700);
              const skillFile = NodePath.join(dir, "SKILL.md");
              const moved = nextOutsidePath("skill");
              NodeFS.renameSync(skillFile, moved);
              NodeFS.symlinkSync(moved, skillFile);
              NodeFS.chmodSync(dir, 0o500);
            },
          },
        ];

        for (const { label, replace } of symlinkLevels) {
          yield* Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const materializer = yield* LibraryMaterializer.LibraryMaterializer;
            const revisionId = yield* importFixture();
            const fooRef = {
              packageId: PACKAGE_ID,
              revisionId,
              componentId: "foo" as LibraryComponentId,
            };
            const first = yield* materializer.materialize(fooRef);
            const revDir = NodePath.dirname(first.directory);

            replace(config.stateDir, revDir, first.directory);
            const err = yield* materializer.materialize(fooRef).pipe(Effect.flip);
            expect(err.reason, label).toBe("cache-conflict");

            chmodTreeWritableForCleanup(NodePath.join(config.stateDir, "library", "materialized"));
          }).pipe(Effect.provide(makeMaterializerEnv()));
        }

        // Outside directory contains only the files explicitly moved by the test, nothing written by materializer.
        expect(NodeFS.existsSync(NodePath.join(outside, "v1"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(outside, PACKAGE_ID))).toBe(false);
        chmodTreeWritableForCleanup(outside);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "exercises staging helper fsyncFile, fsyncDirectory, statDirectory, readSmallFile, and safe read-only discard",
    () =>
      Effect.gen(function* () {
        const rootPath = yield* makeSafeTempDir("t3-materializer-helper-");
        const tree = makeStagingTree(yield* HostProcess.Platform, {
          executable: yield* HostProcess.ExecutablePath,
          isExecutable: yield* HostProcess.IsExecutable,
          environment: yield* HostProcess.Environment,
        });
        if (tree === null) throw new Error("expected POSIX staging tree");

        yield* Effect.promise(async () => {
          const root = await tree.openRoot(rootPath);
          const staging = await tree.makeDirectory(root, ".staging-ro", "new", 0o700, {
            exactMode: true,
          });
          const nested = await tree.makeDirectory(staging, "sub", "new", 0o700, {
            exactMode: true,
          });
          const file = await tree.writeFile(nested, "data.txt", encoder.encode("hello"), 0o400, {
            fsync: true,
          });
          await tree.fsyncFile(nested, "data.txt", file);
          await tree.chmodDirectory(staging, "sub", nested, 0o500);
          await tree.fsyncDirectory(nested);
          expect((await tree.statDirectory(nested)).mode).toBe(0o500);

          await tree.chmodDirectory(root, ".staging-ro", staging, 0o500);
          await tree.fsyncDirectory(staging);
          expect((await tree.statDirectory(staging)).mode).toBe(0o500);

          const receipt = await tree.writeFile(
            root,
            ".ready.check",
            encoder.encode("v1 ok\n"),
            0o400,
            { fsync: true, unpublished: false },
          );
          await tree.fsyncFile(root, ".ready.check", receipt);
          const readReceipt = await tree.readSmallFile(root, ".ready.check", {
            maxBytes: 256,
            expectedMode: 0o400,
            requireSingleLink: true,
          });
          expect(readReceipt.status).toBe("ok");

          // Discard restores 0700 top-down and deletes the entire read-only 0500 tree without EACCES,
          // while leaving the published receipt untouched.
          await tree.discard();
          expect(NodeFS.existsSync(NodePath.join(rootPath, ".staging-ro"))).toBe(false);
          expect(NodeFS.existsSync(NodePath.join(rootPath, ".ready.check"))).toBe(true);

          // Discard checks (dev, ino) before restoring 0700 or removing a replaced directory.
          const staging2 = await tree.makeDirectory(root, ".staging-swapped", "new", 0o700, {
            exactMode: true,
          });
          await tree.chmodDirectory(root, ".staging-swapped", staging2, 0o500);
          NodeFS.renameSync(
            NodePath.join(rootPath, ".staging-swapped"),
            NodePath.join(rootPath, ".staging-moved"),
          );
          NodeFS.mkdirSync(NodePath.join(rootPath, ".staging-swapped"), { mode: 0o500 });
          await tree.discard();
          expect(modeOf(NodePath.join(rootPath, ".staging-swapped"))).toBe(0o500);
          NodeFS.chmodSync(NodePath.join(rootPath, ".staging-moved"), 0o700);
          NodeFS.rmdirSync(NodePath.join(rootPath, ".staging-moved"));
        }).pipe(Effect.ensuring(Effect.promise(() => tree.close())));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
