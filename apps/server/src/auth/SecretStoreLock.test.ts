// @effect-diagnostics nodeBuiltinImport:off - Tests pure Node lock leases, POSIX descriptor semantics, and multi-process contention.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { acquireLiveServiceLayout } from "../cloud/serviceLayoutAdmission.ts";
import * as LocalKeyStore from "./LocalKeyStore.ts";
import * as SecretStoreAdmission from "./SecretStoreAdmission.ts";
import {
  acquireLayoutLock,
  getLayoutLockRegistryStatsForTest,
  SECRET_STORE_LOCK_FILENAME,
  SecretStoreLockError,
  secretStoreLockPath,
} from "./SecretStoreLock.ts";
import {
  classifySecretStoreLayout,
  probeStateDirectoryStatus,
  SECRET_STORE_FENCE,
  SECRET_STORE_TRANSITION_DIR,
} from "./secretStoreLayout.ts";
import { observeSecretStoreLayout } from "./secretStoreObserver.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import {
  acquireIsolatedHomeFixture,
  seedLayoutKey,
  type IsolatedHomeFixture,
} from "./secretStoreIsolation.testkit.ts";

const lockModuleUrl = new URL("./SecretStoreLock.ts", import.meta.url).href;
const currentPlatform = HostProcess.Platform.defaultValue();
const isPosix = currentPlatform === "darwin" || currentPlatform === "linux";
const sealedMarker = '{"version":1,"phase":"v2","keyId":"01234567-89ab-4cde-8123-456789abcdef"}\n';

it.effect.each(["Effect admission", "service admission"] as const)(
  "takes the first canonical layout lock before publishing the later logical lock in %s",
  (admission) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-ordered-layout-locks-");
      const stateDir = NodePath.join(fixture.fixtureRoot, "z-logical");
      const physical = NodePath.join(fixture.fixtureRoot, "a-physical");
      NodeFS.mkdirSync(stateDir);
      NodeFS.mkdirSync(physical);
      const databasePath = NodePath.join(stateDir, "statev2.sqlite");
      const target = NodePath.join(physical, "statev2.sqlite");
      NodeFS.writeFileSync(target, "");
      NodeFS.symlinkSync(target, databasePath);
      const blocker = acquireLayoutLock(physical, {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      yield* Effect.addFinalizer(() => Effect.sync(blocker.release));

      if (admission === "Effect admission") {
        const failure = yield* Effect.scoped(
          SecretStoreAdmission.acquireLayoutAdmission({
            baseDir: fixture.baseDir,
            stateDir,
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: true,
          }),
        ).pipe(Effect.flip);
        assert.equal(failure.reason, "busy");
      } else {
        const failure = acquireLiveServiceLayout(stateDir, databasePath);
        if (failure.ok) {
          failure.release();
          assert.fail("Service acquired a blocked physical layout.");
        }
        assert.equal(failure.reason, "busy");
      }
      assert.isFalse(NodeFS.existsSync(secretStoreLockPath(stateDir)));
    }),
);

const captureLockError = (fn: () => unknown): SecretStoreLockError => {
  try {
    fn();
  } catch (error) {
    assert.instanceOf(error, SecretStoreLockError);
    return error as SecretStoreLockError;
  }
  assert.fail("Expected SecretStoreLockError");
};

it.effect.each(["unsupported_layout", "restore_journal"] as const)(
  "read-only layout admission classifies the physical database alias (%s)",
  (reason) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-readonly-layout-alias-", {
        createStateDir: true,
      });
      const physical = NodePath.join(fixture.fixtureRoot, "physical");
      NodeFS.mkdirSync(physical);
      const database = NodePath.join(physical, "statev2.sqlite");
      NodeFS.writeFileSync(database, "");
      NodeFS.symlinkSync(database, NodePath.join(fixture.stateDir, "statev2.sqlite"));
      if (reason === "unsupported_layout") {
        seedLayoutKey(fixture.fixtureRoot);
        NodeFS.writeFileSync(NodePath.join(physical, "secret-store-layout.json"), sealedMarker, {
          mode: 0o600,
        });
        NodeFS.writeFileSync(NodePath.join(physical, "secrets"), SECRET_STORE_FENCE, {
          mode: 0o600,
        });
        NodeFS.mkdirSync(NodePath.join(physical, "secrets-v2"), { mode: 0o700 });
      } else {
        NodeFS.writeFileSync(NodePath.join(physical, "environment-restore-journal.json"), "{}");
      }

      const admission = yield* SecretStoreAdmission.checkLegacyLayoutReadOnly(
        fixture.baseDir,
        fixture.stateDir,
      ).pipe(Effect.result);
      if (admission._tag === "Success")
        assert.fail("Read-only admission skipped the physical layout.");
      assert.equal(admission.failure.reason, reason);
      assert.equal(admission.failure.stateDir, physical);
      assert.isFalse(NodeFS.existsSync(secretStoreLockPath(fixture.stateDir)));
    }),
);

it.effect.each(["single home", "unresolvable database"] as const)(
  "restore layout admission leaves key observation to the caller (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-restore-admission-key-", {
        createStateDir: true,
      });
      seedLayoutKey(fixture.baseDir);
      NodeFS.writeFileSync(
        NodePath.join(fixture.stateDir, "secret-store-layout.json"),
        sealedMarker,
        {
          mode: 0o600,
        },
      );
      NodeFS.writeFileSync(NodePath.join(fixture.stateDir, "secrets"), SECRET_STORE_FENCE, {
        mode: 0o600,
      });
      NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets-v2"), { mode: 0o700 });
      const unresolvable = scenario === "unresolvable database";
      if (unresolvable) {
        const database = NodePath.join(fixture.stateDir, "statev2.sqlite");
        NodeFS.symlinkSync(database, database);
      }
      using observeKey = vi.spyOn(LocalKeyStore, "observeLocalKey");
      const result = yield* Effect.scoped(
        SecretStoreAdmission.acquireLayoutAdmission({
          baseDir: fixture.baseDir,
          stateDir: fixture.stateDir,
          mode: "exclusive",
          purpose: "restore",
          busyTimeoutMs: 0,
          createIfMissing: true,
        }),
      ).pipe(Effect.result);
      assert.equal(observeKey.mock.calls.length, 0, "admission must never observe the host key");
      if (unresolvable) {
        assert.equal(result._tag === "Failure" && result.failure.reason, "unsafe_layout");
        assert.isFalse(NodeFS.existsSync(secretStoreLockPath(fixture.stateDir)));
      } else {
        assert.equal(result._tag === "Success" && result.success.mode, "exclusive");
      }
    }),
);

