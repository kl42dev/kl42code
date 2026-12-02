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
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { resolveCliAuthConfig } from "../cli/config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
  SECRET_STORE_TRANSITION_DIR,
} from "./secretStoreLayout.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import {
  acquireIsolatedHomeFixture,
  type IsolatedHomeFixture,
} from "./secretStoreIsolation.testkit.ts";

const lockModuleUrl = new URL("./SecretStoreLock.ts", import.meta.url).href;
const currentPlatform = HostProcess.Platform.defaultValue();
const isPosix = currentPlatform === "darwin" || currentPlatform === "linux";

const captureLockError = (fn: () => unknown): SecretStoreLockError => {
  try {
    fn();
  } catch (error) {
    assert.instanceOf(error, SecretStoreLockError);
    return error as SecretStoreLockError;
  }
  assert.fail("Expected SecretStoreLockError");
};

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
  "classifies legacy, restore journal, layout recovery, V2 unsupported, and unsafe layouts strictly",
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
          NodeFS.writeFileSync(NodePath.join(stateDir, "secret-store-layout.json.next"), "{}");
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

      // Layout recovery markers and temp/migrate paths.
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(NodePath.join(stateDir, "secret-store-layout.json.next"), "");
        })).status,
        "layout_recovery",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.mkdirSync(NodePath.join(stateDir, SECRET_STORE_TRANSITION_DIR));
        })).status,
        "layout_recovery",
      );
      for (const phase of [
        "upgrade_prepare",
        "upgrade_commit",
        "downgrade_prepare",
        "downgrade_commit",
      ] as const) {
        assert.equal(
          (yield* withState((stateDir) => {
            NodeFS.writeFileSync(
              NodePath.join(stateDir, "secret-store-layout.json"),
              JSON.stringify({ version: 1, phase }) + "\n",
            );
          })).status,
          "layout_recovery",
        );
      }
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            JSON.stringify({ version: 1, phase: "legacy", cleanupOperationId: "op-1" }) + "\n",
          );
        })).status,
        "layout_recovery",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            JSON.stringify({
              version: 1,
              phase: "v2",
              keyId: "key-1",
              cleanupOperationId: "op-2",
            }) + "\n",
          );
        })).status,
        "layout_recovery",
      );

      // Coherent settled V2 yields unsupported_layout.
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            JSON.stringify({ version: 1, phase: "v2", keyId: "key-1" }) + "\n",
          );
          NodeFS.writeFileSync(NodePath.join(stateDir, "secrets"), "t3-secret-store-v2\n", {
            mode: 0o600,
          });
          NodeFS.mkdirSync(NodePath.join(stateDir, "secrets-v2"), { mode: 0o700 });
        })).status,
        "unsupported_layout",
      );

      // Incoherent V2, extra legacy members, duplicate keys, >4 KiB, invalid UTF-8, trailing data -> unsafe_layout.
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            JSON.stringify({ version: 1, phase: "v2", keyId: "key-1" }) + "\n",
          );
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
          );
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            '{"version":1,"phase":"legacy","phase":"legacy"}\n',
          );
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            '{"version":1,"phase":"legacy"} trailing',
          );
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            Buffer.from([0x7b, 0xff, 0x7d]),
          );
        })).status,
        "unsafe_layout",
      );
      assert.equal(
        (yield* withState((stateDir) => {
          NodeFS.writeFileSync(
            NodePath.join(stateDir, "secret-store-layout.json"),
            '{"version":1,"phase":"legacy"}' + " ".repeat(4097),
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
      NodeFS.writeFileSync(externalMarker, JSON.stringify({ version: 1, phase: "legacy" }));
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

it.effect(
  "uses 250 ms busy_timeout for foreground CLI storage, 0 ms for config preload probes, and explicit 0 ms on the private lock initializer",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-lock-busy-budget-", {
        createStateDir: true,
      });
      const busyTimeouts: number[] = [];
      const initSqlCalls: string[] = [];
      const origExec = NodeSqlite.DatabaseSync.prototype.exec;
      using _execSpy = vi
        .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
        .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
          const match = /PRAGMA busy_timeout = (\d+);/.exec(sql);
          if (match) {
            busyTimeouts.push(Number(match[1]));
          }
          if (sql.includes("PRAGMA journal_mode = DELETE")) {
            initSqlCalls.push(sql);
          }
          return origExec.call(this, sql);
        });

      // Preload probe via resolveCliAuthConfig on a fresh home publishes the lock with explicit
      // 0 ms private initializer timeout and acquires its layout probe with 0 ms.
      busyTimeouts.length = 0;
      initSqlCalls.length = 0;
      yield* resolveCliAuthConfig(
        {
          baseDir: Option.some(fixture.baseDir),
          devUrl: Option.none(),
        },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            fixture.hostLayer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_HOME: fixture.baseDir } })),
          ),
        ),
      );
      assert.isTrue(
        initSqlCalls.length > 0 &&
          initSqlCalls.every((sql) => sql.includes("PRAGMA busy_timeout = 0;")),
        `expected private lock initializer to set PRAGMA busy_timeout = 0 explicitly, saw ${JSON.stringify(initSqlCalls)}`,
      );
      assert.isTrue(
        busyTimeouts.length > 0 && busyTimeouts.every((ms) => ms === 0),
        `settings preload probe and private lock initializer must use 0 ms busy_timeout, saw ${JSON.stringify(busyTimeouts)}`,
      );

      // Foreground standalone ServerSecretStore uses 250 ms.
      busyTimeouts.length = 0;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* ServerSecretStore.ServerSecretStore;
          yield* store.get("missing-key");
        }).pipe(
          Effect.provide(
            ServerSecretStore.layer.pipe(
              Layer.provide(ServerConfig.layerTest(fixture.fixtureRoot, fixture.baseDir)),
            ),
          ),
        ),
      );
      assert.isTrue(
        busyTimeouts.length > 0 && busyTimeouts.every((ms) => ms === 250),
        `expected foreground ServerSecretStore to use 250 ms busy_timeout, saw ${JSON.stringify(busyTimeouts)}`,
      );

      // Foreground Sqlite.layerCliStorage("ordinary") (probe + owned setup + reentry) uses 250 ms.
      busyTimeouts.length = 0;
      yield* Effect.scoped(
        Effect.void.pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("ordinary").pipe(
              Layer.provide(ServerConfig.layerTest(fixture.fixtureRoot, fixture.baseDir)),
            ),
          ),
        ),
      );
      assert.isTrue(
        busyTimeouts.length > 0 && busyTimeouts.every((ms) => ms === 250),
        `expected foreground layerCliStorage to use 250 ms busy_timeout, saw ${JSON.stringify(busyTimeouts)}`,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
    ),
);

