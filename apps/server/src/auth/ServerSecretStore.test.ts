// @effect-diagnostics nodeBuiltinImport:off - Fault fixtures inspect disposable filesystem images directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as PlatformError from "effect/PlatformError";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as SkillTreeNative from "../skills/skillTreeNative.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SecretStoreLock from "./SecretStoreLock.ts";
import { acquireLayoutLocks } from "./SecretStoreLock.ts";
import { statusSecretStore } from "./SecretStoreMigration.ts";
import { runFixtureTransition } from "./secretStoreConversion.testkit.ts";
import { StoreDirectory, StoreFile } from "./secretStoreFiles.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
} from "./secretStoreIsolation.testkit.ts";

const layerServerConfig = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-store-test-" });

const layerServerSecretStore = () => Layer.provide(ServerSecretStore.layer, layerServerConfig());

const layerPermissionDeniedFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      readFile: (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "readFile",
            pathOrDescriptor: path,
            description: "Permission denied while reading secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerPermissionDeniedSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerPermissionDeniedFileSystem),
  );

const layerRenameFailureFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      rename: (from, to) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "rename",
            pathOrDescriptor: `${String(from)} -> ${String(to)}`,
            description: "Permission denied while persisting secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerRenameFailureSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerRenameFailureFileSystem),
  );

const layerConcurrentReadMissFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const readCountRef = yield* Ref.make(0);
    const readBarrier = yield* Deferred.make<void>();

    return {
      ...fileSystem,
      readFile: (path) =>
        /[\\/]session-signing-key\.bin$/.test(String(path))
          ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
              Effect.flatMap((count) => {
                if (count > 2) {
                  return fileSystem.readFile(path);
                }
                return Effect.gen(function* () {
                  if (count === 2) {
                    yield* Deferred.succeed(readBarrier, void 0);
                  }
                  yield* Deferred.await(readBarrier);
                  return yield* PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFile",
                    pathOrDescriptor: String(path),
                    description: "Secret file does not exist yet.",
                  });
                });
              }),
            )
          : fileSystem.readFile(path),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerConcurrentCreateSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerConcurrentReadMissFileSystem),
  );