it.effect.each([
  ["restore", "restore journal", "restore_journal"],
  ["restore_recover", "restore journal", "exclusive"],
  ["restore", "foreign database", "unsafe_home"],
  ["restore_recover", "foreign database", "unsafe_home"],
  ["restore", "shared lock", "unsafe_home"],
  ["restore_recover", "shared lock", "unsafe_home"],
] as const)("checks %s admission for a %s", ([purpose, scenario, expected]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-restore-admission-", {
      createStateDir: true,
    });
    if (scenario === "restore journal") {
      NodeFS.writeFileSync(
        NodePath.join(fixture.stateDir, "environment-restore-journal.json.next"),
        "",
      );
      assert.equal(observeSecretStoreLayout(fixture).status, "restore_journal");
    }
    if (scenario === "foreign database") {
      const database = NodePath.join(fixture.fixtureRoot, "foreign.sqlite");
      NodeFS.writeFileSync(database, "");
      NodeFS.symlinkSync(database, NodePath.join(fixture.stateDir, "statev2.sqlite"));
    }
    const result = yield* Effect.scoped(
      SecretStoreAdmission.acquireLayoutAdmission({
        baseDir: fixture.baseDir,
        stateDir: fixture.stateDir,
        mode: scenario === "shared lock" ? "shared" : "exclusive",
        purpose,
        busyTimeoutMs: 0,
        createIfMissing: true,
      }),
    ).pipe(Effect.result);
    assert.equal(result._tag === "Failure" ? result.failure.reason : result.success.mode, expected);
  }),
);

interface LockHelperProcess {
  readonly child: NodeChildProcess.ChildProcess;
  readonly send: (command: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly killAndWait: (signal: NodeJS.Signals) => Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  readonly close: () => Promise<void>;
}

const HELPER_SCRIPT = `
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import { acquireLayoutLock, secretStoreLockPath } from ${JSON.stringify(lockModuleUrl)};

const leases = new Map();
const rawDbs = new Map();
let nextId = 1;
const rl = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const reply = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

rl.on("line", (line) => {
  const req = JSON.parse(line);
  try {
    if (req.op === "acquire") {
      const lease = acquireLayoutLock(req.stateDir, {
        mode: req.mode,
        busyTimeoutMs: req.busyTimeoutMs ?? 0,
        createIfMissing: req.createIfMissing ?? true,
      });
      const id = nextId++;
      leases.set(id, lease);
      const stat = NodeFS.lstatSync(secretStoreLockPath(req.stateDir), { bigint: true });
      reply({ ok: true, id, dev: stat.dev.toString(), ino: stat.ino.toString(), mode: Number(stat.mode) & 0o7777 });
    } else if (req.op === "release") {
      const lease = leases.get(req.id);
      if (lease) {
        lease.release();
        leases.delete(req.id);
      }
      reply({ ok: true });
    } else if (req.op === "raw_shared") {
      const lockPath = secretStoreLockPath(req.stateDir);
      const db = new NodeSqlite.DatabaseSync(lockPath);
      db.exec("PRAGMA busy_timeout = 0; BEGIN DEFERRED;");
      db.prepare("SELECT name FROM sqlite_schema LIMIT 1").get();
      const id = nextId++;
      rawDbs.set(id, db);
      reply({ ok: true, id });
    } else if (req.op === "duplicate_open_close") {
      const lockPath = secretStoreLockPath(req.stateDir);
      const fd = NodeFS.openSync(lockPath, "r");
      NodeFS.closeSync(fd);
      reply({ ok: true });
    } else if (req.op === "raw_close") {
      const db = rawDbs.get(req.id);
      if (db) {
        try { db.exec("ROLLBACK"); } catch {}
        db.close();
        rawDbs.delete(req.id);
      }
      reply({ ok: true });
    } else if (req.op === "exit") {
      reply({ ok: true });
      process.exit(0);
    } else {
      reply({ ok: false, error: "unknown_op" });
    }
  } catch (err) {
    reply({
      ok: false,
      name: err?.name,
      reason: err?.reason,
      message: err?.message ?? String(err),
    });
  }
});
reply({ ready: true });
`;

async function spawnLockHelper(fixture: IsolatedHomeFixture): Promise<LockHelperProcess> {
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["--input-type=module", "-e", HELPER_SCRIPT],
    {
      cwd: NodeURL.fileURLToPath(new URL("../../..", import.meta.url)),
      env: fixture.childEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const stderrChunks: string[] = [];
  child.stderr.on("data", (chunk) => stderrChunks.push(String(chunk)));
  const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters: Array<(line: string) => void> = [];
  const buffered: string[] = [];
  rl.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else buffered.push(line);
  });
  const nextLine = () =>
    new Promise<string>((resolve, reject) => {
      if (buffered.length > 0) {
        resolve(buffered.shift()!);
        return;
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        reject(
          new Error(
            `Helper exited before replying (code=${code}, signal=${signal}): ${stderrChunks.join("")}`,
          ),
        );
      };
      child.once("exit", onExit);
      waiters.push((line) => {
        child.off("exit", onExit);
        resolve(line);
      });
    });

  const ready = JSON.parse(await nextLine()) as { ready?: boolean };
  if (ready.ready !== true) {
    throw new Error("Helper did not signal ready");
  }

  const send = async (command: Record<string, unknown>) => {
    child.stdin.write(`${JSON.stringify(command)}\n`);
    return JSON.parse(await nextLine()) as Record<string, unknown>;
  };

  const killAndWait = (signal: NodeJS.Signals) =>
    new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
      (resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve({ code: child.exitCode, signal: child.signalCode });
          return;
        }
        child.once("exit", (code, exitSignal) => resolve({ code, signal: exitSignal }));
        child.kill(signal);
      },
    );

  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await killAndWait("SIGKILL");
    }
    rl.close();
  };

  return { child, send, killAndWait, close };
}

const acquireHelper = (fixture: IsolatedHomeFixture) =>
  Effect.acquireRelease(
    Effect.promise(() => spawnLockHelper(fixture)),
    (helper) => Effect.promise(() => helper.close()),
  );

