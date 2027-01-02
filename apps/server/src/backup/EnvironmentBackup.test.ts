// @effect-diagnostics nodeBuiltinImport:off -- Native SQLite and the pinned CLI exercise real archive boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import { Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import {
  acquireLayoutLock,
  SECRET_STORE_LOCK_FILENAME,
  SECRET_STORE_WRITE_LOCK_FILENAME,
  SecretStoreLockError,
  secretStoreLockPath,
} from "../auth/SecretStoreLock.ts";
import {
  buildHistoricalSecretStoreRuntime,
  HISTORICAL_SANDBOX,
  historicalRuntimeEnvironment,
  readHistoricalDenials,
  secretStoreRepository,
} from "../auth/secretStoreHistoricalRuntime.testkit.ts";
import {
  classifySecretStoreLayout,
  SECRET_STORE_FENCE,
  SECRET_STORE_TRANSITION_DIR,
} from "../auth/secretStoreLayout.ts";
import { runSecretStoreTransition } from "../auth/SecretStoreMigration.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
  seedLayoutKey,
  type IsolatedHomeFixture,
} from "../auth/secretStoreIsolation.testkit.ts";
import * as LocalKeyStore from "../auth/LocalKeyStore.ts";
import {
  RESTORE_JOURNAL_FILENAME,
  RESTORE_JOURNAL_NEXT_FILENAME,
} from "../auth/secretStoreJournal.ts";
import * as RestoreStorage from "../auth/secretStoreConversionStorage.ts";
import { observeLocalKey } from "../auth/LocalKeyStore.ts";
import { authenticateRecord } from "../auth/SecretStoreFormat.ts";
import {
  openSecretStoreHome,
  SecretStoreDiskError,
  StoreDirectory,
  StoreFile,
} from "../auth/secretStoreFiles.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { backupCommand } from "../cli/backup.ts";
import { fixtureCli } from "../cli/secretsStore.testkit.ts";
import { hostShellWord } from "../cli/invocation.ts";
import * as ProcessRunner from "../processRunner.ts";
import { getOrCreateEnvironmentKeyPairFromSecretStore } from "../cloud/environmentKeys.ts";
import * as ServerConfig from "../config.ts";
import * as PackageLibrary from "../library/PackageLibrary.ts";
import { BUILD_MIGRATION_HEAD } from "../persistence/databaseMigrationHead.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import { publishServiceUpdateFence } from "../cloud/serviceUpdateFence.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  Launcher,
  readPendingServiceUpdateState,
  readServiceState,
  writeServiceState,
} from "../serviceLauncher.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as EnvironmentBackup from "./EnvironmentBackup.ts";
import * as BackupCrypto from "./backupCrypto.ts";
import * as BackupDatabase from "./backupDatabase.ts";
import * as ImageIdentity from "../cloud/databaseImageIdentity.ts";
import * as Native from "../skills/skillTreeNative.ts";
import { observe } from "../auth/secretStoreObserver.ts";
import { writeBackupArchive } from "./backupCrypto.ts";
import { BACKUP_DATABASE, BACKUP_IDENTITY, isBackupMemberName } from "./backupLayout.ts";
import * as BackupTar from "./backupTar.ts";
import { packBackupTar } from "./backupTar.ts";
import {
  buildRestoreMovePlan,
  decodeEnvironmentRestoreJournal,
  encodeEnvironmentRestoreJournal,
  restoreOperationDirectory,
  restoreRollbackDirectory,
  type EnvironmentRestoreJournalV1,
} from "./backupRestoreJournal.ts";

const fixtureIdentity = "fixture-environment";
const packageId = "fixture.docs";
const secretBytes = new Uint8Array([41, 42, 43]);

const setup = Effect.fn("EnvironmentBackupTest.setup")(function* (toMigrationInclusive?: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-env-backup-" }));
  const baseDir = path.join(root, "source");
  const target = path.join(root, "target");
  const dbPath = path.join(baseDir, BACKUP_DATABASE);
  const archivePath = path.join(root, "environment.t3backup");
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
  yield* fs.writeFileString(path.join(baseDir, BACKUP_IDENTITY), fixtureIdentity + "\n");
  yield* runMigrations({ toMigrationInclusive }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
  );
  const random = yield* SecureRandom.SecureRandom;
  const passphrase = Redacted.make(yield* random.uuidV4());
  return { root, baseDir, target, dbPath, archivePath, passphrase };
});

const writeFixture = Effect.fn("EnvironmentBackupTest.writeFixture")(function* (
  baseDir: string,
  relativePath: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(baseDir, relativePath);
  yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(target, contents);
});

const openDb = Effect.fn("EnvironmentBackupTest.openDb")(function* (
  dbPath: string,
  readOnly = false,
) {
  return yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { readOnly })),
    (database) => Effect.sync(() => database.close()),
  );
});

const snapshotHome = Effect.fn("EnvironmentBackupTest.snapshotHome")(function* (
  root: string,
  options?: { readonly ignoreSecretStoreLock?: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  if (!(yield* fs.exists(root))) return undefined;
  const lockSuffix = `userdata/${SECRET_STORE_LOCK_FILENAME}`;
  const members = (yield* fs.readDirectory(root, { recursive: true }))
    .filter((name) => {
      if (!options?.ignoreSecretStoreLock) return true;
      const normalized = name.replaceAll("\\", "/");
      return normalized !== lockSuffix && !normalized.endsWith(`/${lockSuffix}`);
    })
    .toSorted();
  return yield* Effect.forEach([".", ...members], (name) =>
    Effect.gen(function* () {
      const fullPath = path.join(root, name);
      const { type, mode } = yield* fs.lstat(fullPath);
      const hash =
        type === "File"
          ? Buffer.from(yield* digest.digest(Digest.sha256, yield* fs.readFile(fullPath))).toString(
              "hex",
            )
          : undefined;
      return { name, type, mode, hash };
    }),
  );
});

const fixtureLayer = EnvironmentBackup.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.effect(
        HostProcess.HomeDirectory,
        Effect.gen(function* () {
          return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
            prefix: "t3-backup-home-",
          });
        }),
      ).pipe(Layer.provide(NodeServices.layer)),
      Layer.succeed(HostProcess.Environment, {}),
    ),
  ),
);

const seedSealedStore = Effect.fn("EnvironmentBackupTest.seedSealedStore")(function* (
  fixture: IsolatedHomeFixture,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  seedLayoutKey(fixture.baseDir);
  yield* fs.writeFileString(path.join(fixture.stateDir, "secrets"), SECRET_STORE_FENCE, {
    mode: 0o600,
  });
  yield* fs.makeDirectory(path.join(fixture.stateDir, "secrets-v2"), { mode: 0o700 });
  yield* fs.writeFileString(
    path.join(fixture.stateDir, "secret-store-layout.json"),
    '{"version":1,"phase":"v2","keyId":"01234567-89ab-4cde-8123-456789abcdef"}\n',
    { mode: 0o600 },
  );
  const config = yield* makeIsolatedServerConfig(fixture);
  return yield* ServerSecretStore.make.pipe(
    Effect.provide(fixture.hostLayer),
    Effect.provideService(ServerConfig.ServerConfig, config),
  );
});

const useFixtureScratch = (fs: FileSystem.FileSystem, directory: string) =>
  FileSystem.FileSystem.of({
    ...fs,
    makeTempDirectoryScoped: (options) => fs.makeTempDirectoryScoped({ directory, ...options }),
  });

const fixtureBackupService = Effect.fn("EnvironmentBackupTest.fixtureBackupService")(function* (
  fixture: IsolatedHomeFixture,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* EnvironmentBackup.EnvironmentBackup.pipe(
    Effect.provide(Layer.fresh(EnvironmentBackup.layer)),
    Effect.provideService(FileSystem.FileSystem, useFixtureScratch(fs, fixture.tmpDir)),
    Effect.provide(fixture.hostLayer),
  );
});

const setupArchiveHome = Effect.fn("EnvironmentBackupTest.setupArchiveHome")(function* () {
  const fixture = yield* acquireIsolatedHomeFixture("t3-backup-portable-", {
    createStateDir: true,
  });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dbPath = path.join(fixture.baseDir, BACKUP_DATABASE);
  const db = yield* openDb(dbPath);
  db.exec(
    "PRAGMA journal_mode = WAL; CREATE TABLE fixture (id INTEGER); INSERT INTO fixture VALUES (1)",
  );
  yield* fs.writeFileString(path.join(fixture.baseDir, BACKUP_IDENTITY), fixtureIdentity + "\n", {
    mode: 0o600,
  });
  yield* fs.writeFileString(path.join(fixture.stateDir, "settings.json"), "{}", { mode: 0o600 });
  const backup = yield* fixtureBackupService(fixture);
  const random = yield* SecureRandom.SecureRandom;
  const archive = {
    archivePath: path.join(fixture.fixtureRoot, "backup.t3backup"),
    passphrase: Redacted.make(yield* random.uuidV4()),
    baseDir: fixture.baseDir,
    includeAttachments: false,
  };
  return { fixture, backup, archive, db };
});

const nightlyBackup = Effect.fn("EnvironmentBackupTest.nightlyBackup")(function* (
  fixture: IsolatedHomeFixture,
  archive: { readonly archivePath: string; readonly passphrase: Redacted.Redacted },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const passphrase = path.join(fixture.fixtureRoot, "passphrase");
  yield* fs.writeFileString(passphrase, Redacted.value(archive.passphrase), { mode: 0o600 });
  const fields = [archive.archivePath, "--passphrase-file", passphrase];
  const run = Command.runWith(backupCommand, { version: "fixture" });
  const messages: string[] = [];
  yield* Effect.gen(function* () {
    yield* run(["create", ...fields, "--base-dir", fixture.baseDir]);
    yield* run(["verify", ...fields]);
  }).pipe(
    Effect.provide(fixture.hostLayer),
    Effect.provideService(FileSystem.FileSystem, useFixtureScratch(fs, fixture.tmpDir)),
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (message) => messages.push(String(message)),
    }),
  );
  return { messages, passphrase };
});

it.live.skipIf(process.env.T3CODE_QUALIFY_HISTORICAL_RUNTIMES !== "1")(
  "the pinned base CLI reads a nightly V1 archive and refuses empty V2 at the outer header",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const reader = yield* acquireIsolatedHomeFixture("t3-backup-old-reader-");
      const pin = "721ccbd2e0";
      const runtime = yield* Effect.promise(() => buildHistoricalSecretStoreRuntime(reader, pin));
      const noNativeFfi = path.join(reader.fixtureRoot, "no-native-ffi.mjs");
      yield* fs.writeFileString(
        noNativeFfi,
        `import { registerHooks } from "node:module";
const deny = () => { throw new Error("Historical backup reader may not call native FFI."); };
export const open = deny, load = deny, close = deny, DataType = {}, PointerType = {};
export const createPointer = deny, freePointer = deny, isNullPointer = deny;
export const funcConstructor = (type) => type;
export const restorePointer = deny, unwrapPointer = deny, wrapPointer = deny;
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "ffi-rs"
      ? { url: import.meta.url, shortCircuit: true }
      : next(specifier, context);
  },
});
`,
        { mode: 0o600 },
      );
      const execute = NodeUtil.promisify(NodeChildProcess.execFile);
      for (const version of [1, 2] as const) {
        const { fixture, archive } = yield* setupArchiveHome();
        if (version === 2) {
          yield* seedSealedStore(fixture);
        } else {
          const directory = path.join(fixture.stateDir, "secrets");
          yield* fs.makeDirectory(directory, { mode: 0o700 });
          yield* fs.writeFile(path.join(directory, "fixture.bin"), secretBytes, { mode: 0o600 });
        }
        const { passphrase } = yield* nightlyBackup(fixture, archive);
        const archiveCopy = path.join(reader.fixtureRoot, `nightly-v${version}.t3backup`);
        const passphraseCopy = path.join(reader.fixtureRoot, `passphrase-v${version}`);
        yield* fs.copyFile(archive.archivePath, archiveCopy);
        yield* fs.copyFile(passphrase, passphraseCopy);
        const result = yield* Effect.promise(async () => {
          try {
            const { stdout } = await execute(
              process.execPath,
              [
                "--permission",
                `--allow-fs-read=${reader.fixtureRoot}`,
                `--allow-fs-read=${secretStoreRepository}/node_modules`,
                `--allow-fs-read=${secretStoreRepository}/apps/server/node_modules`,
                `--allow-fs-read=${secretStoreRepository}/packages`,
                `--allow-fs-read=${path.dirname(HISTORICAL_SANDBOX)}`,
                `--allow-fs-write=${reader.fixtureRoot}`,
                "--import",
                HISTORICAL_SANDBOX,
                "--import",
                noNativeFfi,
                runtime.entry,
                "backup",
                "verify",
                archiveCopy,
                "--passphrase-file",
                passphraseCopy,
              ],
              { cwd: reader.fixtureRoot, env: historicalRuntimeEnvironment(reader) },
            );
            return { code: 0, output: stdout };
          } catch (cause) {
            const error = cause as NodeChildProcess.ExecFileException & {
              readonly stderr?: string;
              readonly stdout?: string;
            };
            return { code: error.code, output: `${error.stdout ?? ""}\n${error.stderr ?? ""}` };
          }
        });
        const expected =
          version === 1
            ? "Verified backup at"
            : "The backup archive header is invalid or uses an unsupported version.";
        assert.include(result.output, expected);
        assert.equal(result.code, version === 1 ? 0 : 1);
        assert.deepEqual(readHistoricalDenials(reader), []);
        assert.isFalse(yield* fs.exists(reader.baseDir));
        assert.deepEqual(yield* fs.readDirectory(reader.tmpDir), ["pinned-source.tar"]);
        process.stdout.write(`Pinned ${pin}: V${version} exit ${result.code}, ${expected}\n`);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const storedSecrets = Effect.fn("EnvironmentBackupTest.storedSecrets")(function* (
  fixture: IsolatedHomeFixture,
) {
  const config = yield* makeIsolatedServerConfig(fixture);
  return yield* ServerSecretStore.make.pipe(
    Effect.provide(fixture.hostLayer),
    Effect.provideService(ServerConfig.ServerConfig, config),
  );
});

function readCommit(stateDir: string) {
  const journal = decodeEnvironmentRestoreJournal(
    NodeFS.readFileSync(`${stateDir}/${RESTORE_JOURNAL_FILENAME}`),
  );
  assert(journal?.phase === "commit");
  return journal;
}

const assertSettled = Effect.fn("EnvironmentBackupTest.assertSettled")(function* (
  fixture: IsolatedHomeFixture,
  operationId: string,
) {
  const { baseDir, stateDir } = fixture;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  expect(ImageIdentity.readDatabaseImageIdentity(path.join(baseDir, BACKUP_DATABASE))).toBe(
    operationId,
  );
  for (const name of [".backup-restore", RESTORE_JOURNAL_FILENAME, RESTORE_JOURNAL_NEXT_FILENAME])
    expect(yield* fs.exists(path.join(stateDir, name))).toBe(false);
  using home = openSecretStoreHome(baseDir, stateDir);
  using observed = new DisposableStack();
  expect(observe(home, observed, "layout")).toMatchObject({ phase: "v2", action: "v2" });
});

function atMove(
  stateDir: string,
  visit: (
    move: ReturnType<typeof readCommit>["moves"][number],
    index: number,
    journal: ReturnType<typeof readCommit>,
  ) => void,
  configure?: (native: Native.SkillTreeNative) => void,
) {
  const open = Native.openSkillTreeNative;
  let index = 0;
  return vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
    const handle = open(...args);
    const native = handle.native;
    const rename = native.rename;
    native.rename = (...operands) => {
      const [from, source, , target, mode] = operands;
      if (source === target && NodeFS.existsSync(`${stateDir}/${RESTORE_JOURNAL_FILENAME}`)) {
        const journal = readCommit(stateDir);
        const move = journal.moves[index]!;
        expect(mode).toBe("exclusive");
        expect(source).toBe(move.member.split("/").at(-1));
        expect(native.statAt(from, source)?.ino.toString()).toBe(move.inode);
        visit(move, index++, journal);
      }
      rename(...operands);
    };
    configure?.(native);
    return handle;
  });
}