// Both callers read the empty secret before either repairs it, and the second removal of the
// secret file waits until the first caller has returned its key.
const layerConcurrentEmptyRepairFileSystem = (firstReturned: Deferred.Deferred<void>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const readCountRef = yield* Ref.make(0);
      const removeCountRef = yield* Ref.make(0);
      const readBarrier = yield* Deferred.make<void>();
      const isSecretPath = (path: string) => /[\\/]session-signing-key\.bin$/.test(path);

      return {
        ...fileSystem,
        readFile: (path) =>
          isSecretPath(path)
            ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count > 2
                    ? fileSystem.readFile(path)
                    : Effect.gen(function* () {
                        if (count === 2) {
                          yield* Deferred.succeed(readBarrier, void 0);
                        }
                        yield* Deferred.await(readBarrier);
                        return yield* fileSystem.readFile(path);
                      }),
                ),
              )
            : fileSystem.readFile(path),
        remove: (path, options) =>
          isSecretPath(path)
            ? Ref.updateAndGet(removeCountRef, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count > 1 ? Deferred.await(firstReturned) : Effect.void,
                ),
                Effect.flatMap(() => fileSystem.remove(path, options)),
              )
            : fileSystem.remove(path, options),
      } satisfies FileSystem.FileSystem;
    }),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerConcurrentEmptyRepairSecretStore = (firstReturned: Deferred.Deferred<void>) =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerConcurrentEmptyRepairFileSystem(firstReturned)),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ServerSecretStore.layer", (it) => {
  it.effect("reuses an existing secret instead of regenerating it", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const first = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const second = yield* secretStore.getOrCreateRandom("session-signing-key", 32);

      assert.deepEqual(Array.from(second), Array.from(first));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("legacy create preserves AlreadyExists without disclosing the record name", () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const name = "private-fixture-record-name";
      yield* store.create(name, Uint8Array.of(1));
      const error = yield* Effect.flip(store.create(name, Uint8Array.of(2)));
      assert.isTrue(ServerSecretStore.isSecretAlreadyExistsError(error));
      assert(error._tag === "SecretStorePersistError");
      assert.isFalse(JSON.stringify(error.cause).includes(name), "The cause names the record.");
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("refuses a name that would leave the secrets directory", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const value = new TextEncoder().encode("planted");
      for (const name of ["marker-x/../session-signing-key", "marker-x\\..\\session-signing-key"]) {
        for (const write of [secretStore.create, secretStore.set]) {
          assert.equal((yield* write(name, value).pipe(Effect.flip))._tag, "SecretStoreNameError");
        }
        assert.equal((yield* secretStore.get(name).pipe(Effect.flip))._tag, "SecretStoreNameError");
        assert.equal(
          (yield* secretStore.remove(name).pipe(Effect.flip))._tag,
          "SecretStoreNameError",
        );
      }
      assert.isTrue(Option.isNone(yield* secretStore.get("session-signing-key")));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("replaces an empty persisted secret with a fresh random one", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      yield* secretStore.set("session-signing-key", new Uint8Array());

      const secret = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const persisted = yield* secretStore.get("session-signing-key");

      assert.equal(secret.byteLength, 32);
      assert.deepEqual(Array.from(Option.getOrThrow(persisted)), Array.from(secret));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("keeps the repaired secret when concurrent callers find it empty", () =>
    Effect.gen(function* () {
      const firstReturned = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        yield* secretStore.set("session-signing-key", new Uint8Array());
        const getOrCreate = secretStore
          .getOrCreateRandom("session-signing-key", 32)
          .pipe(Effect.tap(() => Deferred.succeed(firstReturned, void 0)));

        const [first, second] = yield* Effect.all([getOrCreate, getOrCreate], {
          concurrency: "unbounded",
        });
        const persisted = Option.getOrThrow(yield* secretStore.get("session-signing-key"));

        assert.deepEqual(Array.from(first), Array.from(persisted));
        assert.deepEqual(Array.from(second), Array.from(persisted));
      }).pipe(Effect.provide(layerConcurrentEmptyRepairSecretStore(firstReturned)));
    }),
  );

  it.effect("returns the persisted secret when concurrent creators race", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const [first, second] = yield* Effect.all(
        [
          secretStore.getOrCreateRandom("session-signing-key", 32),
          secretStore.getOrCreateRandom("session-signing-key", 32),
        ],
        { concurrency: "unbounded" },
      );
      const persisted = yield* secretStore.get("session-signing-key");
      const persistedBytes = Option.getOrThrow(persisted);

      assert.deepEqual(Array.from(first), Array.from(persistedBytes));
      assert.deepEqual(Array.from(second), Array.from(persistedBytes));
    }).pipe(Effect.provide(layerConcurrentCreateSecretStore())),
  );

  it.effect("propagates read failures other than missing-file errors", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const error = yield* Effect.flip(secretStore.getOrCreateRandom("session-signing-key", 32));

      assert.instanceOf(error, ServerSecretStore.SecretStoreReadError);
      assert.equal(error.message, "Failed to read a secret record.");
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.equal((error.cause as PlatformError.PlatformError).reason._tag, "PermissionDenied");
    }).pipe(Effect.provide(layerPermissionDeniedSecretStore())),
  );

  it.effect("propagates write failures instead of treating them as success", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const error = yield* Effect.flip(
        secretStore.set("session-signing-key", Uint8Array.from([1, 2, 3])),
      );

      assert.instanceOf(error, ServerSecretStore.SecretStorePersistError);
      assert.equal(error.message, "Failed to persist a secret record.");
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.equal((error.cause as PlatformError.PlatformError).reason._tag, "PermissionDenied");
    }).pipe(Effect.provide(layerRenameFailureSecretStore())),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("sealed ServerSecretStore", (it) => {
  const withSealedStore = Effect.fn("test.withSealedStore")(function* <A, E, R>(
    use: (base: { readonly stateDir: string }) => Effect.Effect<A, E, R>,
  ) {
    const fixture = yield* acquireIsolatedHomeFixture("t3-vault-store-", { createStateDir: true });
    NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
    yield* Effect.promise(async () => {
      const locks = acquireLayoutLocks(fixture.stateDir, [], {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      try {
        await runFixtureTransition({ ...fixture, command: "upgrade", lease: locks });
      } finally {
        locks.release();
      }
    });
    const config = yield* makeIsolatedServerConfig(fixture);
    return yield* use(fixture).pipe(Effect.provideService(ServerConfig.ServerConfig, config));
  });

  it.effect("atomically repairs an authenticated empty key with concurrent store clients", () =>
    withSealedStore(() =>
      Effect.gen(function* () {
        const first = yield* ServerSecretStore.make;
        const second = yield* ServerSecretStore.make;
        yield* first.set("signer", Buffer.alloc(0));
        assert.isFalse(yield* first.has!("signer"));
        const results = yield* Effect.all(
          [first.getOrCreateRandom("signer", 32), second.getOrCreateRandom("signer", 32)],
          { concurrency: "unbounded" },
        );
        assert.equal(results[0].length, 32);
        assert.deepEqual(results[0], results[1]);
        assert.isTrue(yield* second.has!("signer"));
      }),
    ),
  );

  it.effect("the next writer sweeps owned scratch before publishing its record", () =>
    withSealedStore(({ stateDir }) =>
      Effect.gen(function* () {
        const store = yield* ServerSecretStore.make;
        const scratch = NodePath.join(
          stateDir,
          "secrets-v2",
          ".record.11111111-2222-4333-8444-555555555555.tmp",
        );
        NodeFS.writeFileSync(scratch, "", { mode: 0o600 });
        yield* store.create("fixture", Uint8Array.of(7));
        assert.isFalse(NodeFS.existsSync(scratch));
        const created = Option.getOrThrow(yield* store.get("fixture"));
        assert.deepEqual([...created], [7]);
        assert.equal(
          NodeFS.statSync(NodePath.join(stateDir, "secrets-v2", "fixture.bin")).nlink,
          1,
        );
      }),
    ),
  );

  it.effect("preserves the filesystem spelling for aliases and distinct exact names", () =>
    withSealedStore(({ stateDir }) =>
      Effect.gen(function* () {
        const store = yield* ServerSecretStore.make;
        yield* store.set("Exact", Buffer.from([1]));
        {
          using names = vi.spyOn(StoreDirectory.prototype, "names");
          assert.deepEqual([...Option.getOrThrow(yield* store.get("Exact"))], [1]);
          assert.isTrue(yield* store.has!("Exact"));
          assert.equal(names.mock.calls.length, 0);
        }
        const alias = NodeFS.existsSync(NodePath.join(stateDir, "secrets-v2", "exact.bin"));
        yield* store.set("exact", Buffer.from([2]));
        assert.deepEqual(
          NodeFS.readdirSync(NodePath.join(stateDir, "secrets-v2")).sort(),
          alias ? ["Exact.bin"] : ["Exact.bin", "exact.bin"],
        );
        assert.deepEqual(Array.from(Option.getOrThrow(yield* store.get("Exact"))), [alias ? 2 : 1]);
        assert.deepEqual(Array.from(Option.getOrThrow(yield* store.get("exact"))), [2]);
        yield* store.set("Café", Buffer.from([3]));
        const decomposed = "Cafe\u0301";
        const folds = NodeFS.existsSync(NodePath.join(stateDir, "secrets-v2", `${decomposed}.bin`));
        yield* store.set(decomposed, Buffer.from([4]));
        assert.deepEqual(Array.from(Option.getOrThrow(yield* store.get("Café"))), [folds ? 4 : 3]);
      }),
    ),
  );

  it.effect.each(["another writer", "status"] as const)(
    "reads committed records while %s holds the writer lease",
    (contender) =>
      withSealedStore(({ stateDir }) =>
        Effect.gen(function* () {
          const store = yield* ServerSecretStore.make;
          yield* store.set("reader", Uint8Array.of(1));
          yield* store.set("other", Uint8Array.of(2));
          const paused = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          const methods = StoreFile.prototype;
          const write = methods.write;
          const source = methods.source;
          const writing = vi.spyOn(methods, "write").mockImplementation(async function (
            this: StoreFile,
            chunk,
          ) {
            if (contender === "another writer") {
              paused.resolve();
              await resume.promise;
            }
            return write.call(this, chunk);
          });
          const reading = vi.spyOn(methods, "source").mockImplementation(function (
            this: StoreFile,
          ) {
            const record = source.call(this);
            if (contender !== "status" || this.name !== "other.bin") return record;
            return {
              ...record,
              read: async (bytes, position) => {
                paused.resolve();
                await resume.promise;
                return record.read(bytes, position);
              },
            };
          });
          const work = yield* (
            contender === "another writer"
              ? store.set("other", Uint8Array.of(3))
              : Effect.promise(() =>
                  statusSecretStore({ stateDir, baseDir: NodePath.dirname(stateDir) }),
                ).pipe(
                  Effect.map((status) => {
                    assert.equal(status.phase, "v2");
                    assert.notProperty(status, "recordsUnchecked");
                  }),
                )
          ).pipe(Effect.forkScoped);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => resume.resolve()).pipe(
              Effect.andThen(Fiber.await(work)),
              Effect.ensuring(
                Effect.sync(() => {
                  reading.mockRestore();
                  writing.mockRestore();
                }),
              ),
            ),
          );
          yield* Effect.raceFirst(
            Effect.promise(() => paused.promise),
            Fiber.join(work).pipe(
              Effect.andThen(Effect.die("The contender finished before the read seam.")),
            ),
          );
          const reserve = vi.spyOn(SecretStoreLock, "reserveStoreWriter").mockImplementation(() => {
            throw new Error("Committed readers must not request the writer lease.");
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => reserve.mockRestore()));
          assert.deepEqual([...Option.getOrThrow(yield* store.get("reader"))], [1]);
          assert.isTrue(yield* store.has!("reader"));
          assert.sameMembers(
            (yield* store.listRecords!()).map(({ name }) => name),
            ["reader", "other"],
          );
          assert.equal(reserve.mock.calls.length, 0);
          resume.resolve();
          yield* Fiber.join(work);
        }),
      ),
  );

  it.effect.each(["replace during open", "remove during listing"] as const)(
    "reads the committed namespace through %s",
    (change) =>
      withSealedStore(({ stateDir }) =>
        Effect.gen(function* () {
          const { openSkillTreeNative } = yield* Effect.promise(() =>
            vi.importActual<typeof SkillTreeNative>("../skills/skillTreeNative.ts"),
          );
          let openRecord = (open: () => number) => open();
          const nativeSpy = vi
            .spyOn(SkillTreeNative, "openSkillTreeNative")
            .mockImplementation((...args) => {
              const resource = openSkillTreeNative(...args);
              const native = resource.native;
              return {
                ...resource,
                native: {
                  ...native,
                  openFile: (fd, name) => {
                    const open = () => native.openFile(fd, name);
                    assert.isFalse(name.startsWith(".record."));
                    return name === "record.bin" ? openRecord(open) : open();
                  },
                },
              };
            });
          yield* Effect.addFinalizer(() => Effect.sync(() => nativeSpy.mockRestore()));
          const store = yield* ServerSecretStore.make;
          const directory = NodePath.join(stateDir, "secrets-v2");
          const record = NodePath.join(directory, "record.bin");
          const replacement = NodePath.join(stateDir, "replacement");
          yield* store.set("record", Uint8Array.of(2));
          NodeFS.renameSync(record, replacement);
          yield* store.set("record", Uint8Array.of(1));
          let reached = false;
          if (change === "replace during open") {
            openRecord = (open) => {
              const fd = open();
              if (!reached) NodeFS.renameSync(replacement, record);
              reached = true;
              return fd;
            };
            const bytes = Option.getOrThrow(yield* store.get("record"));
            assert.oneOf(bytes[0], [1, 2]);
          } else {
            NodeFS.writeFileSync(
              NodePath.join(directory, ".record.11111111-2222-4333-8444-555555555555.tmp"),
              "",
              { mode: 0o600 },
            );
            openRecord = (open) => {
              reached = true;
              NodeFS.unlinkSync(record);
              return open();
            };
            assert.deepEqual(yield* store.listRecords!(), []);
          }
          assert.isTrue(reached);
        }),
      ),
  );

  it.effect("never treats a forged empty frame or a bad tag as missing", () =>
    withSealedStore(({ stateDir }) =>
      Effect.gen(function* () {
        const store = yield* ServerSecretStore.make;
        yield* store.set("canary", Buffer.from([1, 2, 3]));
        const path = NodePath.join(stateDir, "secrets-v2", "canary.bin");
        const fd = NodeFS.openSync(path, "r+");
        try {
          NodeFS.writeSync(fd, Buffer.alloc(8), 0, 8, 33);
        } finally {
          NodeFS.closeSync(fd);
        }
        const probes = [
          store.has!("canary").pipe(Effect.asVoid),
          store.get("canary").pipe(Effect.asVoid),
          store.getOrCreateRandom("canary", 32).pipe(Effect.asVoid),
        ];
        for (const probe of probes) {
          const error = yield* Effect.flip(probe);
          assert.equal(error._tag, "SecretStoreReadError");
          assert.notInclude(error.message, "canary");
        }
        assert.isTrue(Option.isNone(yield* store.get("absent")));
      }),
    ),
  );

  it.effect("an exclusive create preserves the exact winner across store clients", () =>
    withSealedStore(() =>
      Effect.gen(function* () {
        const first = yield* ServerSecretStore.make;
        const second = yield* ServerSecretStore.make;
        const exits = yield* Effect.all(
          [
            Effect.result(first.create("record", Buffer.from([1]))),
            Effect.result(second.create("record", Buffer.from([2]))),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(exits.filter((exit) => exit._tag === "Success").length, 1);
        const loser = exits.find((exit) => exit._tag === "Failure");
        assert.isTrue(
          loser !== undefined && ServerSecretStore.isSecretAlreadyExistsError(loser.failure),
        );
        const value = Option.getOrThrow(yield* first.get("record"));
        assert.deepEqual(Array.from(value), [exits[0]._tag === "Success" ? 1 : 2]);
      }),
    ),
  );
});