it.live(
  "shares one descriptor across same-process borrowers and canonical aliases, excludes another process until last release, and demonstrates the POSIX duplicate-close negative control",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-lock-registry-", {
        createStateDir: true,
      });
      const aliasStateDir = NodePath.join(fixture.fixtureRoot, "state-alias");
      NodeFS.symlinkSync(fixture.stateDir, aliasStateDir);
      const helperB = yield* acquireHelper(fixture);

      const statsBefore = getLayoutLockRegistryStatsForTest();
      const lease1 = acquireLayoutLock(fixture.stateDir, {
        mode: "shared",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      try {
        const lease2 = acquireLayoutLock(aliasStateDir, {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: false,
        });
        try {
          const statsBoth = getLayoutLockRegistryStatsForTest();
          assert.equal(statsBoth.openCount - statsBefore.openCount, 1);
          assert.equal(statsBoth.closeCount - statsBefore.closeCount, 0);

          // In-process exclusive conflicts immediately without opening a second handle.
          const conflictError = captureLockError(() =>
            acquireLayoutLock(fixture.stateDir, {
              mode: "exclusive",
              busyTimeoutMs: 0,
              createIfMissing: false,
            }),
          );
          assert.equal(conflictError.reason, "busy");
          assert.equal(getLayoutLockRegistryStatsForTest().openCount - statsBefore.openCount, 1);

          // Closing the second shared lease keeps the underlying handle and POSIX lock alive.
          lease2.release();
          lease2.release(); // idempotent
          assert.equal(getLayoutLockRegistryStatsForTest().closeCount - statsBefore.closeCount, 0);

          // Process B must fail exclusive while lease1 is still held.
          const contended = yield* Effect.promise(() =>
            helperB.send({
              op: "acquire",
              stateDir: fixture.stateDir,
              mode: "exclusive",
              busyTimeoutMs: 0,
              createIfMissing: false,
            }),
          );
          assert.equal(contended.ok, false);
          assert.equal(contended.reason, "busy");

          // Independent process can borrow shared simultaneously.
          const sharedB = yield* Effect.promise(() =>
            helperB.send({
              op: "acquire",
              stateDir: fixture.stateDir,
              mode: "shared",
              busyTimeoutMs: 0,
              createIfMissing: false,
            }),
          );
          assert.equal(sharedB.ok, true);
          yield* Effect.promise(() => helperB.send({ op: "release", id: sharedB.id }));
        } finally {
          lease2.release();
        }
      } finally {
        lease1.release();
      }

      // After A's last release, the single handle closes and B succeeds exclusive.
      assert.equal(getLayoutLockRegistryStatsForTest().closeCount - statsBefore.closeCount, 1);
      const acquiredB = yield* Effect.promise(() =>
        helperB.send({
          op: "acquire",
          stateDir: fixture.stateDir,
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: false,
        }),
      );
      assert.equal(acquiredB.ok, true);
      yield* Effect.promise(() => helperB.send({ op: "release", id: acquiredB.id }));

      // Separate negative control on POSIX: closing a raw duplicate descriptor drops POSIX fcntl locks.
      if (isPosix) {
        const helperA = yield* acquireHelper(fixture);
        const rawShared = yield* Effect.promise(() =>
          helperA.send({ op: "raw_shared", stateDir: fixture.stateDir }),
        );
        assert.equal(rawShared.ok, true);

        const blockedBeforeDup = yield* Effect.promise(() =>
          helperB.send({
            op: "acquire",
            stateDir: fixture.stateDir,
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: false,
          }),
        );
        assert.equal(blockedBeforeDup.ok, false);
        assert.equal(blockedBeforeDup.reason, "busy");

        // Opening and closing a second descriptor for the same inode inside helperA drops its kernel lock.
        const dup = yield* Effect.promise(() =>
          helperA.send({ op: "duplicate_open_close", stateDir: fixture.stateDir }),
        );
        assert.equal(dup.ok, true);

        const prematureExclusive = yield* Effect.promise(() =>
          helperB.send({
            op: "acquire",
            stateDir: fixture.stateDir,
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: false,
          }),
        );
        assert.equal(
          prematureExclusive.ok,
          true,
          "POSIX duplicate open+close must demonstrate premature lock loss in negative control",
        );
        yield* Effect.promise(() => helperB.send({ op: "release", id: prematureExclusive.id }));
        yield* Effect.promise(() => helperA.send({ op: "raw_close", id: rawShared.id }));
      }
    }).pipe(Effect.scoped),
);

it.live(
  "publishes secret-store.lock exclusively under simultaneous first-publication contention and retains one inode with mode 0600",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-lock-pub-", {
        createStateDir: true,
      });
      // createIfMissing: false reports lock_missing without writing anything.
      const missingErr = captureLockError(() =>
        acquireLayoutLock(fixture.stateDir, {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: false,
        }),
      );
      assert.equal(missingErr.reason, "lock_missing");
      assert.deepEqual(NodeFS.readdirSync(fixture.stateDir), []);

      const helperA = yield* acquireHelper(fixture);
      const helperB = yield* acquireHelper(fixture);

      const [resA, resB] = yield* Effect.promise(() =>
        Promise.all([
          helperA.send({
            op: "acquire",
            stateDir: fixture.stateDir,
            mode: "shared",
            busyTimeoutMs: 250,
            createIfMissing: true,
          }),
          helperB.send({
            op: "acquire",
            stateDir: fixture.stateDir,
            mode: "shared",
            busyTimeoutMs: 250,
            createIfMissing: true,
          }),
        ]),
      );

      assert.equal(resA.ok, true, JSON.stringify(resA));
      assert.equal(resB.ok, true, JSON.stringify(resB));
      assert.equal(resA.dev, resB.dev);
      assert.equal(resA.ino, resB.ino);
      if (isPosix) {
        assert.equal(resA.mode, 0o600);
      }

      // No abandoned temp files left behind.
      assert.deepEqual(NodeFS.readdirSync(fixture.stateDir), [SECRET_STORE_LOCK_FILENAME]);

      // Verify SQLite header invariants after both release.
      yield* Effect.promise(() =>
        Promise.all([
          helperA.send({ op: "release", id: resA.id }),
          helperB.send({ op: "release", id: resB.id }),
        ]),
      );
      const db = new NodeSqlite.DatabaseSync(secretStoreLockPath(fixture.stateDir), {
        readOnly: true,
      });
      try {
        const jm = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
        const uv = db.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(jm.journal_mode.toLowerCase(), "delete");
        assert.equal(uv.user_version, 1);
      } finally {
        db.close();
      }
    }).pipe(Effect.scoped),
);

