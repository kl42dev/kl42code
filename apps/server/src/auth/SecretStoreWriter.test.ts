// @effect-diagnostics nodeBuiltinImport:off - A disposable child holds the real cross-process SQLite writer inode.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  acquireLayoutLocks,
  getLayoutLockRegistryStatsForTest,
  reserveStoreWriter,
  SECRET_STORE_LOCK_FILENAME,
  SECRET_STORE_WRITE_LOCK_FILENAME,
} from "./SecretStoreLock.ts";
import { acquireIsolatedHomeFixture } from "./secretStoreIsolation.testkit.ts";
import { withStoreWriter } from "./SecretStoreWriter.ts";

const withLayout = Effect.fn("test.withWriterLayout")(function* () {
  const fixture = yield* acquireIsolatedHomeFixture("t3-writer-inode-", { createStateDir: true });
  const lease = yield* Effect.acquireRelease(
    Effect.sync(() =>
      acquireLayoutLocks(fixture.stateDir, [], {
        mode: "shared",
        busyTimeoutMs: 0,
        createIfMissing: true,
      }),
    ),
    (lease) => Effect.sync(lease.release),
  );
  return { fixture, layout: { ...lease, baseDir: fixture.baseDir } };
});

it.effect("rejects a writer lock that aliases the held layout inode", () =>
  Effect.gen(function* () {
    const { fixture } = yield* withLayout();
    NodeFS.linkSync(
      NodePath.join(fixture.stateDir, SECRET_STORE_LOCK_FILENAME),
      NodePath.join(fixture.stateDir, SECRET_STORE_WRITE_LOCK_FILENAME),
    );
    expect(() => reserveStoreWriter(fixture.stateDir, () => ({}))).toThrow(
      expect.objectContaining({
        reason: "unsafe_lock",
        message: expect.stringContaining("The writer lock aliases another coordination inode."),
      }),
    );
  }),
);

it.effect("only one local writer handle opens while ordered waiters queue and cancel", () =>
  Effect.gen(function* () {
    const { layout } = yield* withLayout();
    const occupied = yield* Deferred.make<void>();
    const unblock = yield* Deferred.make<void>();
    const order: string[] = [];
    const start = getLayoutLockRegistryStatsForTest().openCount;
    const owner = yield* withStoreWriter(layout, () =>
      Effect.gen(function* () {
        order.push("first");
        yield* Deferred.succeed(occupied, undefined);
        yield* Deferred.await(unblock);
      }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(occupied);
    const waiter = (id: string) =>
      withStoreWriter(layout, () =>
        Effect.sync(() => {
          order.push(id);
        }),
      );
    const second = yield* waiter("second").pipe(Effect.forkChild({ startImmediately: true }));
    const cancelled = yield* waiter("cancelled").pipe(Effect.forkChild({ startImmediately: true }));
    const third = yield* waiter("third").pipe(Effect.forkChild({ startImmediately: true }));
    expect(getLayoutLockRegistryStatsForTest().openCount - start).toBe(1);
    expect(order).toEqual(["first"]);
    yield* Fiber.interrupt(cancelled);
    yield* Deferred.succeed(unblock, undefined);
    yield* Fiber.join(owner);
    yield* Fiber.join(second);
    yield* Fiber.join(third);
    expect(order).toEqual(["first", "second", "third"]);
    expect(getLayoutLockRegistryStatsForTest().openCount - start).toBe(3);
  }),
);

it.live(
  "queues behind an external SQLite writer without giving a local waiter a second handle",
  () =>
    Effect.gen(function* () {
      const { fixture, layout } = yield* withLayout();
      yield* withStoreWriter(layout, () => Effect.void);
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
import { DatabaseSync } from "node:sqlite";
const database = new DatabaseSync(process.argv[1]);
database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
process.stdout.write("locked");
process.stdin.resume();
process.stdin.on("end", () => { database.exec("ROLLBACK"); database.close(); });
`,
          NodePath.join(fixture.stateDir, SECRET_STORE_WRITE_LOCK_FILENAME),
        ],
        {
          cwd: fixture.fixtureRoot,
          env: fixture.childEnv(),
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      const close = new Promise<number | null>((resolve) => child.once("close", resolve));
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          child.stdin.end();
          await close;
        }),
      );
      const locked = new Promise<string>((resolve, reject) => {
        child.stdout.once("data", (bytes: Buffer) => resolve(bytes.toString("utf8")));
        child.once("error", reject);
        child.once("close", () =>
          reject(new Error("Fixture writer exited before acquiring its lock.")),
        );
      });
      expect(yield* Effect.promise(() => locked)).toBe("locked");
      const start = getLayoutLockRegistryStatsForTest().openCount;
      const acquired = yield* Deferred.make<void>();
      const first = yield* withStoreWriter(layout, () =>
        Deferred.succeed(acquired, undefined),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      const second = yield* withStoreWriter(layout, () => Effect.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      expect(getLayoutLockRegistryStatsForTest().openCount - start).toBe(1);
      expect(yield* Deferred.isDone(acquired)).toBe(false);
      child.stdin.end();
      expect(yield* Effect.promise(() => close)).toBe(0);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(yield* Deferred.isDone(acquired)).toBe(true);
    }),
);
