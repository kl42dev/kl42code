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
  captureMediaFileIdentity,
  openMediaFile,
  openWritableMediaFile,
  readMediaFileBytes,
} from "../assets/MediaFile.ts";
import * as ServerConfig from "../config.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
} from "./secretStoreIsolation.testkit.ts";
import { makeIsServerInternalPath, makeServerInternalPathGuard } from "./serverInternalPaths.ts";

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

it.effect.each(["present", "missing"] as const)(
  "uses native case for existing paths when the secrets root is %s",
  (secretsRoot) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const secrets = config.secretsDir;
      const sibling = path.join(config.stateDir, "SECRETS");
      const secretFile = path.join(secrets, "key.json");
      const siblingFile = path.join(sibling, "public.json");
      const variant = path.join(config.stateDir, "Secrets");
      const diskPaths = new Map([
        [config.stateDir, config.stateDir],
        [sibling, sibling],
        [siblingFile, siblingFile],
      ]);
      if (secretsRoot === "present") {
        diskPaths.set(secrets, secrets);
        diskPaths.set(secretFile, secretFile);
        diskPaths.set(path.join(variant, "key.json"), secretFile);
      }
      using _native = vi.spyOn(NodeFSP, "realpath").mockImplementation((async (target: string) => {
        const onDisk = diskPaths.get(target);
        if (onDisk !== undefined) return onDisk;
        throw Object.assign(new Error("Path does not exist in the fixture"), { code: "ENOENT" });
      }) as typeof NodeFSP.realpath);
      const internal = yield* makeIsServerInternalPath;
      assert.deepEqual(
        yield* Effect.forEach(
          [
            secretFile,
            path.join(variant, "key.json"),
            siblingFile,
            path.join(sibling, "missing.json"),
            path.join(variant, "missing.json"),
          ],
          internal,
        ),
        [true, true, false, false, true],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest("/repo", { prefix: "t3-internal-paths-" }),
          Layer.succeed(HostProcess.Platform, "darwin"),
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
  "rejects hard-link aliases to protected files and uncertain protected roots, while allowing ordinary hard links",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-l2-hardlink-", {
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

      // Ordinary hard link inside workspace on the same device as protected roots must still work.
      const ordinarySource = path.join(workspace, "ordinary-a.txt");
      const ordinaryAlias = path.join(workspace, "ordinary-b.txt");
      yield* fs.writeFileString(ordinarySource, "ordinary text");
      yield* fs.link(ordinarySource, ordinaryAlias);
      const ordinaryStat = NodeFS.lstatSync(ordinaryAlias, { bigint: true });
      assert.isTrue(ordinaryStat.nlink >= 2n);
      assert.isFalse(yield* guard.isProtectedFileIdentity(ordinaryStat));
      const ordinaryIdentity = yield* captureMediaFileIdentity(ordinaryAlias);
      assert.isNotNull(ordinaryIdentity);
      const ordinaryBytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const ordinaryOpened = yield* openMediaFile(ordinaryAlias, {
            identity: ordinaryIdentity,
            guard,
          });
          assert.isNotNull(ordinaryOpened);
          return yield* readMediaFileBytes(ordinaryAlias, ordinaryOpened, 64);
        }),
      );
      assert.equal(new TextDecoder().decode(ordinaryBytes), "ordinary text");

      // Hard-link aliases to files inside each protected tree and direct protected files must fail.
      const protectedTargets = [
        path.join(config.stateDir, "secrets", "cred.bin"),
        path.join(config.stateDir, "secrets-v2", "cred.bin"),
        path.join(config.stateDir, "secret-request-files", "a".repeat(32)),
        path.join(config.stateDir, "locks", "lease-note"),
        path.join(config.stateDir, "secret-store.lock"),
        path.join(config.stateDir, "secret-store-layout.json"),
        path.join(config.stateDir, "environment-restore-journal.json"),
        path.join(config.baseDir, "private-keys", "server-secret-store-key.v1"),
        path.join(config.baseDir, "backup-rollback-1", "userdata", "secrets", "old.bin"),
      ];
      for (const [index, target] of protectedTargets.entries()) {
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFileString(target, `secret-${index}`);
        const alias = path.join(workspace, `alias-${index}.txt`);
        yield* fs.link(target, alias);
        const aliasStat = NodeFS.lstatSync(alias, { bigint: true });
        assert.isTrue(
          yield* guard.isProtectedFileIdentity(aliasStat),
          `expected hard-link alias to ${target} to be rejected`,
        );
        const opened = yield* openMediaFile(alias, { guard }).pipe(Effect.scoped);
        assert.isNull(opened, `expected openMediaFile to reject hard-link alias to ${target}`);
      }

      // Uncertain protected-root proof (symlink replacing a protected root) fails closed for nlink > 1,
      // while singly linked ordinary workspace files still work.
      if (symlinksSupported) {
        const symlinkedRoot = path.join(config.stateDir, ".backup-restore");
        const externalDir = path.join(fixture.fixtureRoot, "external");
        yield* fs.makeDirectory(externalDir, { recursive: true });
        yield* fs.symlink(externalDir, symlinkedRoot);
        assert.isTrue(yield* guard.isProtectedFileIdentity(ordinaryStat));
        assert.isNull(yield* openMediaFile(ordinaryAlias, { guard }).pipe(Effect.scoped));

        const singleLinked = path.join(workspace, "single.txt");
        yield* fs.writeFileString(singleLinked, "solo");
        const singleOpened = yield* openMediaFile(singleLinked, { guard }).pipe(Effect.scoped);
        assert.isNotNull(singleOpened);
      }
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
        mode: "create-or-overwrite",
        guard,
      }).pipe(Effect.scoped);
      assert.isTrue(swappedForWrite);
      assert.isNull(writeOpened);
      assert.equal(yield* fs.readFileString(secretFile), "TOP_SECRET_DO_NOT_TRUNCATE");
    }).pipe(Effect.provide(NodeServices.layer)),
);