it.live("releases the lock when a holding subprocess exits on SIGTERM or SIGKILL", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-lock-signals-", {
      createStateDir: true,
    });
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const helper = yield* acquireHelper(fixture);
      const acquired = yield* Effect.promise(() =>
        helper.send({
          op: "acquire",
          stateDir: fixture.stateDir,
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: true,
        }),
      );
      assert.equal(acquired.ok, true);

      // Parent fails exclusive while helper lives.
      const busyErr = captureLockError(() =>
        acquireLayoutLock(fixture.stateDir, {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: false,
        }),
      );
      assert.equal(busyErr.reason, "busy");

      // Kill helper with signal and wait for kernel exit.
      yield* Effect.promise(() => helper.killAndWait(signal));

      // Parent now acquires exclusive cleanly.
      const parentLease = acquireLayoutLock(fixture.stateDir, {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: false,
      });
      parentLease.release();
    }
  }).pipe(Effect.scoped),
);

it.effect(
  "refuses local mode conflicts, unsafe lock files, and path replacement without a second open",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-lock-local-", {
        createStateDir: true,
      });
      const statsBefore = getLayoutLockRegistryStatsForTest();
      const exclusive = acquireLayoutLock(fixture.stateDir, {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      try {
        for (const mode of ["shared", "exclusive"] as const) {
          const err = captureLockError(() =>
            acquireLayoutLock(fixture.stateDir, {
              mode,
              busyTimeoutMs: 0,
              createIfMissing: false,
            }),
          );
          assert.equal(err.reason, "busy");
        }
        assert.equal(getLayoutLockRegistryStatsForTest().openCount - statsBefore.openCount, 1);

        // Replace the lock file while the lease is still held.
        const lockPath = secretStoreLockPath(fixture.stateDir);
        const replacementPath = NodePath.join(fixture.fixtureRoot, "replacement.lock");
        const replacementDb = new NodeSqlite.DatabaseSync(replacementPath);
        replacementDb.exec("PRAGMA journal_mode = DELETE; PRAGMA user_version = 1;");
        replacementDb.close();
        NodeFS.chmodSync(replacementPath, 0o600);
        NodeFS.renameSync(replacementPath, lockPath);

        // assertHeld detects identity change and further admission is fenced without opening the new inode.
        const heldErr = captureLockError(() => exclusive.assertHeld(fixture.stateDir));
        assert.equal(heldErr.reason, "unsafe_lock");

        const fencedErr = captureLockError(() =>
          acquireLayoutLock(fixture.stateDir, {
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: false,
          }),
        );
        assert.equal(fencedErr.reason, "unsafe_lock");
        assert.equal(getLayoutLockRegistryStatsForTest().openCount - statsBefore.openCount, 1);
      } finally {
        exclusive.release();
      }

      // Wrong mode and symlink lock paths fail with unsafe_lock.
      if (isPosix) {
        const lockPath = secretStoreLockPath(fixture.stateDir);
        NodeFS.chmodSync(lockPath, 0o644);
        const modeErr = captureLockError(() =>
          acquireLayoutLock(fixture.stateDir, {
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: false,
          }),
        );
        assert.equal(modeErr.reason, "unsafe_lock");

        NodeFS.unlinkSync(lockPath);
        const symlinkTarget = NodePath.join(fixture.fixtureRoot, "real-target");
        NodeFS.writeFileSync(symlinkTarget, "", { mode: 0o600 });
        NodeFS.symlinkSync(symlinkTarget, lockPath);
        const symlinkErr = captureLockError(() =>
          acquireLayoutLock(fixture.stateDir, {
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: false,
          }),
        );
        assert.equal(symlinkErr.reason, "unsafe_lock");
      }
    }).pipe(Effect.scoped),
);

it.effect(
  "classifies legacy, restore journal, layout recovery, sealed, and unsafe layouts strictly",
  () =>
    Effect.gen(function* () {
      const withState = (setup: (stateDir: string, baseDir: string) => void) =>
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* acquireIsolatedHomeFixture("t3-layout-classify-", {
              createStateDir: true,
            });
            setup(fixture.stateDir, fixture.baseDir);
            return classifySecretStoreLayout(fixture.stateDir);
          }),
        );

      // Clean empty legacy home (with or without stray host key) and explicit legacy marker.
      assert.equal((yield* withState(() => {})).status, "legacy");
      assert.equal(
        (yield* withState((stateDir, baseDir) => {
          NodeFS.mkdirSync(NodePath.join(stateDir, "secrets"), { mode: 0o700 });
          NodeFS.mkdirSync(NodePath.join(baseDir, "private-keys"), { mode: 0o700 });
          NodeFS.writeFileSync(
            NodePath.join(baseDir, "private-keys", "server-secret-store-key.v1"),
            "stray",
            { mode: 0o600 },
          );
        })).status,
        "legacy",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            '{"version":1,"phase":"legacy"}\n',
            { mode: 0o600 },
          );
        })).status,
        "legacy",
      );

      // Restore journal takes precedence even when malformed, symlink, directory, or alongside layout recovery.
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "environment-restore-journal.json"),
            "{not json",
          );
          NodeFS.writeFileSync(NodePath.join(stateDir, "secret-store-layout.json.next"), "{}", {
            mode: 0o600,
          });
        })).status,
        "restore_journal",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.symlinkSync(
            "/nonexistent/target",
            NodePath.join(stateDir, "environment-restore-journal.json"),
          );
        })).status,
        "restore_journal",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.mkdirSync(NodePath.join(stateDir, "environment-restore-journal.json"));
        })).status,
        "restore_journal",
      );

      assert.deepEqual(
        yield* withState((stateDir) => {
          NodeFS.writeFileSync(NodePath.join(stateDir, "secret-store-layout.json.next"), "", {
            mode: 0o600,
          });
        }),
        { status: "unsafe_layout", reason: "unexpected_marker_temp" },
      );
      assert.deepEqual(
        yield* withState((stateDir) => {
          NodeFS.mkdirSync(NodePath.join(stateDir, SECRET_STORE_TRANSITION_DIR));
        }),
        { status: "unsafe_layout", reason: "unexpected_artifact" },
      );
      assert.equal(
        (yield* withState((stateDir, baseDir) => {
          seedLayoutKey(baseDir);
          NodeFS.mkdirSync(NodePath.join(stateDir, "secrets"), { mode: 0o700 });
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            JSON.stringify({
              version: 1,
              phase: "upgrade_prepare",
              operationId: "11111111-2222-4333-8444-555555555555",
              keyId: "01234567-89ab-4cde-8123-456789abcdef",
            }) + "\n",
            { mode: 0o600 },
          );
        })).status,
        "layout_recovery",
      );

      assert.equal(
        (yield* withState((stateDir, baseDir) => {
          seedLayoutKey(baseDir);
          NodeFS.writeFileSync(NodePath.join(stateDir, "secret-store-layout.json"), sealedMarker, {
            mode: 0o600,
          });
          NodeFS.writeFileSync(NodePath.join(stateDir, "secrets"), SECRET_STORE_FENCE, {
            mode: 0o600,
          });
          NodeFS.mkdirSync(NodePath.join(stateDir, "secrets-v2"), { mode: 0o700 });
        })).status,
        "v2",
      );

      // Incoherent V2, extra legacy members, duplicate keys, >4 KiB, invalid UTF-8, trailing data -> unsafe_layout.
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(NodePath.join(stateDir, "secret-store-layout.json"), sealedMarker, {
            mode: 0o600,
          });
          NodeFS.mkdirSync(NodePath.join(stateDir, "secrets"), { mode: 0o700 });
          NodeFS.mkdirSync(NodePath.join(stateDir, "secrets-v2"), { mode: 0o700 });
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            JSON.stringify({ version: 1, phase: "legacy", extra: true }) + "\n",
            { mode: 0o600 },
          );
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            '{"version":1,"phase":"legacy","phase":"legacy"}\n',
            { mode: 0o600 },
          );
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            '{"version":1,"phase":"legacy"} trailing',
            { mode: 0o600 },
          );
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            Buffer.from([0x7b, 0xff, 0x7d]),
            { mode: 0o600 },
          );
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            '{"version":1,"phase":"legacy"}' + " ".repeat(4097),
            { mode: 0o600 },
          );
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.mkdirSync(NodePath.join(stateDir, "secrets-v2"), { mode: 0o700 });
        })).status,
        "unsafe_layout",
      );
    }),
);