it.layer(fixtureLayer)("EnvironmentBackup", (it) => {
  it.effect.each(["V1", "V2", "empty V2", "clone", "replace", "alias", "alias clone"] as const)(
    "commits a sealed %s restore",
    (scenario) =>
      Effect.gen(function* () {
        const { fixture, backup, archive, db } = yield* setupArchiveHome();
        const target = yield* acquireIsolatedHomeFixture("t3-restore-commit-", {
          createStateDir: true,
        });
        const replace = scenario === "replace";
        const clone = scenario === "clone" || scenario === "alias clone";
        const alias = scenario === "alias" || scenario === "alias clone";
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let targetBase = target.baseDir;
        if (alias) {
          const parentAlias = path.join(target.fixtureRoot, "parent-alias");
          yield* fs.symlink(target.fixtureRoot, parentAlias);
          targetBase = path.join(parentAlias, "base");
        }
        const peer = "peer-link-fixture";
        const retainedMembers = [
          "userdata/library/blobs/fixture",
          "userdata/library/revisions/fixture",
          "userdata/library/selections/fixture",
          "userdata/attachments/café/é.txt",
        ];
        if (replace) {
          yield* seedSealedStore(target).pipe(Effect.scoped);
          for (const name of retainedMembers) {
            yield* writeFixture(fixture.baseDir, name, "archived");
            yield* writeFixture(target.baseDir, name, "previous");
          }
        }
        if (scenario === "V1" || scenario === "alias") {
          yield* writeFixture(fixture.baseDir, "userdata/secrets/fixture.bin", ")*+");
        } else {
          yield* Effect.gen(function* () {
            const source = yield* seedSealedStore(fixture);
            if (scenario !== "empty V2") yield* source.set("fixture", secretBytes);
            if (clone) yield* source.set(peer, secretBytes);
          }).pipe(Effect.scoped);
        }
        if (clone) {
          yield* runMigrations().pipe(
            Effect.provide(
              NodeSqliteClient.layer({ filename: `${fixture.baseDir}/${BACKUP_DATABASE}` }),
            ),
          );
          db.exec(`INSERT INTO auth_sessions
            (session_id, subject, scopes, method, issued_at, expires_at)
            VALUES ('fixture', 'fixture', '[]', 'bearer-access-token', '2026-01-01', '2099-01-01')`);
        }
        yield* backup.create({ ...archive, includeAttachments: replace });
        if (replace) {
          const refusal = yield* backup
            .restore({
              ...archive,
              baseDir: targetBase,
              replace: false,
              newIdentity: clone,
            })
            .pipe(Effect.flip);
          expect(refusal).toMatchObject({ reason: "occupied" });
        }
        let operationId = "";
        const result = yield* Effect.gen(function* () {
          using _record = atMove(target.stateDir, (_move, _index, journal) => {
            operationId = journal.operationId;
          });
          return yield* backup.restore({
            ...archive,
            baseDir: targetBase,
            replace,
            newIdentity: clone,
          });
        }).pipe(Effect.provide(ProcessRunner.layer));
        expect(operationId).not.toBe("");
        yield* assertSettled(target, operationId);
        yield* Effect.gen(function* () {
          const store = yield* storedSecrets(target);
          expect(yield* store.get("fixture")).toEqual(
            scenario === "empty V2" ? Option.none() : Option.some(Buffer.from(secretBytes)),
          );
          if (clone) expect(yield* store.get(peer)).toEqual(Option.none());
        }).pipe(Effect.scoped);
        if (clone) {
          const fs = yield* FileSystem.FileSystem;
          expect(
            (yield* fs.readFileString(`${target.baseDir}/${BACKUP_IDENTITY}`)).trim(),
          ).not.toBe(fixtureIdentity);
          const installed = yield* openDb(`${target.baseDir}/${BACKUP_DATABASE}`, true);
          expect(
            installed.prepare("SELECT count(*) AS count FROM auth_sessions").get()?.count,
          ).toBe(0);
          expect(installed.prepare("SELECT id FROM fixture").get()?.id).toBe(1);
        }
        if (alias) {
          const { run } = fixtureCli(target);
          const installedIdentity = (yield* fs.readFileString(
            path.join(target.baseDir, BACKUP_IDENTITY),
          )).trim();
          if (!clone) expect(installedIdentity).toBe(fixtureIdentity);
          const before = yield* snapshotHome(target.baseDir, { ignoreSecretStoreLock: true });
          expect(before).toBeDefined();
          const spellings = [targetBase, target.baseDir];
          if (target.baseDir.startsWith("/private/var/")) {
            spellings.unshift(target.baseDir.slice("/private".length));
          }
          for (const [index, baseDir] of spellings.entries()) {
            const output = {
              ...archive,
              baseDir,
              archivePath: path.join(target.fixtureRoot, `after-restore-${index}.t3backup`),
            };
            expect(yield* backup.create(output).pipe(Effect.scoped)).toBe(2);
            const manifest = yield* backup.verify(output);
            expect(manifest).toMatchObject({ formatVersion: 2, environmentId: installedIdentity });
            const members = manifest.sha256.map(({ name }) => name);
            expect(members).toContain("userdata/secrets-v2/fixture.bin");
            if (clone) expect(members).not.toContain(`userdata/secrets-v2/${peer}.bin`);
            expect(yield* backup.recover({ baseDir }).pipe(Effect.scoped)).toEqual({
              status: "none",
            });
            for (const command of ["status", "recover"] as const) {
              const messages: string[] = [];
              yield* run(command, { baseDir: Option.some(baseDir) }).pipe(
                Effect.provideService(Console.Console, {
                  ...globalThis.console,
                  log: (message) => messages.push(String(message)),
                }),
              );
              const outputText = messages.join("\n");
              expect(outputText).toContain("Secret store: sealed (V2). Phase: v2.");
              expect(outputText).toContain("No recovery is needed.");
            }
          }
          const after = yield* snapshotHome(target.baseDir, { ignoreSecretStoreLock: true });
          const coordinationFiles = new Set([
            `userdata/${SECRET_STORE_WRITE_LOCK_FILENAME}`,
            `${BACKUP_DATABASE}-shm`,
            `${BACKUP_DATABASE}-wal`,
          ]);
          expect(
            after?.filter(
              ({ name, type }) =>
                type !== "File" ||
                !coordinationFiles.has(name) ||
                before?.some((entry) => entry.name === name),
            ),
          ).toEqual(before);
        }
        if (replace) {
          expect(result.rollbackPath).toBe(
            `${target.baseDir}/${restoreRollbackDirectory(operationId)}`,
          );
          const fs = yield* FileSystem.FileSystem;
          for (const name of retainedMembers) {
            expect(yield* fs.readFileString(`${result.rollbackPath}/${name}`)).toBe("previous");
            expect(yield* fs.readFileString(`${target.baseDir}/${name}`)).toBe("archived");
          }
        }
      }),
  );

  it.effect.each([
    [false, "before"],
    [false, "mid-install"],
    [false, "database"],
    [false, "marker-next"],
    [false, "journal-unlink"],
    [true, "before"],
    [true, "mid-park"],
    [true, "between"],
    [true, "mid-install"],
    [true, "database"],
    [true, "layout-check"],
    [true, "journal-unlink"],
  ] as const)("cold-recovers replace=%s after %s", ([replace, cut]) =>
    Effect.gen(function* () {
      const { restoreSealedHome } = yield* Effect.promise(() => import("./backupRestoreEngine.ts"));
      const { backup, archive } = yield* setupArchiveHome();
      const target = yield* acquireIsolatedHomeFixture("t3-restore-cut-", { createStateDir: true });
      const { baseDir, stateDir } = target;
      const fs = yield* FileSystem.FileSystem;
      const archivedHome = archive.baseDir;
      yield* writeFixture(archivedHome, "userdata/attachments/fixture", "archived attachment");
      yield* backup.create({ ...archive, includeAttachments: true });
      if (replace) {
        yield* seedSealedStore(target).pipe(Effect.scoped);
        yield* writeFixture(baseDir, BACKUP_DATABASE, "previous database");
        yield* writeFixture(baseDir, BACKUP_IDENTITY, "previous identity");
        yield* writeFixture(baseDir, "userdata/settings.json", "previous settings");
      } else {
        yield* fs.makeDirectory(`${stateDir}/attachments`, { mode: 0o755 });
      }
      const error = yield* Effect.gen(function* () {
        const crash = () => {
          throw new Error("fixture commit interruption");
        };
        using _move = atMove(
          stateDir,
          (move, index, journal) => {
            const parks = journal.moves.filter(({ kind }) => kind === "park").length;
            if (
              (cut === "before" && index === 0) ||
              (cut === "mid-park" && index === 1 && move.kind === "park") ||
              (cut === "between" && index === parks) ||
              (cut === "mid-install" && index === parks + 1)
            )
              crash();
          },
          (native) => {
            const unlink = native.unlink;
            native.unlink = (fd, name, kind) => {
              if (
                cut === "journal-unlink" &&
                name === RESTORE_JOURNAL_FILENAME &&
                !NodeFS.existsSync(`${stateDir}/.backup-restore`)
              )
                crash();
              unlink(fd, name, kind);
            };
          },
        );
        const verify = BackupDatabase.verifyInstalledBackupDatabase;
        let verified = false;
        using _database = vi
          .spyOn(BackupDatabase, "verifyInstalledBackupDatabase")
          .mockImplementation((...args) =>
            cut === "database"
              ? Effect.fail(new BackupDatabase.BackupDatabaseError({ reason: "database" }))
              : verify(...args).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      verified = true;
                    }),
                  ),
                ),
          );
        const statAt = StoreDirectory.prototype.statAt;
        using _layout = vi.spyOn(StoreDirectory.prototype, "statAt").mockImplementation(function (
          this: StoreDirectory,
          name,
        ) {
          if (cut === "layout-check" && verified && name === "secret-store-layout.json") crash();
          return statAt.call(this, name);
        });
        const create = StoreDirectory.prototype.createFile;
        using _marker = vi
          .spyOn(StoreDirectory.prototype, "createFile")
          .mockImplementation(function (this: StoreDirectory, name) {
            if (cut === "marker-next" && name === "secret-store-layout.json.next") {
              using file = create.call(this, name);
              file.writeSmall(Buffer.from("partial"));
              crash();
            }
            return create.call(this, name);
          });
        return yield* restoreSealedHome({ ...archive, baseDir, replace, newIdentity: false }).pipe(
          Effect.flip,
        );
      }).pipe(Effect.provide(ProcessRunner.layer));
      expect(error).toMatchObject({ reason: "restore_conflict" });
      const journal = readCommit(stateDir);
      const rollback = `${baseDir}/${restoreRollbackDirectory(journal.operationId)}`;
      if (cut === "between") {
        expect(yield* fs.exists(`${baseDir}/${BACKUP_DATABASE}`)).toBe(false);
        expect(yield* fs.exists(`${rollback}/${BACKUP_DATABASE}`)).toBe(true);
      }
      if (cut === "before" || cut === "database") {
        const device = (BigInt(journal.preparedDb.device) + 1n).toString();
        yield* fs.writeFile(
          `${stateDir}/${RESTORE_JOURNAL_FILENAME}`,
          encodeEnvironmentRestoreJournal({
            ...journal,
            preparedDb: { ...journal.preparedDb, device },
            moves: journal.moves.map((move) => ({ ...move, device })),
          }),
        );
      }
      expect(yield* backup.recover({ baseDir })).toMatchObject({ status: "recovered" });
      yield* assertSettled(target, journal.operationId);
      expect(yield* backup.recover({ baseDir })).toEqual({ status: "none" });
      if (replace) {
        expect(yield* fs.readFileString(`${rollback}/${BACKUP_DATABASE}`)).toBe(
          "previous database",
        );
      }
    }),
  );

  it.effect.each(["exists", "EXDEV", "EIO", "ENOSPC", "foreign", "stamp", "intent"] as const)(
    "preserves or aborts the restore safely on %s",
    (failure) =>
      Effect.gen(function* () {
        const { restoreSealedHome } = yield* Effect.promise(
          () => import("./backupRestoreEngine.ts"),
        );
        const { backup, archive } = yield* setupArchiveHome();
        const target = yield* acquireIsolatedHomeFixture("t3-restore-conflict-", {
          createStateDir: true,
        });
        const { baseDir, stateDir } = target;
        const clone = failure === "foreign" || failure === "ENOSPC";
        yield* backup.create(archive);
        yield* seedSealedStore(target).pipe(Effect.scoped);
        yield* writeFixture(baseDir, "userdata/settings.json", "previous");
        let moves = 0;
        const result = yield* Effect.gen(function* () {
          const write = ImageIdentity.writeDatabaseImageIdentity;
          using _stamp = vi
            .spyOn(ImageIdentity, "writeDatabaseImageIdentity")
            .mockImplementation((...args) =>
              failure === "stamp"
                ? Promise.reject(new Error("fixture stamp failure"))
                : write(...args),
            );
          const sync = StoreFile.prototype.sync;
          using _prepare = vi.spyOn(StoreFile.prototype, "sync").mockImplementation(function (
            this: StoreFile,
            boundary,
            fault,
          ) {
            if (failure === "intent" && boundary === "restore-commit-next")
              throw new Error("fixture cut after rollback scaffolding");
            sync.call(this, boundary, fault);
          });
          using _move = atMove(stateDir, () => {
            moves++;
            throw new Native.SkillTreeNativeError({
              call: "renameatx_np",
              code: failure === "exists" ? "EEXIST" : failure === "foreign" ? "EIO" : failure,
              reason: failure === "exists" ? "exists" : failure === "EXDEV" ? "cross-device" : "io",
            });
          });
          return yield* restoreSealedHome({
            ...archive,
            baseDir,
            replace: true,
            newIdentity: clone,
          }).pipe(Effect.flip);
        }).pipe(Effect.provide(ProcessRunner.layer));
        const fs = yield* FileSystem.FileSystem;
        if (failure === "stamp" || failure === "intent") {
          expect(result).toMatchObject({ reason: "target" });
          expect(yield* fs.exists(`${stateDir}/.backup-restore`)).toBe(false);
          expect(yield* fs.exists(`${stateDir}/${RESTORE_JOURNAL_FILENAME}`)).toBe(false);
          expect(yield* fs.readFileString(`${stateDir}/settings.json`)).toBe("previous");
          expect(
            (yield* fs.readDirectory(baseDir)).some((name) => name.startsWith("backup-rollback-")),
          ).toBe(false);
          expect(moves).toBe(0);
          return;
        }
        expect(moves).toBe(1);
        expect(result).toMatchObject({ reason: "restore_conflict" });
        expect(result.message.includes("--new-identity")).toBe(clone);
        const journal = readCommit(stateDir);
        const rollback = `${baseDir}/${restoreRollbackDirectory(journal.operationId)}`;
        expect(yield* fs.exists(rollback)).toBe(true);
        expect(
          yield* fs.exists(`${baseDir}/${restoreOperationDirectory(journal.operationId)}/stage`),
        ).toBe(true);
        if (failure === "foreign") {
          yield* writeFixture(rollback, journal.moves[0]!.member, "foreign occupant");
        }
        const before = yield* snapshotHome(baseDir);
        if (failure === "foreign") {
          const error = yield* backup.recover({ baseDir }).pipe(Effect.flip);
          expect(error).toMatchObject({ reason: "restore_conflict" });
          expect(error.message).toContain("--new-identity");
        } else {
          using _move = atMove(stateDir, () => {
            throw new Native.SkillTreeNativeError({
              call: "renameatx_np",
              code: "EIO",
              reason: "io",
            });
          });
          const error = yield* backup.recover({ baseDir }).pipe(Effect.flip);
          expect(error).toMatchObject({ reason: "restore_conflict" });
          expect(error.message.includes("--new-identity")).toBe(clone);
        }
        expect(yield* snapshotHome(baseDir)).toEqual(before);
      }),
  );

  it.effect("cold-recovers a published commit without the original process", () =>
    Effect.gen(function* () {
      const { prepareSealedRestore } = yield* Effect.promise(
        () => import("./backupRestoreEngine.ts"),
      );
      const { backup, archive } = yield* setupArchiveHome();
      const { baseDir, stateDir } = yield* acquireIsolatedHomeFixture("t3-restore-cold-", {
        createStateDir: true,
      });
      yield* backup.create(archive);
      const { journal, stage, preparedDb, environmentId } = yield* prepareSealedRestore({
        ...archive,
        baseDir,
        replace: false,
        newIdentity: false,
      }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer));
      const fs = yield* FileSystem.FileSystem;
      const staged = new Map(
        [
          "userdata/secrets",
          "userdata/secrets-v2",
          BACKUP_DATABASE,
          BACKUP_IDENTITY,
          "userdata/settings.json",
        ].map((member) => {
          const { dev, ino } = NodeFS.lstatSync(`${stage}/${member}`, { bigint: true });
          return [member, { device: dev.toString(), inode: ino.toString() }] as const;
        }),
      );
      yield* Effect.promise(() =>
        ImageIdentity.writeDatabaseImageIdentity(
          `${stage}/${BACKUP_DATABASE}`,
          journal.operationId,
        ),
      );
      yield* fs.writeFile(
        `${stateDir}/${RESTORE_JOURNAL_FILENAME}`,
        encodeEnvironmentRestoreJournal({
          ...journal,
          phase: "commit",
          preparedDb,
          environmentId,
          moves: buildRestoreMovePlan("empty", false, new Map(), staged),
        }),
      );
      expect(yield* backup.recover({ baseDir })).toMatchObject({ status: "recovered" });
    }),
  );

  it.effect("prepares a direct child of the system /tmp ancestor", () =>
    Effect.gen(function* () {
      const { prepareSealedRestore } = yield* Effect.promise(
        () => import("./backupRestoreEngine.ts"),
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const { backup, archive } = yield* setupArchiveHome();
      yield* backup.create(archive);
      const baseDir = path.join("/tmp", `t3-l6-direct-ancestor-${yield* random.uuidV4()}`);
      assert.isFalse(yield* fs.exists(baseDir));
      yield* Effect.addFinalizer(() =>
        fs.remove(baseDir, { recursive: true, force: true }).pipe(Effect.orDie),
      );
      const physical = NodeFS.realpathSync.native("/tmp");
      using mount = vi.spyOn(RestoreStorage, "qualifyConversionVolume");
      const { journal, stage } = yield* prepareSealedRestore({
        ...archive,
        baseDir,
        replace: false,
        newIdentity: false,
      }).pipe(Effect.scoped);
      expect(mount.mock.calls[0]?.[2]).toBe(physical);
      expect(journal.originalLayout).toBe("empty");
      expect(yield* fs.exists(path.join(stage, BACKUP_DATABASE))).toBe(true);
      expect(yield* backup.recover({ baseDir })).toEqual({ status: "aborted" });
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect.each(["missing", "invalid", "inside", "ENOTDIR", "fenced", "stopped"] as const)(
    "refuses %s sealed restore before reading the key or creating coordination files",
    (scenario) =>
      Effect.gen(function* () {
        const { prepareSealedRestore } = yield* Effect.promise(
          () => import("./backupRestoreEngine.ts"),
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const baseDir = path.join(root, "still-absent", "target");
        let archivePath = path.join(root, "archive");
        if (scenario === "inside") archivePath = path.join(baseDir, "userdata", "archive");
        if (scenario === "ENOTDIR") {
          yield* fs.writeFileString(archivePath, "");
          archivePath = path.join(archivePath, "child");
        }
        if (scenario === "invalid") yield* fs.writeFileString(archivePath, "invalid");
        if (scenario === "fenced" || scenario === "stopped") {
          yield* Effect.promise(() =>
            writeBackupArchive(
              archivePath,
              Redacted.make("fixture"),
              (async function* () {
                yield Buffer.from("fixture header");
              })(),
            ),
          );
        }
        if (scenario === "fenced") {
          const stateDir = path.join(baseDir, "userdata");
          yield* fs.makeDirectory(stateDir, { recursive: true, mode: 0o700 });
          yield* Effect.promise(() =>
            publishServiceUpdateFence(
              stateDir,
              { updateId: "fixture", launcherBaseDir: baseDir },
              () => {},
            ),
          );
        }
        const before = yield* snapshotHome(root);
        using observed = vi.spyOn(LocalKeyStore, "observeLocalKey");
        const stopped = new EnvironmentBackup.EnvironmentBackupError({ reason: "live" });
        const error = yield* prepareSealedRestore({
          archivePath,
          baseDir,
          passphrase: Redacted.make("fixture"),
          replace: false,
          newIdentity: false,
          ...(scenario === "stopped" ? { assertStopped: () => Effect.fail(stopped) } : {}),
        }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer), Effect.flip);
        expect(error).toMatchObject({
          reason: {
            missing: "read",
            invalid: "format",
            inside: "archive_inside_home",
            ENOTDIR: "read",
            fenced: "service_update_pending",
            stopped: "live",
          }[scenario],
        });
        expect(observed).not.toHaveBeenCalled();
        expect(yield* snapshotHome(root)).toEqual(before);
      }),
  );

  it.effect.each([
    "prepared",
    "journal cut",
    "persist",
    "ENOSPC",
    "EIO",
    "database cut",
    "pre-intent",
  ] as const)("handles %s during sealed restore prepare on a fresh /tmp descendant", (scenario) =>
    Effect.gen(function* () {
      const { prepareSealedRestore } = yield* Effect.promise(
        () => import("./backupRestoreEngine.ts"),
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { fixture, backup, archive } = yield* setupArchiveHome();
      yield* seedSealedStore(fixture);
      yield* backup.create(archive);
      const physicalRoot = NodeFS.realpathSync.native("/tmp");
      const ancestor = yield* fs.makeTempDirectoryScoped({ directory: "/tmp" });
      const baseDir = path.join(
        "/tmp",
        path.relative(physicalRoot, yield* fs.realPath(ancestor)),
        "fresh",
        "target",
      );
      const stateDir = path.join(baseDir, "userdata");
      const physicalAncestor = NodeFS.realpathSync.native(ancestor);
      const qualified: string[] = [];
      using _mount = vi
        .spyOn(RestoreStorage, "qualifyConversionVolume")
        .mockImplementation((native, fd, target) => {
          expect([physicalAncestor, path.join(physicalAncestor, "fresh", "target")]).toContain(
            target,
          );
          qualified.push(target);
          return native.storeMount(fd).id;
        });
      const sync = StoreDirectory.prototype.sync;
      using _journalCut = vi.spyOn(StoreDirectory.prototype, "sync").mockImplementation(function (
        this: StoreDirectory,
        boundary,
        fault,
      ) {
        sync.call(this, boundary, fault);
        if (scenario === "journal cut" && boundary === "restore-journal")
          throw new Error("fixture cut after journal publish");
      });
      const materialize = BackupTar.materializeBackupTar;
      using _sink = vi.spyOn(BackupTar, "materializeBackupTar").mockImplementation((...args) => {
        const cause =
          scenario === "persist"
            ? new ServerSecretStore.SecretStorePersistError({
                resource: "fixture",
                cause: new Error("fixture"),
              })
            : Object.assign(new Error("fixture sink failure"), { code: scenario });
        if (scenario === "persist" || scenario === "ENOSPC" || scenario === "EIO")
          return Promise.reject(new BackupTar.BackupTarError({ reason: "tar", cause }));
        return materialize(...args);
      });
      const prove = BackupDatabase.prepareAndProveBackupDatabase;
      using _dbCut = vi
        .spyOn(BackupDatabase, "prepareAndProveBackupDatabase")
        .mockImplementation((...args) =>
          prove(...args).pipe(
            Effect.tap(() =>
              scenario === "database cut"
                ? Effect.fail(new BackupDatabase.BackupDatabaseError({ reason: "migration" }))
                : Effect.void,
            ),
          ),
        );
      let stoppedChecks = 0;
      const result = yield* prepareSealedRestore({
        ...archive,
        baseDir,
        replace: true,
        newIdentity: false,
        assertStopped: () =>
          Effect.suspend(() => {
            stoppedChecks++;
            return scenario === "pre-intent" && stoppedChecks === 2
              ? Effect.fail(new EnvironmentBackup.EnvironmentBackupError({ reason: "live" }))
              : Effect.void;
          }),
      }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer), Effect.result);
      expect(stoppedChecks).toBe(2);
      expect(qualified).toEqual(
        scenario === "pre-intent"
          ? [physicalAncestor]
          : [physicalAncestor, path.join(physicalAncestor, "fresh", "target")],
      );
      if (scenario === "prepared") {
        assert(result._tag === "Success");
        expect(result.success.journal).toMatchObject({ originalLayout: "empty", replace: false });
        expect(yield* fs.readFileString(path.join(result.success.stage, "userdata/secrets"))).toBe(
          SECRET_STORE_FENCE,
        );
        expect(yield* backup.recover({ baseDir })).toEqual({ status: "aborted" });
      } else {
        assert(result._tag === "Failure");
        expect(result.failure).toMatchObject({
          reason:
            scenario === "pre-intent"
              ? "live"
              : scenario === "database cut"
                ? "migration"
                : "target",
        });
        if (scenario === "pre-intent") expect(yield* fs.exists(baseDir)).toBe(false);
      }
      for (const name of [
        ".backup-restore",
        RESTORE_JOURNAL_FILENAME,
        RESTORE_JOURNAL_NEXT_FILENAME,
        "secrets",
        "statev2.sqlite",
      ])
        expect(yield* fs.exists(path.join(stateDir, name))).toBe(false);
    }),
  );

  it.effect.each(["none", "next", "prepare", "commit", "malformed", "changed layout"] as const)(
    "cold recovery handles %s without modifying live data",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* acquireIsolatedHomeFixture("t3-restore-recovery-", {
          createStateDir: true,
        });
        const backup = yield* fixtureBackupService(fixture);
        const { baseDir, stateDir } = fixture;
        const journal = {
          version: 1,
          phase: "prepare",
          operationId: "01234567-89ab-4cde-8123-456789abcdef",
          keyId: "01234567-89ab-4cde-8123-456789abcdef",
          originalLayout: "v2",
          replace: true,
          newIdentity: true,
        } satisfies EnvironmentRestoreJournalV1;
        const operation = path.join(baseDir, restoreOperationDirectory(journal.operationId));
        const rollback = path.join(baseDir, restoreRollbackDirectory(journal.operationId));
        const current = path.join(stateDir, RESTORE_JOURNAL_FILENAME);
        const next = path.join(stateDir, RESTORE_JOURNAL_NEXT_FILENAME);
        const live = path.join(stateDir, "settings.json");
        if (scenario === "none") {
          expect(yield* backup.recover({ baseDir })).toEqual({ status: "none" });
          return;
        }
        yield* Effect.sync(() =>
          acquireLayoutLock(stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          }).release(),
        );
        yield* fs.writeFileString(live, "fixture live data");
        if (scenario !== "next" && scenario !== "changed layout")
          yield* seedSealedStore(fixture).pipe(Effect.scoped);
        yield* fs.writeFileString(next, "incomplete", { mode: 0o600 });
        if (scenario !== "next") {
          yield* fs.makeDirectory(path.join(operation, "stage"), { recursive: true, mode: 0o700 });
          yield* fs.writeFileString(path.join(operation, "capture.enc"), "fixture");
          yield* fs.makeDirectory(rollback, { mode: 0o700 });
          const bytes =
            scenario === "malformed"
              ? Buffer.from("invalid")
              : encodeEnvironmentRestoreJournal(
                  scenario === "commit"
                    ? {
                        ...journal,
                        phase: "commit",
                        environmentId: fixtureIdentity,
                        preparedDb: { device: "0", inode: "0", size: "0" },
                        moves: [],
                      }
                    : journal,
                );
          yield* fs.writeFile(current, bytes, { mode: 0o600 });
        }
        const result = yield* backup.recover({ baseDir }).pipe(Effect.result);
        if (scenario === "commit" || scenario === "malformed" || scenario === "changed layout") {
          assert(result._tag === "Failure");
          expect(result.failure).toMatchObject({ reason: "restore_conflict" });
          if (scenario === "commit") expect(result.failure.message).toContain("--new-identity");
          expect(yield* fs.exists(path.join(operation, "capture.enc"))).toBe(true);
          expect(yield* fs.exists(rollback)).toBe(true);
          expect(yield* fs.exists(current)).toBe(true);
          expect(yield* fs.exists(next)).toBe(true);
        } else {
          expect(result).toMatchObject({ _tag: "Success", success: { status: "aborted" } });
          for (const target of [operation, rollback, current, next])
            expect(yield* fs.exists(target)).toBe(false);
        }
        expect(yield* fs.readFileString(live)).toBe("fixture live data");
      }),
  );

  it.effect("prepares and aborts a backup with non-ASCII subdirectories and --new-identity", () =>
    Effect.gen(function* () {
      const { prepareSealedRestore } = yield* Effect.promise(
        () => import("./backupRestoreEngine.ts"),
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { fixture: source, backup, archive } = yield* setupArchiveHome();
      const nonAscii = path.join(source.stateDir, "attachments", "caf\u00e9");
      yield* fs.makeDirectory(nonAscii, { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(path.join(nonAscii, "photo.txt"), "coffee", { mode: 0o600 });
      yield* backup.create({ ...archive, includeAttachments: true });

      const target = yield* acquireIsolatedHomeFixture("t3-restore-nonascii-", {
        createStateDir: true,
      });
      const targetBackup = yield* fixtureBackupService(target);
      const { stage, preparedDb, environmentId } = yield* prepareSealedRestore({
        ...archive,
        baseDir: target.baseDir,
        replace: false,
        newIdentity: true,
      }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer));
      expect(environmentId).not.toBe(fixtureIdentity);
      expect(
        yield* fs.readFileString(path.join(stage, "userdata/attachments/caf\u00e9/photo.txt")),
      ).toBe("coffee");
      const stagedDb = path.join(stage, BACKUP_DATABASE);
      const dbStat = yield* Effect.promise(() => NodeFSP.stat(stagedDb, { bigint: true }));
      yield* BackupDatabase.verifyInstalledBackupDatabase(stagedDb, preparedDb, String(dbStat.dev));

      expect(yield* targetBackup.recover({ baseDir: target.baseDir })).toEqual({
        status: "aborted",
      });
      expect(yield* fs.exists(path.join(target.stateDir, ".backup-restore"))).toBe(false);
      expect(yield* fs.exists(path.join(target.stateDir, RESTORE_JOURNAL_FILENAME))).toBe(false);
    }),
  );

  it.effect(
    "preserves unsupported_filesystem instead of masking recovery as restore_conflict",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* acquireIsolatedHomeFixture("t3-restore-recovery-fs-", {
          createStateDir: true,
        });
        const backup = yield* fixtureBackupService(fixture);
        const { baseDir, stateDir } = fixture;
        const operationId = "01234567-89ab-4cde-8123-456789abcdef";
        const journal = {
          version: 1,
          phase: "prepare",
          operationId,
          keyId: operationId,
          originalLayout: "v2",
          replace: true,
          newIdentity: false,
        } satisfies EnvironmentRestoreJournalV1;
        yield* Effect.sync(() =>
          acquireLayoutLock(stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          }).release(),
        );
        yield* seedSealedStore(fixture).pipe(Effect.scoped);
        const current = path.join(stateDir, RESTORE_JOURNAL_FILENAME);
        const operation = path.join(baseDir, restoreOperationDirectory(operationId));
        yield* fs.makeDirectory(path.join(operation, "stage"), { recursive: true, mode: 0o700 });
        yield* fs.writeFile(current, encodeEnvironmentRestoreJournal(journal), { mode: 0o600 });

        using _unsupported = vi
          .spyOn(RestoreStorage, "qualifyConversionVolume")
          .mockImplementation(() => {
            throw new SecretStoreDiskError({ reason: "unsupported_filesystem" });
          });
        const result = yield* backup.recover({ baseDir }).pipe(Effect.result);
        assert(result._tag === "Failure");
        expect(result.failure).toMatchObject({ reason: "unsupported_filesystem" });
        expect(yield* fs.exists(current)).toBe(true);
        expect(yield* fs.exists(operation)).toBe(true);
      }),
  );

  it.effect.each(["replace-false", "replace-true", "legacy", "symlink"] as const)(
    "prepareSealedRestore handles %s target layouts",
    (scenario) =>
      Effect.gen(function* () {
        const { prepareSealedRestore, restoreSealedHome } = yield* Effect.promise(
          () => import("./backupRestoreEngine.ts"),
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { backup, archive } = yield* setupArchiveHome();
        yield* backup.create(archive);

        const target = yield* acquireIsolatedHomeFixture(`t3-restore-edge-${scenario}-`, {
          createStateDir: true,
        });
        let baseDir = target.baseDir;
        let replace = true;
        if (scenario === "replace-false" || scenario === "replace-true") {
          yield* seedSealedStore(target).pipe(Effect.scoped);
          replace = scenario === "replace-true";
        } else if (scenario === "legacy") {
          yield* fs.makeDirectory(path.join(target.stateDir, "secrets"), { mode: 0o700 });
          yield* fs.writeFile(path.join(target.stateDir, "secrets", "fixture.bin"), secretBytes, {
            mode: 0o600,
          });
        } else {
          baseDir = path.join(target.fixtureRoot, "symlink-home");
          yield* fs.symlink(target.baseDir, baseDir);
        }

        const result = yield* prepareSealedRestore({
          ...archive,
          baseDir,
          replace,
          newIdentity: false,
        }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer), Effect.result);
        if (scenario === "replace-true") {
          assert(result._tag === "Success");
          expect(result.success.journal).toMatchObject({ originalLayout: "v2", replace: true });
          expect(yield* fs.exists(path.join(result.success.stage, "userdata/secrets"))).toBe(false);
          const targetBackup = yield* fixtureBackupService(target);
          expect(yield* targetBackup.recover({ baseDir })).toEqual({ status: "aborted" });
        } else {
          assert(result._tag === "Failure");
          const expected =
            scenario === "replace-false"
              ? "occupied"
              : scenario === "legacy"
                ? "legacy_target"
                : "target";
          expect(result.failure).toMatchObject({ reason: expected });
          const refusal = yield* restoreSealedHome({
            ...archive,
            baseDir,
            replace,
            newIdentity: false,
          }).pipe(Effect.provide(ProcessRunner.layer), Effect.flip);
          expect(refusal).toMatchObject({ reason: expected });
        }
      }),
  );

  it.effect("scrubs clone credentials in a sealed store and authenticates survivors", () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-backup-stage-", {
        createStateDir: true,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(fixture.stateDir, "secrets-v2"), { mode: 0o700 });
      seedLayoutKey(fixture.baseDir);
      using home = openSecretStoreHome(fixture.baseDir, fixture.stateDir);
      using directory = home.state.directory("secrets-v2")!;
      using observed = observeLocalKey(home);
      const key = observed.key!;
      const secrets = yield* ServerSecretStore.makeForSealedStagingDirectory({ directory, key });
      const cleared = [
        "cloud-linked-user-id",
        "server-signing-key",
        "dpop-proof-fixture",
        "peer-link-fixture",
      ];
      for (const name of cleared) yield* secrets.create(name, secretBytes);
      yield* secrets.create("provider-fixture", secretBytes);
      expect(
        ServerSecretStore.isSecretAlreadyExistsError(
          yield* Effect.flip(secrets.create("provider-fixture", new Uint8Array([0]))),
        ),
      ).toBe(true);
      const original = yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
      yield* EnvironmentBackup.newIdentity(fixture.baseDir, secrets);
      expect(yield* secrets.has("cloud-link-ed25519-key-pair")).toBe(true);
      const current = yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
      expect(current).not.toEqual(original);
      for (const name of cleared) expect(yield* secrets.has(name)).toBe(false);
      expect(yield* secrets.get("provider-fixture")).toEqual(Option.some(Buffer.from(secretBytes)));
      const names = directory.names();
      expect(names.toSorted()).toEqual(["cloud-link-ed25519-key-pair.bin", "provider-fixture.bin"]);
      for (const basename of names) {
        using file = directory.file(basename, directory.statAt(basename)!);
        yield* Effect.promise(() => authenticateRecord(key, basename, file.source()));
      }
      expect(yield* fs.exists(path.join(fixture.stateDir, "secrets"))).toBe(false);
    }),
  );

  it.effect("proves a prepared WAL primary against the current home device", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* setup();
      const proof = yield* BackupDatabase.prepareAndProveBackupDatabase(dbPath, false);
      const current = yield* Effect.promise(() => NodeFSP.stat(dbPath, { bigint: true }));
      const verify = (
        expected: BackupDatabase.PreparedDatabaseProof = proof,
        device = String(current.dev),
      ) => BackupDatabase.verifyInstalledBackupDatabase(dbPath, expected, device);
      yield* verify({ ...proof, device: String(current.dev + 1n) });
      yield* verify({ device: proof.device, inode: proof.inode, size: proof.size });
      for (const field of ["inode", "size", "mtimeNs"] as const) {
        const error = yield* Effect.flip(verify({ ...proof, [field]: "0" }));
        expect(error.reason).toBe("database");
      }
      expect((yield* Effect.flip(verify(proof, String(current.dev + 1n)))).reason).toBe("database");
      const fs = yield* FileSystem.FileSystem;
      for (const suffix of [
        "v2.sqlite-wal",
        "v2.sqlite-shm",
        "v2.sqlite-journal",
        ".sqlite",
        ".sqlite-wal",
        ".sqlite-shm",
        ".sqlite-journal",
      ]) {
        const slot = dbPath.replace(/v2\.sqlite$/, suffix);
        yield* fs.writeFileString(slot, "");
        expect((yield* Effect.flip(verify())).reason).toBe("database");
        yield* fs.remove(slot);
      }
      yield* fs.link(dbPath, dbPath + ".alias");
      expect((yield* Effect.flip(verify())).reason).toBe("database");
      yield* fs.remove(dbPath + ".alias");
      yield* fs.chmod(dbPath, 0o640);
      expect((yield* Effect.flip(verify())).reason).toBe("database");
    }),
  );

  it.effect.each([1, 2] as const)(
    "the nightly CLI reports archive V%s for create and verify",
    (version) =>
      Effect.gen(function* () {
        const { fixture, archive } = yield* setupArchiveHome();
        const config = yield* makeIsolatedServerConfig(fixture);
        yield* ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath);
        if (version === 2) yield* seedSealedStore(fixture);
        const { messages } = yield* nightlyBackup(fixture, archive);
        expect(messages).toEqual([
          `Created V${version} backup at ${archive.archivePath}.`,
          `Verified V${version} backup at ${archive.archivePath}.`,
        ]);
      }),
  );

  it.effect("pins one V2 inventory while committed records are replaced, deleted, and added", () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-backup-pin-", { createStateDir: true });
      const store = yield* seedSealedStore(fixture);
      yield* store.set("replace", Buffer.from([1, 2]));
      yield* store.set("remove", Buffer.from([3]));
      const releasedRecord = yield* Effect.scoped(
        Effect.gen(function* () {
          const source = yield* ServerSecretStore.acquireBackupSecretStore(fixture);
          if (source.version !== 2) throw new Error("Expected sealed backup admission.");
          const captured = yield* source.capture(16 * 1024 ** 2);
          yield* store.set("replace", Buffer.from([4]));
          yield* store.remove("remove");
          yield* store.set("added", Buffer.alloc(0));
          assert.deepEqual(captured.records.map(({ basename }) => basename).toSorted(), [
            "remove.bin",
            "replace.bin",
          ]);
          for (const record of captured.records) {
            const clear = yield* Effect.promise(async () => {
              const chunks: Buffer[] = [];
              await record.authenticate(async (chunk) => {
                chunks.push(Buffer.from(chunk));
              });
              return Buffer.concat(chunks);
            });
            assert.isTrue(
              clear.equals(Buffer.from(record.basename === "replace.bin" ? [1, 2] : [3])),
            );
          }
          yield* Effect.sync(captured.assertUnchanged);
          return captured.records[0]!;
        }),
      );
      const refused = yield* Effect.tryPromise({
        try: () => releasedRecord.authenticate(async () => {}),
        catch: () => "closed" as const,
      }).pipe(Effect.result);
      assert.equal(refused._tag, "Failure");
      assert.isTrue(Option.isNone(yield* store.get("remove")));
    }),
  );

  it.effect("backs up an owned V2 home while SQLite and sealed record writes continue", () =>
    Effect.gen(function* () {
      const { fixture, backup, archive, db } = yield* setupArchiveHome();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const saved = yield* Deferred.make<void>();
      const finishSnapshot = yield* Deferred.make<void>();
      const firstRead = Promise.withResolvers<void>();
      const finishRead = Promise.withResolvers<void>();
      const snapshot = BackupDatabase.snapshotBackupDatabase;
      const source = StoreFile.prototype.source;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const config = yield* makeIsolatedServerConfig(fixture);
          yield* ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath);
          const store = yield* seedSealedStore(fixture);
          yield* store.set("sample", Buffer.alloc(1024 ** 2 + 11, 41));
          using _snapshot = vi
            .spyOn(BackupDatabase, "snapshotBackupDatabase")
            .mockImplementationOnce((...args) =>
              snapshot(...args).pipe(
                Effect.tap(() => Deferred.succeed(saved, undefined)),
                Effect.tap(() => Deferred.await(finishSnapshot)),
              ),
            );
          using _stream = vi.spyOn(StoreFile.prototype, "source").mockImplementation(function (
            this: StoreFile,
          ) {
            const opened = source.call(this);
            if (this.name !== "sample.bin") return opened;
            return {
              ...opened,
              read: async (bytes, position) => {
                firstRead.resolve();
                await finishRead.promise;
                return opened.read(bytes, position);
              },
            };
          });
          const creating = yield* backup.create(archive).pipe(Effect.forkScoped);
          const endedEarly = Fiber.join(creating).pipe(
            Effect.andThen(Effect.die("Backup ended before the fixture reached its barrier.")),
          );
          yield* Effect.raceFirst(Deferred.await(saved), endedEarly);
          db.exec("INSERT INTO fixture VALUES (2)");
          yield* store.set("during-snapshot", Buffer.alloc(0));
          assert.throws(
            () =>
              acquireLayoutLock(fixture.stateDir, {
                mode: "exclusive",
                busyTimeoutMs: 0,
              }).release(),
            SecretStoreLockError,
          );
          yield* Deferred.succeed(finishSnapshot, undefined);
          yield* Effect.raceFirst(
            Effect.promise(() => firstRead.promise),
            endedEarly,
          );
          yield* Effect.gen(function* () {
            yield* store.set("after-capture", secretBytes);
            const scratch = yield* fs.readDirectory(fixture.tmpDir, { recursive: true });
            assert.deepEqual(
              scratch.filter((name) => name.includes(path.sep)).toSorted(),
              scratch
                .filter(
                  (name) => name.endsWith("/environment-id") || name.endsWith("/snapshot.sqlite"),
                )
                .toSorted(),
            );
            assert.equal(scratch.length, 3);
            assert.isFalse(yield* fs.exists(archive.archivePath));
            assert.throws(
              () =>
                acquireLayoutLock(fixture.stateDir, {
                  mode: "exclusive",
                  busyTimeoutMs: 0,
                }).release(),
              SecretStoreLockError,
            );
          }).pipe(Effect.ensuring(Effect.sync(() => finishRead.resolve())));
          assert.equal(yield* Fiber.join(creating), 2);
        }).pipe(Effect.ensuring(Effect.sync(() => finishRead.resolve()))),
      );
      yield* fs.rename(
        path.join(fixture.baseDir, "private-keys"),
        path.join(fixture.fixtureRoot, "offline-key"),
      );
      const readerFixture = yield* acquireIsolatedHomeFixture("t3-backup-reader-");
      const reader = yield* fixtureBackupService(readerFixture);
      const inspect = BackupDatabase.inspectBackupDatabase;
      using _verifySnapshot = vi
        .spyOn(BackupDatabase, "inspectBackupDatabase")
        .mockImplementationOnce((dbPath) =>
          inspect(dbPath).pipe(
            Effect.tap(() =>
              Effect.scoped(
                Effect.gen(function* () {
                  const verified = yield* openDb(dbPath, true);
                  assert.equal(
                    verified.prepare("SELECT count(*) AS count FROM fixture").get()?.count,
                    1,
                  );
                }),
              ),
            ),
          ),
        );
      const manifest = yield* reader.verify(archive);
      assert.equal(manifest.formatVersion, 2);
      assert.deepEqual(
        manifest.sha256.map(({ name }) => name),
        [
          BACKUP_DATABASE,
          BACKUP_IDENTITY,
          "userdata/settings.json",
          "userdata/secrets-v2/during-snapshot.bin",
          "userdata/secrets-v2/sample.bin",
        ],
      );
      assert.isFalse(yield* fs.exists(readerFixture.baseDir));
      assert.deepEqual(yield* fs.readDirectory(readerFixture.tmpDir), []);
      assert.deepEqual(yield* fs.readDirectory(fixture.tmpDir), []);
      const restored = yield* reader
        .restore({
          ...archive,
          baseDir: readerFixture.baseDir,
          replace: false,
          newIdentity: false,
        })
        .pipe(Effect.provide(readerFixture.hostLayer));
      assert.isUndefined(restored.rollbackPath);
      assert.equal(
        classifySecretStoreLayout(readerFixture.stateDir, readerFixture.baseDir).status,
        "v2",
      );
      const refused = yield* reader
        .restore({
          ...archive,
          baseDir: path.join(readerFixture.fixtureRoot, "legacy-target"),
          replace: true,
          newIdentity: false,
        })
        .pipe(
          Effect.provide(readerFixture.hostLayer),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.flip,
        );
      assert.propertyVal(refused, "reason", "restore_version");
      assert.isFalse(yield* fs.exists(path.join(readerFixture.fixtureRoot, "legacy-target")));
      const unsupported = yield* reader
        .verify(archive)
        .pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.flip);
      assert.propertyVal(unsupported, "reason", "version");
    }),
  );

  it.effect.each(["upgrade", "downgrade"] as const)(
    "refuses %s cleanup before snapshot while verify remains archive-only",
    (command) =>
      Effect.gen(function* () {
        const { fixture, backup, archive } = yield* setupArchiveHome();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const legacy = path.join(fixture.stateDir, "secrets");
        yield* fs.makeDirectory(legacy, { mode: 0o700 });
        yield* fs.writeFile(path.join(legacy, "fixture.bin"), secretBytes, { mode: 0o600 });
        yield* backup.create(archive);
        yield* Effect.promise(async () => {
          const lease = acquireLayoutLock(fixture.stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
          });
          const interrupted = new Error("Fixture stopped at the cleanup marker.");
          try {
            if (command === "downgrade") {
              await runSecretStoreTransition({ ...fixture, command: "upgrade", lease });
            }
            await runSecretStoreTransition({
              ...fixture,
              command,
              lease,
              fault: (phase) => {
                if (
                  phase ===
                  (command === "upgrade"
                    ? "v2_cleanup:after-rename"
                    : "legacy_cleanup:after-rename")
                ) {
                  throw interrupted;
                }
              },
            });
            throw new Error("The cleanup marker boundary was not reached.");
          } catch (cause) {
            if (cause !== interrupted) throw cause;
          } finally {
            lease.release();
          }
        });
        assert.equal(
          classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status,
          command === "upgrade" ? "v2_cleanup" : "legacy_cleanup",
        );
        using snapshot = vi.spyOn(BackupDatabase, "snapshotBackupDatabase");
        const nextArchive = path.join(fixture.fixtureRoot, "blocked.t3backup");
        const error = yield* backup
          .create({ ...archive, archivePath: nextArchive })
          .pipe(Effect.flip);
        assert.propertyVal(error, "reason", "cleanup_pending");
        assert.include(error.message, "t3 secrets-store recover");
        const logical = yield* acquireIsolatedHomeFixture("t3-backup-cleanup-alias-", {
          createStateDir: true,
        });
        yield* fs.symlink(
          path.join(fixture.baseDir, BACKUP_DATABASE),
          path.join(logical.baseDir, BACKUP_DATABASE),
        );
        const aliasError = yield* backup
          .create({ ...archive, baseDir: logical.baseDir, archivePath: nextArchive })
          .pipe(Effect.flip);
        assert.propertyVal(aliasError, "reason", "cleanup_pending");
        assert.include(
          aliasError.message,
          `t3 secrets-store recover --base-dir ${hostShellWord(yield* HostProcess.Platform, fixture.baseDir)}`,
        );
        expect(snapshot).not.toHaveBeenCalled();
        assert.isFalse(yield* fs.exists(nextArchive));
        assert.equal((yield* backup.verify(archive)).formatVersion, 1);
      }),
  );

  it.effect.each(["snapshot", "sealed record stream", "encrypted output"] as const)(
    "stops create at the %s boundary and removes all unpublished state",
    (cut) =>
      Effect.gen(function* () {
        const { fixture, backup, archive } = yield* setupArchiveHome();
        const fs = yield* FileSystem.FileSystem;
        if (cut !== "snapshot") {
          yield* Effect.scoped(
            seedSealedStore(fixture).pipe(
              Effect.flatMap((store) => store.set("sample", secretBytes)),
            ),
          );
        }
        const namesBefore = yield* fs.readDirectory(fixture.fixtureRoot);
        const reached = Promise.withResolvers<void>();
        const snapshot = BackupDatabase.snapshotBackupDatabase;
        const write = BackupCrypto.writeBackupArchive;
        const source = StoreFile.prototype.source;
        let archiveSignal: AbortSignal | undefined;
        using _read = vi.spyOn(StoreFile.prototype, "source").mockImplementation(function (
          this: StoreFile,
        ) {
          const record = source.call(this);
          if (cut !== "sealed record stream") return record;
          return {
            ...record,
            read: () => {
              const signal = archiveSignal;
              if (signal === undefined) throw new Error("Missing archive interruption signal.");
              return new Promise<number>((_resolve, reject) => {
                const abort = () => reject(new Error("Fixture record read interrupted."));
                if (signal.aborted) abort();
                else signal.addEventListener("abort", abort, { once: true });
                reached.resolve();
              });
            },
          };
        });
        using _snapshot = vi
          .spyOn(BackupDatabase, "snapshotBackupDatabase")
          .mockImplementationOnce((...args) =>
            cut === "snapshot"
              ? snapshot(...args).pipe(
                  Effect.andThen(Effect.sync(() => reached.resolve())),
                  Effect.andThen(Effect.never),
                )
              : snapshot(...args),
          );
        using _write = vi
          .spyOn(BackupCrypto, "writeBackupArchive")
          .mockImplementationOnce(async (target, passphrase, tar, signal) => {
            archiveSignal = signal;
            await write(target, passphrase, tar, signal);
            if (cut === "encrypted output") {
              await new Promise<void>((resolve) => {
                if (signal?.aborted) resolve();
                else signal?.addEventListener("abort", () => resolve(), { once: true });
                reached.resolve();
              });
            }
          });
        const creating = yield* backup.create(archive).pipe(Effect.forkScoped);
        yield* Effect.raceFirst(
          Effect.promise(() => reached.promise),
          Fiber.join(creating).pipe(
            Effect.andThen(Effect.die("Backup published before the stop barrier.")),
          ),
        );
        assert.isFalse(yield* fs.exists(archive.archivePath));
        assert.isNotEmpty(yield* fs.readDirectory(fixture.tmpDir));
        if (cut !== "snapshot") {
          assert.isTrue(
            (yield* fs.readDirectory(fixture.fixtureRoot)).some((name) =>
              name.startsWith(".t3-backup-"),
            ),
          );
        }
        yield* Fiber.interrupt(creating);
        assert.deepEqual(
          (yield* fs.readDirectory(fixture.fixtureRoot)).toSorted(),
          namesBefore.toSorted(),
        );
        assert.deepEqual(yield* fs.readDirectory(fixture.tmpDir), []);
        acquireLayoutLock(fixture.stateDir, { mode: "exclusive", busyTimeoutMs: 0 }).release();
      }),
  );

  it.effect(
    "verifies V1 without decrypted gzip or secret scratch and clears SQLite scratch on Stop",
    () =>
      Effect.gen(function* () {
        const { fixture, backup, archive } = yield* setupArchiveHome();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const legacy = path.join(fixture.stateDir, "secrets");
        yield* fs.makeDirectory(legacy, { mode: 0o700 });
        yield* fs.writeFile(path.join(legacy, "fixture.bin"), secretBytes, { mode: 0o600 });
        yield* backup.create(archive);
        const reached = yield* Deferred.make<string>();
        using _inspect = vi
          .spyOn(BackupDatabase, "inspectBackupDatabase")
          .mockImplementationOnce((dbPath) =>
            Deferred.succeed(reached, dbPath).pipe(Effect.andThen(Effect.never)),
          );
        const verifying = yield* backup.verify(archive).pipe(Effect.forkScoped);
        const database = yield* Effect.raceFirst(
          Deferred.await(reached),
          Fiber.join(verifying).pipe(
            Effect.andThen(Effect.die("Verify ended before inspecting SQLite.")),
          ),
        );
        assert.isTrue(yield* fs.exists(database));
        const scratch = yield* fs.readDirectory(fixture.tmpDir, { recursive: true });
        assert.isFalse(scratch.some((name) => /secrets|\.gz$/.test(name)));
        yield* Fiber.interrupt(verifying);
        assert.deepEqual(yield* fs.readDirectory(fixture.tmpDir), []);
        assert.isTrue(yield* fs.exists(archive.archivePath));
      }),
  );

  it.effect("redacts a V1 record name from inventory errors and traces", () =>
    Effect.gen(function* () {
      const { fixture, archive } = yield* setupArchiveHome();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const basename = "synthetic-record.bin";
      const directory = path.join(fixture.stateDir, "secrets");
      const record = path.join(directory, basename);
      yield* fs.makeDirectory(directory, { mode: 0o700 });
      yield* fs.writeFile(record, Buffer.alloc(1), { mode: 0o600 });
      const backup = yield* EnvironmentBackup.EnvironmentBackup.pipe(
        Effect.provide(Layer.fresh(EnvironmentBackup.layer)),
        Effect.provideService(FileSystem.FileSystem, {
          ...useFixtureScratch(fs, fixture.tmpDir),
          lstat: (target) =>
            target === record
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "lstat",
                    pathOrDescriptor: target,
                  }),
                )
              : fs.lstat(target),
        }),
        Effect.provide(fixture.hostLayer),
      );
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const error = yield* backup.create(archive).pipe(Effect.withTracer(tracer), Effect.flip);
      assert.propertyVal(error, "reason", "source");
      const span = spans.find(({ name }) => name === "EnvironmentBackup.collectEntries");
      if (span?.status._tag !== "Ended" || span.status.exit._tag !== "Failure") {
        return assert.fail("Expected the inventory span to record the failure.");
      }
      assert.deepEqual(
        {
          errorContainsBasename: NodeUtil.inspect(error, { depth: 12 }).includes(basename),
          traceContainsBasename: Cause.pretty(span.status.exit.cause).includes(basename),
        },
        { errorContainsBasename: false, traceContainsBasename: false },
      );
    }),
  );

  it.effect("a corrupt host record leaves no published archive or record scratch", () =>
    Effect.gen(function* () {
      const { fixture, backup, archive } = yield* setupArchiveHome();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* seedSealedStore(fixture);
      yield* store.set("fixture", secretBytes);
      const file = path.join(fixture.stateDir, "secrets-v2", "fixture.bin");
      const sealed = yield* fs.readFile(file);
      sealed[sealed.length - 1]! ^= 1;
      yield* fs.writeFile(file, sealed);
      const error = yield* backup.create(archive).pipe(Effect.flip);
      assert.propertyVal(error, "reason", "record_unreadable");
      assert.notInclude(error.message, "fixture.bin");
      assert.deepEqual(yield* fs.readDirectory(fixture.tmpDir), []);
      assert.deepEqual(yield* fs.readFile(file), sealed);
      assert.isFalse(yield* fs.exists(archive.archivePath));
      assert.isFalse(
        (yield* fs.readDirectory(fixture.fixtureRoot)).some((name) =>
          name.startsWith(".t3-backup-"),
        ),
      );
    }),
  );

  it.effect("refuses publication when the source key inode changes during rewrapping", () =>
    Effect.gen(function* () {
      const { fixture, backup, archive } = yield* setupArchiveHome();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* seedSealedStore(fixture);
      yield* store.set("sample", secretBytes);
      const keyPath = path.join(fixture.baseDir, "private-keys", "server-secret-store-key.v1");
      const parkedKey = path.join(fixture.fixtureRoot, "parked-key");
      const source = StoreFile.prototype.source;
      using _replace = vi.spyOn(StoreFile.prototype, "source").mockImplementationOnce(function (
        this: StoreFile,
      ) {
        const record = source.call(this);
        return {
          ...record,
          read: async (bytes, position) => {
            if (position === 0) {
              await NodeFSP.rename(keyPath, parkedKey);
              await NodeFSP.copyFile(parkedKey, keyPath);
            }
            return record.read(bytes, position);
          },
        };
      });
      const error = yield* backup.create(archive).pipe(Effect.flip);
      assert.propertyVal(error, "reason", "layout_changed");
      assert.isFalse(yield* fs.exists(archive.archivePath));
      assert.deepEqual(yield* fs.readDirectory(fixture.tmpDir), []);
    }),
  );

  it.effect("a competing archive name wins without keeping partial output", () =>
    Effect.gen(function* () {
      const { fixture, backup, archive } = yield* setupArchiveHome();
      const fs = yield* FileSystem.FileSystem;
      const write = BackupCrypto.writeBackupArchive;
      using _publishFirst = vi
        .spyOn(BackupCrypto, "writeBackupArchive")
        .mockImplementationOnce(async (...args) => {
          await write(...args);
          await NodeFSP.writeFile(archive.archivePath, "competing fixture", {
            flag: "wx",
            mode: 0o600,
          });
        });
      const error = yield* backup.create(archive).pipe(Effect.flip);
      assert.propertyVal(error, "reason", "exists");
      assert.equal(yield* fs.readFileString(archive.archivePath), "competing fixture");
      assert.isFalse(
        (yield* fs.readDirectory(fixture.fixtureRoot)).some((name) =>
          name.startsWith(".t3-backup-"),
        ),
      );
      assert.deepEqual(yield* fs.readDirectory(fixture.tmpDir), []);
    }),
  );

  it.effect(
    "refuses an oversize or unprovable V2 capture and closes all previously pinned descriptors",
    () =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-backup-pin-refuse-", {
          createStateDir: true,
        });
        const store = yield* seedSealedStore(fixture);
        yield* store.set("first", Buffer.from([1]));
        yield* store.set("second", Buffer.from([2, 3]));
        const source = yield* ServerSecretStore.acquireBackupSecretStore(fixture);
        if (source.version !== 2) throw new Error("Expected sealed backup admission.");
        const maxClearBytes = 16 * 1024 ** 2;
        const oversized = yield* Effect.scoped(source.capture(1)).pipe(Effect.flip);
        assert.propertyVal(oversized, "reason", "record_size");

        const pinned: StoreFile[] = [];
        const closed = new Set<number>();
        const file = StoreDirectory.prototype.file;
        const dispose = StoreFile.prototype[Symbol.dispose];
        {
          using _exhaust = vi.spyOn(StoreDirectory.prototype, "file").mockImplementation(function (
            this: StoreDirectory,
            name,
            ...args
          ) {
            if ("name" in this.location && this.location.name === "secrets-v2") {
              if (pinned.length > 0)
                throw Object.assign(new Error("Fixture exhausted its FDs."), { code: "EMFILE" });
              const descriptor = file.call(this, name, ...args);
              pinned.push(descriptor);
              return descriptor;
            }
            return file.call(this, name, ...args);
          });
          using _dispose = vi
            .spyOn(StoreFile.prototype, Symbol.dispose)
            .mockImplementation(function (this: StoreFile) {
              if (pinned.includes(this)) closed.add(this.fd);
              dispose.call(this);
            });
          const exhausted = yield* Effect.scoped(source.capture(maxClearBytes)).pipe(Effect.flip);
          assert.propertyVal(exhausted, "reason", "descriptor_budget");
          assert.deepEqual(
            [...closed],
            pinned.map(({ fd }) => fd),
          );
        }

        yield* Effect.scoped(source.capture(maxClearBytes));
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sealed = path.join(fixture.stateDir, "secrets-v2");
        const recordLimit = 4096;
        yield* Effect.forEach(
          Array.from({ length: recordLimit - 2 }, (_, index) => index),
          (index) =>
            fs.writeFile(path.join(sealed, `budget-${index}.bin`), Buffer.alloc(57), {
              mode: 0o600,
            }),
          { discard: true },
        );
        const otherFixture = yield* acquireIsolatedHomeFixture("t3-backup-pin-compete-", {
          createStateDir: true,
        });
        const otherStore = yield* seedSealedStore(otherFixture);
        yield* otherStore.set("one", Buffer.alloc(1));
        const otherSource = yield* ServerSecretStore.acquireBackupSecretStore(otherFixture);
        if (otherSource.version !== 2) throw new Error("Expected sealed backup admission.");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const full = yield* source.capture(maxClearBytes);
            assert.lengthOf(full.records, recordLimit);
            const contended = yield* otherSource.capture(maxClearBytes).pipe(Effect.flip);
            assert.propertyVal(contended, "reason", "descriptor_budget");
          }),
        );
        yield* Effect.scoped(otherSource.capture(maxClearBytes));
        yield* store.set("one-over", Buffer.alloc(1));
        const capped = yield* Effect.scoped(source.capture(maxClearBytes)).pipe(Effect.flip);
        assert.propertyVal(capped, "reason", "record_count");
        assert.include(capped.message, String(recordLimit));
        assert.notInclude(capped.message, "retry");
        yield* store.set("first", Buffer.from([4]));
      }),
  );

  it.effect(
    "restores committed WAL data, secrets, a Library revision, attachments, and search",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const fixture = yield* setup(111);
        const keyPair = yield* Effect.gen(function* () {
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          yield* secrets.set("fixture", secretBytes);
          return yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
        }).pipe(
          Effect.provide(
            ServerSecretStore.layer.pipe(
              Layer.provide(ServerConfig.layerTest(fixture.root, fixture.baseDir)),
            ),
          ),
        );

        const packageRoot = path.join(fixture.root, "library-source");
        yield* writeFixture(
          packageRoot,
          "t3-package.json",
          JSON.stringify({
            schemaVersion: 1,
            packageId,
            version: "1.0.0",
            components: [{ id: "docs", kind: "support", path: "docs" }],
          }),
        );
        yield* writeFixture(packageRoot, "docs/guide.md", "Library backup fixture");
        const { revision } = yield* Effect.gen(function* () {
          const library = yield* PackageLibrary.PackageLibrary;
          return yield* library.importDirectory({ sourcePath: packageRoot });
        }).pipe(
          Effect.provide(
            PackageLibrary.layer.pipe(
              Layer.provide(ServerConfig.layerTest(fixture.root, fixture.baseDir)),
            ),
          ),
        );

        const preservedFiles = [
          "service.env",
          "userdata/settings.json",
          "userdata/keybindings.json",
          "userdata/desktop-settings.json",
          "userdata/anonymous-id",
          "userdata/themes/fixture.json",
          "userdata/attachments/fixture.txt",
        ];
        const excludedFiles = [
          "userdata/library/tmp/fixture",
          "userdata/library/projections/fixture",
          "userdata/server-owner.sqlite",
          "userdata/server-runtime.json",
          "userdata/logs/fixture.log",
          "userdata/browser-artifacts/fixture",
          "userdata/server-browser/fixture",
          "userdata/secrets/fixture.bin.tmp",
          "userdata/attachments/upload.part",
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite",
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite-wal",
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite-shm",
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite-journal",
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite.lock",
          "runtime/fixture",
          "tools/fixture",
          "worktrees/fixture",
          "caches/fixture",
        ];
        for (const name of [...preservedFiles, ...excludedFiles]) {
          yield* writeFixture(fixture.baseDir, name, "fixture");
        }

        const writer = yield* openDb(fixture.dbPath);
        writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json)
          VALUES ('thread-1', 'project-1', 'Saved thread', 'codex', 'default', 'default',
            '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '{}');
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('message-1', 'thread-1', 'user', 0, '2026-09-01T00:00:00.000Z',
            '2026-09-01T00:00:00.000Z', '{"text":"needle from the backed up thread"}');
        INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
          VALUES ('delete-all');
        BEGIN IMMEDIATE;
        UPDATE orchestration_v2_projection_threads SET title = 'Uncommitted thread';
      `);
        assert.isTrue((yield* fs.stat(fixture.dbPath + "-wal")).size > 0n);
        const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
        const create = backup.create({
          ...archive,
          baseDir: fixture.baseDir,
          includeAttachments: true,
        });
        yield* create;
        writer.exec("ROLLBACK");
        assert.propertyVal(yield* Effect.flip(create), "reason", "exists");

        const manifest = yield* backup.verify(archive);
        assert.equal(manifest.environmentId, fixtureIdentity);
        assert.equal(manifest.maxMigrationId, 111);
        const names = manifest.sha256.map(({ name }) => name);
        assert.isTrue(preservedFiles.every((name) => names.includes(name)));
        assert.isFalse(excludedFiles.some((name) => names.includes(name)));
        assert.isFalse(yield* fs.exists(fixture.target));

        const restored = yield* backup.restore({
          ...archive,
          baseDir: fixture.target,
          replace: false,
          newIdentity: false,
        });
        assert.equal(restored.rollbackPath, undefined);
        assert.equal(
          yield* fs.readFileString(path.join(fixture.target, BACKUP_IDENTITY)),
          fixtureIdentity + "\n",
        );
        assert.equal(
          yield* fs.readFileString(path.join(fixture.target, "userdata/attachments/fixture.txt")),
          "fixture",
        );
        const restoredDbPath = path.join(fixture.target, BACKUP_DATABASE);
        assert.isFalse(yield* fs.exists(restoredDbPath + "-wal"));
        assert.isFalse(yield* fs.exists(restoredDbPath + "-shm"));
        const db = yield* openDb(restoredDbPath, true);
        assert.deepEqual(db.prepare("PRAGMA journal_mode").get(), { journal_mode: "wal" });
        assert.deepEqual(
          db.prepare("SELECT max(migration_id) AS id FROM effect_sql_migrations").get(),
          {
            id: BUILD_MIGRATION_HEAD,
          },
        );
        assert.deepEqual(
          db.prepare("SELECT title FROM orchestration_v2_projection_threads").all(),
          [{ title: "Saved thread" }],
        );
        const messages = db
          .prepare(`
        SELECT message_id FROM orchestration_v2_message_search AS search
        JOIN orchestration_v2_projection_messages AS messages ON messages.rowid = search.rowid
        WHERE orchestration_v2_message_search MATCH '"needle"'
      `)
          .all();
        assert.deepEqual(messages, [{ message_id: "message-1" }]);

        yield* Effect.gen(function* () {
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          const saved = yield* secrets.get("fixture");
          assert.isTrue(saved._tag === "Some" && Buffer.from(saved.value).equals(secretBytes));
          const restoredKey = yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
          assert.isTrue(restoredKey.publicKey === keyPair.publicKey);
          const library = yield* PackageLibrary.PackageLibrary;
          const guide = yield* library.readRevisionFile({
            packageId: revision.packageId,
            revisionId: revision.revisionId,
            path: "docs/guide.md",
          });
          assert.equal(new TextDecoder().decode(guide), "Library backup fixture");
        }).pipe(
          Effect.provide(
            Layer.merge(ServerSecretStore.layer, PackageLibrary.layer).pipe(
              Layer.provide(ServerConfig.layerTest(fixture.root, fixture.target)),
            ),
          ),
        );
      }),
  );

  it.effect("refuses both an owned home and a recorded live PID", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const backup = yield* EnvironmentBackup.EnvironmentBackup;
      const fixture = yield* setup();
      const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
      yield* backup.create({ ...archive, baseDir: fixture.baseDir, includeAttachments: true });
      const runtimePath = path.join(fixture.target, "userdata/server-runtime.json");
      const restore = backup.restore({
        ...archive,
        baseDir: fixture.target,
        replace: true,
        newIdentity: false,
      });
      yield* writeFixture(fixture.target, "userdata/server-owner.sqlite", "");
      const beforeLock = yield* snapshotHome(fixture.target);
      yield* Effect.gen(function* () {
        yield* ServerOwnership.holdServerOwnershipLock(runtimePath);
        const error = yield* Effect.flip(restore);
        assert.propertyVal(error, "reason", "live");
      }).pipe(Effect.scoped);
      assert.deepEqual(yield* snapshotHome(fixture.target), beforeLock);

      yield* fs.remove(ServerOwnership.ownershipLockPath(path.dirname(runtimePath)));
      const runtime = yield* makePersistedServerRuntimeState({
        config: { host: undefined, devUrl: undefined },
        port: 3773,
      });
      yield* persistServerRuntimeState({ path: runtimePath, state: runtime });
      const before = yield* snapshotHome(fixture.target);
      const error = yield* Effect.flip(restore);
      assert.propertyVal(error, "reason", "live");
      assert.deepEqual(yield* snapshotHome(fixture.target), before);

      const blankError = yield* Effect.flip(
        backup.restore({
          ...archive,
          baseDir: "   ",
          replace: false,
          newIdentity: false,
        }),
      );
      assert.equal(blankError._tag, "EnvironmentBackupError");
      if (blankError._tag === "EnvironmentBackupError") {
        assert.equal(blankError.reason, "target");
      }

      const insideError = yield* Effect.flip(
        backup.restore({
          archivePath: path.join(fixture.target, "userdata", "attachments", "in.t3backup"),
          passphrase: fixture.passphrase,
          baseDir: fixture.target,
          replace: true,
          newIdentity: false,
        }),
      );
      assert.equal(insideError._tag, "EnvironmentBackupError");
      if (insideError._tag === "EnvironmentBackupError") {
        assert.equal(insideError.reason, "archive_inside_home");
      }
      assert.deepEqual(yield* snapshotHome(fixture.target), before);

      const readError = yield* Effect.flip(
        backup.restore({
          archivePath: path.join(fixture.archivePath, "in.t3backup"),
          passphrase: fixture.passphrase,
          baseDir: fixture.target,
          replace: true,
          newIdentity: false,
        }),
      );
      assert.equal(readError._tag, "BackupCryptoError");
      if (readError._tag === "BackupCryptoError") {
        assert.equal(readError.reason, "read");
      }
      assert.notInclude(readError.message, "ENOTDIR");
      assert.deepEqual(yield* snapshotHome(fixture.target), before);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.each([
    { kind: "newer", id: BUILD_MIGRATION_HEAD + 1 },
    { kind: "unknown", id: 100 },
    { kind: "mismatched", id: 99 },
    { kind: "missing", id: 98 },
  ])("refuses a $kind migration without publishing restored state", ({ kind, id }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const backup = yield* EnvironmentBackup.EnvironmentBackup;
      const fixture = yield* setup();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        if (kind === "mismatched") {
          yield* sql`UPDATE effect_sql_migrations SET name = 'IncompatibleFixture'
            WHERE migration_id = ${id}`;
        } else if (kind === "missing") {
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${id}`;
        } else {
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at)
          VALUES (${id}, 'IncompatibleFixture', '2026-09-01T00:00:00.000Z')`;
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: fixture.dbPath })));

      const absent = kind === "newer" || kind === "unknown";
      const baseDir = absent ? path.join(fixture.target, "nested") : fixture.target;
      if (!absent) yield* writeFixture(baseDir, "userdata/logs/old.log", "fixture");
      const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
      yield* backup.create({ ...archive, baseDir: fixture.baseDir, includeAttachments: true });
      yield* backup.verify(archive);
      const before = yield* snapshotHome(fixture.target);
      const error = yield* Effect.flip(
        backup.restore({ ...archive, baseDir, replace: true, newIdentity: false }),
      );
      expect.soft(error).toMatchObject({ reason: "schema", migrationId: id });
      const after = yield* snapshotHome(fixture.target, { ignoreSecretStoreLock: true });
      const uninstalled = new Set([
        ".",
        "userdata",
        ...(absent ? ["nested", "nested/userdata"] : []),
      ]);
      for (const prefix of ["private-keys", "nested/private-keys"]) {
        uninstalled.add(prefix);
        uninstalled.add(`${prefix}/server-secret-store-key.v1`);
      }
      assert.deepEqual(
        after?.filter(({ name }) => !uninstalled.has(name)) ?? [],
        before?.filter(({ name }) => !uninstalled.has(name)) ?? [],
      );
    }),
  );

  it.effect("refuses an unsupported archive version without creating a target", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const backup = yield* EnvironmentBackup.EnvironmentBackup;
      const fixture = yield* setup();
      const header = Buffer.alloc(64);
      header.write("T3BACKUP\x03");
      yield* fs.writeFile(fixture.archivePath, header);
      const before = yield* snapshotHome(fixture.target);
      const error = yield* Effect.flip(
        backup.restore({
          archivePath: fixture.archivePath,
          passphrase: fixture.passphrase,
          baseDir: fixture.target,
          replace: true,
          newIdentity: false,
        }),
      );
      assert.propertyVal(error, "reason", "version");
      assert.deepEqual(yield* snapshotHome(fixture.target), before);
    }),
  );

  it.effect.each([BACKUP_DATABASE, "userdata/secrets/fixture.bin"])(
    "refuses occupied target state at %s without changing the target",
    (name) =>
      Effect.gen(function* () {
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const fixture = yield* setup();
        yield* writeFixture(fixture.target, name, "existing fixture");
        const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
        yield* backup.create({ ...archive, baseDir: fixture.baseDir, includeAttachments: true });
        const before = yield* snapshotHome(fixture.target);
        const error = yield* Effect.flip(
          backup.restore({
            ...archive,
            baseDir: fixture.target,
            replace: false,
            newIdentity: false,
          }),
        );
        assert.propertyVal(
          error,
          "reason",
          name === BACKUP_DATABASE ? "occupied" : "legacy_target",
        );
        assert.deepEqual(
          yield* snapshotHome(fixture.target, { ignoreSecretStoreLock: true }),
          before,
        );
      }),
  );

  it.effect("rechecks occupation under the lock and preserves a racing writer's state", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const backup = yield* EnvironmentBackup.EnvironmentBackup;
      const fixture = yield* setup();
      const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
      yield* backup.create({ ...archive, baseDir: fixture.baseDir, includeAttachments: true });
      const dbPath = path.join(fixture.target, BACKUP_DATABASE);
      const lockPath = ServerOwnership.ownershipLockPath(path.dirname(dbPath));
      const fault = FileSystem.make({
        ...fs,
        lstat: (target) =>
          target === dbPath
            ? Effect.gen(function* () {
                if (yield* fs.exists(lockPath)) yield* fs.writeFileString(dbPath, "racing fixture");
                return yield* fs.lstat(target);
              })
            : fs.lstat(target),
      });
      const error = yield* EnvironmentBackup.EnvironmentBackup.use((service) =>
        service.restore({
          ...archive,
          baseDir: fixture.target,
          replace: false,
          newIdentity: false,
        }),
      ).pipe(
        Effect.provide(Layer.fresh(EnvironmentBackup.layer)),
        Effect.provideService(FileSystem.FileSystem, fault),
        Effect.flip,
      );
      assert.propertyVal(error, "reason", "occupied");
      assert.equal(yield* fs.readFileString(dbPath), "racing fixture");
      assert.deepEqual(
        (yield* fs.readDirectory(fixture.target, { recursive: true })).toSorted(),
        ["userdata", `userdata/${SECRET_STORE_LOCK_FILENAME}`, BACKUP_DATABASE].toSorted(),
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("keeps moved state in a private rollback and rotates a clone's identity", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const backup = yield* EnvironmentBackup.EnvironmentBackup;
      const fixture = yield* setup();
      const sourcePair = yield* Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        return yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(fixture.root, fixture.baseDir)),
          ),
        ),
      );

      const clearedSecrets = [
        "cloud-cli-desired-link",
        "cloud-cli-oauth-token",
        "cloud-endpoint-confirmed-origin",
        "cloud-endpoint-http2-fallback",
        "cloud-endpoint-runtime-config",
        "cloud-health-jti-fixture",
        "cloud-health-nonce-fixture",
        "cloud-link-ed25519-private-key",
        "cloud-link-ed25519-public-key",
        "cloud-link-revoked",
        "cloud-linked-user-id",
        "cloud-mint-ed25519-public-key",
        "cloud-mint-jti-fixture",
        "cloud-mint-nonce-fixture",
        "cloud-publish-agent-activity",
        "cloud-hold-webhooks-while-offline",
        "cloud-relay-environment-credential",
        "cloud-relay-issuer",
        "cloud-relay-url",
        "dpop-proof-fixture",
        "peer-link-fixture",
        "peer-link-orphan",
        "server-signing-key",
        "mcp-oauth-signing-key",
        "asset-access-signing-key",
        "guest-share-signing-key",
      ];
      const retainedSecrets = [
        "provider-auth-fixture",
        "provider-config-fixture",
        "provider-env-fixture",
        "source-control-fixture",
        "issue-tracker-fixture",
        "usage-limit-source-fixture",
        "text-generator-fixture",
        "device-host-fixture",
        "simlock-device-host-fixture",
        "voice-cloud-fixture",
        "secret-request-salt",
        "secret-request-fixture",
      ];
      for (const name of [...clearedSecrets, ...retainedSecrets]) {
        yield* writeFixture(fixture.baseDir, `userdata/secrets/${name}.bin`, "fixture");
      }
      const identityFiles = ["userdata/anonymous-id", "userdata/environment-id.recovery"];
      for (const name of [...identityFiles, "userdata/settings.json"]) {
        yield* writeFixture(fixture.baseDir, name, "fixture");
      }
      const retainedServiceEnv = "# fixture config\nPROVIDER_API_KEY=fixture\n";
      const serviceEnv =
        retainedServiceEnv +
        'export T3CODE_DEV_AUTH_TOKEN="fixture\nfixture"\nTUNNEL_TOKEN=fixture\ntunnel_token_file=fixture\n';
      yield* writeFixture(fixture.baseDir, "service.env", serviceEnv);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openDb(fixture.dbPath);
          db.exec(`
            INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
              VALUES ('session-fixture', 'client-fixture', '[]', 'bearer-access-token',
                '2026-09-01T00:00:00.000Z', '2099-09-01T00:00:00.000Z');
            INSERT INTO auth_pairing_links (id, credential, method, scopes, subject, created_at, expires_at)
              VALUES ('pair-fixture', 'fixture', 'bearer-access-token', '[]', 'client-fixture',
                '2026-09-01T00:00:00.000Z', '2099-09-01T00:00:00.000Z');
            INSERT INTO auth_connect_devices (proof_key_thumbprint, approved_at)
              VALUES ('device-fixture', '2026-09-01T00:00:00.000Z');
            INSERT INTO auth_team_host_enrollments (enrollment_id, enrollment_json, challenge_digest, removed_at)
              VALUES ('enrollment-fixture', '{}', 'fixture', NULL),
                ('removed-fixture', '{}', 'fixture', '2026-09-01T00:00:00.000Z');
            INSERT INTO auth_team_host_links (enrollment_id, approval_id, team_id, team_name, profile,
                permissions_json, challenge_jti, challenge_digest, approved_at, removed_at)
              VALUES ('enrollment-fixture', 'active-approval', 'team-fixture', 'Team fixture', 'viewer',
                '[]', 'active-challenge', 'active-digest', '2026-09-01T00:00:00.000Z', NULL),
                ('enrollment-fixture', 'removed-approval', 'team-fixture', 'Team fixture', 'viewer',
                '[]', 'removed-challenge', 'removed-digest', '2026-08-01T00:00:00.000Z',
                '2026-08-02T00:00:00.000Z');
            INSERT INTO auth_team_host_replay_uses (kind, namespace, jti, expires_at)
              VALUES ('assertion', 'enrollment-fixture', 'fixture', '2099-09-01T00:00:00.000Z');
            INSERT INTO auth_personal_host_enrollments (enrollment_id, enrollment_json, challenge_digest,
                relay_revision)
              VALUES ('personal-fixture', '{}', 'fixture', 1);
            INSERT INTO auth_personal_host_replay_uses (kind, namespace, jti, expires_at)
              VALUES ('assertion', 'personal-fixture', 'fixture', '2099-09-01T00:00:00.000Z');
            INSERT INTO peer_environment_links (environment_id, secret_name, label, urls_json, access,
                linked_at, expires_at)
              VALUES ('peer-fixture', 'peer-link-fixture', 'Peer fixture', '[]', 'read-only',
                '2026-09-01T00:00:00.000Z', '2099-09-01T00:00:00.000Z');
            INSERT INTO outbound_webhooks (webhook_id, label, url, scope, events_json, created_at,
                updated_at)
              VALUES ('whk_fixture', 'Fixture', 'https://hooks.example/fixture', 'environment', '[]',
                '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z');
            INSERT INTO outbound_webhook_deliveries (webhook_id, event_id, event, body, state,
                expires_at, created_at)
              VALUES ('whk_fixture', 'evt_fixture', 'thread.idle', '{}', 'pending',
                '2026-09-01T01:00:00.000Z', '2026-09-01T00:00:00.000Z');
            INSERT INTO orchestration_event_spine (id, sequence, updated_at)
              VALUES (1, 7, '2026-09-01T00:00:00.000Z');
            INSERT INTO thread_pings (ping_id, target_thread_id, source_kind, who, why, created_at,
                updated_at)
              VALUES ('png_fixture', 'thread-fixture', 'hook', 'CI', 'Build failed',
                '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z');
            INSERT INTO thread_event_subscriptions (subscription_id, subscriber_thread_id,
                target_thread_id, events_json, created_at, expires_at)
              VALUES ('evw_fixture', 'thread-fixture', 'thread-other', '["thread.idle"]',
                '2026-09-01T00:00:00.000Z', '2099-09-01T00:00:00.000Z');
            INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id,
                workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
                created_by, creation_source, created_at, updated_at, last_run_status, run_count,
                webhook_token, webhook_secret)
              VALUES ('task-fixture', 'Fixture', 'Fixture', 0, '{"type":"webhook"}', 'project-fixture',
                '{}', '{}', 'default', 'default', 'fixture', 'fixture', '2026-09-01T00:00:00.000Z',
                '2026-09-01T00:00:00.000Z', 'idle', 0, 'fixture', 'fixture');
          `);
        }),
      );

      yield* writeFixture(fixture.baseDir, "userdata/attachments/excluded.txt", "excluded");
      const oldState = [
        BACKUP_DATABASE,
        BACKUP_DATABASE + "-wal",
        BACKUP_DATABASE + "-shm",
        "userdata/secrets/old.bin",
        "userdata/settings.json",
        "userdata/attachments/old.txt",
      ];
      for (const name of oldState) yield* writeFixture(fixture.target, name, "old fixture");
      yield* writeFixture(fixture.target, "userdata/logs/old.log", "untouched fixture");
      const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
      yield* backup.create({ ...archive, baseDir: fixture.baseDir, includeAttachments: false });
      const restore = { ...archive, baseDir: fixture.target, newIdentity: true };
      const error = yield* Effect.flip(backup.restore({ ...restore, replace: false }));
      assert.propertyVal(error, "reason", "occupied");
      assert.equal(
        yield* fs.readFileString(path.join(fixture.target, BACKUP_DATABASE)),
        "old fixture",
      );

      const result = yield* backup.restore({ ...restore, replace: true });
      const recovery = path.join(fixture.root, "recovery");
      yield* backup.restore({ ...archive, baseDir: recovery, replace: false, newIdentity: false });
      const rollbackPath = result.rollbackPath;
      assert.isDefined(rollbackPath);
      for (const name of oldState) {
        assert.isTrue((yield* fs.readFileString(path.join(rollbackPath!, name))) === "old fixture");
      }
      if ((yield* HostProcess.Platform) !== "win32") {
        assert.equal((yield* fs.stat(rollbackPath!)).mode & 0o777, 0o700);
        assert.equal(
          (yield* fs.stat(path.join(fixture.target, BACKUP_DATABASE))).mode & 0o777,
          0o600,
        );
      }
      assert.isFalse(yield* fs.exists(path.join(fixture.target, BACKUP_DATABASE + "-wal")));
      assert.isFalse(
        yield* fs.exists(path.join(fixture.target, "userdata/attachments/excluded.txt")),
      );
      assert.equal(
        yield* fs.readFileString(path.join(fixture.target, "userdata/logs/old.log")),
        "untouched fixture",
      );
      const id = yield* fs.readFileString(path.join(fixture.target, BACKUP_IDENTITY));
      assert.match(id.trim(), /^[0-9a-f-]{36}$/);
      assert.notEqual(id.trim(), fixtureIdentity);
      assert.isTrue(
        yield* fs.exists(
          path.join(fixture.target, "userdata/secrets/cloud-link-ed25519-key-pair.bin"),
        ),
      );
      const pair = yield* Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        return yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(fixture.root, fixture.target)),
          ),
        ),
      );
      assert.isTrue(pair.publicKey !== sourcePair.publicKey);

      for (const [baseDir, clone] of [
        [fixture.target, true],
        [recovery, false],
      ] as const) {
        for (const name of clearedSecrets) {
          expect
            .soft(yield* fs.exists(path.join(baseDir, `userdata/secrets/${name}.bin`)), name)
            .toBe(!clone);
        }
        for (const name of retainedSecrets) {
          expect
            .soft(
              (yield* fs.readFileString(path.join(baseDir, `userdata/secrets/${name}.bin`))) ===
                "fixture",
              name,
            )
            .toBe(true);
        }
        for (const name of identityFiles) {
          expect.soft(yield* fs.exists(path.join(baseDir, name)), name).toBe(!clone);
        }
        expect
          .soft(
            (yield* fs.readFileString(path.join(baseDir, "service.env"))) ===
              (clone ? retainedServiceEnv : serviceEnv),
            "service.env keeps unrelated settings only in a clone",
          )
          .toBe(true);
        assert.isTrue(
          (yield* fs.readFileString(path.join(baseDir, "userdata/settings.json"))) === "fixture",
        );
        const db = yield* openDb(path.join(baseDir, BACKUP_DATABASE), true);
        for (const [table, originalRows] of [
          ["auth_sessions", 1],
          ["auth_pairing_links", 1],
          ["auth_connect_devices", 1],
          ["auth_team_host_enrollments", 2],
          ["auth_team_host_links", 2],
          ["auth_team_host_replay_uses", 1],
          ["auth_personal_host_enrollments", 1],
          ["auth_personal_host_replay_uses", 1],
          ["peer_environment_links", 1],
          ["outbound_webhook_deliveries", 1],
          ["orchestration_event_spine", 1],
          ["thread_event_subscriptions", 1],
        ] as const) {
          expect
            .soft(db.prepare(`SELECT count(*) AS rows FROM ${table}`).get()?.rows, table)
            .toBe(clone ? 0 : originalRows);
        }
        expect
          .soft(
            db.prepare("SELECT enabled, disabled_reason FROM outbound_webhooks").get(),
            "a clone does not send what the original still sends",
          )
          .toEqual(
            clone
              ? { enabled: 0, disabled_reason: "restored" }
              : { enabled: 1, disabled_reason: null },
          );
        expect
          .soft(
            db.prepare("SELECT delivered_at FROM thread_pings").get()?.delivered_at,
            "a clone keeps a ping and does not wake its thread for it",
          )
          .toBe(clone ? "2026-09-01T00:00:00.000Z" : null);
        const webhook = db
          .prepare("SELECT webhook_token, webhook_secret FROM scheduled_tasks WHERE task_id = ?")
          .get("task-fixture");
        expect
          .soft(webhook?.webhook_token === "fixture", "source webhook URL credential")
          .toBe(!clone);
        if (clone) {
          expect
            .soft(
              typeof webhook?.webhook_token === "string" &&
                /^[\w-]{43}$/.test(webhook.webhook_token),
              "new webhook URL credential",
            )
            .toBe(true);
        }
        assert.isTrue(webhook?.webhook_secret === "fixture");
      }
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("rejects authenticated data that is not a valid SQLite snapshot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const backup = yield* EnvironmentBackup.EnvironmentBackup;
      const fixture = yield* setup();
      yield* fs.writeFileString(fixture.dbPath, "fixture, not a database");
      const { archivePath, passphrase } = fixture;
      yield* Effect.promise(() =>
        writeBackupArchive(
          archivePath,
          passphrase,
          packBackupTar(
            [
              { name: BACKUP_DATABASE, path: fixture.dbPath },
              { name: BACKUP_IDENTITY, path: path.join(fixture.baseDir, BACKUP_IDENTITY) },
            ],
            {
              formatVersion: 1,
              serverVersion: "test",
              environmentId: fixtureIdentity,
              maxMigrationId: 0,
              migrations: [],
            },
          ),
        ),
      );
      assert.propertyVal(
        yield* Effect.flip(backup.verify({ archivePath, passphrase })),
        "reason",
        "database",
      );
    }),
  );

  it.effect.each(["existing", "absent", "uncompensated"] as const)(
    "keeps the correct image for an %s target after interrupted publication",
    (targetState) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const fixture = yield* setup();
        const settings = "userdata/settings.json";
        const library = "userdata/library/revisions";
        yield* writeFixture(fixture.baseDir, settings, "archived fixture");
        yield* writeFixture(fixture.baseDir, `${library}/fixture`, "archived revision");
        const baseDir =
          targetState === "absent" ? path.join(fixture.target, "nested") : fixture.target;
        const previousImage = "8dd61586-a71f-4d34-a118-8882b0da6aa1\n";
        const targetDatabase = path.join(baseDir, BACKUP_DATABASE);
        const imagePath = `${targetDatabase}.image-id`;
        if (targetState !== "absent") {
          yield* writeFixture(baseDir, settings, "previous fixture");
          yield* writeFixture(baseDir, BACKUP_DATABASE, "previous database");
          yield* writeFixture(baseDir, `${BACKUP_DATABASE}.image-id`, previousImage);
          yield* fs.chmod(path.join(baseDir, `${BACKUP_DATABASE}.image-id`), 0o600);
          yield* fs.chmod(path.join(baseDir, "userdata"), 0o755);
        }
        const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
        yield* backup.create({ ...archive, baseDir: fixture.baseDir, includeAttachments: true });

        const targetLibrary = path.join(baseDir, library);
        const before = yield* snapshotHome(fixture.target);
        let publishingImage: string | undefined;
        const fault = FileSystem.make({
          ...fs,
          rename: (from, to) =>
            Effect.gen(function* () {
              if (to === targetLibrary) publishingImage = yield* fs.readFileString(imagePath);
              if (
                to === targetLibrary ||
                (targetState === "uncompensated" &&
                  to === targetDatabase &&
                  from.includes("backup-rollback-"))
              ) {
                return yield* PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: to,
                });
              }
              yield* fs.rename(from, to);
            }),
        });
        const error = yield* EnvironmentBackup.EnvironmentBackup.use((service) =>
          service.restore({ ...archive, baseDir, replace: true, newIdentity: false }),
        ).pipe(
          Effect.provide(Layer.fresh(EnvironmentBackup.layer)),
          Effect.provideService(FileSystem.FileSystem, fault),
          Effect.flip,
        );

        assert.isDefined(publishingImage);
        assert.notEqual(publishingImage, previousImage);
        assert.propertyVal(
          error,
          "reason",
          targetState === "uncompensated" ? "rollback" : "publish",
        );
        if (targetState === "existing") {
          assert.deepEqual(
            yield* snapshotHome(fixture.target, { ignoreSecretStoreLock: true }),
            before,
          );
        } else if (targetState === "uncompensated") {
          assert.equal(yield* fs.readFileString(imagePath), publishingImage);
          assert.isFalse(yield* fs.exists(targetDatabase));
        } else {
          // A failed fresh restore keeps only the checked directories and persistent secret-store.lock.
          assert.deepEqual(
            (yield* fs.readDirectory(fixture.target, { recursive: true })).toSorted(),
            [
              "nested",
              "nested/userdata",
              `nested/userdata/${SECRET_STORE_LOCK_FILENAME}`,
            ].toSorted(),
          );
        }
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect(
    "rejects forged backups containing managed OMP gateway profile databases or sidecars",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const fixture = yield* setup();
        const privateMembers = [
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite",
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite-wal",
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite-shm",
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite-journal",
          "userdata/model-gateway-private/claude-omp/preset-1/auth.sqlite.lock",
        ] as const;
        for (const member of privateMembers) {
          assert.isFalse(isBackupMemberName(member));
        }

        const forgedPath = path.join(fixture.baseDir, privateMembers[0]);
        yield* writeFixture(fixture.baseDir, privateMembers[0], "synthetic-private-auth-db");
        const { archivePath, passphrase } = fixture;
        const packReason = yield* Effect.tryPromise({
          try: () =>
            writeBackupArchive(
              archivePath,
              passphrase,
              packBackupTar(
                [
                  { name: BACKUP_DATABASE, path: fixture.dbPath },
                  { name: BACKUP_IDENTITY, path: path.join(fixture.baseDir, BACKUP_IDENTITY) },
                  { name: privateMembers[0], path: forgedPath },
                ],
                {
                  formatVersion: 1,
                  serverVersion: "test",
                  environmentId: fixtureIdentity,
                  maxMigrationId: BUILD_MIGRATION_HEAD,
                  migrations: [],
                },
              ),
            ),
          catch: (cause) =>
            typeof cause === "object" && cause !== null && "reason" in cause
              ? String(cause.reason)
              : String(cause),
        }).pipe(Effect.flip);
        assert.strictEqual(packReason, "entry");

        const makeRawTarMember = (name: string, body: Buffer) => {
          const header = Buffer.alloc(512);
          header.write(name);
          header.write("0000600\0", 100);
          header.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
          header.fill(32, 148, 156);
          header.write("0", 156);
          header.write("ustar\x0000", 257);
          const checksum = header.reduce((sum, byte) => sum + byte, 0);
          header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
          return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
        };
        async function* forgedTar() {
          for (const chunk of makeRawTarMember(
            privateMembers[0],
            Buffer.from("synthetic-private-auth-db"),
          )) {
            yield chunk;
          }
          yield Buffer.alloc(1024);
        }
        const forgedArchivePath = path.join(fixture.root, "forged.t3backup");
        yield* Effect.promise(() => writeBackupArchive(forgedArchivePath, passphrase, forgedTar()));

        assert.propertyVal(
          yield* Effect.flip(backup.verify({ archivePath: forgedArchivePath, passphrase })),
          "reason",
          "entry",
        );
        assert.propertyVal(
          yield* Effect.flip(
            backup.restore({
              archivePath: forgedArchivePath,
              passphrase,
              baseDir: fixture.target,
              replace: false,
              newIdentity: false,
            }),
          ),
          "reason",
          "entry",
        );
      }),
  );

  it.effect(
    "live backup create coexists with shared admission and holds shared exclusion through the last streamed member with typed busy refusal",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const fixture = yield* setup();
        const sourceStateDir = path.join(fixture.baseDir, "userdata");
        yield* writeFixture(fixture.baseDir, "userdata/settings.json", '{"ok":true}\n');
        yield* writeFixture(fixture.baseDir, "userdata/secrets/sample.bin", "secret-bytes");

        // 1. Live create coexists with a shared server/CLI layout lease and excludes secret-store.lock.
        const sharedLease = acquireLayoutLock(sourceStateDir, {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
        try {
          yield* backup.create({
            ...archive,
            baseDir: fixture.baseDir,
            includeAttachments: true,
          });
        } finally {
          sharedLease.release();
        }
        assert.isFalse(isBackupMemberName(`userdata/${SECRET_STORE_LOCK_FILENAME}`));
        const manifest = yield* backup.verify(archive);
        assert.isFalse(
          manifest.sha256.some(({ name }) => name === `userdata/${SECRET_STORE_LOCK_FILENAME}`),
        );

        // 2. While create streams live archive members, probe exclusive admission during each
        //    stream read and verify the ACTUAL last streamed member observes SecretStoreLockError("busy").
        const secondArchive = path.join(fixture.root, "second.t3backup");
        const streamedProbes = new Map<string, unknown>();
        const nodeFsp = NodeModule.createRequire(import.meta.url)(
          "node:fs/promises",
        ) as typeof NodeFSP & { open: typeof NodeFSP.open };
        const origOpen = nodeFsp.open;
        nodeFsp.open = async function (target: Parameters<typeof origOpen>[0], ...rest: unknown[]) {
          const handle = await (
            origOpen as (...args: unknown[]) => ReturnType<typeof origOpen>
          ).call(nodeFsp, target, ...rest);
          if (typeof target === "string" && target.startsWith(fixture.baseDir + path.sep)) {
            const origCreateReadStream = handle.createReadStream.bind(handle);
            handle.createReadStream = ((
              options?: Parameters<typeof handle.createReadStream>[0],
            ) => {
              const stream = origCreateReadStream(options);
              const origAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
              stream[Symbol.asyncIterator] = async function* () {
                for await (const chunk of { [Symbol.asyncIterator]: origAsyncIterator }) {
                  if (!streamedProbes.has(target)) {
                    try {
                      const lease = acquireLayoutLock(sourceStateDir, {
                        mode: "exclusive",
                        busyTimeoutMs: 0,
                        createIfMissing: false,
                      });
                      lease.release();
                      streamedProbes.set(target, "unexpected_acquired");
                    } catch (error) {
                      streamedProbes.set(target, error);
                    }
                  }
                  yield chunk;
                }
              } as typeof origAsyncIterator;
              return stream;
            }) as typeof handle.createReadStream;
          }
          return handle;
        } as typeof origOpen;
        NodeModule.syncBuiltinESMExports();

        yield* backup
          .create({
            archivePath: secondArchive,
            passphrase: fixture.passphrase,
            baseDir: fixture.baseDir,
            includeAttachments: true,
          })
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                nodeFsp.open = origOpen;
                NodeModule.syncBuiltinESMExports();
              }),
            ),
          );

        const secondManifest = yield* backup.verify({
          archivePath: secondArchive,
          passphrase: fixture.passphrase,
        });
        const lastMemberName = secondManifest.sha256[secondManifest.sha256.length - 1]?.name;
        assert.isDefined(lastMemberName);
        const lastMemberPath = path.join(fixture.baseDir, lastMemberName!);
        const lastProbeError = streamedProbes.get(lastMemberPath);
        assert.instanceOf(
          lastProbeError,
          SecretStoreLockError,
          `expected typed SecretStoreLockError while streaming last member ${lastMemberName}, got ${String(lastProbeError)}`,
        );
        assert.equal((lastProbeError as SecretStoreLockError).reason, "busy");

        // After create returns, the shared lease is released so exclusive succeeds.
        const afterCreate = acquireLayoutLock(sourceStateDir, {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: false,
        });
        afterCreate.release();
      }),
  );

  it.effect(
    "backup create refuses exclusive busy and fenced source homes without writing an archive while verify stays independent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const fixture = yield* setup();
        const sourceStateDir = path.join(fixture.baseDir, "userdata");
        yield* writeFixture(fixture.baseDir, "userdata/settings.json", '{"ok":true}\n');
        const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
        yield* backup.create({ ...archive, baseDir: fixture.baseDir, includeAttachments: true });

        const blockedArchive = path.join(fixture.root, "blocked.t3backup");
        const exclusiveLease = acquireLayoutLock(sourceStateDir, {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: false,
        });
        try {
          const busyErr = yield* backup
            .create({
              archivePath: blockedArchive,
              passphrase: fixture.passphrase,
              baseDir: fixture.baseDir,
              includeAttachments: true,
            })
            .pipe(Effect.flip);
          assert.equal(busyErr._tag, "SecretStoreAdmissionError");
          assert.propertyVal(busyErr, "reason", "busy");
          assert.isFalse(yield* fs.exists(blockedArchive));
          assert.equal((yield* backup.verify(archive)).environmentId, fixtureIdentity);
        } finally {
          exclusiveLease.release();
        }

        const fencedJournalPath = path.join(sourceStateDir, "environment-restore-journal.json");
        yield* fs.writeFileString(fencedJournalPath, '{"version":1}\n');
        const journalErr = yield* backup
          .create({
            archivePath: blockedArchive,
            passphrase: fixture.passphrase,
            baseDir: fixture.baseDir,
            includeAttachments: true,
          })
          .pipe(Effect.flip);
        assert.equal(journalErr._tag, "SecretStoreAdmissionError");
        assert.propertyVal(journalErr, "reason", "restore_journal");
        assert.isFalse(yield* fs.exists(blockedArchive));
        assert.equal((yield* backup.verify(archive)).environmentId, fixtureIdentity);
        yield* fs.remove(fencedJournalPath);

        const migratePath = path.join(sourceStateDir, SECRET_STORE_TRANSITION_DIR);
        yield* fs.writeFileString(migratePath, "");
        const migrateErr = yield* backup
          .create({
            archivePath: blockedArchive,
            passphrase: fixture.passphrase,
            baseDir: fixture.baseDir,
            includeAttachments: true,
          })
          .pipe(Effect.flip);
        assert.equal(migrateErr._tag, "SecretStoreAdmissionError");
        assert.propertyVal(migrateErr, "reason", "unexpected_artifact");
        yield* fs.remove(migratePath);
      }),
  );

  it.effect(
    "backup restore replaces settled V2 state and refuses fenced, busy, and older-service targets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const fixture = yield* setup();
        yield* writeFixture(fixture.baseDir, "userdata/settings.json", '{"restored":true}\n');
        const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
        yield* backup.create({ ...archive, baseDir: fixture.baseDir, includeAttachments: true });

        // 1. Fenced target (restore journal) refuses --replace BEFORE mutating existing legacy files.
        const fencedTarget = yield* acquireIsolatedHomeFixture("t3-backup-restore-fenced-", {
          createStateDir: true,
        });
        yield* writeFixture(fencedTarget.baseDir, "userdata/settings.json", "keep-me");
        yield* writeFixture(
          fencedTarget.baseDir,
          "userdata/environment-restore-journal.json",
          '{"version":1}\n',
        );
        const journalErr = yield* backup
          .restore({
            ...archive,
            baseDir: fencedTarget.baseDir,
            replace: true,
            newIdentity: false,
          })
          .pipe(Effect.provide(fencedTarget.hostLayer), Effect.flip);
        assert.equal(journalErr._tag, "SecretStoreAdmissionError");
        assert.propertyVal(journalErr, "reason", "restore_journal");
        assert.equal(
          yield* fs.readFileString(path.join(fencedTarget.baseDir, "userdata/settings.json")),
          "keep-me",
        );

        // A settled V2 home can be replaced and its previous settings remain in rollback.
        const v2Target = yield* acquireIsolatedHomeFixture("t3-backup-restore-v2-", {
          createStateDir: true,
        });
        seedLayoutKey(v2Target.baseDir);
        yield* writeFixture(v2Target.baseDir, "userdata/settings.json", "v2-keep");
        yield* fs.writeFileString(path.join(v2Target.stateDir, "secrets"), SECRET_STORE_FENCE, {
          mode: 0o600,
        });
        yield* fs.makeDirectory(path.join(v2Target.stateDir, "secrets-v2"), { mode: 0o700 });
        yield* fs.writeFileString(
          path.join(v2Target.stateDir, "secret-store-layout.json"),
          '{"version":1,"phase":"v2","keyId":"01234567-89ab-4cde-8123-456789abcdef"}\n',
          { mode: 0o600 },
        );
        const result = yield* backup
          .restore({
            ...archive,
            baseDir: v2Target.baseDir,
            replace: true,
            newIdentity: false,
          })
          .pipe(Effect.provide(v2Target.hostLayer));
        assert.isDefined(result.rollbackPath);
        assert.equal(
          yield* fs.readFileString(path.join(result.rollbackPath!, "userdata/settings.json")),
          "v2-keep",
        );
        assert.equal(
          yield* fs.readFileString(path.join(v2Target.baseDir, "userdata/settings.json")),
          '{"restored":true}\n',
        );

        // 3. Busy shared layout lock refuses restore before staging or mutating target.
        const busyTarget = yield* acquireIsolatedHomeFixture("t3-backup-restore-busy-", {
          createStateDir: true,
        });
        yield* writeFixture(busyTarget.baseDir, "userdata/settings.json", "busy-keep");
        const busyLease = acquireLayoutLock(busyTarget.stateDir, {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        try {
          const busyErr = yield* backup
            .restore({
              ...archive,
              baseDir: busyTarget.baseDir,
              replace: true,
              newIdentity: false,
            })
            .pipe(Effect.provide(busyTarget.hostLayer), Effect.flip);
          assert.equal(busyErr._tag, "SecretStoreAdmissionError");
          assert.propertyVal(busyErr, "reason", "busy");
          assert.equal(
            yield* fs.readFileString(path.join(busyTarget.baseDir, "userdata/settings.json")),
            "busy-keep",
          );
        } finally {
          busyLease.release();
        }

        // 4. Older enabled boot service on target refuses restore with reason "live".
        const olderTarget = yield* acquireIsolatedHomeFixture("t3-backup-restore-older-", {
          createStateDir: true,
        });
        const unitDir = path.join(olderTarget.xdgConfigHome, "systemd", "user");
        yield* fs.makeDirectory(unitDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(unitDir, "t3code.service"),
          `[Service]\nEnvironment=T3CODE_HOME=${olderTarget.baseDir}\n`,
        );
        yield* fs.makeDirectory(path.join(olderTarget.baseDir, "runtime"), { recursive: true });
        yield* fs.writeFileString(
          path.join(olderTarget.baseDir, "runtime", "service-state.json"),
          JSON.stringify({ version: 1, activeVersion: "0.0.9" }),
        );
        const olderProcessRunner = Layer.mock(ProcessRunner.ProcessRunner)({
          run: ({ args }) =>
            Effect.succeed({
              stdout: args.includes("is-enabled") ? "enabled\n" : "inactive\n",
              stderr: "",
              code: (args.includes("is-enabled") ? 0 : 3) as never,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        });
        const olderErr = yield* EnvironmentBackup.EnvironmentBackup.use((service) =>
          service.restore({
            ...archive,
            baseDir: olderTarget.baseDir,
            replace: true,
            newIdentity: false,
          }),
        ).pipe(
          Effect.provide(
            Layer.fresh(EnvironmentBackup.layer).pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  olderTarget.hostLayer,
                  Layer.succeed(HostProcess.Platform, "linux"),
                  Layer.succeed(HostProcess.UserId, 501),
                  olderProcessRunner,
                ),
              ),
            ),
          ),
          Effect.flip,
        );
        assert.propertyVal(olderErr, "reason", "live");
      }),
  );

  it.effect(
    "backup restore excludes secret-store.lock from rollback and retries cleanly after a failed fresh restore",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const fixture = yield* setup();
        yield* writeFixture(fixture.baseDir, "userdata/settings.json", '{"restored":true}\n');
        const archive = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
        yield* backup.create({ ...archive, baseDir: fixture.baseDir, includeAttachments: true });

        const freshTarget = yield* acquireIsolatedHomeFixture("t3-backup-restore-fresh-", {
          createStateDir: false,
        });
        const failSettings = path.join(freshTarget.baseDir, "userdata/settings.json");
        const failRenameFs = FileSystem.make({
          ...fs,
          rename: (from, to) =>
            to === failSettings
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: to,
                  }),
                )
              : fs.rename(from, to),
        });
        const publishErr = yield* EnvironmentBackup.EnvironmentBackup.use((service) =>
          service.restore({
            ...archive,
            baseDir: freshTarget.baseDir,
            replace: false,
            newIdentity: false,
          }),
        ).pipe(
          Effect.provide(Layer.fresh(EnvironmentBackup.layer)),
          Effect.provideService(FileSystem.FileSystem, failRenameFs),
          Effect.provide(freshTarget.hostLayer),
          Effect.flip,
        );
        assert.propertyVal(publishErr, "reason", "publish");
        assert.isTrue(
          yield* fs.exists(secretStoreLockPath(freshTarget.stateDir)),
          "failed fresh restore keeps persistent secret-store.lock attached",
        );

        // Retry WITHOUT --replace succeeds as an empty target.
        const retryResult = yield* backup
          .restore({
            ...archive,
            baseDir: freshTarget.baseDir,
            replace: false,
            newIdentity: false,
          })
          .pipe(Effect.provide(freshTarget.hostLayer));
        assert.equal(retryResult.rollbackPath, undefined);
        assert.equal(
          yield* fs.readFileString(path.join(freshTarget.baseDir, "userdata/settings.json")),
          '{"restored":true}\n',
        );

        // Subsequent --replace restore excludes secret-store.lock from rollback directory.
        const replaceResult = yield* backup
          .restore({
            ...archive,
            baseDir: freshTarget.baseDir,
            replace: true,
            newIdentity: false,
          })
          .pipe(Effect.provide(freshTarget.hostLayer));
        assert.isDefined(replaceResult.rollbackPath);
        assert.isFalse(
          yield* fs.exists(
            path.join(replaceResult.rollbackPath!, "userdata", SECRET_STORE_LOCK_FILENAME),
          ),
        );
        assert.isTrue(yield* fs.exists(secretStoreLockPath(freshTarget.stateDir)));
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.each(["userdata alias", "database alias"] as const)(
    "preserves the restored archive canary after restarting a pending launcher through a %s",
    (alias) =>
      Effect.gen(function* () {
        const source = yield* setup();
        const target = yield* acquireIsolatedHomeFixture("t3-backup-image-binding-", {
          createStateDir: true,
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const archive = { archivePath: source.archivePath, passphrase: source.passphrase };
        const targetDatabase = path.join(target.baseDir, BACKUP_DATABASE);
        const launcherBase = path.join(target.fixtureRoot, "launcher-home");
        const launcherStateDir = path.join(launcherBase, "userdata");
        const launcherDatabase = path.join(launcherBase, BACKUP_DATABASE);
        const statePath = path.join(launcherBase, "runtime", "service-state.json");
        const snapshotDir = path.join(launcherBase, "runtime", "db-backup", "external-update");
        const setCanary = (dbPath: string, value: string) =>
          Effect.scoped(
            openDb(dbPath).pipe(
              Effect.map((db) => {
                db.exec("CREATE TABLE image_canary (value TEXT)");
                db.prepare("INSERT INTO image_canary VALUES (?)").run(value);
              }),
            ),
          );
        const canary = (dbPath: string) =>
          Effect.scoped(
            openDb(dbPath, true).pipe(
              Effect.map((db) => db.prepare("SELECT value FROM image_canary").get()?.value),
            ),
          );
        yield* setCanary(source.dbPath, "verified archive");
        yield* backup.create({ ...archive, baseDir: source.baseDir, includeAttachments: false });
        yield* setCanary(targetDatabase, "old launcher image");
        yield* fs.makeDirectory(launcherBase);
        if (alias === "userdata alias") {
          yield* fs.symlink(target.stateDir, launcherStateDir);
        } else {
          yield* fs.makeDirectory(launcherStateDir);
          yield* fs.symlink(targetDatabase, launcherDatabase);
        }
        for (const version of ["1.0.0", "1.1.0"]) {
          const directory = path.join(launcherBase, "runtime", "versions", version);
          const entry = path.join(directory, "t3");
          yield* fs.makeDirectory(directory, { recursive: true });
          yield* fs.writeFileString(path.join(directory, ".install-complete"), version);
          yield* fs.writeFileString(
            entry,
            `#!${process.execPath}