it.effect(
  "rejects leading UTF-8 BOM, applies symmetric cleanupOperationId precedence across legacy and V2, and shares the 32-level unambiguous JSON decoder",
  () =>
    Effect.gen(function* () {
      const classifyMarker = (bytes: Buffer | string) =>
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* acquireIsolatedHomeFixture("t3-layout-json-", {
              createStateDir: true,
            });
            NodeFS.writeFileSync(
              NodePath.join(fixture.stateDir, "secret-store-layout.json"),
              bytes,
            );
            return classifySecretStoreLayout(fixture.stateDir).status;
          }),
        );

      // Leading UTF-8 BOM (EF BB BF) is NOT valid RFC 8259 JSON whitespace and must be rejected.
      const bomMarker = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from('{"version":1,"phase":"legacy"}\n', "utf8"),
      ]);
      assert.equal(yield* classifyMarker(bomMarker), "unsafe_layout");

      // Stable legacy and V2 markers carrying cleanupOperationId both take layout_recovery precedence,
      // even when future transition metadata fields are present.
      const legacyCleanupWithMeta = JSON.stringify({
        version: 1,
        phase: "legacy",
        cleanupOperationId: "op-legacy-1",
        updatedAt: "2026-12-01T00:00:00Z",
      });
      const v2CleanupWithMeta = JSON.stringify({
        version: 1,
        phase: "v2",
        cleanupOperationId: "op-v2-1",
        updatedAt: "2026-12-01T00:00:00Z",
      });
      assert.equal(yield* classifyMarker(legacyCleanupWithMeta), "layout_recovery");
      assert.equal(yield* classifyMarker(v2CleanupWithMeta), "layout_recovery");

      // Valid JSON nested beyond 16 levels (up to the shared 32-level cap) within 4 KiB is accepted,
      // while nesting past 32 levels fails as unsafe_layout.
      const nested20 = `${"[".repeat(20)}1${"]".repeat(20)}`;
      const nested35 = `${"[".repeat(35)}1${"]".repeat(35)}`;
      assert.equal(
        yield* classifyMarker(
          `{"version":1,"phase":"v2","cleanupOperationId":"op-deep","meta":${nested20}}`,
        ),
        "layout_recovery",
      );
      assert.equal(
        yield* classifyMarker(
          `{"version":1,"phase":"v2","cleanupOperationId":"op-too-deep","meta":${nested35}}`,
        ),
        "unsafe_layout",
      );
    }),
);