it.effect(
  "reuses an inherited layout witness in ServerSecretStore without a second open and refuses wrong-home, expired, or fenced witnesses",
  () =>
    Effect.gen(function* () {
      const fixtureA = yield* acquireIsolatedHomeFixture("t3-store-admit-a-", {
        createStateDir: true,
      });
      const fixtureB = yield* acquireIsolatedHomeFixture("t3-store-admit-b-", {
        createStateDir: true,
      });

      const statsBefore = getLayoutLockRegistryStatsForTest();
      // Inherited lease is reused by ServerSecretStore.layer without opening another handle.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
            baseDir: fixtureA.baseDir,
            stateDir: fixtureA.stateDir,
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          yield* Effect.gen(function* () {
            const store = yield* ServerSecretStore.ServerSecretStore;
            yield* store.set("test-secret", new TextEncoder().encode("ok"));
            const read = yield* store.get("test-secret");
            assert.isTrue(Option.isSome(read));
          }).pipe(
            Effect.provide(
              ServerSecretStore.layer.pipe(
                Layer.provide(ServerConfig.layerTest(fixtureA.fixtureRoot, fixtureA.baseDir)),
                Layer.provide(Layer.succeed(SecretStoreAdmission.SecretStoreLayoutLease, lease)),
              ),
            ),
          );
          assert.equal(getLayoutLockRegistryStatsForTest().openCount - statsBefore.openCount, 1);

          // Wrong-home witness fails before accessing fixtureB's secrets directory.
          const wrongHome = yield* Effect.void.pipe(
            Effect.provide(
              ServerSecretStore.layer.pipe(
                Layer.provide(ServerConfig.layerTest(fixtureB.fixtureRoot, fixtureB.baseDir)),
                Layer.provide(Layer.succeed(SecretStoreAdmission.SecretStoreLayoutLease, lease)),
              ),
            ),
            Effect.flip,
          );
          assert.equal(wrongHome._tag, "SecretStoreAdmissionError");
        }),
      );

      // Fenced home refuses ServerSecretStore.layer before creating secrets directory.
      NodeFS.writeFileSync(
        NodePath.join(fixtureB.stateDir, "environment-restore-journal.json"),
        "{}\n",
      );
      const fenced = yield* Effect.void.pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(fixtureB.fixtureRoot, fixtureB.baseDir)),
          ),
        ),
        Effect.flip,
      );
      assert.equal(fenced._tag, "SecretStoreAdmissionError");
      if (fenced._tag === "SecretStoreAdmissionError") {
        assert.equal(fenced.reason, "restore_journal");
      }
      assert.isFalse(NodeFS.existsSync(NodePath.join(fixtureB.stateDir, "secrets")));

      // Expired witness fails before touching records.
      let expiredWitness!: SecretStoreAdmission.SecretStoreLayoutLeaseWitness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          expiredWitness = yield* SecretStoreAdmission.acquireLayoutAdmission({
            baseDir: fixtureA.baseDir,
            stateDir: fixtureA.stateDir,
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: false,
          });
        }),
      );
      const expiredErr = yield* Effect.void.pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(fixtureA.fixtureRoot, fixtureA.baseDir)),
            Layer.provide(
              Layer.succeed(SecretStoreAdmission.SecretStoreLayoutLease, expiredWitness),
            ),
          ),
        ),
        Effect.flip,
      );
      assert.equal(expiredErr._tag, "SecretStoreAdmissionError");
      if (expiredErr._tag === "SecretStoreAdmissionError") {
        assert.equal(expiredErr.reason, "unsafe_lock");
      }

      // Two independent ServerSecretStore.layer builds share one underlying handle on the same inode.
      const statsIndependent = getLayoutLockRegistryStatsForTest();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const cfg = yield* ServerConfig.ServerConfig;
          yield* Layer.build(Layer.fresh(ServerSecretStore.layer));
          yield* Layer.build(Layer.fresh(ServerSecretStore.layer));
          assert.equal(
            getLayoutLockRegistryStatsForTest().openCount - statsIndependent.openCount,
            1,
          );
          assert.isTrue(NodeFS.existsSync(secretStoreLockPath(cfg.stateDir)));
        }).pipe(Effect.provide(ServerConfig.layerTest(fixtureA.fixtureRoot, fixtureA.baseDir))),
      );
      assert.equal(getLayoutLockRegistryStatsForTest().closeCount - statsIndependent.closeCount, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
    ),
);