const [command, ...args] = process.argv.slice(2);
if (command === "__service-preflight") {
  console.log(JSON.stringify({ status: "ready", version: ${JSON.stringify(version)}, launcherProtocol: Number(args[args.indexOf("--launcher-protocol") + 1]) }));
  process.exit(0);
}
process.exit(command === "serve" ? 79 : 1);
`,
          );
          yield* fs.chmod(entry, 0o755);
        }

        const pending = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "external-update",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: launcherDatabase,
            status: "pending",
          },
        } as const;
        yield* Effect.promise(() => writeServiceState(statePath, pending));
        const startAndStop = () =>
          Effect.scoped(
            Effect.gen(function* () {
              const parked = Promise.withResolvers<void>();
              yield* Effect.acquireRelease(
                Effect.sync(() =>
                  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
                    if (String(chunk).includes("Parking without changing the database"))
                      parked.resolve();
                    return true;
                  }),
                ),
                (spy) => Effect.sync(() => spy.mockRestore()),
              );
              const launcher = new Launcher(launcherBase, pending, {
                environment: target.childEnv({ T3CODE_HOME: launcherBase }),
              });
              const running = launcher.run();
              yield* Effect.addFinalizer(() =>
                Effect.promise(async () => {
                  await launcher.stop("SIGTERM");
                  await running.catch(() => undefined);
                }),
              );
              yield* Effect.promise(() => Promise.race([parked.promise, running]));
            }),
          );
        yield* startAndStop();
        assert.equal(yield* canary(path.join(snapshotDir, "database")), "old launcher image");

        const restore = backup
          .restore({ ...archive, baseDir: target.baseDir, replace: true, newIdentity: false })
          .pipe(Effect.provide(target.hostLayer));
        const refusal = yield* restore.pipe(Effect.flip);
        assert.propertyVal(refusal, "reason", "service_update_pending");
        const platform = yield* HostProcess.Platform;
        const launcherHome = hostShellWord(platform, yield* fs.realPath(launcherBase));
        assert.include(refusal.message, "trial for update external-update (1.0.0 -> 1.1.0)");
        assert.include(refusal.message, `t3 service status --base-dir ${launcherHome}`);
        assert.include(refusal.message, `t3 service abandon-update --base-dir ${launcherHome}`);
        assert.equal(yield* canary(targetDatabase), "old launcher image");

        // A pre-fence launcher can leave a snapshot without reserving the physical home.
        yield* fs.remove(path.join(target.stateDir, ".service-update-pending"));
        const imagePath = `${targetDatabase}.image-id`;
        const priorImage = yield* fs.readFileString(imagePath);
        yield* fs.writeFileString(path.join(snapshotDir, ".restore-pending"), priorImage);
        yield* backup
          .restore({ ...archive, baseDir: target.baseDir, replace: true, newIdentity: false })
          .pipe(
            Effect.provide(target.hostLayer),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
        assert.notEqual(yield* fs.readFileString(imagePath), priorImage);
        yield* fs.remove(path.join(launcherBase, "runtime", "versions", "1.1.0"), {
          recursive: true,
        });
        yield* startAndStop();
        assert.equal(yield* canary(targetDatabase), "verified archive");
        assert.equal(yield* canary(path.join(snapshotDir, "database")), "old launcher image");
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.deepEqual(state, pending);
        assert.equal(
          yield* fs.readFileString(path.join(snapshotDir, ".restore-pending")),
          priorImage,
        );
        assert.isTrue(yield* fs.exists(path.join(target.stateDir, ".service-update-pending")));
      }),
  );

  it.effect(
    "refuses backup restore when a service update is pending or a rollback is unresolved, preserves preimages, and survives restart once resolved",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        const backup = yield* EnvironmentBackup.EnvironmentBackup;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const targetFixture = yield* acquireIsolatedHomeFixture("t3-backup-pending-update-", {
          createStateDir: false,
        });
        const targetBaseDir = path.join(targetFixture.fixtureRoot, "pending home");
        const targetDatabase = path.join(targetBaseDir, BACKUP_DATABASE);
        const backupDir = path.join(targetBaseDir, "runtime", "db-backup", "qa2-interrupted");
        const statePath = path.join(targetBaseDir, "runtime", "service-state.json");
        const options = { archivePath: fixture.archivePath, passphrase: fixture.passphrase };
        const platform = yield* HostProcess.Platform;
        const quotedBase = hostShellWord(platform, targetBaseDir);
        const assertRefusal = (message: string, phase: "trial" | "rollback") => {
          assert.include(message, `${phase} for update qa2-interrupted (1.0.0 -> 1.1.0)`);
          assert.include(message, "before restoring here");
          assert.include(
            message,
            `When the background service is installed for the launcher home, run \`t3 service restart --base-dir ${quotedBase}\``,
          );
          assert.include(message, `t3 service status --base-dir ${quotedBase}`);
          if (phase === "trial") {
            assert.include(
              message,
              `stop the launcher and run \`t3 service abandon-update --base-dir ${quotedBase}\``,
            );
          } else {
            assert.include(message, "must finish rolling back that update");
            assert.notInclude(message, "abandon-update");
          }
          assert.include(message, "separate empty base directory");
          assert.notInclude(message, "t3 update");
        };

        const putCanary = (dbPath: string, value: string) =>
          Effect.scoped(
            openDb(dbPath).pipe(
              Effect.map((db) => {
                db.exec("CREATE TABLE IF NOT EXISTS qa2_restore_marker(value TEXT)");
                db.exec("DELETE FROM qa2_restore_marker");
                db.prepare("INSERT INTO qa2_restore_marker VALUES (?)").run(value);
              }),
            ),
          );
        const readCanary = (dbPath: string) =>
          Effect.scoped(
            openDb(dbPath, true).pipe(
              Effect.map(
                (db) =>
                  (
                    db.prepare("SELECT value FROM qa2_restore_marker").get() as
                      | { readonly value?: string }
                      | undefined
                  )?.value,
              ),
            ),
          );

        yield* putCanary(fixture.dbPath, "from verified archive");
        yield* backup.create({ ...options, baseDir: fixture.baseDir, includeAttachments: false });
        yield* fs.makeDirectory(path.dirname(targetDatabase), { recursive: true });
        yield* fs.makeDirectory(backupDir, { recursive: true });
        yield* putCanary(targetDatabase, "old live");
        yield* putCanary(path.join(backupDir, "database"), "old pending launcher snapshot");
        yield* fs.writeFileString(path.join(backupDir, ".restore-pending"), "");
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "qa2-interrupted",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: targetDatabase,
              status: "pending",
            },
          }),
        );
        yield* Effect.promise(() =>
          publishServiceUpdateFence(
            path.dirname(targetDatabase),
            {
              updateId: "qa2-interrupted",
              launcherBaseDir: targetBaseDir,
            },
            () => undefined,
          ),
        );

        const rollbackErr = yield* backup
          .restore({
            ...options,
            baseDir: targetBaseDir,
            replace: true,
            newIdentity: false,
          })
          .pipe(Effect.provide(targetFixture.hostLayer), Effect.flip);
        assertRefusal(rollbackErr.message, "rollback");
        assert.equal(rollbackErr._tag, "EnvironmentBackupError");
        assert.propertyVal(rollbackErr, "reason", "service_update_pending");
        assert.equal(yield* readCanary(targetDatabase), "old live");
        assert.equal(
          yield* readCanary(path.join(backupDir, "database")),
          "old pending launcher snapshot",
        );
        assert.isTrue(yield* fs.exists(path.join(backupDir, ".restore-pending")));
        const stateAfterRefusal = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(stateAfterRefusal.update?.status, "pending");

        const separateEmptyBaseDir = path.join(targetFixture.fixtureRoot, "separate-empty-home");
        yield* backup
          .restore({
            ...options,
            baseDir: separateEmptyBaseDir,
            replace: false,
            newIdentity: false,
          })
          .pipe(Effect.provide(targetFixture.hostLayer));
        assert.equal(
          yield* readCanary(path.join(separateEmptyBaseDir, BACKUP_DATABASE)),
          "from verified archive",
        );

        yield* fs.remove(path.join(backupDir, ".restore-pending"));
        const pendingErr = yield* backup
          .restore({
            ...options,
            baseDir: targetBaseDir,
            replace: true,
            newIdentity: false,
          })
          .pipe(Effect.provide(targetFixture.hostLayer), Effect.flip);
        assertRefusal(pendingErr.message, "trial");
        assert.equal(pendingErr._tag, "EnvironmentBackupError");
        assert.propertyVal(pendingErr, "reason", "service_update_pending");
        assert.equal(yield* readCanary(targetDatabase), "old live");

        yield* fs.writeFileString(path.join(backupDir, ".restore-pending"), "");
        const fallbackDir = path.join(targetBaseDir, "runtime", "versions", "1.0.0");
        yield* fs.makeDirectory(fallbackDir, { recursive: true });
        yield* fs.writeFileString(path.join(fallbackDir, ".install-complete"), "1.0.0\n");
        const entry = path.join(fallbackDir, "t3");
        yield* fs.writeFileString(entry, `#!${process.execPath}\nprocess.exit(79);\n`);
        yield* fs.chmod(entry, 0o755);

        const runLauncherUntilParked = (baseDir: string, launcherStatePath: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              const parked = Promise.withResolvers<void>();
              yield* Effect.acquireRelease(
                Effect.sync(() =>
                  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
                    if (String(chunk).includes("Parking without changing the database")) {
                      parked.resolve();
                    }
                    return true;
                  }),
                ),
                (spy) => Effect.sync(() => spy.mockRestore()),
              );
              const launcher = new Launcher(
                baseDir,
                yield* Effect.promise(() => readServiceState(launcherStatePath)),
              );
              const running = launcher.run();
              yield* Effect.addFinalizer(() =>
                Effect.promise(async () => {
                  await launcher.stop("SIGTERM");
                  await running.catch(() => undefined);
                }),
              );
              yield* Effect.promise(() => Promise.race([parked.promise, running]));
            }),
          );

        yield* runLauncherUntilParked(targetBaseDir, statePath);
        assert.equal(yield* readCanary(targetDatabase), "old live");
        const parked = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(parked.update?.status, "pending");
        assert.equal(
          yield* readCanary(path.join(backupDir, "database")),
          "old pending launcher snapshot",
        );

        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: parked.activeVersion,
          }),
        );
        // Restart reconciles a fence left behind after the terminal selection became durable.
        yield* runLauncherUntilParked(targetBaseDir, statePath);
        yield* backup
          .restore({
            ...options,
            baseDir: targetBaseDir,
            replace: true,
            newIdentity: false,
          })
          .pipe(
            Effect.provide(targetFixture.hostLayer),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
        assert.equal(yield* readCanary(targetDatabase), "from verified archive");

        yield* runLauncherUntilParked(targetBaseDir, statePath);
        assert.equal(yield* readCanary(targetDatabase), "from verified archive");

        const orphanFixture = yield* acquireIsolatedHomeFixture("t3-backup-orphan-marker-", {
          createStateDir: true,
        });
        const orphanDb = path.join(orphanFixture.baseDir, BACKUP_DATABASE);
        const orphanBackupDir = path.join(
          orphanFixture.baseDir,
          "runtime",
          "db-backup",
          "qa3-orphan",
        );
        const orphanStatePath = path.join(orphanFixture.baseDir, "runtime", "service-state.json");
        const orphanVersionDir = path.join(orphanFixture.baseDir, "runtime", "versions", "1.2.0");
        yield* fs.makeDirectory(orphanBackupDir, { recursive: true });
        yield* fs.makeDirectory(orphanVersionDir, { recursive: true });
        yield* putCanary(orphanDb, "old live");
        yield* putCanary(path.join(orphanBackupDir, "database"), "stale orphan snapshot");
        yield* fs.writeFileString(path.join(orphanBackupDir, ".restore-pending"), "");
        yield* fs.writeFileString(path.join(orphanVersionDir, ".install-complete"), "1.2.0\n");
        const orphanEntry = path.join(orphanVersionDir, "t3");
        yield* fs.writeFileString(orphanEntry, `#!${process.execPath}\nprocess.exit(79);\n`);
        yield* fs.chmod(orphanEntry, 0o755);
        yield* Effect.promise(() =>
          writeServiceState(orphanStatePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.0",
          }),
        );
        yield* runLauncherUntilParked(orphanFixture.baseDir, orphanStatePath);
        assert.equal(yield* readCanary(orphanDb), "old live");
        assert.isTrue(yield* fs.exists(path.join(orphanBackupDir, ".restore-pending")));
        yield* backup
          .restore({
            ...options,
            baseDir: orphanFixture.baseDir,
            replace: true,
            newIdentity: false,
          })
          .pipe(
            Effect.provide(orphanFixture.hostLayer),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
        assert.equal(yield* readCanary(orphanDb), "from verified archive");

        const matrixFixture = yield* acquireIsolatedHomeFixture("t3-backup-pending-matrix-", {
          createBaseDir: true,
        });
        const matrixRuntime = path.join(matrixFixture.baseDir, "runtime");
        const matrixStatePath = path.join(matrixRuntime, "service-state.json");
        const matrixBackupRoot = path.join(matrixRuntime, "db-backup");
        const matrixBackupCopy = path.join(matrixBackupRoot, "update-id");
        const inspectMatrix = Effect.promise(() =>
          readPendingServiceUpdateState(matrixFixture.baseDir),
        );
        assert.isUndefined(yield* inspectMatrix);
        yield* fs.makeDirectory(matrixBackupCopy, { recursive: true });
        yield* fs.writeFileString(path.join(matrixRuntime, ".restart-pending"), "1.1.0");
        yield* fs.writeFileString(path.join(matrixRuntime, ".service-stopping"), "");
        yield* fs.writeFileString(path.join(matrixBackupCopy, "database"), "synthetic");
        yield* fs.writeFileString(path.join(matrixBackupRoot, "ordinary-file"), "synthetic");
        yield* fs.writeFileString(path.join(matrixBackupCopy, ".restore-pending"), "");
        assert.isUndefined(yield* inspectMatrix);
        yield* fs.writeFileString(
          matrixStatePath,
          JSON.stringify({ protocol: 2, activeVersion: "1.0.0" }),
        );
        assert.isUndefined(yield* inspectMatrix);
        yield* fs.remove(path.join(matrixBackupCopy, ".restore-pending"));
        for (const protocol of [3, SERVICE_LAUNCHER_PROTOCOL]) {
          yield* fs.writeFileString(
            matrixStatePath,
            JSON.stringify({
              protocol,
              activeVersion: "1.0.0",
              update: {
                id: "update-id",
                dbPath: path.join(matrixFixture.baseDir, BACKUP_DATABASE),
                fromVersion: "1.0.0",
                targetVersion: "1.1.0",
                status: "pending",
              },
            }),
          );
          assert.deepEqual(yield* inspectMatrix, {
            kind: "update_pending",
            updateId: "update-id",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
          });
          yield* fs.writeFileString(path.join(matrixBackupCopy, ".restore-pending"), "");
          assert.deepEqual(yield* inspectMatrix, {
            kind: "rollback_pending",
            updateId: "update-id",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
          });
          yield* fs.remove(path.join(matrixBackupCopy, ".restore-pending"));
        }
        yield* fs.writeFileString(
          matrixStatePath,
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "ordinary-file",
              dbPath: path.join(matrixFixture.baseDir, BACKUP_DATABASE),
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "pending",
            },
          }),
        );
        const enotdirState = yield* inspectMatrix;
        const blockedMarkerPath = path.join(matrixBackupRoot, "ordinary-file", ".restore-pending");
        assert.equal(enotdirState?.kind, "unreadable_state");
        assert.equal(
          enotdirState?.kind === "unreadable_state" ? enotdirState.statePath : undefined,
          blockedMarkerPath,
        );
        const restoreMatrixHome = backup
          .restore({
            ...options,
            baseDir: matrixFixture.baseDir,
            replace: true,
            newIdentity: false,
          })
          .pipe(Effect.provide(matrixFixture.hostLayer));
        yield* restoreMatrixHome;
        assert.equal(
          yield* readCanary(path.join(matrixFixture.baseDir, BACKUP_DATABASE)),
          "from verified archive",
        );
        yield* Effect.promise(() =>
          publishServiceUpdateFence(
            matrixFixture.stateDir,
            { updateId: "ordinary-file", launcherBaseDir: matrixFixture.baseDir },
            () => undefined,
          ),
        );
        const enotdirErr = yield* restoreMatrixHome.pipe(Effect.flip);
        assert.equal(enotdirErr._tag, "EnvironmentBackupError");
        assert.propertyVal(enotdirErr, "reason", "service_update_pending");
        assert.include(enotdirErr.message, blockedMarkerPath);
        assert.include(enotdirErr.message, "separate empty base directory");

        yield* fs.writeFileString(matrixStatePath, "{bad-json");
        const badJsonState = yield* inspectMatrix;
        assert.equal(badJsonState?.kind, "unreadable_state");
        assert.equal(
          badJsonState?.kind === "unreadable_state" ? badJsonState.statePath : undefined,
          matrixStatePath,
        );
        const badJsonErr = yield* restoreMatrixHome.pipe(Effect.flip);
        assert.equal(badJsonErr._tag, "EnvironmentBackupError");
        assert.propertyVal(badJsonErr, "reason", "service_update_pending");
        assert.include(badJsonErr.message, matrixStatePath);
        assert.include(badJsonErr.message, "separate empty base directory");

        yield* Effect.promise(() =>
          writeServiceState(matrixStatePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "another-update",
              dbPath: path.join(matrixFixture.baseDir, BACKUP_DATABASE),
              fromVersion: "1.1.0",
              targetVersion: "1.2.0",
              status: "pending",
            },
          }),
        );
        const unmatchedErr = yield* restoreMatrixHome.pipe(Effect.flip);
        assert.propertyVal(unmatchedErr, "reason", "service_update_pending");
        assert.include(unmatchedErr.message, "reserved this database for update ordinary-file");
        assert.notInclude(unmatchedErr.message, "another-update");
        assert.notInclude(unmatchedErr.message, "1.1.0 -> 1.2.0");
      }),
  );
});
