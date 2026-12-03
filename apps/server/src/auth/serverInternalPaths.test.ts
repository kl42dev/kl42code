// @effect-diagnostics nodeBuiltinImport:off - Tests simulate native paths, FIFOs, hard links, and deterministic open races.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import {
  createExclusiveFileInCheckedDirectory,
  unlinkInCheckedDirectory,
} from "../assets/CheckedDirectory.ts";
import {
  MediaFileKernelPlatform,
  openCheckedDirectory,
  openMediaFile,
  openWritableMediaFile,
  readMediaFileBytes,
} from "../assets/MediaFile.ts";
import * as ServerConfig from "../config.ts";
import { ensureProtectedDirectory } from "./protectedDirectory.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
} from "./secretStoreIsolation.testkit.ts";
import {
  makeIsServerInternalPath,
  makeServerInternalPathGuard,
  makeServerInternalPathGuardForDirs,
} from "./serverInternalPaths.ts";

vi.mock("node:fs/promises", { spy: true });

const createFifo = (fifoPath: string) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve, reject) =>
        NodeChildProcess.execFile("mkfifo", [fifoPath], (error) =>
          error ? reject(error) : resolve(),
        ),
      ),
  );

it.effect.each(["darwin", "win32"] as const)(
  "folds case and NFC-normalises every protected family regardless of caller spelling on %s",
  (platform) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nfcBaseDir = path.resolve("/repo/caf\u00e9/.t3");
      const nfdBaseDir = path.resolve("/repo/cafe\u0301/.t3");
      const nfcStateDir = path.join(nfcBaseDir, "userdata");
      const nfdStateDir = path.join(nfdBaseDir, "userdata");
      const nfcSecretsDir = path.join(nfcStateDir, "custom-secrets");
      const nfdSecretsDir = path.join(nfdStateDir, "custom-secrets");
      const guard = yield* makeServerInternalPathGuardForDirs({
        baseDir: nfcBaseDir,
        stateDir: nfcStateDir,
        secretsDir: nfcSecretsDir,
      });

      const protectedFamilies = [
        // Custom secretsDir
        [
          path.join(nfcStateDir, "CUSTOM-SECRETS", "key.json"),
          path.join(nfdSecretsDir, "key.json"),
        ],
        // Protected state subdirectories (including APFS-folded long-s U+017F, st ligature U+FB06, Kelvin U+212A)
        [
          path.join(nfcStateDir, "SECRETS", "cred.bin"),
          path.join(nfdStateDir, "secrets", "cred.bin"),
          path.join(nfcStateDir, "\u017fecrets", "cred.bin"),
        ],
        [
          path.join(nfcStateDir, "SECRETS-V2", "store.bin"),
          path.join(nfdStateDir, "secrets-v2", "store.bin"),
          path.join(nfcStateDir, "\u017fecrets-v2", "store.bin"),
        ],
        [
          path.join(nfcStateDir, ".SECRET-STORE-TRANSITION", "plan.json"),
          path.join(nfdStateDir, ".secret-store-transition", "plan.json"),
          path.join(nfcStateDir, ".\u017fecret-\ufb06ore-transition", "plan.json"),
        ],
        [
          path.join(nfcStateDir, ".SECRET-MIGRATE", "staging.bin"),
          path.join(nfdStateDir, ".secret-migrate", "staging.bin"),
          path.join(nfcStateDir, ".\u017fecret-migrate", "staging.bin"),
        ],
        [
          path.join(nfcStateDir, "SECRET-REQUEST-FILES", "req.txt"),
          path.join(nfdStateDir, "secret-request-files", "req.txt"),
          path.join(nfcStateDir, "\u017fecret-request-files", "req.txt"),
        ],
        [
          path.join(nfcStateDir, "LOCKS", "server.lock"),
          path.join(nfdStateDir, "locks", "server.lock"),
          path.join(nfcStateDir, "loc\u212as", "server.lock"),
        ],
        [
          path.join(nfcStateDir, ".BACKUP-RESTORE", "snap.tar"),
          path.join(nfdStateDir, ".backup-restore", "snap.tar"),
          path.join(nfcStateDir, ".backup-re\ufb06ore", "snap.tar"),
        ],
        // Skill undo store
        [
          path.join(nfcStateDir, "LIBRARY", "UNDO", "payload"),
          path.join(nfdStateDir, "library", "undo", "payload"),
        ],
        // State files (SQLite, locks, lock temps, journals)
        [
          path.join(nfcStateDir, "STATEV2.SQLITE"),
          path.join(nfdStateDir, "statev2.sqlite"),
          path.join(nfcStateDir, "\ufb06atev2.sqlite"),
          path.join(nfcStateDir, "statev2.\u017fqlite"),
        ],
        [
          path.join(nfcStateDir, "STATEV2.SQLITE-WAL"),
          path.join(nfdStateDir, "statev2.sqlite-wal"),
          path.join(nfcStateDir, "\ufb06atev2.sqlite-wal"),
        ],
        [
          path.join(nfcStateDir, "SECRET-STORE.LOCK-WAL"),
          path.join(nfdStateDir, "secret-store.lock-wal"),
          path.join(nfcStateDir, "\u017fecret-\ufb06ore.lock-wal"),
        ],
        [
          path.join(nfcStateDir, ".SECRET-STORE.LOCK.12345678-1234-1234-1234-1234567890AB.TMP"),
          path.join(nfdStateDir, ".secret-store.lock.12345678-1234-1234-1234-1234567890ab.tmp"),
        ],
        [
          path.join(nfcStateDir, "SECRET-STORE-WRITE.LOCK"),
          path.join(nfdStateDir, "secret-store-write.lock"),
        ],
        [
          path.join(
            nfcStateDir,
            ".SECRET-STORE-WRITE.LOCK.12345678-1234-1234-1234-1234567890AB.TMP",
          ),
          path.join(
            nfdStateDir,
            ".secret-store-write.lock.12345678-1234-1234-1234-1234567890ab.tmp",
          ),
        ],
        [
          path.join(nfcStateDir, "SECRET-STORE-LAYOUT.JSON"),
          path.join(nfdStateDir, "secret-store-layout.json"),
        ],
        [
          path.join(nfcStateDir, ".SECRET-STORE-LAYOUT.JSON.TMP"),
          path.join(nfdStateDir, ".secret-store-layout.json.tmp"),
        ],
        [
          path.join(nfcStateDir, "ENVIRONMENT-RESTORE-JOURNAL.JSON"),
          path.join(nfdStateDir, "environment-restore-journal.json"),
        ],
        [
          path.join(nfcStateDir, ".ENVIRONMENT-RESTORE-JOURNAL.JSON.TMP"),
          path.join(nfdStateDir, ".environment-restore-journal.json.tmp"),
        ],
        // Private keys and backup rollback directories under baseDir
        [
          path.join(nfcBaseDir, "PRIVATE-KEYS", "host.key"),
          path.join(nfdBaseDir, "private-keys", "host.key"),
        ],
        [
          path.join(nfcBaseDir, "BACKUP-ROLLBACK-ABC123", "userdata", "state.bin"),
          path.join(nfdBaseDir, "backup-rollback-abc123", "userdata", "state.bin"),
        ],
      ] as const;

      for (const family of protectedFamilies) {
        for (const variant of family) {
          assert.isTrue(
            guard.isProtectedCanonicalPath(variant),
            `expected variant to be protected on ${platform}: ${variant}`,
          );
        }
      }

      // APFS treats U+1E9E as "ss"; a fold that uppercases first leaves it as U+00DF.
      const sharpSGuard = yield* makeServerInternalPathGuardForDirs({
        baseDir: nfcBaseDir,
        stateDir: nfcStateDir,
        secretsDir: path.join(nfcStateDir, "access-keys"),
      });
      for (const variant of ["acce\u1e9e-keys", "acce\u00df-keys", "ACCESS-KEYS"]) {
        assert.isTrue(
          sharpSGuard.isProtectedCanonicalPath(path.join(nfcStateDir, variant, "key.json")),
          `expected sharp-s variant to be protected on ${platform}: ${variant}`,
        );
      }

      // Case-variant and NFD-variant worktree roots still compute protected subpaths and excludes.
      const upperRepoRoot = path.resolve("/REPO/CAF\u00c9");
      const nfdRepoRoot = path.resolve("/repo/cafe\u0301");
      for (const repoVariant of [upperRepoRoot, nfdRepoRoot]) {
        assert.include(
          guard.protectedSubpathsWithin(repoVariant),
          ".t3/userdata/secrets",
          `expected protected subpaths for ${repoVariant}`,
        );
        assert.include(
          guard.gitExcludePathspecsWithin(repoVariant),
          ":(exclude,literal).t3/userdata/secrets",
          `expected git excludes for ${repoVariant}`,
        );
      }
    }).pipe(
      Effect.provide(
        Layer.succeed(HostProcess.Platform, platform).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect("keeps case-distinct sibling directories ordinary on linux", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const guard = yield* makeServerInternalPathGuard;
    assert.isTrue(
      guard.isProtectedCanonicalPath(path.join(config.stateDir, "secrets", "key.json")),
    );
    assert.isFalse(
      guard.isProtectedCanonicalPath(path.join(config.stateDir, "SECRETS", "public.json")),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest("/repo", { prefix: "t3-internal-paths-linux-" }),
        Layer.succeed(HostProcess.Platform, "linux"),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect("blocks the journal store and aliases to it within state", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const library = path.join(stateDir, "library");
    const undo = path.join(library, "undo");
    const alias = path.join(stateDir, "alias");
    yield* fs.makeDirectory(undo, { recursive: true });
    yield* fs.writeFileString(path.join(undo, "payload"), "fixture");
    yield* fs.symlink(undo, alias);
    const internal = yield* makeIsServerInternalPath;
    assert.deepEqual(
      yield* Effect.forEach(
        [
          undo,
          path.join(undo, "payload"),
          path.join(alias, "payload"),
          path.join(undo, "missing"),
          path.join(library, "undo-sibling"),
          path.join(library, "authority"),
          path.join(library, "personal-cache"),
        ],
        internal,
      ),
      [true, true, true, true, false, false, false],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest("/repo", { prefix: "t3-internal-paths-" }),
        Layer.succeed(HostProcess.Platform, "linux"),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect(
  "protects all L2 stateDir and baseDir roots, lock families, temp patterns, and journals",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-l2-paths-", { createStateDir: true });
      const config = yield* makeIsolatedServerConfig(fixture);
      const path = yield* Path.Path;
      const guard = yield* makeServerInternalPathGuard.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
      );
      const uuid = "12345678-1234-4123-8123-123456789abc";

      const protectedCandidates = [
        path.join(config.stateDir, "secrets"),
        path.join(config.stateDir, "secrets", "token.bin"),
        path.join(config.stateDir, "secrets-v2"),
        path.join(config.stateDir, "secrets-v2", "token.bin"),
        path.join(config.stateDir, ".secret-store-transition"),
        path.join(config.stateDir, ".secret-store-transition", "op-1", "stage"),
        path.join(config.stateDir, ".secret-migrate"),
        path.join(config.stateDir, ".secret-migrate", "op-1", "stage"),
        path.join(config.stateDir, "secret-request-files"),
        path.join(config.stateDir, "secret-request-files", "a".repeat(32)),
        path.join(config.stateDir, "locks"),
        path.join(config.stateDir, "locks", "codex-chatgpt-provider-auth-1.lock"),
        path.join(config.stateDir, ".backup-restore"),
        path.join(config.stateDir, ".backup-restore", "op-1", "stage"),
        path.join(config.stateDir, "library", "undo", "entry"),
        path.join(config.stateDir, "statev2.sqlite"),
        path.join(config.stateDir, "statev2.sqlite-wal"),
        path.join(config.stateDir, "server-owner.sqlite"),
        path.join(config.stateDir, "server-owner.sqlite-journal"),
        path.join(config.stateDir, "secret-store.lock"),
        path.join(config.stateDir, "secret-store.lock-journal"),
        path.join(config.stateDir, "secret-store.lock-wal"),
        path.join(config.stateDir, "secret-store.lock-shm"),
        path.join(config.stateDir, `.secret-store.lock.${uuid}.tmp`),
        path.join(config.stateDir, `.secret-store.lock.${uuid}.tmp-journal`),
        path.join(config.stateDir, "secret-store-write.lock"),
        path.join(config.stateDir, "secret-store-write.lock-journal"),
        path.join(config.stateDir, "secret-store-write.lock-wal"),
        path.join(config.stateDir, "secret-store-write.lock-shm"),
        path.join(config.stateDir, `.secret-store-write.lock.${uuid}.tmp`),
        path.join(config.stateDir, `.secret-store-write.lock.${uuid}.tmp-journal`),
        path.join(config.stateDir, "secret-store-layout.json"),
        path.join(config.stateDir, "secret-store-layout.json.next"),
        path.join(config.stateDir, `.secret-store-layout.json.${uuid}.tmp`),
        path.join(config.stateDir, "environment-restore-journal.json"),
        path.join(config.stateDir, "environment-restore-journal.json.next"),
        path.join(config.stateDir, `.environment-restore-journal.json.${uuid}.tmp`),
        path.join(config.baseDir, "private-keys"),
        path.join(config.baseDir, "private-keys", "server-secret-store-key.v1"),
        path.join(config.baseDir, "private-keys", ".server-secret-store-key.v1.next"),
        path.join(config.baseDir, "backup-rollback-abc123"),
        path.join(config.baseDir, "backup-rollback-abc123", "userdata", "secrets", "key.bin"),
      ];
      for (const candidate of protectedCandidates) {
        assert.isTrue(
          yield* guard.isProtectedPath(candidate),
          `expected protected path: ${candidate}`,
        );
      }

      const allowedCandidates = [
        path.join(config.stateDir, "settings.json"),
        path.join(config.stateDir, "attachments", "photo.png"),
        path.join(config.stateDir, "logs", "server.trace.ndjson"),
        path.join(config.stateDir, ".secret-store.lock.not-a-uuid.tmp"),
        path.join(config.stateDir, ".secret-store-write.lock.not-a-uuid.tmp"),
        path.join(config.stateDir, "secret-store.lock.txt"),
        path.join(config.baseDir, "backup-rollback"),
        path.join(config.baseDir, "worktrees", "repo", "README.md"),
        path.join(config.baseDir, "caches", "status.json"),
      ];
      for (const candidate of allowedCandidates) {
        assert.isFalse(
          yield* guard.isProtectedPath(candidate),
          `expected non-protected path: ${candidate}`,
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
  "rejects symlinks and FIFOs placed at each protected root without blocking",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-l2-roots-", { createStateDir: true });
      const config = yield* makeIsolatedServerConfig(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const guard = yield* makeServerInternalPathGuard.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
      );
      const workspace = path.join(fixture.fixtureRoot, "workspace");
      const decoy = path.join(workspace, "decoy.txt");
      yield* fs.makeDirectory(workspace, { recursive: true });
      yield* fs.writeFileString(decoy, "decoy");
      const libraryDir = path.join(config.stateDir, "library");
      yield* fs.makeDirectory(libraryDir, { recursive: true });

      const protectedRoots = [
        path.join(config.stateDir, "secrets"),
        path.join(config.stateDir, "secrets-v2"),
        path.join(config.stateDir, ".secret-store-transition"),
        path.join(config.stateDir, ".secret-migrate"),
        path.join(config.stateDir, "secret-request-files"),
        path.join(config.stateDir, "locks"),
        path.join(config.stateDir, ".backup-restore"),
        path.join(libraryDir, "undo"),
        path.join(config.baseDir, "private-keys"),
        path.join(config.baseDir, "backup-rollback-test"),
      ];

      for (const root of protectedRoots) {
        yield* fs.symlink(workspace, root);
        assert.isTrue(
          yield* guard.isProtectedPath(path.join(root, "decoy.txt")),
          `symlinked protected root should be blocked: ${root}`,
        );
        const openedLink = yield* openMediaFile(path.join(root, "decoy.txt"), { guard }).pipe(
          Effect.scoped,
        );
        assert.isNull(openedLink);
        yield* fs.remove(root);

        yield* createFifo(root);
        assert.isTrue(
          yield* guard.isProtectedPath(root),
          `FIFO at protected root should be blocked: ${root}`,
        );
        const openedFifo = yield* openMediaFile(root, { guard }).pipe(Effect.scoped);
        assert.isNull(openedFifo);
        yield* fs.remove(root);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "builds the protected-root view once, checks ordinary files without root discovery or directory reads, and opens hard-linked workspace files directly",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-l2-view-", {
        createStateDir: true,
      });
      const config = yield* makeIsolatedServerConfig(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const guard = yield* makeServerInternalPathGuard.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
      );

      const workspace = path.join(fixture.fixtureRoot, "workspace");
      yield* fs.makeDirectory(workspace, { recursive: true });
      const ordinarySource = path.join(workspace, "ordinary-a.txt");
      const ordinaryAlias = path.join(workspace, "ordinary-b.txt");
      yield* fs.writeFileString(ordinarySource, "ordinary text");
      yield* fs.link(ordinarySource, ordinaryAlias);
      const canonicalAlias = yield* Effect.promise(() => NodeFSP.realpath(ordinaryAlias));

      using realpathSpy = vi.spyOn(NodeFSP, "realpath");
      using lstatSpy = vi.spyOn(NodeFSP, "lstat");
      using readdirSpy = vi.spyOn(NodeFSP, "readdir");
      using openSpy = vi.spyOn(NodeFSP, "open");
      realpathSpy.mockClear();
      lstatSpy.mockClear();
      readdirSpy.mockClear();
      openSpy.mockClear();

      assert.isFalse(guard.isProtectedCanonicalPath(canonicalAlias));
      assert.isTrue(
        guard.isProtectedCanonicalPath(path.join(config.stateDir, "secrets", "cred.bin")),
      );
      assert.equal(realpathSpy.mock.calls.length, 0);
      assert.equal(readdirSpy.mock.calls.length, 0);

      const ordinaryBytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* openMediaFile(canonicalAlias, { guard });
          assert.isNotNull(opened);
          return yield* readMediaFileBytes(canonicalAlias, opened, 64);
        }),
      );
      assert.equal(new TextDecoder().decode(ordinaryBytes), "ordinary text");
      assert.equal(realpathSpy.mock.calls.length, 0);
      assert.equal(lstatSpy.mock.calls.length, 0);
      assert.equal(readdirSpy.mock.calls.length, 0);
      assert.equal(openSpy.mock.calls.length, 1);
      if (HostProcess.Platform.defaultValue() === "darwin") {
        const flags = openSpy.mock.calls[0]?.[1];
        assert.isTrue(typeof flags === "number" && (flags & 0x20000000) !== 0);
      }

      // isProtectedPath resolves the candidate once and never re-resolves protected roots.
      realpathSpy.mockClear();
      for (const file of [ordinarySource, ordinaryAlias]) {
        assert.isFalse(yield* guard.isProtectedPath(file));
      }
      assert.deepEqual(
        realpathSpy.mock.calls.map(([target]) => target),
        [ordinarySource, ordinaryAlias],
      );
      assert.equal(readdirSpy.mock.calls.length, 0);

      // Subpath discovery returns empty for ordinary workspaces and lists protected entries for ancestors.
      const canonicalWorkspace = yield* Effect.promise(() => NodeFSP.realpath(workspace));
      const canonicalStateDir = yield* Effect.promise(() => NodeFSP.realpath(config.stateDir));
      const canonicalBaseDir = yield* Effect.promise(() => NodeFSP.realpath(config.baseDir));
      assert.deepEqual(guard.protectedSubpathsWithin(canonicalWorkspace), []);
      assert.deepEqual(guard.gitExcludePathspecsWithin(canonicalWorkspace), []);
      assert.include(guard.protectedSubpathsWithin(canonicalStateDir), "secrets");
      assert.include(guard.protectedSubpathsWithin(canonicalStateDir), "library/undo");
      assert.include(guard.protectedSubpathsWithin(canonicalBaseDir), "private-keys");
      assert.isTrue(
        guard.gitExcludePathspecsWithin(canonicalStateDir).includes(":(exclude,literal)secrets"),
      );
      assert.isTrue(
        guard
          .gitExcludePathspecsWithin(canonicalBaseDir)
          .some((spec) => spec.includes("backup-rollback-*")),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "verifies Linux /proc/self/fd read-back strictly against exact match, swap, deleted suffix, and missing /proc",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-l2-linux-fd-", {
        createStateDir: true,
      });
      const config = yield* makeIsolatedServerConfig(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const guard = yield* makeServerInternalPathGuard.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
      );
      const workspace = path.join(fixture.fixtureRoot, "workspace");
      yield* fs.makeDirectory(workspace, { recursive: true });
      const file = path.join(workspace, "sample.txt");
      yield* fs.writeFileString(file, "linux-fd-proof");
      const canonicalFile = yield* Effect.promise(() => NodeFSP.realpath(file));

      let mode: "match" | "swap" | "deleted" | "enoent" = "match";
      using _readlinkSpy = vi.spyOn(NodeFSP, "readlink").mockImplementation((async (
        target: string,
      ) => {
        if (!target.startsWith("/proc/self/fd/")) {
          throw Object.assign(new Error("Unexpected readlink"), { code: "EINVAL" });
        }
        if (mode === "match") return canonicalFile;
        if (mode === "swap") return path.join(config.stateDir, "secrets", "key.bin");
        if (mode === "deleted") return `${canonicalFile} (deleted)`;
        throw Object.assign(new Error("No /proc"), { code: "ENOENT" });
      }) as typeof NodeFSP.readlink);

      // Exact match succeeds for both read and write opens.
      mode = "match";
      const readMatch = yield* openMediaFile(canonicalFile, { guard }).pipe(Effect.scoped);
      assert.isNotNull(readMatch);
      const writeMatch = yield* openWritableMediaFile(canonicalFile, {
        mode: "existing",
        guard,
      }).pipe(Effect.scoped);
      assert.isNotNull(writeMatch);

      // Mismatch, deleted suffix, and missing /proc are all refused.
      for (const refusedMode of ["swap", "deleted", "enoent"] as const) {
        mode = refusedMode;
        assert.isNull(
          yield* openMediaFile(canonicalFile, { guard }).pipe(Effect.scoped),
          `expected openMediaFile to refuse Linux /proc mode=${refusedMode}`,
        );
        assert.isNull(
          yield* openWritableMediaFile(canonicalFile, { mode: "existing", guard }).pipe(
            Effect.scoped,
          ),
          `expected openWritableMediaFile to refuse Linux /proc mode=${refusedMode}`,
        );
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(MediaFileKernelPlatform, "linux"),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "opens mode 0200 write-only existing files with O_WRONLY under the same descriptor proof",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-l2-writeonly-", {
        createStateDir: true,
      });
      const config = yield* makeIsolatedServerConfig(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const guard = yield* makeServerInternalPathGuard.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
      );
      const workspace = path.join(fixture.fixtureRoot, "workspace");
      yield* fs.makeDirectory(workspace, { recursive: true });
      const normalFile = path.join(workspace, "normal.txt");
      const writeOnlyFile = path.join(workspace, "write-only.txt");
      yield* fs.writeFileString(normalFile, "old");
      yield* fs.writeFileString(writeOnlyFile, "old content");
      NodeFS.chmodSync(writeOnlyFile, 0o200);
      const canonicalNormal = yield* Effect.promise(() => NodeFSP.realpath(normalFile));
      const canonicalWriteOnly = yield* Effect.promise(() => NodeFSP.realpath(writeOnlyFile));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const openedNormal = yield* openWritableMediaFile(canonicalNormal, {
            mode: "existing",
            guard,
          });
          assert.isNotNull(openedNormal);
          assert.isTrue(openedNormal.readable);
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const openedWriteOnly = yield* openWritableMediaFile(canonicalWriteOnly, {
            mode: "existing",
            guard,
          });
          assert.isNotNull(openedWriteOnly);
          assert.isFalse(openedWriteOnly.created);
          assert.isFalse(openedWriteOnly.readable);
          yield* Effect.promise(async () => {
            await openedWriteOnly.handle.truncate(0);
            await openedWriteOnly.handle.writeFile(new TextEncoder().encode("updated content"));
          });
        }),
      );

      NodeFS.chmodSync(writeOnlyFile, 0o600);
      assert.equal(yield* fs.readFileString(writeOnlyFile), "updated content");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
  "rejects deterministic ancestor swap before read or write open without truncating protected file",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-l2-race-", { createStateDir: true });
      const config = yield* makeIsolatedServerConfig(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const guard = yield* makeServerInternalPathGuard.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
      );

      const workspace = path.join(fixture.fixtureRoot, "workspace");
      const subDir = path.join(workspace, "sub");
      const parkedDir = path.join(workspace, "sub-parked");
      const safeFile = path.join(subDir, "note.txt");
      const secretDir = path.join(config.stateDir, "secret-request-files");
      const secretFile = path.join(secretDir, "note.txt");

      yield* fs.makeDirectory(subDir, { recursive: true });
      yield* fs.makeDirectory(secretDir, { recursive: true });
      yield* fs.writeFileString(safeFile, "safe");
      yield* fs.writeFileString(secretFile, "TOP_SECRET_DO_NOT_TRUNCATE");

      const nativeOpen = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises").then((actual) => actual.open),
      );

      // Race 1: ancestor swap injected right before NodeFSP.open during read.
      let swappedForRead = false;
      using _readSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (target, flags, mode) => {
        if (!swappedForRead && target === safeFile) {
          swappedForRead = true;
          NodeFS.renameSync(subDir, parkedDir);
          NodeFS.symlinkSync(secretDir, subDir);
        }
        return nativeOpen(target, flags, mode);
      });
      const readOpened = yield* openMediaFile(safeFile, { guard }).pipe(Effect.scoped);
      assert.isTrue(swappedForRead);
      assert.isNull(readOpened);
      _readSpy[Symbol.dispose]();

      // Restore directory for write race.
      NodeFS.unlinkSync(subDir);
      NodeFS.renameSync(parkedDir, subDir);

      // Race 2: ancestor swap injected right before NodeFSP.open during write must NOT truncate secretFile.
      let swappedForWrite = false;
      using _writeSpy = vi
        .spyOn(NodeFSP, "open")
        .mockImplementation(async (target, flags, mode) => {
          if (!swappedForWrite && target === safeFile) {
            swappedForWrite = true;
            NodeFS.renameSync(subDir, parkedDir);
            NodeFS.symlinkSync(secretDir, subDir);
          }
          return nativeOpen(target, flags, mode);
        });
      const writeOpened = yield* openWritableMediaFile(safeFile, {
        mode: "existing",
        guard,
      }).pipe(Effect.scoped);
      assert.isTrue(swappedForWrite);
      assert.isNull(writeOpened);
      assert.equal(yield* fs.readFileString(secretFile), "TOP_SECRET_DO_NOT_TRUNCATE");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
  "creates and unlinks entries relative to a held proved parent and leaves the destination untouched on refusal",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-l2-held-parent-", {
        createStateDir: true,
      });
      const config = yield* makeIsolatedServerConfig(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const guard = yield* makeServerInternalPathGuard.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
      );
      const workspace = yield* Effect.promise(() =>
        NodeFSP.mkdir(path.join(fixture.fixtureRoot, "workspace"), { recursive: true }).then(() =>
          NodeFSP.realpath(path.join(fixture.fixtureRoot, "workspace")),
        ),
      );
      const outside = yield* Effect.promise(() =>
        NodeFSP.mkdir(path.join(fixture.fixtureRoot, "outside"), { recursive: true }).then(() =>
          NodeFSP.realpath(path.join(fixture.fixtureRoot, "outside")),
        ),
      );

      // 1. Checked directory open accepts canonical directory and refuses protected root or symlink.
      const openedDir = yield* openCheckedDirectory(workspace, { guard }).pipe(Effect.scoped);
      assert.isNotNull(openedDir);
      assert.isNull(
        yield* openCheckedDirectory(path.join(config.stateDir, "secrets"), { guard }).pipe(
          Effect.scoped,
        ),
      );

      // 2. Exclusive creation creates only the missing tail under the held parent and writes bytes.
      const nestedFile = path.join(workspace, "deep", "sub", "hello.txt");
      const created = yield* createExclusiveFileInCheckedDirectory(
        nestedFile,
        new TextEncoder().encode("held-parent"),
        { guard },
      );
      assert.equal(created.status, "created");
      assert.equal(yield* fs.readFileString(nestedFile), "held-parent");
      // Default directory mode remains 0700 (used by skills and recovery directories).
      assert.equal(
        (yield* Effect.promise(() => NodeFSP.stat(path.join(workspace, "deep")))).mode & 0o777,
        0o700,
      );

      // Re-creating the same file reports exists without clobbering.
      const duplicate = yield* createExclusiveFileInCheckedDirectory(
        nestedFile,
        new TextEncoder().encode("overwrite"),
        { guard },
      );
      assert.equal(duplicate.status, "exists");
      assert.equal(yield* fs.readFileString(nestedFile), "held-parent");

      // 3. Refusal on ancestor swap right before openCheckedDirectory leaves the destination namespace untouched.
      const stageDir = path.join(workspace, "stage");
      const parkedStage = path.join(workspace, "stage-parked");
      yield* fs.makeDirectory(stageDir, { recursive: true });
      const targetUnderStage = path.join(stageDir, "new-dir", "child", "escape.txt");
      const nativeOpen = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises").then((actual) => actual.open),
      );
      let swapped = false;
      using _swapSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (target, flags, mode) => {
        if (!swapped && String(target) === stageDir) {
          swapped = true;
          NodeFS.renameSync(stageDir, parkedStage);
          NodeFS.symlinkSync(outside, stageDir);
        }
        return nativeOpen(target, flags, mode);
      });
      const refused = yield* createExclusiveFileInCheckedDirectory(
        targetUnderStage,
        new TextEncoder().encode("escape"),
        { guard },
      );
      _swapSpy[Symbol.dispose]();
      assert.isTrue(swapped);
      assert.equal(refused.status, "refused");
      assert.deepEqual(yield* fs.readDirectory(outside), []);
      assert.deepEqual(yield* fs.readDirectory(parkedStage), []);

      // 4. Unlink relative to held parent removes the file, and refuses if ancestor swaps before open.
      const unlinked = yield* unlinkInCheckedDirectory(nestedFile, { guard, kind: "file" });
      assert.equal(unlinked.status, "removed");
      assert.isFalse(yield* fs.exists(nestedFile));

      const victimDir = path.join(workspace, "victim");
      const parkedVictim = path.join(workspace, "victim-parked");
      yield* fs.makeDirectory(victimDir, { recursive: true });
      const victimFile = path.join(victimDir, "keep.txt");
      const outsideKeep = path.join(outside, "keep.txt");
      yield* fs.writeFileString(victimFile, "local");
      yield* fs.writeFileString(outsideKeep, "do-not-delete");
      let swappedUnlink = false;
      using _unlinkSpy = vi
        .spyOn(NodeFSP, "open")
        .mockImplementation(async (target, flags, mode) => {
          if (!swappedUnlink && String(target) === victimDir) {
            swappedUnlink = true;
            NodeFS.renameSync(victimDir, parkedVictim);
            NodeFS.symlinkSync(outside, victimDir);
          }
          return nativeOpen(target, flags, mode);
        });
      const refusedUnlink = yield* unlinkInCheckedDirectory(victimFile, { guard, kind: "file" });
      _unlinkSpy[Symbol.dispose]();
      assert.isTrue(swappedUnlink);
      assert.equal(refusedUnlink.status, "refused");
      assert.equal(yield* fs.readFileString(outsideKeep), "do-not-delete");
      assert.equal(yield* fs.readFileString(path.join(parkedVictim, "keep.txt")), "local");

      // 5. R-L2-K Part 1: held-parent create, rename, and unlink directly inside stateDir or baseDir are refused,
      // while mutations one level deeper inside an existing ordinary subdirectory of stateDir succeed.
      const homeBase = yield* fs.makeTempDirectoryScoped({ prefix: "t3-l2-home-parent-" });
      const canonicalBase = yield* Effect.promise(() => NodeFSP.realpath(homeBase));
      const canonicalState = path.join(canonicalBase, "userdata");
      const ordinaryChildDir = path.join(canonicalState, "notes");
      yield* fs.makeDirectory(ordinaryChildDir, { recursive: true });
      const existingDirectInState = path.join(canonicalState, "ordinary-existing.txt");
      yield* fs.writeFileString(existingDirectInState, "keep");
      const homeGuard = yield* makeServerInternalPathGuardForDirs({
        baseDir: canonicalBase,
        stateDir: canonicalState,
      });

      assert.equal(
        (yield* createExclusiveFileInCheckedDirectory(
          path.join(canonicalState, "new-direct.txt"),
          new TextEncoder().encode("blocked"),
          { guard: homeGuard },
        )).status,
        "refused",
      );
      assert.equal(
        (yield* createExclusiveFileInCheckedDirectory(
          path.join(canonicalState, "new-subdir", "squat.txt"),
          new TextEncoder().encode("blocked"),
          { guard: homeGuard },
        )).status,
        "refused",
      );
      assert.equal(
        (yield* createExclusiveFileInCheckedDirectory(
          path.join(canonicalBase, "new-in-base.txt"),
          new TextEncoder().encode("blocked"),
          { guard: homeGuard },
        )).status,
        "refused",
      );
      assert.equal(
        (yield* unlinkInCheckedDirectory(existingDirectInState, {
          guard: homeGuard,
          kind: "file",
        })).status,
        "refused",
      );
      assert.equal(yield* fs.readFileString(existingDirectInState), "keep");

      const allowedDeepFile = path.join(ordinaryChildDir, "sub", "allowed.txt");
      assert.equal(
        (yield* createExclusiveFileInCheckedDirectory(
          allowedDeepFile,
          new TextEncoder().encode("ok"),
          { guard: homeGuard },
        )).status,
        "created",
      );
      assert.equal(yield* fs.readFileString(allowedDeepFile), "ok");
      assert.equal(
        (yield* unlinkInCheckedDirectory(allowedDeepFile, { guard: homeGuard, kind: "file" }))
          .status,
        "removed",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "uses /proc/self/fd read-back on android and fails closed on unsupported platforms (P3-2)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-l2-platform-policy-" });
      const file = path.join(root, "ordinary.txt");
      yield* fs.writeFileString(file, "hello");
      const canonicalFile = yield* Effect.promise(() => NodeFSP.realpath(file));
      const canonicalRoot = yield* Effect.promise(() => NodeFSP.realpath(root));

      // 1. android uses /proc/self/fd read-back (exact match accepts; mismatch refuses).
      let readlinkResult: string | Error = canonicalFile;
      let readlinkCalls = 0;
      const readlinkSpy = vi.spyOn(NodeFSP, "readlink").mockImplementation((async (
        target: string,
      ) => {
        if (target.startsWith("/proc/self/fd/")) {
          readlinkCalls += 1;
          if (readlinkResult instanceof Error) throw readlinkResult;
          return readlinkResult;
        }
        throw Object.assign(new Error("unexpected readlink"), { code: "EINVAL" });
      }) as typeof NodeFSP.readlink);

      try {
        const androidOk = yield* Effect.scoped(openMediaFile(canonicalFile)).pipe(
          Effect.provideService(MediaFileKernelPlatform, "android"),
        );
        assert.isNotNull(androidOk);
        assert.equal(readlinkCalls, 1);

        readlinkResult = path.join(canonicalRoot, "swapped.txt");
        const androidMismatch = yield* Effect.scoped(openMediaFile(canonicalFile)).pipe(
          Effect.provideService(MediaFileKernelPlatform, "android"),
        );
        assert.isNull(androidMismatch);
        assert.equal(readlinkCalls, 2);

        // 2. Unsupported platforms (e.g., freebsd) fail closed across all checked opens.
        assert.isNull(
          yield* Effect.scoped(openMediaFile(canonicalFile)).pipe(
            Effect.provideService(MediaFileKernelPlatform, "freebsd"),
          ),
        );
        assert.isNull(
          yield* Effect.scoped(openCheckedDirectory(canonicalRoot)).pipe(
            Effect.provideService(MediaFileKernelPlatform, "freebsd"),
          ),
        );
        assert.isNull(
          yield* Effect.scoped(openWritableMediaFile(canonicalFile)).pipe(
            Effect.provideService(MediaFileKernelPlatform, "freebsd"),
          ),
        );
      } finally {
        readlinkSpy.mockRestore();
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "ensureProtectedDirectory rejects look-alike on-disk names and group-writable dirs without tightening (R-L2-K)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-l2-protected-dir-" });
      const canonicalRoot = yield* Effect.promise(() => NodeFSP.realpath(root));

      // 1. Fresh creation succeeds with mode 0700.
      const freshDir = path.join(canonicalRoot, "secret-request-files");
      const created = yield* ensureProtectedDirectory(freshDir);
      assert.isTrue(created.created);
      assert.equal(NodeFS.lstatSync(freshDir).mode & 0o777, 0o700);

      // 2. Existing directory with simulated on-disk name mismatch is refused cleanly on any OS.
      const nativeRealpath = (yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      )).realpath;
      using _realpathSpy = vi.spyOn(NodeFSP, "realpath").mockImplementation(async (target) => {
        if (String(target) === freshDir) {
          return path.join(canonicalRoot, "\u017fecret-request-files");
        }
        return nativeRealpath(target);
      });
      const mismatch = yield* ensureProtectedDirectory(freshDir).pipe(Effect.flip);
      _realpathSpy[Symbol.dispose]();
      assert.equal(mismatch.reason, "name_mismatch");
      assert.include(mismatch.message, freshDir);
      assert.include(mismatch.message, "\u017fecret-request-files");

      // 3. Existing group-writable directory is refused without tightening.
      const writableDir = path.join(canonicalRoot, "locks");
      NodeFS.mkdirSync(writableDir, { mode: 0o775 });
      NodeFS.chmodSync(writableDir, 0o775);
      const writableErr = yield* ensureProtectedDirectory(writableDir).pipe(Effect.flip);
      assert.equal(writableErr.reason, "group_or_other_writable");
      assert.include(writableErr.message, writableDir);
      assert.equal(NodeFS.lstatSync(writableDir).mode & 0o777, 0o775);
    }).pipe(Effect.provide(NodeServices.layer)),
);