it.effect(
  "bootstraps a direct fresh ServerSecretStore on an absent state directory and restricts archive staging",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-store-fresh-", {
        createBaseDir: true,
        createStateDir: false,
      });
      assert.isFalse(NodeFS.existsSync(fixture.stateDir));

      const derived = yield* ServerConfig.deriveServerPaths(fixture.baseDir, undefined, {
        baseDirIsExplicit: true,
      });
      const minimalConfig = {
        ...derived,
        baseDir: fixture.baseDir,
        cwd: fixture.fixtureRoot,
      } as ServerConfig.ServerConfig["Service"];

      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* ServerSecretStore.ServerSecretStore;
          yield* store.set("fresh-key", new TextEncoder().encode("value"));
          const read = yield* store.get("fresh-key");
          assert.isTrue(Option.isSome(read));
        }).pipe(
          Effect.provide(
            ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(minimalConfig))),
          ),
        ),
      );
      assert.isTrue(NodeFS.existsSync(secretStoreLockPath(fixture.stateDir)));
      assert.isFalse(NodeFS.existsSync(derived.logsDir));
      assert.isFalse(NodeFS.existsSync(derived.attachmentsDir));

      // Archive staging constructor refuses escaping paths and succeeds inside its verified staging root.
      const stageRoot = NodePath.join(fixture.fixtureRoot, "archive-stage");
      NodeFS.mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
      const escaped = yield* ServerSecretStore.makeForArchiveStagingDirectory({
        archiveStageRoot: stageRoot,
        secretsDir: NodePath.join(fixture.fixtureRoot, "outside-secrets"),
      }).pipe(Effect.flip);
      assert.equal(escaped._tag, "SecretStoreSecureError");

      const stagedStore = yield* ServerSecretStore.makeForArchiveStagingDirectory({
        archiveStageRoot: stageRoot,
        secretsDir: NodePath.join(stageRoot, "userdata", "secrets"),
      });
      yield* stagedStore.set("staged-key", new TextEncoder().encode("staged"));
      assert.isTrue(Option.isSome(yield* stagedStore.get("staged-key")));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
    ),
);

it.effect.runIf(isPosix)(
  "canonicalizes a symlinked state directory while rejecting dangling symlinks and symlinked child markers",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-symlink-state-dir-", {
        createStateDir: false,
      });
      const realStateDir = NodePath.join(fixture.fixtureRoot, "external-userdata");
      NodeFS.mkdirSync(fixture.baseDir, { recursive: true, mode: 0o700 });
      NodeFS.mkdirSync(realStateDir, { recursive: true, mode: 0o700 });
      const canonicalTarget = NodeFS.realpathSync(realStateDir);
      NodeFS.symlinkSync(realStateDir, fixture.stateDir);

      assert.equal(probeStateDirectoryStatus(fixture.stateDir), "directory");
      assert.equal(classifySecretStoreLayout(fixture.stateDir).status, "legacy");
      const lease = acquireLayoutLock(fixture.stateDir, {
        mode: "shared",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      try {
        assert.equal(lease.stateDir, canonicalTarget);
      } finally {
        lease.release();
      }

      // Symlinked child markers inside the canonical state directory remain unsafe_layout.
      const externalMarker = NodePath.join(fixture.fixtureRoot, "marker.json");
      NodeFS.writeFileSync(externalMarker, JSON.stringify({ version: 1, phase: "legacy" }), {
        mode: 0o600,
      });
      NodeFS.symlinkSync(
        externalMarker,
        NodePath.join(canonicalTarget, "secret-store-layout.json"),
      );
      assert.equal(classifySecretStoreLayout(fixture.stateDir).status, "unsafe_layout");
      NodeFS.unlinkSync(NodePath.join(canonicalTarget, "secret-store-layout.json"));

      // A dangling stateDir symlink is not absent; it must refuse as not_directory / unsafe_layout / unsafe_lock.
      const danglingFixture = yield* acquireIsolatedHomeFixture("t3-dangling-state-dir-", {
        createStateDir: false,
      });
      NodeFS.mkdirSync(danglingFixture.baseDir, { recursive: true, mode: 0o700 });
      NodeFS.symlinkSync(
        NodePath.join(danglingFixture.fixtureRoot, "does-not-exist"),
        danglingFixture.stateDir,
      );
      assert.equal(probeStateDirectoryStatus(danglingFixture.stateDir), "not_directory");
      assert.equal(classifySecretStoreLayout(danglingFixture.stateDir).status, "unsafe_layout");
      const danglingLockErr = captureLockError(() =>
        acquireLayoutLock(danglingFixture.stateDir, {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: false,
        }),
      );
      assert.equal(danglingLockErr.reason, "unsafe_lock");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const PUBLICATION_PROBE_SCRIPT = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const cfg = JSON.parse(process.argv[1]);
const origOpenSync = fs.openSync;
const origCloseSync = fs.closeSync;
const origFsyncSync = fs.fsyncSync;
const origLinkSync = fs.linkSync;
const origUnlinkSync = fs.unlinkSync;
const origRenameSync = fs.renameSync;
const origWriteSync = fs.writeSync;
const origReadSync = fs.readSync;

const isTempLockPath = (target) =>
  typeof target === "string" && target.includes(".secret-store.lock.") && target.endsWith(".tmp");
const isFinalLockPath = (target) =>
  typeof target === "string" && target.endsWith("/secret-store.lock");

let createdTempPath = null;
let verifyTempFd = null;
let parentDirFd = null;
const blockForever = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
const emit = (payload) => origWriteSync(1, JSON.stringify(payload) + "\\n");
const waitForParentGo = () => {
  const buf = Buffer.alloc(1);
  origReadSync(0, buf, 0, 1, null);
};

fs.openSync = function (target, ...args) {
  const fd = origOpenSync.call(fs, target, ...args);
  if (isTempLockPath(target)) {
    if (createdTempPath === null) {
      createdTempPath = target;
      if (cfg.mode === "cut" && cfg.cut === "after_temp_create") {
        origCloseSync.call(fs, fd);
        emit({ cut: cfg.cut, tempPath: createdTempPath });
        blockForever();
      }
    } else if (target === createdTempPath) {
      verifyTempFd = fd;
    }
  } else if (typeof target === "string" && target === cfg.canonicalStateDir) {
    parentDirFd = fd;
  }
  return fd;
};

fs.fsyncSync = function (fd) {
  if (fd === verifyTempFd) {
    if (cfg.mode === "cut" && cfg.cut === "before_temp_fsync") {
      emit({ cut: cfg.cut, tempPath: createdTempPath });
      blockForever();
    }
    const result = origFsyncSync.call(fs, fd);
    verifyTempFd = null;
    if (cfg.mode === "cut" && cfg.cut === "after_temp_fsync") {
      emit({ cut: cfg.cut, tempPath: createdTempPath });
      blockForever();
    }
    return result;
  }
  if (fd === parentDirFd) {
    try {
      return origFsyncSync.call(fs, fd);
    } finally {
      parentDirFd = null;
      if (cfg.mode === "cut" && cfg.cut === "after_dir_fsync") {
        emit({ cut: cfg.cut, tempPath: createdTempPath });
        blockForever();
      }
    }
  }
  return origFsyncSync.call(fs, fd);
};

fs.linkSync = function (src, dst) {
  if (isFinalLockPath(dst)) {
    if (cfg.mode === "enotsup") {
      const err = new Error("Operation not supported");
      err.code = "ENOTSUP";
      throw err;
    }
    if (cfg.mode === "barrier_before_link") {
      emit({ barrier: "before_link", tempPath: src });
      waitForParentGo();
    }
    const result = origLinkSync.call(fs, src, dst);
    if (cfg.mode === "replace_after_link") {
      origRenameSync.call(fs, cfg.replacementPath, dst);
      return result;
    }
    if (cfg.mode === "cut" && cfg.cut === "after_link") {
      emit({ cut: cfg.cut, tempPath: src });
      blockForever();
    }
    return result;
  }
  return origLinkSync.call(fs, src, dst);
};

fs.unlinkSync = function (target) {
  const result = origUnlinkSync.call(fs, target);
  if (cfg.mode === "cut" && cfg.cut === "after_temp_unlink" && target === createdTempPath) {
    emit({ cut: cfg.cut, tempPath: createdTempPath });
    blockForever();
  }
  return result;
};

syncBuiltinESMExports();

const { acquireLayoutLock, secretStoreLockPath } = await import(${JSON.stringify(lockModuleUrl)});
try {
  const lease = acquireLayoutLock(cfg.stateDir, {
    mode: "shared",
    busyTimeoutMs: 0,
    createIfMissing: true,
  });
  const stat = fs.lstatSync(secretStoreLockPath(cfg.stateDir), { bigint: true });
  lease.release();
  emit({ ok: true, dev: stat.dev.toString(), ino: stat.ino.toString() });
} catch (err) {
  emit({ ok: false, name: err?.name, reason: err?.reason, message: err?.message ?? String(err) });
}
`;

async function spawnPublicationProbe(
  fixture: IsolatedHomeFixture,
  config: Record<string, unknown>,
) {
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["--input-type=module", "-e", PUBLICATION_PROBE_SCRIPT, JSON.stringify(config)],
    {
      cwd: NodeURL.fileURLToPath(new URL("../../..", import.meta.url)),
      env: fixture.childEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const stderrChunks: string[] = [];
  child.stderr.on("data", (chunk) => stderrChunks.push(String(chunk)));
  const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters: Array<(line: string) => void> = [];
  const buffered: string[] = [];
  rl.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else buffered.push(line);
  });
  const nextMessage = () =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (buffered.length > 0) {
        resolve(JSON.parse(buffered.shift()!) as Record<string, unknown>);
        return;
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        reject(
          new Error(
            `Probe exited before replying (code=${code}, signal=${signal}): ${stderrChunks.join("")}`,
          ),
        );
      };
      child.once("exit", onExit);
      waiters.push((line) => {
        child.off("exit", onExit);
        resolve(JSON.parse(line) as Record<string, unknown>);
      });
    });
  const waitExit = () =>
    new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
      (resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve({ code: child.exitCode, signal: child.signalCode });
          return;
        }
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );
  const killAndWait = async (signal: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
    return waitExit();
  };
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await killAndWait("SIGKILL");
    }
    rl.close();
  };
  return { child, nextMessage, waitExit, killAndWait, close };
}

it.live(
  "refuses post-link replacement when the published inode differs from the synced temp identity",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-lock-postlink-", {
        createStateDir: true,
      });
      const replacementPath = NodePath.join(fixture.fixtureRoot, "postlink-replacement.sqlite");
      const replacementDb = new NodeSqlite.DatabaseSync(replacementPath);
      replacementDb.exec("PRAGMA journal_mode = DELETE; PRAGMA user_version = 1;");
      replacementDb.close();
      if (isPosix) {
        NodeFS.chmodSync(replacementPath, 0o600);
      }

      const probe = yield* Effect.acquireRelease(
        Effect.promise(() =>
          spawnPublicationProbe(fixture, {
            mode: "replace_after_link",
            stateDir: fixture.stateDir,
            canonicalStateDir: NodeFS.realpathSync(fixture.stateDir),
            replacementPath,
          }),
        ),
        (handle) => Effect.promise(() => handle.close()),
      );
      const outcome = yield* Effect.promise(() => probe.nextMessage());
      assert.equal(
        outcome.ok,
        false,
        `expected refusal after post-link replacement: ${JSON.stringify(outcome)}`,
      );
      assert.equal(outcome.reason, "unsafe_lock");
    }).pipe(Effect.scoped),
);

it.live(
  "forces a losing exclusive link (EEXIST) to adopt the winner inode and refuses ENOTSUP hard links without rename fallback",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-lock-eexist-", {
        createStateDir: true,
      });
      const canonicalStateDir = NodeFS.realpathSync(fixture.stateDir);
      const loser = yield* Effect.acquireRelease(
        Effect.promise(() =>
          spawnPublicationProbe(fixture, {
            mode: "barrier_before_link",
            stateDir: fixture.stateDir,
            canonicalStateDir,
          }),
        ),
        (handle) => Effect.promise(() => handle.close()),
      );
      const barrier = yield* Effect.promise(() => loser.nextMessage());
      assert.equal(barrier.barrier, "before_link");
      assert.isString(barrier.tempPath);
      assert.isTrue(NodeFS.existsSync(barrier.tempPath as string));

      // Winner publishes secret-store.lock while loser is paused right before linkSync.
      const winnerHelper = yield* acquireHelper(fixture);
      const winner = yield* Effect.promise(() =>
        winnerHelper.send({
          op: "acquire",
          stateDir: fixture.stateDir,
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: true,
        }),
      );
      assert.equal(winner.ok, true);

      // Resume loser: it hits real kernel EEXIST, unlinks only its own temp, and adopts winner's inode.
      loser.child.stdin.write("g\n");
      const loserResult = yield* Effect.promise(() => loser.nextMessage());
      assert.equal(loserResult.ok, true, JSON.stringify(loserResult));
      assert.equal(loserResult.dev, winner.dev);
      assert.equal(loserResult.ino, winner.ino);
      assert.isFalse(NodeFS.existsSync(barrier.tempPath as string));
      assert.deepEqual(NodeFS.readdirSync(fixture.stateDir), [SECRET_STORE_LOCK_FILENAME]);
      yield* Effect.promise(() => winnerHelper.send({ op: "release", id: winner.id }));

      // ENOTSUP on linkSync returns lock_io with no rename fallback and removes its own temp file.
      const enotsupFixture = yield* acquireIsolatedHomeFixture("t3-lock-enotsup-", {
        createStateDir: true,
      });
      const enotsupProbe = yield* Effect.acquireRelease(
        Effect.promise(() =>
          spawnPublicationProbe(enotsupFixture, {
            mode: "enotsup",
            stateDir: enotsupFixture.stateDir,
            canonicalStateDir: NodeFS.realpathSync(enotsupFixture.stateDir),
          }),
        ),
        (handle) => Effect.promise(() => handle.close()),
      );
      const enotsupResult = yield* Effect.promise(() => enotsupProbe.nextMessage());
      assert.equal(enotsupResult.ok, false);
      assert.equal(enotsupResult.reason, "lock_io");
      assert.deepEqual(NodeFS.readdirSync(enotsupFixture.stateDir), []);
    }).pipe(Effect.scoped),
);

it.live(
  "recovers cleanly after process death at each publication and sync cut without deleting abandoned temp files",
  () =>
    Effect.gen(function* () {
      const cuts = [
        "after_temp_create",
        "before_temp_fsync",
        "after_temp_fsync",
        "after_link",
        "after_temp_unlink",
        "after_dir_fsync",
      ] as const;

      for (const cut of cuts) {
        const fixture = yield* acquireIsolatedHomeFixture(`t3-lock-cut-${cut}-`, {
          createStateDir: true,
        });
        const canonicalStateDir = NodeFS.realpathSync(fixture.stateDir);
        const probe = yield* Effect.acquireRelease(
          Effect.promise(() =>
            spawnPublicationProbe(fixture, {
              mode: "cut",
              cut,
              stateDir: fixture.stateDir,
              canonicalStateDir,
            }),
          ),
          (handle) => Effect.promise(() => handle.close()),
        );
        const reached = yield* Effect.promise(() => probe.nextMessage());
        assert.equal(reached.cut, cut);
        const tempPath = reached.tempPath as string;
        yield* Effect.promise(() => probe.killAndWait("SIGKILL"));

        const lockPath = secretStoreLockPath(fixture.stateDir);
        if (
          cut === "after_temp_create" ||
          cut === "before_temp_fsync" ||
          cut === "after_temp_fsync"
        ) {
          assert.isFalse(NodeFS.existsSync(lockPath), `${cut}: lock must not be published yet`);
          assert.isTrue(NodeFS.existsSync(tempPath), `${cut}: abandoned temp must remain`);
          const tempStatBefore = NodeFS.lstatSync(tempPath, { bigint: true });
          const lease = acquireLayoutLock(fixture.stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          lease.release();
          const lockStatAfter = NodeFS.lstatSync(lockPath, { bigint: true });
          assert.notEqual(lockStatAfter.ino, tempStatBefore.ino, `${cut}: must publish new inode`);
          assert.isTrue(
            NodeFS.existsSync(tempPath),
            `${cut}: recovery must preserve abandoned temp file`,
          );
        } else if (cut === "after_link") {
          assert.isTrue(NodeFS.existsSync(lockPath), "after_link: final lock must exist");
          assert.isTrue(NodeFS.existsSync(tempPath), "after_link: temp link must still exist");
          const lockStatBefore = NodeFS.lstatSync(lockPath, { bigint: true });
          const tempStatBefore = NodeFS.lstatSync(tempPath, { bigint: true });
          assert.equal(lockStatBefore.ino, tempStatBefore.ino, "after_link: must share one inode");
          const lease = acquireLayoutLock(fixture.stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          lease.release();
          assert.equal(NodeFS.lstatSync(lockPath, { bigint: true }).ino, lockStatBefore.ino);
          assert.isTrue(NodeFS.existsSync(tempPath), "after_link: must leave temp link alone");
        } else {
          assert.isTrue(NodeFS.existsSync(lockPath), `${cut}: final lock must exist`);
          assert.isFalse(NodeFS.existsSync(tempPath), `${cut}: temp must be unlinked`);
          const lockStatBefore = NodeFS.lstatSync(lockPath, { bigint: true });
          const lease = acquireLayoutLock(fixture.stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          lease.release();
          assert.equal(NodeFS.lstatSync(lockPath, { bigint: true }).ino, lockStatBefore.ino);
        }
      }
    }).pipe(Effect.scoped),
);

it.effect.each([
  ["leading BOM", '\ufeff{"version":1,"phase":"legacy"}\n'],
  ["incomplete prepare", '{"version":1,"phase":"upgrade_prepare"}\n'],
  ["incomplete commit", '{"version":1,"phase":"downgrade_commit"}\n'],
  ["incomplete legacy cleanup", '{"version":1,"phase":"legacy","cleanupOperationId":"op-1"}\n'],
  ["incomplete V2 cleanup", '{"version":1,"phase":"v2","cleanupOperationId":"op-2"}\n'],
] as const)("classifies a marker with %s as invalid", ([_case, bytes]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-layout-json-", { createStateDir: true });
    NodeFS.writeFileSync(NodePath.join(fixture.stateDir, "secret-store-layout.json"), bytes, {
      mode: 0o600,
    });
    assert.deepEqual(classifySecretStoreLayout(fixture.stateDir), {
      status: "unsafe_layout",
      reason: "invalid_journal",
    });
  }),
);
