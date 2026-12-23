// @effect-diagnostics-next-line nodeBuiltinImport:off -- Inspect POSIX directory identity and modes in real-FS tests.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import { assert, expect, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  SkillListOperationsResult,
  SkillOperationId,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import type { LibraryContentDigest } from "@t3tools/contracts/library";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import type { ProvedTarget } from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Journal from "./SkillOperationJournal.ts";
import { pickSkillTreeIdentity } from "./skillIdentity.ts";
import { decodeSkillHistoryCursor, toSkillHistoryResult } from "./skillOperationHistory.ts";
import { encodeSkillTreeArchive } from "./skillTreeArchive.ts";
import { openSkillTreeNative } from "./skillTreeNative.ts";

const nativeEntryIdentity = Effect.fn("SkillOperationJournal.test.nativeEntryIdentity")(function* (
  parentPath: string,
  name: string,
) {
  using lib = openSkillTreeNative(yield* HostProcess.Platform, yield* HostProcess.Architecture);
  const fd = lib.native.openRoot(parentPath);
  try {
    return pickSkillTreeIdentity(lib.native.statAt(fd, name)!);
  } finally {
    lib.native.close(fd);
  }
});

const MiB = 1024 * 1024;
const setup = Layer.provideMerge(
  ServerConfig.layerTest("/fixture", { prefix: "t3-skill-journal-" }),
  NodeServices.layer,
);
const payload = new TextEncoder().encode("previous bytes");
const threeSteps = [0, 1, 2].map((ordinal) => ({
  preimage: `before:${ordinal}`,
  postimage: `after:${ordinal}`,
  undo: payload,
}));
const input = (request = "request", target = "/private/target", session = "session-a") => ({
  issuerSessionId: AuthSessionId.make(session),
  requestId: SkillOperationRequestId.make(request),
  targetIdentity: SkillOperationTargetIdentity.make(target),
  kind: "update" as const,
  preconditionDigest: "a".repeat(64),
  plan: { relativePath: "private/skill", role: "operator" },
  steps: threeSteps,
});

const fixture = Effect.fn("SkillOperationJournal.testFixture")(function* (
  writerWorker = false,
  synchronous: "FULL" | "NORMAL" = "FULL",
  readerWorker = false,
) {
  const { stateDir, dbPath } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(stateDir, { recursive: true });
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* synchronous === "FULL"
        ? sql`PRAGMA synchronous = FULL`
        : sql`PRAGMA synchronous = NORMAL`;
    }),
  ).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath, writerWorker, readerWorker })),
  );
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA journal_mode = WAL`;
    yield* runMigrations();
  }).pipe(Effect.provide(database));
  const layer = Journal.layer.pipe(Layer.provideMerge(database));
  const use = <A, E, R>(program: Effect.Effect<A, E, R>, fileSystem = fs) =>
    program.pipe(
      Effect.provide(Layer.fresh(layer)),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
  const root = path.join(stateDir, "library", "undo", "v1");
  return { dbPath, fs, path, root, stateDir, use };
});

const { SkillOperationJournal } = Journal;

it.effect.each([
  [1, 0, "closed"],
  [2, 1, "continuable"],
  [3, 1, "continuable"],
  [4, 2, "continuable"],
  [5, 2, "continuable"],
  [6, 3, "continuable"],
  [7, 3, "continuable"],
  [8, 3, "finished"],
] as const)("recovers a three-step operation at durable write %s", ([cut, visible, expected]) =>
  Effect.gen(function* () {
    const { fs, path, stateDir, use: open } = yield* fixture();
    const prepared = input();
    const paths = threeSteps.map((_, ordinal) => path.join(stateDir, `fixture-${ordinal}`));
    const writeVisible = (file: string, value: string) =>
      Effect.gen(function* () {
        const handle = yield* fs.open(file, { flag: "w" });
        yield* handle.writeAll(new TextEncoder().encode(value));
        yield* handle.sync;
      }).pipe(Effect.scoped);
    yield* Effect.forEach(paths, (file, ordinal) =>
      writeVisible(file, threeSteps[ordinal]!.preimage),
    );

    let writes = 0;
    const write = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => (writes++ === cut ? Effect.die("injected crash") : effect));
    const crashed = yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const { operation } = yield* write(journal.reserve(prepared));
          for (const [ordinal, step] of threeSteps.entries()) {
            yield* write(writeVisible(paths[ordinal]!, step.postimage));
            yield* write(journal.markStepDone(operation.opId, ordinal));
          }
          yield* write(journal.finish(operation.opId, "applied"));
          yield* write(Effect.void);
        }),
      ),
    ).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(crashed));
    assert.include(String(crashed), "injected crash");

    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const observations = Effect.forEach(paths, (file) => fs.readFileString(file));
          const snapshot = yield* observations;
          const classifications = yield* journal.classifyOnStart(() =>
            observations.pipe(Effect.orElseSucceed(() => null)),
          );
          const operation = yield* journal.findByRequest(
            prepared.issuerSessionId,
            prepared.requestId,
          );
          assert.isDefined(operation);
          assert.deepEqual(yield* observations, snapshot);
          if (expected === "finished") {
            assert.deepEqual(classifications, []);
            assert.equal(operation?.status, "applied");
            return;
          }
          const recovery = classifications[0];
          assert.equal(recovery?.kind, expected);
          if (recovery?.kind === "continuable") {
            assert.equal(recovery.visibleSteps, visible);
            assert.equal(operation?.status, "pending");
            assert.equal(
              operation?.steps.filter((step) => step.state === "done").length,
              Math.floor((cut - 1) / 2),
            );
            assert.deepEqual(
              (yield* journal.readUndo(recovery.operation.opId, "filesystem", "continuation"))
                .preimages,
              [payload, payload, payload],
            );
          } else {
            assert.equal(operation?.status, "conflict");
          }
        }),
      ),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect.each([0, 1, 2, "operation", "v1", "undo", "library", "state"] as const)(
  "reclaims an uncommitted undo directory after a crash syncing %s",
  (cut) =>
    Effect.gen(function* () {
      const { fs, path, root, stateDir, use: open } = yield* fixture();
      const prepared = input();
      const directories = {
        v1: root,
        undo: path.dirname(root),
        library: path.join(stateDir, "library"),
        state: stateDir,
      };
      const fault = FileSystem.make({
        ...fs,
        open: (target, options) =>
          fs.open(target, options).pipe(
            Effect.map((file) => {
              const matches =
                typeof cut === "number"
                  ? path.basename(target) === `${cut}.bin` && options?.flag === "wx"
                  : options?.flag === "r" &&
                    (cut === "operation"
                      ? path.dirname(target) === root
                      : target === directories[cut]);
              if (matches) {
                Object.defineProperty(file, "sync", {
                  value: file.sync.pipe(Effect.andThen(Effect.die("injected crash"))),
                });
              }
              return file;
            }),
          ),
      });
      const crashed = yield* open(
        SkillOperationJournal.use((journal) => journal.reserve(prepared)),
        fault,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(crashed));
      assert.include(String(crashed), "injected crash");
      assert.lengthOf(yield* fs.readDirectory(root), 1);

      yield* open(
        SkillOperationJournal.use((journal) =>
          Effect.gen(function* () {
            assert.isUndefined(
              yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId),
            );
            assert.deepEqual(
              yield* journal.classifyOnStart(() => Effect.die("no reserved operation")),
              [],
            );
            assert.deepEqual(yield* fs.readDirectory(root), []);
            assert.equal((yield* journal.reserve(prepared)).kind, "reserved");
          }),
        ),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect("a failed undo write rolls back its operation and removes the staged bytes", () =>
  Effect.gen(function* () {
    const { fs, path, root, use: open } = yield* fixture();
    const prepared = input();
    const fault = FileSystem.make({
      ...fs,
      open: (target, options) =>
        path.basename(target) === "1.bin" && options?.flag === "wx"
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "open",
                pathOrDescriptor: target,
              }),
            )
          : fs.open(target, options),
    });
    const refusal = yield* open(
      SkillOperationJournal.use((journal) => journal.reserve(prepared)),
      fault,
    ).pipe(Effect.flip);
    assert.propertyVal(refusal, "reason", "undo-unavailable");
    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          assert.isUndefined(
            yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId),
          );
          assert.deepEqual(yield* fs.readDirectory(root), []);
        }),
      ),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("only the issuing session's request key replays its existing operation", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture();
    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const prepared = input();
          const first = yield* journal.reserve(prepared);
          assert.equal(first.kind, "reserved");
          const retry = yield* journal.reserve(prepared);
          assert.equal(retry.kind, "existing");
          assert.equal(retry.operation.opId, first.operation.opId);
          yield* journal.finish(first.operation.opId, "conflict");
          const finished = yield* journal.reserve(prepared);
          assert.equal(finished.kind, "existing");
          assert.equal(finished.operation.status, "conflict");
          const other = yield* journal.reserve(input("request", "/private/target", "session-b"));
          assert.equal(other.kind, "reserved");
          assert.notEqual(other.operation.opId, first.operation.opId);

          const hidden = yield* journal.listHistory({ includePaths: false });
          assert.sameMembers(
            hidden.map(({ opId }) => opId),
            [first.operation.opId, other.operation.opId],
          );
          assert.notInclude(JSON.stringify(hidden), "private");
          assert.notInclude(JSON.stringify(hidden), "session-a");
          assert.include(
            JSON.stringify(yield* journal.listHistory({ includePaths: true })),
            "/private/target",
          );
        }),
      ),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("two SQLite connections racing for one target admit only one operation", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture(true);
    const results = yield* Effect.forEach(
      [input("first"), input("second", "/private/target", "session-b")],
      (prepared) =>
        open(SkillOperationJournal.use((journal) => journal.reserve(prepared))).pipe(Effect.result),
      { concurrency: 2 },
    );
    assert.sameMembers(
      results.map((result) =>
        result._tag === "Success" ? result.success.kind : result.failure.reason,
      ),
      ["reserved", "target-conflict"],
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("step and finish markers can commit with the caller's SQLite writes", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture();
    yield* open(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* SkillOperationJournal;
        const prepared = input();
        const { operation } = yield* journal.reserve(prepared);
        assert.propertyVal(
          yield* journal.markStepDone(operation.opId, 1).pipe(Effect.flip),
          "reason",
          "invalid-transition",
        );
        assert.propertyVal(
          yield* journal.finish(operation.opId, "applied").pipe(Effect.flip),
          "reason",
          "invalid-transition",
        );

        yield* sql`CREATE TABLE fixture_placement (id TEXT PRIMARY KEY)`;
        const publish = Effect.gen(function* () {
          yield* sql`INSERT INTO fixture_placement VALUES ('placement')`;
          yield* journal.markStepDone(operation.opId, 0);
          yield* journal.finish(operation.opId, "partial");
        });
        const durable = NodeSqliteClient.withDurableTransaction(sql);
        const rolledBack = yield* durable(
          publish.pipe(Effect.andThen(Effect.fail("caller aborted"))),
        ).pipe(Effect.flip);
        assert.equal(rolledBack, "caller aborted");
        assert.deepEqual(yield* sql`SELECT id FROM fixture_placement`, []);
        const pending = yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId);
        assert.equal(pending?.status, "pending");
        assert.equal(pending?.steps[0]?.state, "pending");
        yield* durable(publish);
        assert.deepEqual(yield* sql`SELECT id FROM fixture_placement`, [{ id: "placement" }]);
        const { operation: done } = yield* journal.readUndo(operation.opId, "filesystem");
        assert.equal(done.status, "partial");
        assert.equal(done.steps[0]?.state, "done");
      }),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("refuses oversized or impossible reservations before writing any records or files", () =>
  Effect.gen(function* () {
    const { fs, root, use: open } = yield* fixture();
    yield* open(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* Journal.SkillOperationJournal;
        const prepared = input();
        const reserved = (bytes: number) =>
          journal.reserve({
            ...prepared,
            steps: [{ ...threeSteps[0]!, undo: new Uint8Array(bytes) }],
          });
        assert.propertyVal(
          yield* journal.reserve({ ...prepared, steps: [] }).pipe(Effect.flip),
          "reason",
          "invalid-plan",
        );
        assert.propertyVal(
          yield* reserved(16 * MiB + 1).pipe(Effect.flip),
          "reason",
          "undo-capacity",
        );
        assert.isFalse(yield* fs.exists(root));

        // Model a full database restored without its undo files.
        yield* sql`
        WITH RECURSIVE entries(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM entries WHERE i < 16)
        INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
          operation_kind, schema_version, status, precondition_digest, plan_json, preimage_ref,
          reserved_bytes, created_at, finished_at)
        SELECT printf('%032x', i), 'other', 'old:' || i, 'target:' || i, 'update', 1,
          CASE i WHEN 1 THEN 'repair-required' ELSE 'pending' END,
          'fixture', '{}', printf('%032x', i), ${16 * MiB}, 0, CASE i WHEN 1 THEN 0 ELSE NULL END
        FROM entries
      `;
        assert.propertyVal(yield* reserved(1).pipe(Effect.flip), "reason", "undo-capacity");
        assert.isUndefined(
          yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId),
        );
        assert.deepEqual(yield* sql`SELECT COUNT(*) AS count FROM skill_operations`, [
          { count: 16 },
        ]);
        assert.isFalse(yield* fs.exists(root));
      }),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect(
  "evicts old completed history by count and age while keeping pending and repair bytes",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, use: open } = yield* fixture();
      yield* open(
        SkillOperationJournal.use((journal) =>
          Effect.gen(function* () {
            const pending = yield* journal.reserve(input("pending", "/pending"));
            const repair = yield* journal.reserve(input("repair", "/repair"));
            yield* journal.finish(repair.operation.opId, "repair-required");
            const old = yield* journal.reserve(input("old", "/old"));
            yield* journal.finish(old.operation.opId, "conflict");
            yield* TestClock.setTime(1);
            for (let i = 0; i < 100; i++) {
              const { operation } = yield* journal.reserve({
                ...input(`bulk:${i}`, "/completed"),
                steps: [{ ...threeSteps[0]!, undo: null }],
              });
              yield* journal.finish(operation.opId, "conflict");
            }
            assert.lengthOf(yield* journal.listHistory({ includePaths: false }), 102);
            assert.isUndefined(
              yield* journal.findByRequest(old.operation.issuerSessionId, old.operation.requestId),
            );
            yield* TestClock.setTime(31 * 24 * 60 * 60 * 1000);
            const reports = yield* journal.classifyOnStart(() => Effect.succeed(["unknown"]));
            assert.deepEqual(reports, [{ kind: "repair-required", opId: pending.operation.opId }]);
            assert.sameMembers(yield* fs.readDirectory(root), [
              pending.operation.opId,
              repair.operation.opId,
            ]);
            assert.isTrue(yield* fs.exists(path.join(root, repair.operation.opId, "0.bin")));
            assert.lengthOf(yield* journal.listHistory({ includePaths: false }), 2);
          }),
        ),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect("a reservation makes room by evicting completed bytes before its undo write", () =>
  Effect.gen(function* () {
    const { fs, path, root, use: open } = yield* fixture();
    yield* open(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* SkillOperationJournal;
        const old = yield* journal.reserve({
          ...input("old", "/old"),
          steps: [{ ...threeSteps[0]!, undo: new Uint8Array(16 * MiB) }],
        });
        yield* journal.finish(old.operation.opId, "conflict");
        yield* sql`
        WITH RECURSIVE entries(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM entries WHERE i < 15)
        INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
          operation_kind, schema_version, status, precondition_digest, plan_json, preimage_ref,
          reserved_bytes, created_at)
        SELECT printf('%032x', i), 'other', 'old:' || i, 'target:' || i, 'update', 1,
          'pending', 'fixture', '{}', printf('%032x', i), ${16 * MiB}, 0
        FROM entries
      `;
        const newReservation = yield* journal.reserve(input());
        assert.equal(newReservation.kind, "reserved");
        assert.isFalse(yield* fs.exists(path.join(root, old.operation.opId)));
        assert.deepEqual(
          yield* sql`
        SELECT COUNT(*) AS count FROM skill_operation_steps WHERE op_id = ${old.operation.opId}
      `,
          [{ count: 0 }],
        );
        assert.lengthOf(yield* journal.listHistory({ includePaths: false }), 16);
      }),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect.each(["missing store", "changed hash"] as const)(
  "reports undo-unavailable for %s without losing journal history",
  (damage) =>
    Effect.gen(function* () {
      const { fs, path, root, use: open } = yield* fixture();
      const prepared = input();
      const opId = yield* open(
        SkillOperationJournal.use((journal) =>
          Effect.gen(function* () {
            const { operation } = yield* journal.reserve(prepared);
            for (const ordinal of [0, 1, 2]) {
              yield* journal.markStepDone(operation.opId, ordinal);
            }
            yield* journal.finish(operation.opId, "applied");

            const directory = path.join(root, operation.opId);
            const file = path.join(directory, "0.bin");
            assert.equal((yield* fs.stat(directory)).mode & 0o777, 0o700);
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.deepEqual((yield* journal.readUndo(operation.opId, "filesystem")).preimages, [
              payload,
              payload,
              payload,
            ]);
            if (damage === "missing store") {
              yield* fs.remove(path.dirname(root), { recursive: true });
            } else {
              yield* fs.writeFile(file, new Uint8Array(payload.length));
            }
            return operation.opId;
          }),
        ),
      );
      yield* open(
        SkillOperationJournal.use((journal) =>
          Effect.gen(function* () {
            assert.deepEqual(
              yield* journal.classifyOnStart(() => Effect.die("no pending operations")),
              [],
            );
            assert.deepEqual(
              (yield* journal.listHistory({ includePaths: false })).map((record) => record.opId),
              [opId],
            );
            assert.propertyVal(
              yield* journal.readUndo(opId, "filesystem").pipe(Effect.flip),
              "reason",
              "undo-unavailable",
            );
          }),
        ),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect.each([
  ["before:0", "after:1", "before:2"],
  ["after:0", "after:1", "before:2"],
  ["before:0", null, "before:2"],
] as const)("preserves undo evidence for ambiguous observations %j", (images) =>
  Effect.gen(function* () {
    const { fs, path, root, use: open } = yield* fixture();
    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const { operation } = yield* journal.reserve(input());
          assert.deepEqual(yield* journal.classifyOnStart(() => Effect.succeed(images)), [
            { kind: "repair-required", opId: operation.opId },
          ]);
          assert.deepEqual(yield* fs.readFile(path.join(root, operation.opId, "0.bin")), payload);
          assert.propertyVal(
            yield* journal.reserve(input("another")).pipe(Effect.flip),
            "reason",
            "target-conflict",
          );
        }),
      ),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("undo writes leave SQLite available for another writer", () =>
  Effect.gen(function* () {
    const { dbPath, fs, use: open } = yield* fixture();
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const fileSystem = FileSystem.make({
      ...fs,
      open: (target, options) =>
        options?.flag === "wx"
          ? Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(fs.open(target, options)),
            )
          : fs.open(target, options),
    });
    const reservation = yield* open(
      SkillOperationJournal.use((journal) => journal.reserve(input())),
      fileSystem,
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const ordinary = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql.withTransaction(sql`CREATE TABLE fixture_ordinary (id INTEGER)`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })), Effect.exit);
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(reservation);
    assert.isTrue(Exit.isSuccess(ordinary), String(ordinary));
  }).pipe(Effect.provide(setup)),
);

it.effect("reserves on the ordinary NORMAL SQLite writer", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture(false, "NORMAL");
    const { kind } = yield* open(SkillOperationJournal.use((journal) => journal.reserve(input())));
    assert.equal(kind, "reserved");
  }).pipe(Effect.provide(setup)),
);

it.effect.each([1999, 2000])(
  "finish retains its receipt when 100 rows finished at 2000 and now is %s",
  (now) =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const journal = yield* SkillOperationJournal;
          const prepared = input();
          const { operation } = yield* journal.reserve(prepared);
          yield* sql`
        WITH RECURSIVE entries(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM entries WHERE i < 100)
        INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
          operation_kind, schema_version, status, precondition_digest, plan_json, reserved_bytes, created_at, finished_at)
        SELECT replace(printf('%032d', i), '0', 'f'), 'fixture', 'seed:' || i, 'target:' || i,
          'update', 1, 'conflict', 'fixture', '{}', 0, 0, 2000 FROM entries
      `;
          for (const step of operation.steps)
            yield* journal.markStepDone(operation.opId, step.ordinal);
          yield* TestClock.setTime(now);
          yield* journal.finish(operation.opId, "applied");
          assert.equal(
            (yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId))?.opId,
            operation.opId,
          );
          assert.equal((yield* journal.reserve(prepared)).kind, "existing");
          assert.deepEqual(yield* sql`SELECT COUNT(*) AS count FROM skill_operations`, [
            { count: 100 },
          ]);
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect("records a durable step without a separate outcome", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture();
    yield* open(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* SkillOperationJournal;
        const prepared = input();
        const { operation } = yield* journal.reserve(prepared);
        assert.deepEqual(
          yield* sql`SELECT name FROM pragma_table_info('skill_operation_steps') WHERE name = 'outcome'`,
          [],
        );
        yield* journal.markStepDone(operation.opId, 0);
        yield* journal.finish(operation.opId, "partial");
        const found = yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId);
        assert.deepEqual(
          found?.steps.map((step) => step.state),
          ["done", "pending", "pending"],
        );
      }),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("a wrong Undo class touches no undo file", () =>
  Effect.gen(function* () {
    const { fs, use: open } = yield* fixture();
    let touches = 0;
    const store = FileSystem.make({
      ...fs,
      stat: (file) =>
        Effect.sync(() => {
          touches++;
        }).pipe(Effect.andThen(fs.stat(file))),
      readFile: (file) =>
        Effect.sync(() => {
          touches++;
        }).pipe(Effect.andThen(fs.readFile(file))),
    });
    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const { operation } = yield* journal.reserve(input());
          for (const step of operation.steps)
            yield* journal.markStepDone(operation.opId, step.ordinal);
          yield* journal.finish(operation.opId, "applied");
          const denied = yield* Effect.exit(journal.readUndo(operation.opId, "library"));
          assert.equal(touches, 0);
          assert.isTrue(Exit.isFailure(denied));
        }),
      ),
      store,
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("inspects and retires repair while releasing its target and capacity", () =>
  Effect.gen(function* () {
    const { fs, path, root, use: open } = yield* fixture();
    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const { operation } = yield* journal.reserve(input());
          yield* journal.classifyOnStart(() => Effect.succeed(null));
          const hidden = yield* journal.findById(operation.opId, { includePaths: false });
          assert.equal(hidden?.operationClass, "filesystem");
          assert.equal(hidden?.status, "repair-required");
          assert.notInclude(JSON.stringify(hidden), "private");
          const detail = yield* journal.findById(operation.opId, { includePaths: true });
          assert.equal(detail?.targetIdentity, operation.targetIdentity);
          assert.deepEqual(
            detail?.details?.steps.map((step) => step.preimage),
            operation.steps.map((step) => step.preimage),
          );
          assert.deepEqual(
            (yield* journal.readUndo(operation.opId, "filesystem", "repair")).preimages,
            [payload, payload, payload],
          );
          const sql = yield* SqlClient.SqlClient;
          const rolledBack = yield* NodeSqliteClient.withDurableTransaction(sql)(
            journal
              .retireRepair(operation.opId)
              .pipe(Effect.andThen(Effect.fail("rollback repair"))),
          ).pipe(Effect.flip);
          assert.equal(rolledBack, "rollback repair");
          const directory = path.join(root, operation.opId);
          assert.isTrue(yield* fs.exists(directory));
          yield* journal.retireRepair(operation.opId);
          const retired = yield* journal.findById(operation.opId, { includePaths: true });
          assert.equal(retired?.status, "retired");
          assert.equal(retired?.details?.reservedBytes, 0);
          assert.isFalse(yield* fs.exists(directory));
          yield* fs.makeDirectory(directory);
          assert.equal((yield* journal.reserve(input("next"))).kind, "reserved");
          assert.isTrue(yield* fs.exists(directory));
          yield* journal.classifyOnStart(() => Effect.succeed(null));
          assert.isFalse(yield* fs.exists(directory));
        }),
      ),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect(
  "rejects an invalid issuer or changed replay without disclosing the retained operation",
  () =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        SkillOperationJournal.use((journal) =>
          Effect.gen(function* () {
            const prepared = input();
            assert.propertyVal(
              yield* journal
                .reserve({ ...prepared, issuerSessionId: "" as AuthSessionId })
                .pipe(Effect.flip),
              "reason",
              "invalid-plan",
            );
            yield* journal.reserve(prepared);
            for (const changed of [
              { ...prepared, kind: "add-to-library" as const },
              input("request", "/other"),
              { ...prepared, preconditionDigest: "b".repeat(64) },
            ]) {
              assert.propertyVal(
                yield* journal.reserve(changed).pipe(Effect.flip),
                "reason",
                "request-conflict",
              );
            }
            const rows = yield* journal.listHistory({ includePaths: false });
            assert.notInclude(JSON.stringify(rows), "private");
          }),
        ),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect.each(["missing inverse", "done still at preimage", "no observation"] as const)(
  "classifies %s as repair-required",
  (caseName) =>
    Effect.gen(function* () {
      const { fs, path, root, use: open } = yield* fixture();
      yield* open(
        SkillOperationJournal.use((journal) =>
          Effect.gen(function* () {
            const { operation } = yield* journal.reserve(input());
            const directory = path.join(root, operation.opId);
            if (caseName === "done still at preimage")
              yield* journal.markStepDone(operation.opId, 0);
            if (caseName === "missing inverse") yield* fs.remove(path.join(directory, "0.bin"));
            const observations =
              caseName === "no observation"
                ? null
                : [caseName === "missing inverse" ? "after:0" : "before:0", "before:1", "before:2"];
            assert.deepEqual(yield* journal.classifyOnStart(() => Effect.succeed(observations)), [
              { kind: "repair-required", opId: operation.opId },
            ]);
            assert.isTrue(yield* fs.exists(path.join(directory, "1.bin")));
          }),
        ),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect.each(["staging", "writer permit"] as const)(
  "cleans up a reservation interrupted during %s",
  (phase) =>
    Effect.gen(function* () {
      const { fs, path, root, use: open } = yield* fixture();
      const staging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const committing = yield* Deferred.make<void>();
      const fileSystem = FileSystem.make({
        ...fs,
        open: (file, options) =>
          options?.flag === "wx" && path.basename(file) === "0.bin"
            ? Deferred.succeed(staging, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(fs.open(file, options)),
              )
            : fs.open(file, options),
      });
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const prepared = input();
          const tracer = Tracer.make({
            span: (options) => {
              if (options.name === "sql.transaction" && Deferred.isDoneUnsafe(staging)) {
                Deferred.doneUnsafe(committing, Effect.void);
              }
              return new Tracer.NativeSpan(options);
            },
          });
          const reservation = yield* journal
            .reserve(prepared)
            .pipe(Effect.withTracer(tracer), Effect.forkChild);
          yield* Deferred.await(staging);
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder =
            phase === "writer permit"
              ? yield* sql
                  .withTransaction(
                    Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
                  )
                  .pipe(Effect.forkChild)
              : undefined;
          if (holder) {
            yield* Deferred.await(held);
            yield* Deferred.succeed(resume, undefined);
            yield* Deferred.await(committing);
          }
          const interruption = yield* Effect.forkChild(Fiber.interrupt(reservation), {
            startImmediately: true,
          });
          yield* Deferred.succeed(resume, undefined);
          yield* Deferred.succeed(release, undefined);
          if (holder) yield* Fiber.join(holder);
          yield* Fiber.join(interruption);
          const exit = yield* Fiber.await(reservation);
          assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
          assert.isUndefined(
            yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId),
          );
          assert.deepEqual(yield* fs.readDirectory(root), []);
          assert.equal((yield* journal.reserve(input("retry"))).kind, "reserved");
        }),
        fileSystem,
      );
    }).pipe(Effect.provide(setup)),
);

it.effect.each(["request replay", "quota"] as const)(
  "keeps one admission snapshot across history eviction for %s",
  (scenario) =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture(false, "FULL", true);
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const journal = yield* SkillOperationJournal;
          const oldRequest = {
            ...input("oldest", "/oldest"),
            steps: [{ ...threeSteps[0]!, undo: null }],
          };
          const oldest = yield* journal.reserve(oldRequest);
          yield* journal.finish(oldest.operation.opId, "conflict");
          const extra = yield* journal.reserve({
            ...oldRequest,
            requestId: SkillOperationRequestId.make("extra"),
          });

          yield* sql`
          WITH RECURSIVE entries(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM entries WHERE i < 99)
          INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
            operation_kind, schema_version, status, precondition_digest, plan_json, reserved_bytes,
            created_at, finished_at)
          SELECT printf('%032x', i), 'fixture', 'seed:' || i, 'target:' || i,
            'update', 1, 'conflict', 'fixture', '{}', 0, 0, 1 FROM entries
        `;
          if (scenario === "quota") {
            yield* sql`
            UPDATE skill_operations SET reserved_bytes = ${16 * MiB}, preimage_ref = op_id
            WHERE op_id = ${oldest.operation.opId}
          `;
            yield* sql`
            WITH RECURSIVE entries(i) AS (VALUES (100) UNION ALL SELECT i+1 FROM entries WHERE i < 114)
            INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
              operation_kind, schema_version, status, precondition_digest, plan_json, reserved_bytes,
              preimage_ref, created_at)
            SELECT printf('%032x', i), 'fixture', 'protected:' || i, 'target:' || i,
              'update', 1, 'pending', 'fixture', '{}', ${16 * MiB}, printf('%032x', i), 0 FROM entries
          `;
          }
          yield* TestClock.setTime(2);

          const paused = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const boundary =
            scenario === "request replay"
              ? "FROM skill_operation_steps WHERE op_id"
              : "ORDER BY finished_at ASC, op_id ASC";
          const observe: Statement.Transformer = (statement) =>
            statement.compile()[0].includes(boundary)
              ? Deferred.succeed(paused, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.as(statement),
                )
              : Effect.succeed(statement);
          const reservation = yield* journal
            .reserve(scenario === "request replay" ? oldRequest : input())
            .pipe(Effect.provideService(Statement.CurrentTransformer, observe), Effect.forkChild);
          yield* Deferred.await(paused);
          yield* open(
            SkillOperationJournal.use((writer) => writer.finish(extra.operation.opId, "conflict")),
          );
          assert.isUndefined(
            yield* journal.findByRequest(oldRequest.issuerSessionId, oldRequest.requestId),
          );
          yield* Deferred.succeed(resume, undefined);
          const result = yield* Fiber.join(reservation);
          assert.equal(result.kind, scenario === "request replay" ? "existing" : "reserved");
        }),
      );
    }).pipe(Effect.provide(setup)),
);

const admissionOf = (
  claims: ReadonlyArray<Journal.SkillOperationClaim>,
  options: {
    readonly projectId?: ProjectId | null;
    readonly related?: Journal.SkillOperationAdmission["related"];
    readonly checkLive?: Journal.SkillOperationAdmission["checkLive"];
  } = {},
): Journal.SkillOperationAdmission => ({
  projectId: options.projectId ?? null,
  claims,
  ...(options.related === undefined ? {} : { related: options.related }),
  checkLive: options.checkLive ?? Effect.succeed(true),
});

const claim = (
  logicalRootKey: string,
  physicalRootKey: string,
  leafKey: string | null,
): Journal.SkillOperationClaim => ({ logicalRootKey, physicalRootKey, leafKey });

it.effect.each(["pending", "repair-required"] as const)(
  "checks project retirement against a %s operation without changing its claim or archive",
  (status) =>
    Effect.gen(function* () {
      const { fs, path, root, use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const durable = NodeSqliteClient.withDurableTransaction(sql);
          const projectId = ProjectId.make("project-with-debt");
          const admission = admissionOf([claim("logical:debt", "physical:1:2", "copy")], {
            projectId,
          });
          const prepared = input();
          const { operation } = yield* journal.reserve(prepared, admission);
          if (status === "repair-required") {
            yield* journal.finish(operation.opId, status);
          }
          assert.equal(yield* journal.checkProjectRetirement(projectId), status);
          assert.equal(yield* journal.checkProjectRetirement(ProjectId.make("other")), "clear");
          assert.propertyVal(
            yield* durable(journal.retireProjectOperations(projectId)).pipe(
              Effect.asVoid,
              Effect.flip,
            ),
            "reason",
            "target-conflict",
          );
          assert.equal(
            (yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId))?.status,
            status,
          );
          assert.lengthOf(yield* sql`SELECT 1 FROM skill_operation_claims`, 1);
          assert.deepEqual(yield* fs.readFile(path.join(root, operation.opId, "0.bin")), payload);
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "retires only the project's eligible receipts and reclaims their archives after commit",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const durable = NodeSqliteClient.withDurableTransaction(sql);
          const projectId = ProjectId.make("retiring-project");
          const otherProject = ProjectId.make("other-project");
          const statuses = [
            "applied",
            "partial",
            "conflict",
            "retired",
            "other",
            "environment",
          ] as const;
          const records = yield* Effect.forEach(statuses, (status) =>
            Effect.gen(function* () {
              const prepared = input(status, `/target/${status}`);
              const admission = admissionOf([], {
                projectId:
                  status === "other" ? otherProject : status === "environment" ? null : projectId,
              });
              const { operation } = yield* journal.reserve(prepared, admission);
              if (status === "retired") {
                yield* journal.finish(operation.opId, "repair-required");
                yield* journal.retireRepair(operation.opId);
              } else {
                const marked =
                  status === "applied" ? operation.steps.length : status === "partial" ? 1 : 0;
                for (let ordinal = 0; ordinal < marked; ordinal++) {
                  yield* journal.markStepDone(operation.opId, ordinal);
                }
                yield* journal.finish(
                  operation.opId,
                  status === "other" || status === "environment" ? "conflict" : status,
                );
              }
              const finished = yield* journal.findByRequest(
                prepared.issuerSessionId,
                prepared.requestId,
              );
              assert.isDefined(finished);
              return { prepared, admission, status, finished: finished! };
            }),
          );
          const undoSource = records[0]!;
          const restoreRequest = {
            ...input("archive-free-restore", "/target/restore"),
            steps: [{ preimage: "absent", postimage: "restored", undo: null }],
          };
          const restoreAdmission = admissionOf([], {
            projectId,
            related: { purpose: "undo", opId: undoSource.finished.opId },
          });
          const { operation: restored } = yield* journal.reserve(restoreRequest, restoreAdmission);
          yield* journal.markStepDone(restored.opId, 0);
          yield* journal.finish(restored.opId, "applied");
          yield* journal.recordUndo(undoSource.finished.opId, restored.opId);
          records[0] = {
            ...undoSource,
            finished: { ...undoSource.finished, undoneByOpId: restored.opId },
          };
          const before = yield* fs.readDirectory(root);
          assert.lengthOf(before, 5);
          assert.equal(yield* journal.checkProjectRetirement(projectId), "clear");
          assert.propertyVal(
            yield* journal.retireProjectOperations(projectId).pipe(Effect.asVoid, Effect.flip),
            "reason",
            "invalid-transition",
          );
          const rollback = yield* durable(
            Effect.gen(function* () {
              yield* journal.retireProjectOperations(projectId);
              return yield* Effect.fail("rollback retirement");
            }),
          ).pipe(Effect.flip);
          assert.equal(rollback, "rollback retirement");
          assert.sameMembers(yield* fs.readDirectory(root), before);
          for (const { prepared, finished } of records) {
            assert.deepEqual(
              yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId),
              finished,
            );
          }

          yield* TestClock.adjust("1 second");
          const cleanup = yield* durable(
            Effect.gen(function* () {
              const cleanup = yield* journal.retireProjectOperations(projectId);
              assert.sameMembers(yield* fs.readDirectory(root), before);
              return cleanup;
            }),
          );
          assert.sameMembers(yield* fs.readDirectory(root), before);
          if (cleanup === undefined) return assert.fail("Missing project archive cleanup");
          yield* cleanup;
          for (const { prepared, admission, status, finished } of records) {
            const replay = yield* journal.reserve(prepared, admission);
            assert.equal(replay.kind, "existing");
            assert.deepEqual(
              replay.operation,
              status === "other" || status === "environment"
                ? finished
                : { ...finished, status: "retired", reservedBytes: 0, preimageRef: null },
            );
            assert.equal(
              yield* fs.exists(path.join(root, finished.opId)),
              status === "other" || status === "environment",
            );
          }
          const replayedRestore = yield* journal.reserve(restoreRequest, restoreAdmission);
          assert.equal(replayedRestore.kind, "existing");
          assert.deepInclude(replayedRestore.operation, {
            opId: restored.opId,
            status: "retired",
            preimageRef: null,
            reservedBytes: 0,
            undoOfOpId: undoSource.finished.opId,
          });
          assert.isFalse(yield* fs.exists(path.join(root, restored.opId)));
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "the nonwaiting project fence rejects a staged reserve at the writer and releases on failure",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, use: open } = yield* fixture();
      const staging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const fileSystem = FileSystem.make({
        ...fs,
        open: (file, options) =>
          options?.flag === "wx" &&
          path.basename(file) === "0.bin" &&
          !Deferred.isDoneUnsafe(staging)
            ? Deferred.succeed(staging, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(fs.open(file, options)),
              )
            : fs.open(file, options),
      });
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const projectId = ProjectId.make("project-fenced");
          const admission = admissionOf([], { projectId });
          const prepared = input();
          const reserving = yield* journal
            .reserve(prepared, admission)
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(staging);
          assert.equal<unknown>(
            yield* journal
              .withProjectRetirementFence(
                projectId,
                Effect.gen(function* () {
                  assert.equal(yield* journal.checkProjectRetirement(projectId), "clear");
                  const competingDelete = yield* journal
                    .withProjectRetirementFence(projectId, Effect.void)
                    .pipe(Effect.flip);
                  assert.propertyVal(competingDelete, "reason", "target-conflict");
                  yield* Deferred.succeed(resume, undefined);
                  const refused = yield* Fiber.join(reserving);
                  assert.equal(refused._tag, "Failure");
                  if (refused._tag === "Failure")
                    assert.propertyVal(refused.failure, "reason", "target-conflict");
                  assert.isUndefined(
                    yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId),
                  );
                  assert.deepEqual(yield* fs.readDirectory(root), []);
                  const unrelated = yield* journal.reserve(
                    input("unrelated", "/another/target", "session-b"),
                    admissionOf([], { projectId: ProjectId.make("unrelated") }),
                  );
                  assert.equal(unrelated.kind, "reserved");
                  return yield* Effect.fail("delete failed");
                }),
              )
              .pipe(Effect.flip),
            "delete failed",
          );
          assert.equal((yield* journal.reserve(prepared, admission)).kind, "reserved");
        }),
        fileSystem,
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "checks retirement on the writer after a reservation that already entered its commit",
  () =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture(false, "FULL", true);
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const committing = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const reading = yield* Deferred.make<void>();
          const projectId = ProjectId.make("project-committing");
          let admissionChecks = 0;
          const admission = admissionOf([], {
            projectId,
            checkLive: Effect.suspend(() =>
              ++admissionChecks === 1
                ? Effect.succeed(true)
                : Deferred.succeed(committing, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.as(true),
                  ),
            ),
          });
          const reserving = yield* journal.reserve(input(), admission).pipe(Effect.forkChild);
          yield* Deferred.await(committing);
          const checking = yield* journal
            .withProjectRetirementFence(
              projectId,
              Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(journal.checkProjectRetirement(projectId)),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(reading);
          yield* Deferred.succeed(resume, undefined);
          assert.equal((yield* Fiber.join(reserving)).kind, "reserved");
          assert.equal(yield* Fiber.join(checking), "pending");
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect("reads, finishes, and retires rows migrated from 129 without claim metadata", () =>
  Effect.gen(function* () {
    const { stateDir, dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const dbLayer = NodeSqliteClient.layer({ filename: dbPath });
    const pendingId = SkillOperationId.make("1".repeat(32));
    const repairId = SkillOperationId.make("2".repeat(32));
    const appliedId = SkillOperationId.make("3".repeat(32));
    const preimageJson = JSON.stringify({ fingerprint: "before:0", undo: null });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* runMigrations({ toMigrationInclusive: 129 });
      yield* sql`
        INSERT INTO skill_operations (
          op_id, issuer_session_id, request_id, target_identity, operation_kind,
          schema_version, status, precondition_digest, plan_json, reserved_bytes,
          created_at, finished_at
        ) VALUES
          (${pendingId}, 'session-a', 'legacy-pending', '/legacy/pending', 'update', 1, 'pending',
            ${"a".repeat(64)}, '{"legacy":true}', 0, 1, NULL),
          (${repairId}, 'session-a', 'legacy-repair', '/legacy/repair', 'update', 1, 'repair-required',
            ${"a".repeat(64)}, '{"legacy":true}', 0, 2, 3),
          (${appliedId}, 'session-a', 'legacy-applied', '/legacy/applied', 'setup', 1, 'applied',
            ${"a".repeat(64)}, '{"legacy":true}', 0, 4, 5)
      `;
      yield* sql`
        INSERT INTO skill_operation_steps (op_id, ordinal, expected_preimage, expected_postimage, state)
        VALUES
          (${pendingId}, 0, ${preimageJson}, 'after:0', 'pending'),
          (${repairId}, 0, ${preimageJson}, 'after:0', 'done'),
          (${appliedId}, 0, ${preimageJson}, 'after:0', 'done')
      `;
      yield* runMigrations();
    }).pipe(Effect.provide(dbLayer));

    yield* SkillOperationJournal.use((journal) =>
      Effect.gen(function* () {
        const applied = yield* journal.findById(appliedId, { includePaths: true });
        assert.equal(applied?.projectId, null);
        assert.equal(applied?.undoOfOpId, null);
        assert.equal(applied?.repairsOpId, null);
        assert.equal(applied?.undoneByOpId, null);
        assert.equal(applied?.finishDetails, null);
        assert.equal(applied?.details?.steps[0]?.receipt, null);
        assert.propertyVal(
          yield* journal.reserve(input("conflict-pending", "/legacy/pending")).pipe(Effect.flip),
          "reason",
          "target-conflict",
        );
        assert.propertyVal(
          yield* journal.reserve(input("conflict-repair", "/legacy/repair")).pipe(Effect.flip),
          "reason",
          "target-conflict",
        );
        const reports = yield* journal.classifyOnStart(() => Effect.succeed(["before:0"]));
        assert.deepEqual(reports, [{ kind: "closed", opId: pendingId }]);
        yield* journal.retireRepair(repairId);
        assert.equal(
          (yield* journal.findById(repairId, { includePaths: false }))?.status,
          "retired",
        );
        assert.lengthOf(yield* journal.listHistory({ includePaths: false }), 3);
      }),
    ).pipe(Effect.provide(Journal.layer.pipe(Layer.provideMerge(dbLayer))));
  }).pipe(Effect.provide(setup)),
);

it.effect.each([
  {
    name: "setup blocks a leaf on the same root",
    first: claim("logical:root-1", "physical:1:10", null),
    second: claim("logical:root-1", "physical:1:10", "skill-a"),
    expectConflict: true,
  },
  {
    name: "a leaf blocks setup on the same root",
    first: claim("logical:root-1", "physical:1:10", "skill-a"),
    second: claim("logical:root-1", "physical:1:10", null),
    expectConflict: true,
  },
  {
    name: "logical-only match after remount blocks same leaf",
    first: claim("logical:root-1", "physical:1:10", "skill-a"),
    second: claim("logical:root-1", "physical:99:10", "skill-a"),
    expectConflict: true,
  },
  {
    name: "logical-only match after remount blocks setup against leaf",
    first: claim("logical:root-1", "physical:1:10", null),
    second: claim("logical:root-1", "physical:99:10", "skill-a"),
    expectConflict: true,
  },
  {
    name: "physical-only match across projects blocks same leaf",
    first: claim("logical:project-a", "physical:1:10", "skill-a"),
    second: claim("logical:project-b", "physical:1:10", "skill-a"),
    expectConflict: true,
  },
  {
    name: "physical-only match across projects blocks leaf against setup",
    first: claim("logical:project-a", "physical:1:10", "skill-a"),
    second: claim("logical:project-b", "physical:1:10", null),
    expectConflict: true,
  },
  {
    name: "two different leaves of the same root do not overlap",
    first: claim("logical:root-1", "physical:1:10", "skill-a"),
    second: claim("logical:root-1", "physical:1:10", "skill-b"),
    expectConflict: false,
  },
] as const)("claim overlap: $name", ({ first, second, expectConflict }) =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture();
    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const op1 = yield* journal.reserve(
            input("req-1", "/target/first"),
            admissionOf([first], { projectId: ProjectId.make("project-a") }),
          );
          assert.equal(op1.kind, "reserved");
          const result = yield* journal
            .reserve(
              input("req-2", "/target/second", "session-b"),
              admissionOf([second], { projectId: ProjectId.make("project-b") }),
            )
            .pipe(Effect.result);
          if (expectConflict) {
            assert.equal(result._tag, "Failure");
            if (result._tag === "Failure") {
              assert.propertyVal(result.failure, "reason", "target-conflict");
            }
          } else {
            assert.equal(result._tag, "Success");
            if (result._tag === "Success") assert.equal(result.success.kind, "reserved");
          }
        }),
      ),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("two SQLite connections racing on overlapping claims admit only one operation", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture(true);
    const results = yield* Effect.forEach(
      [
        {
          req: input("setup-race", "/target/setup"),
          adm: admissionOf([claim("logical:shared", "physical:1:2", null)]),
        },
        {
          req: input("leaf-race", "/target/leaf", "session-b"),
          adm: admissionOf([claim("logical:other", "physical:1:2", "skill-a")]),
        },
      ],
      ({ req, adm }) =>
        open(SkillOperationJournal.use((journal) => journal.reserve(req, adm))).pipe(Effect.result),
      { concurrency: 2 },
    );
    assert.sameMembers(
      results.map((r) => (r._tag === "Success" ? r.success.kind : r.failure.reason)),
      ["reserved", "target-conflict"],
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("enforces 64-claim and 1024-byte bounds, canonical keys, and live admission guards", () =>
  Effect.gen(function* () {
    const { fs, root, use: open } = yield* fixture();
    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const makeClaims = (count: number) =>
            Array.from({ length: count }, (_, i) =>
              claim(`logical:root-${i}`, `physical:1:${i}`, `leaf-${i}`),
            );
          for (const badAdmission of [
            admissionOf(makeClaims(65)),
            admissionOf([claim("r".repeat(1025), "p:1", null)]),
            admissionOf([claim("l:1", "p".repeat(1025), null)]),
            admissionOf([claim("l:1", "p:1", "é".repeat(513))]),
            admissionOf([claim("bad space", "p:1", null)]),
            admissionOf([claim("café", "p:1", null)]),
            admissionOf([claim("l:1", "p:1", "UpperCase")]),
            admissionOf([claim("l:1", "p:1", "cafe\u0301")]),
            admissionOf([claim("l:1", "p:1", "a/b")]),
            admissionOf([claim("l:1", "p:1", "..")]),
            admissionOf([claim("l:1", "p:1", null), claim("l:1", "p:2", "leaf")]),
            admissionOf([], { projectId: " " as ProjectId }),
            admissionOf([], {
              related: { opId: "not-hex" as SkillOperationId, purpose: "undo" },
            }),
          ]) {
            assert.propertyVal(
              yield* journal.reserve(input("bad", "/bad"), badAdmission).pipe(Effect.flip),
              "reason",
              "invalid-plan",
            );
          }
          assert.isFalse(yield* fs.exists(root));

          // Precheck checkLive false refuses before staging undo bytes.
          assert.propertyVal(
            yield* journal
              .reserve(
                input("dead-pre", "/dead-pre"),
                admissionOf([claim("l:dead", "p:dead", "a")], {
                  checkLive: Effect.succeed(false),
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          assert.isFalse(yield* fs.exists(root));

          // checkLive flipping false between precheck and commit refuses and removes staged undo bytes.
          let liveChecks = 0;
          assert.propertyVal(
            yield* journal
              .reserve(
                input("dead-commit", "/dead-commit"),
                admissionOf([claim("l:flip", "p:flip", "a")], {
                  checkLive: Effect.sync(() => liveChecks++ === 0),
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          assert.equal(liveChecks, 2);
          assert.deepEqual(yield* fs.readDirectory(root), []);

          // Exact 64 claims and exact 1024-byte ASCII root + 1024-byte UTF-8 NFC lowercase leaf succeed.
          const max64 = yield* journal.reserve(
            input("max-64", "/max-64"),
            admissionOf(makeClaims(64)),
          );
          assert.equal(max64.kind, "reserved");
          const maxBytes = yield* journal.reserve(
            input("max-bytes", "/max-bytes"),
            admissionOf([claim("l".repeat(1024), "p".repeat(1024), "é".repeat(512))]),
          );
          assert.equal(maxBytes.kind, "reserved");
        }),
      ),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect.each(["applied", "conflict", "partial", "retired"] as const)(
  "removes active claims atomically on terminal transition %s while keeping them on repair-required",
  (terminal) =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const journal = yield* SkillOperationJournal;
          const durable = NodeSqliteClient.withDurableTransaction(sql);
          const shared = claim("logical:term", "physical:7:7", "skill-x");
          const { operation } = yield* journal.reserve(
            input("first", "/term/first"),
            admissionOf([shared]),
          );
          assert.deepEqual(
            yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${operation.opId}`,
            [{ count: 1 }],
          );

          if (terminal === "applied") {
            for (const step of operation.steps)
              yield* journal.markStepDone(operation.opId, step.ordinal);
          } else if (terminal === "partial") {
            yield* journal.markStepDone(operation.opId, 0);
          } else if (terminal === "retired") {
            yield* journal.finish(operation.opId, "repair-required");
            assert.deepEqual(
              yield* sql<{
                count: number;
              }>`SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${operation.opId}`,
              [{ count: 1 }],
            );
            assert.propertyVal(
              yield* journal
                .reserve(input("blocked", "/term/other"), admissionOf([shared]))
                .pipe(Effect.flip),
              "reason",
              "target-conflict",
            );
          }

          const settle =
            terminal === "retired"
              ? journal.retireRepair(operation.opId)
              : journal.finish(operation.opId, terminal);
          const aborted = yield* durable(settle.pipe(Effect.andThen(Effect.fail("abort")))).pipe(
            Effect.flip,
          );
          assert.equal(aborted, "abort");
          assert.deepEqual(
            yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${operation.opId}`,
            [{ count: 1 }],
          );

          yield* settle;
          assert.deepEqual(
            yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${operation.opId}`,
            [{ count: 0 }],
          );
          const next = yield* journal.reserve(input("next", "/term/next"), admissionOf([shared]));
          assert.equal(next.kind, "reserved");
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "decodes versioned details outside the SQLite writer and never parses plan_json during admission",
  () =>
    Effect.gen(function* () {
      const { dbPath, fs, root, use: open } = yield* fixture(false, "FULL", true);
      const probeDb = new NodeSqlite.DatabaseSync(dbPath);
      probeDb.exec("PRAGMA busy_timeout = 0;");
      const isWriterFree = () => {
        try {
          probeDb.exec("BEGIN IMMEDIATE; ROLLBACK;");
          return true;
        } catch {
          return false;
        }
      };

      try {
        yield* open(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const journal = yield* SkillOperationJournal;
            const durable = NodeSqliteClient.withDurableTransaction(sql);

            // Prove the writer probe genuinely detects a held SQLite write transaction.
            const heldInsideWriter = yield* durable(Effect.sync(() => isWriterFree()));
            assert.isFalse(heldInsideWriter);

            const receipt: Journal.SkillStepReceipt = {
              version: 1,
              kind: "setup",
              parents: [
                { dev: "1", ino: "2" },
                { dev: "1", ino: "3" },
              ],
              alias: null,
            };
            const finishDetails: Journal.SkillFinishDetails = {
              version: 1,
              reason: "partial-setup",
              targets: [
                { ordinal: 0, status: "applied" },
                { ordinal: 1, status: "not-attempted" },
              ],
            };

            // Seed one active op on an unrelated leaf so claim probes run against a non-empty table.
            yield* journal.reserve(
              input("seed-active", "/seed/active"),
              admissionOf([claim("logical:r1", "physical:1:1", "other-leaf")]),
            );

            // Verify claim probes use the covering indexes and admission parses zero JSON inside the writer.
            const claimStatements: Array<{ sql: string; params: ReadonlyArray<unknown> }> = [];
            const recordSql: Statement.Transformer = (statement) => {
              const [text, params] = statement.compile();
              if (
                text.includes("skill_operation_claims") &&
                text.trimStart().startsWith("SELECT")
              ) {
                claimStatements.push({ sql: text, params });
              }
              return Effect.succeed(statement);
            };
            const originalParse = JSON.parse;
            const parseWhileWriterHeld: boolean[] = [];
            const parsedTexts: string[] = [];
            using _parseSpy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
              parseWhileWriterHeld.push(!isWriterFree());
              parsedTexts.push(String(text));
              return originalParse(text, reviver);
            });

            const uniquePlanMarker = "never-parsed-plan-marker";
            const freshReq = {
              ...input("fresh-req", "/fresh/target"),
              plan: { marker: uniquePlanMarker },
            };
            const freshAdmission = admissionOf([claim("logical:r1", "physical:1:1", "fresh-leaf")]);
            const freshRes = yield* journal
              .reserve(freshReq, freshAdmission)
              .pipe(Effect.provideService(Statement.CurrentTransformer, recordSql));
            assert.equal(freshRes.kind, "reserved");
            assert.isAbove(claimStatements.length, 0);
            for (const stmt of claimStatements) {
              const plan = probeDb
                .prepare(`EXPLAIN QUERY PLAN ${stmt.sql}`)
                .all(...(stmt.params as ReadonlyArray<NodeSqlite.SQLInputValue>))
                .map((row) => String((row as { detail: string }).detail));
              assert.isTrue(
                plan.some((line) => line.includes("USING COVERING INDEX skill_operation_claims_")),
                `expected covering index for ${stmt.sql}, got ${plan.join("; ")}`,
              );
            }
            assert.deepEqual(parseWhileWriterHeld, []);

            // Force reserve to discover an existing row INSIDE its durable writer transaction:
            // pause after readonly precheck, commit & finish the same request on another connection
            // with step receipt + finish details, then resume and verify decoding runs AFTER COMMIT/release.
            const racingReq = {
              ...input("race-replay", "/race/replay"),
              plan: { marker: uniquePlanMarker },
            };
            const racingAdmission = admissionOf([claim("logical:r2", "physical:2:2", "leaf-race")]);
            const paused = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            let precheckChecks = 0;
            const pausedAdmission: Journal.SkillOperationAdmission = {
              ...racingAdmission,
              checkLive: Effect.suspend(() =>
                precheckChecks++ === 0
                  ? Deferred.succeed(paused, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                      Effect.as(true),
                    )
                  : Effect.succeed(true),
              ),
            };
            const racingFiber = yield* journal
              .reserve(racingReq, pausedAdmission)
              .pipe(Effect.forkChild);
            yield* Deferred.await(paused);

            yield* open(
              SkillOperationJournal.use((other) =>
                Effect.gen(function* () {
                  const won = yield* other.reserve(racingReq, racingAdmission);
                  assert.equal(won.kind, "reserved");
                  yield* other.markStepDone(won.operation.opId, 0, receipt);
                  yield* other.finish(won.operation.opId, "partial", finishDetails);
                }),
              ),
            );

            parseWhileWriterHeld.length = 0;
            parsedTexts.length = 0;
            yield* Deferred.succeed(resume, undefined);
            const replayed = yield* Fiber.join(racingFiber);
            assert.equal(replayed.kind, "existing");
            assert.deepEqual(replayed.operation.steps[0]?.receipt, receipt);
            assert.deepEqual(replayed.operation.finishDetails, finishDetails);
            // Decoding ran for preimages, receipt, and finish details — every time with the writer free,
            // and never parsed plan_json.
            assert.isAtLeast(parseWhileWriterHeld.length, 5);
            assert.isTrue(parseWhileWriterHeld.every((held) => !held));
            assert.isTrue(parsedTexts.every((text) => !text.includes(uniquePlanMarker)));
            // Abandoned staged undo directory was cleaned up, leaving only the committed ops.
            assert.sameMembers(yield* fs.readDirectory(root), [
              freshRes.operation.opId,
              replayed.operation.opId,
              (yield* journal.findByRequest(
                AuthSessionId.make("session-a"),
                SkillOperationRequestId.make("seed-active"),
              ))!.opId,
            ]);
          }),
        );
      } finally {
        probeDb.close();
      }
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "records step receipts atomically in strict prefix order with idempotent retry and conflict checks",
  () =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const journal = yield* SkillOperationJournal;
          const digest = `sha256:${"c".repeat(64)}`;
          const placementId = "d".repeat(32);
          const receipts: ReadonlyArray<Journal.SkillStepReceipt> = [
            { version: 1, kind: "absent" },
            {
              version: 1,
              kind: "setup",
              parents: [{ dev: "10", ino: "20" }, null],
              alias: { identity: { dev: "10", ino: "21" }, targetDigest: digest },
            },
            { version: 1, kind: "link", identity: { dev: "10", ino: "22" }, literalDigest: digest },
            {
              version: 1,
              kind: "tree",
              identity: { dev: "10", ino: "23" },
              contentModeDigest: digest,
              descriptorDigest: digest,
            },
            { version: 1, kind: "git-exclude", blockPresent: true, ruleDigest: digest },
            { version: 1, kind: "placement-cas", placementId, marker: "active:1" },
          ];
          const sixSteps = receipts.map((_, ordinal) => ({
            preimage: `pre:${ordinal}`,
            postimage: `post:${ordinal}`,
            undo: null,
          }));
          const prepared = { ...input("receipts", "/receipts"), steps: sixSteps };
          const { operation } = yield* journal.reserve(prepared);

          // Out-of-order receipt fails and never writes receipt_json on a pending step.
          assert.propertyVal(
            yield* journal.markStepDone(operation.opId, 1, receipts[1]!).pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          assert.deepEqual(
            yield* sql<{ state: string; receipt_json: string | null }>`
              SELECT state, receipt_json FROM skill_operation_steps
              WHERE op_id = ${operation.opId} AND ordinal = 1
            `,
            [{ state: "pending", receipt_json: null }],
          );

          // Invalid receipts (absolute paths, tree bytes, wrong version, inconsistent git-exclude, bare hex digests) fail at preparation.
          const bareHex = "c".repeat(64);
          for (const badReceipt of [
            { version: 1, kind: "absent", path: "/etc/passwd" },
            { version: 1, kind: "absent", bytes: new Uint8Array(8) },
            { version: 1, kind: "placement-cas", placementId, marker: "/abs/path" },
            { version: 1, kind: "git-exclude", blockPresent: true, ruleDigest: null },
            { version: 2, kind: "absent" },
            {
              version: 1,
              kind: "link",
              identity: { dev: "10", ino: "22" },
              literalDigest: bareHex,
            },
            {
              version: 1,
              kind: "tree",
              identity: { dev: "10", ino: "23" },
              contentModeDigest: bareHex,
            },
            {
              version: 1,
              kind: "setup",
              parents: [],
              alias: { identity: { dev: "10", ino: "21" }, targetDigest: bareHex },
            },
            { version: 1, kind: "git-exclude", blockPresent: true, ruleDigest: bareHex },
          ] as ReadonlyArray<unknown>) {
            assert.propertyVal(
              yield* journal
                .prepareStepReceipt(badReceipt as Journal.SkillStepReceipt)
                .pipe(Effect.flip),
              "reason",
              "invalid-plan",
            );
            assert.propertyVal(
              yield* journal
                .markStepDone(operation.opId, 0, badReceipt as Journal.SkillStepReceipt)
                .pipe(Effect.flip),
              "reason",
              "invalid-plan",
            );
          }

          // Mark step 0 in one single UPDATE statement writing state and receipt_json together.
          const stepUpdates: string[] = [];
          const observeUpdates: Statement.Transformer = (statement) => {
            const [text] = statement.compile();
            if (text.includes("UPDATE skill_operation_steps")) stepUpdates.push(text);
            return Effect.succeed(statement);
          };
          yield* journal
            .markStepDone(operation.opId, 0, receipts[0]!)
            .pipe(Effect.provideService(Statement.CurrentTransformer, observeUpdates));
          assert.lengthOf(stepUpdates, 1);

          // Retry with equal receipt (including different key order) succeeds; incompatible retry fails.
          const reorderedAbsent = {
            kind: "absent",
            version: 1,
          } as unknown as Journal.SkillStepReceipt;
          yield* journal.markStepDone(operation.opId, 0, reorderedAbsent);
          assert.propertyVal(
            yield* journal.markStepDone(operation.opId, 0, receipts[1]!).pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          assert.propertyVal(
            yield* journal.markStepDone(operation.opId, 0).pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // Mark remaining five receipt variants in order and verify full round-trip.
          for (let ordinal = 1; ordinal < receipts.length; ordinal++) {
            yield* journal.markStepDone(operation.opId, ordinal, receipts[ordinal]!);
          }
          const loaded = yield* journal.findById(operation.opId, { includePaths: true });
          assert.deepEqual(
            loaded?.details?.steps.map((step) => step.receipt),
            [...receipts],
          );

          // Unreceipted done step rejects a conflicting receipt on retry, and finished ops reject pending writes.
          const plain = yield* journal.reserve(input("plain-step", "/plain-step"));
          yield* journal.markStepDone(plain.operation.opId, 0);
          assert.propertyVal(
            yield* journal.markStepDone(plain.operation.opId, 0, receipts[0]!).pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          yield* journal.finish(plain.operation.opId, "partial");
          assert.propertyVal(
            yield* journal.markStepDone(plain.operation.opId, 1, receipts[0]!).pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          assert.deepEqual(
            yield* sql<{ state: string; receipt_json: string | null }>`
              SELECT state, receipt_json FROM skill_operation_steps
              WHERE op_id = ${plain.operation.opId} AND ordinal = 1
            `,
            [{ state: "pending", receipt_json: null }],
          );
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "records bounded finish details without touching pending steps and exposes them in history",
  () =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const journal = yield* SkillOperationJournal;

          // Legacy finish without details stores NULL.
          const plain = yield* journal.reserve(input("no-details", "/no-details"));
          yield* journal.finish(plain.operation.opId, "conflict");
          assert.deepEqual(
            yield* sql<{ finish_details_json: string | null }>`
            SELECT finish_details_json FROM skill_operations WHERE op_id = ${plain.operation.opId}
          `,
            [{ finish_details_json: null }],
          );

          // Partial finish with target dispositions distinguishes failed target from unattempted target.
          const multi = yield* journal.reserve(input("with-details", "/private/multi"));
          yield* journal.markStepDone(multi.operation.opId, 0, { version: 1, kind: "absent" });
          const details: Journal.SkillFinishDetails = {
            version: 1,
            reason: "changed-copy",
            targets: [
              { ordinal: 0, status: "applied" },
              { ordinal: 1, status: "conflict", reason: "changed-copy" },
              { ordinal: 2, status: "not-attempted" },
            ],
          };
          for (const badDetails of [
            {
              version: 1,
              targets: Array.from({ length: 65 }, (_, ordinal) => ({
                ordinal: ordinal % 64,
                status: "applied" as const,
              })),
            },
            {
              version: 1,
              targets: [
                { ordinal: 0, status: "applied" as const },
                { ordinal: 0, status: "conflict" as const },
              ],
            },
            {
              version: 1,
              targets: Array.from({ length: 64 }, (_, ordinal) => ({
                ordinal,
                status: "repair-required" as const,
                reason: "r".repeat(128),
              })),
            },
            { ...details, extraPath: "/private/leak" },
          ] as ReadonlyArray<unknown>) {
            assert.propertyVal(
              yield* journal
                .finish(multi.operation.opId, "partial", badDetails as Journal.SkillFinishDetails)
                .pipe(Effect.flip),
              "reason",
              "invalid-plan",
            );
          }

          yield* journal.finish(multi.operation.opId, "partial", details);
          // Same-status retry with identical details observes it; mismatched or omitted details fail.
          yield* journal.finish(multi.operation.opId, "partial", details);
          assert.propertyVal(
            yield* journal.finish(multi.operation.opId, "partial").pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          assert.propertyVal(
            yield* journal
              .finish(multi.operation.opId, "partial", { version: 1, targets: [] })
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // Pending steps stayed untouched.
          assert.deepEqual(
            yield* sql<{ ordinal: number; state: string; receipt_json: string | null }>`
            SELECT ordinal, state, receipt_json FROM skill_operation_steps
            WHERE op_id = ${multi.operation.opId} AND ordinal > 0 ORDER BY ordinal
          `,
            [
              { ordinal: 1, state: "pending", receipt_json: null },
              { ordinal: 2, state: "pending", receipt_json: null },
            ],
          );

          // Redacted history exposes finishDetails (failed vs unattempted) without leaking paths or session IDs.
          const hiddenHistory = yield* journal.listHistory({ includePaths: false });
          assert.notInclude(JSON.stringify(hiddenHistory), "private");
          assert.notInclude(JSON.stringify(hiddenHistory), "session-a");
          const entry = hiddenHistory.find((item) => item.opId === multi.operation.opId);
          assert.deepEqual(entry?.finishDetails, details);
          assert.deepEqual(
            (yield* journal.findById(multi.operation.opId, { includePaths: false }))?.finishDetails,
            details,
          );

          // Maximum 64 targets within 8192 bytes succeeds.
          const maxOp = yield* journal.reserve(input("max-targets", "/max-targets"));
          const max64Details: Journal.SkillFinishDetails = {
            version: 1,
            targets: Array.from({ length: 64 }, (_, ordinal) => ({
              ordinal,
              status: ordinal === 0 ? "conflict" : "not-attempted",
            })),
          };
          yield* journal.finish(maxOp.operation.opId, "conflict", max64Details);
          assert.lengthOf(
            (yield* journal.findById(maxOp.operation.opId, { includePaths: false }))?.finishDetails
              ?.targets ?? [],
            64,
          );
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "recordUndo enforces exact relation, runs in caller durable transaction without file I/O, and pins eviction",
  () =>
    Effect.gen(function* () {
      const { fs, use: open } = yield* fixture();
      let fsCalls = 0;
      const countFs = FileSystem.make({
        ...fs,
        open: (file, options) => {
          fsCalls++;
          return fs.open(file, options);
        },
        readFile: (file) => {
          fsCalls++;
          return fs.readFile(file);
        },
        stat: (file) => {
          fsCalls++;
          return fs.stat(file);
        },
        remove: (file, options) => {
          fsCalls++;
          return fs.remove(file, options);
        },
      });
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const journal = yield* SkillOperationJournal;
          const durable = NodeSqliteClient.withDurableTransaction(sql);
          const projectId = ProjectId.make("project-1");
          const rootClaim = claim("logical:proj-1", "physical:5:5", null);
          const oneStep = [{ preimage: "before:0", postimage: "after:0", undo: payload }];

          const orig = yield* journal.reserve(
            { ...input("orig", "/setup/orig"), kind: "setup", steps: oneStep },
            admissionOf([rootClaim], { projectId }),
          );
          yield* journal.markStepDone(orig.operation.opId, 0, {
            version: 1,
            kind: "setup",
            parents: [{ dev: "5", ino: "6" }],
            alias: null,
          });
          yield* journal.finish(orig.operation.opId, "applied");

          // Unrelated op cannot be recorded as undo of orig.
          const unrelated = yield* journal.reserve(
            { ...input("unrelated", "/setup/unrelated"), kind: "setup", steps: oneStep },
            admissionOf([], { projectId }),
          );
          yield* journal.markStepDone(unrelated.operation.opId, 0);
          yield* journal.finish(unrelated.operation.opId, "applied");
          assert.propertyVal(
            yield* journal
              .recordUndo(orig.operation.opId, unrelated.operation.opId)
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // Wrong projectId on undo admission is refused.
          assert.propertyVal(
            yield* journal
              .reserve(
                { ...input("wrong-proj", "/setup/undo-bad"), kind: "setup", steps: oneStep },
                admissionOf([rootClaim], {
                  projectId: ProjectId.make("project-2"),
                  related: { opId: orig.operation.opId, purpose: "undo" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // First inverse that fails as conflict leaves original un-reversed and allows a second inverse.
          const failedUndo = yield* journal.reserve(
            { ...input("undo-1", "/setup/undo-1"), kind: "setup", steps: oneStep },
            admissionOf([rootClaim], {
              projectId,
              related: { opId: orig.operation.opId, purpose: "undo" },
            }),
          );
          // Pending inverse cannot be recorded yet; concurrent second undo is blocked.
          assert.propertyVal(
            yield* journal
              .recordUndo(orig.operation.opId, failedUndo.operation.opId)
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          assert.propertyVal(
            yield* journal
              .reserve(
                { ...input("undo-concurrent", "/setup/undo-c"), kind: "setup", steps: oneStep },
                admissionOf([], {
                  projectId,
                  related: { opId: orig.operation.opId, purpose: "undo" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "target-conflict",
          );
          yield* journal.finish(failedUndo.operation.opId, "conflict");
          assert.propertyVal(
            yield* journal
              .recordUndo(orig.operation.opId, failedUndo.operation.opId)
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // Fill history to 100 terminal rows with orig as the oldest to prove eviction pinning during undo.
          yield* TestClock.setTime(100);
          yield* sql`
          WITH RECURSIVE entries(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM entries WHERE i < 98)
          INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
            operation_kind, schema_version, status, precondition_digest, plan_json, reserved_bytes,
            created_at, finished_at)
          SELECT printf('%032x', i + 1000), 'fixture', 'fill:' || i, 'fill:' || i,
            'update', 1, 'conflict', ${"a".repeat(64)}, '{}', 0, 10, 50 FROM entries
        `;

          const inverse = yield* journal.reserve(
            { ...input("undo-2", "/setup/undo-2"), kind: "setup", steps: oneStep },
            admissionOf([rootClaim], {
              projectId,
              related: { opId: orig.operation.opId, purpose: "undo" },
            }),
          );
          assert.equal(inverse.operation.undoOfOpId, orig.operation.opId);

          const preparedUndoReceipt = yield* journal.prepareStepReceipt({
            version: 1,
            kind: "absent",
          });
          const preparedUndoDetails = yield* journal.prepareFinishDetails({
            version: 1,
            targets: [{ ordinal: 0, status: "applied" }],
          });
          const settleInverse = Effect.gen(function* () {
            yield* journal.markStepDone(inverse.operation.opId, 0, preparedUndoReceipt);
            yield* journal.finish(inverse.operation.opId, "applied", preparedUndoDetails);
            yield* journal.recordUndo(orig.operation.opId, inverse.operation.opId);
          });

          // Caller rollback reverts marker, finish, claim removal, and undone_by_op_id together.
          assert.equal(
            yield* durable(settleInverse.pipe(Effect.andThen(Effect.fail("rollback undo")))).pipe(
              Effect.flip,
            ),
            "rollback undo",
          );
          assert.equal(
            (yield* journal.findById(orig.operation.opId, { includePaths: false }))?.undoneByOpId,
            null,
          );
          assert.equal(
            (yield* journal.findById(inverse.operation.opId, { includePaths: false }))?.status,
            "pending",
          );

          // Commit inside caller's durable transaction performs zero undo-file I/O inside the transaction.
          fsCalls = 0;
          let fsCallsInsideTx = -1;
          yield* durable(
            settleInverse.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  fsCallsInsideTx = fsCalls;
                }),
              ),
            ),
          );
          assert.equal(fsCallsInsideTx, 0);
          assert.equal(
            (yield* journal.findById(orig.operation.opId, { includePaths: false }))?.undoneByOpId,
            inverse.operation.opId,
          );
          // Idempotent retry succeeds; a second undo reservation or direct recordUndo for a second applied inverse is refused.
          yield* journal.recordUndo(orig.operation.opId, inverse.operation.opId);
          const secondInverseId = SkillOperationId.make("e".repeat(32));
          yield* sql`
          INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
            operation_kind, schema_version, status, precondition_digest, plan_json, reserved_bytes,
            created_at, finished_at, project_id, undo_of_op_id)
          VALUES (${secondInverseId}, 'session-a', 'undo-seeded', '/setup/undo-seeded',
            'setup', 1, 'applied', ${"a".repeat(64)}, '{}', 0, 101, 102, ${projectId}, ${orig.operation.opId})
        `;
          yield* sql`
          INSERT INTO skill_operation_steps (op_id, ordinal, expected_preimage, expected_postimage, state)
          VALUES (${secondInverseId}, 0, ${JSON.stringify({ fingerprint: "before:0", undo: null })}, 'after:0', 'done')
        `;
          assert.propertyVal(
            yield* journal.recordUndo(orig.operation.opId, secondInverseId).pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          assert.equal(
            (yield* journal.findById(orig.operation.opId, { includePaths: false }))?.undoneByOpId,
            inverse.operation.opId,
          );
          // Replaying an existing request with mismatched or omitted admission metadata returns request-conflict.
          assert.propertyVal(
            yield* journal
              .reserve(
                { ...input("undo-2", "/setup/undo-2"), kind: "setup", steps: oneStep },
                admissionOf([rootClaim], {
                  projectId: ProjectId.make("project-2"),
                  related: { opId: orig.operation.opId, purpose: "undo" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "request-conflict",
          );
          assert.propertyVal(
            yield* journal
              .reserve({ ...input("undo-2", "/setup/undo-2"), kind: "setup", steps: oneStep })
              .pipe(Effect.flip),
            "reason",
            "request-conflict",
          );
          assert.propertyVal(
            yield* journal
              .reserve(
                { ...input("undo-3", "/setup/undo-3"), kind: "setup", steps: oneStep },
                admissionOf([rootClaim], {
                  projectId,
                  related: { opId: orig.operation.opId, purpose: "undo" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          // Self-undo and unknown IDs fail.
          assert.propertyVal(
            yield* journal.recordUndo(orig.operation.opId, orig.operation.opId).pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // Repair admission refuses non-repair-required targets (applied op cannot be repaired).
          assert.propertyVal(
            yield* journal
              .reserve(
                { ...input("repair-applied", "/repair/applied-child"), steps: oneStep },
                admissionOf([rootClaim], {
                  projectId,
                  related: { opId: orig.operation.opId, purpose: "repair" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
        }),
        countFs,
      );
    }).pipe(Effect.provide(setup)),
);

it.effect("preserves an Undo request identity after its source operation is evicted", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture();
    yield* open(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* SkillOperationJournal;
        const durable = NodeSqliteClient.withDurableTransaction(sql);
        const oneStep = [{ preimage: "before", postimage: "after", undo: null }];
        const rootClaim = claim("logical:env-setup", "physical:9:1", null);

        yield* TestClock.adjust("1000 millis");
        const orig = yield* journal.reserve(
          { ...input("setup-orig", "/setup/env-orig"), kind: "setup", steps: oneStep },
          admissionOf([rootClaim]),
        );
        yield* journal.markStepDone(orig.operation.opId, 0);
        yield* journal.finish(orig.operation.opId, "applied");

        yield* TestClock.adjust("1000 millis");
        const undoReq = {
          ...input("setup-undo", "/setup/env-undo"),
          kind: "setup" as const,
          steps: oneStep,
        };
        const undoAdmission = admissionOf([rootClaim], {
          related: { opId: orig.operation.opId, purpose: "undo" },
        });
        const inverse = yield* journal.reserve(undoReq, undoAdmission);
        yield* durable(
          Effect.gen(function* () {
            yield* journal.markStepDone(inverse.operation.opId, 0);
            yield* journal.finish(inverse.operation.opId, "applied");
            yield* journal.recordUndo(orig.operation.opId, inverse.operation.opId);
          }),
        );

        const beforeEviction = yield* journal.reserve(undoReq, undoAdmission);
        assert.equal(beforeEviction.kind, "existing");
        assert.equal(beforeEviction.operation.opId, inverse.operation.opId);

        // Advance to the original's 30-day cutoff while the inverse is still 1s inside retention.
        yield* TestClock.adjust(`${30 * 24 * 60 * 60 * 1000 - 1000} millis`);
        yield* journal.reserve(input("evict-trigger", "/setup/evict-trigger"));

        assert.isUndefined(yield* journal.findById(orig.operation.opId, { includePaths: false }));
        const retained = yield* journal.findByRequest(undoReq.issuerSessionId, undoReq.requestId);
        assert.isDefined(retained);
        assert.equal(retained?.opId, inverse.operation.opId);
        assert.equal(retained?.undoOfOpId, null);
        assert.equal(retained?.preconditionDigest, undoReq.preconditionDigest);

        // Exact retry still replays existing; dropping or changing the relation refuses request-conflict.
        const exactRetry = yield* journal.reserve(undoReq, undoAdmission);
        assert.equal(exactRetry.kind, "existing");
        assert.equal(exactRetry.operation.opId, inverse.operation.opId);
        assert.equal(exactRetry.operation.preconditionDigest, undoReq.preconditionDigest);
        assert.propertyVal(
          yield* journal.reserve(undoReq, admissionOf([rootClaim])).pipe(Effect.flip),
          "reason",
          "request-conflict",
        );
        assert.propertyVal(
          yield* journal.reserve(undoReq).pipe(Effect.flip),
          "reason",
          "request-conflict",
        );
        assert.propertyVal(
          yield* journal
            .reserve(
              undoReq,
              admissionOf([rootClaim], {
                related: { opId: SkillOperationId.make("f".repeat(32)), purpose: "undo" },
              }),
            )
            .pipe(Effect.flip),
          "reason",
          "request-conflict",
        );
      }),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect(
  "encodes receipts and finish details outside any SQLite writer, including on the atomic settlement path",
  () =>
    Effect.gen(function* () {
      const { dbPath, use: open } = yield* fixture(false, "FULL", true);
      const probeDb = new NodeSqlite.DatabaseSync(dbPath);
      probeDb.exec("PRAGMA busy_timeout = 0;");
      const isWriterFree = () => {
        try {
          probeDb.exec("BEGIN IMMEDIATE; ROLLBACK;");
          return true;
        } catch {
          return false;
        }
      };

      try {
        yield* open(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const journal = yield* SkillOperationJournal;
            const durable = NodeSqliteClient.withDurableTransaction(sql);
            const oneStep = [{ preimage: "before", postimage: "after", undo: null }];
            const rootClaim = claim("logical:encode-root", "physical:11:1", null);
            const readWhileWriterHeld: boolean[] = [];
            const receiptValue: Journal.SkillStepReceipt = {
              version: 1,
              kind: "link",
              identity: { dev: "11", ino: "22" },
              literalDigest: `sha256:${"e".repeat(64)}`,
            };
            const finishDetailsValue: Journal.SkillFinishDetails = {
              version: 1,
              reason: "settled-cleanly",
              targets: [{ ordinal: 0, status: "applied" }],
            };
            const receipt: Journal.SkillStepReceipt = {
              version: 1,
              kind: "link",
              literalDigest: receiptValue.literalDigest,
              get identity() {
                readWhileWriterHeld.push(!isWriterFree());
                return receiptValue.identity;
              },
            };
            const finishDetails: Journal.SkillFinishDetails = {
              version: 1,
              reason: "settled-cleanly",
              get targets() {
                readWhileWriterHeld.push(!isWriterFree());
                return finishDetailsValue.targets;
              },
            };

            const orig = yield* journal.reserve(
              { ...input("encode-orig", "/encode/orig"), kind: "setup", steps: oneStep },
              admissionOf([rootClaim]),
            );
            const originalStringify = JSON.stringify;
            const encodeWhileWriterHeld: boolean[] = [];
            using _stringifySpy = vi
              .spyOn(JSON, "stringify")
              .mockImplementation((value, replacer, space) => {
                encodeWhileWriterHeld.push(!isWriterFree());
                return originalStringify(value, replacer as never, space);
              });

            // Standalone calls validate and encode before opening their own writer.
            yield* journal.markStepDone(orig.operation.opId, 0, receipt);
            yield* journal.finish(orig.operation.opId, "applied", finishDetails);
            assert.isAtLeast(readWhileWriterHeld.length, 2);
            assert.isTrue(readWhileWriterHeld.every((held) => !held));
            assert.equal(encodeWhileWriterHeld.length, 2);
            assert.deepEqual(encodeWhileWriterHeld, [false, false]);

            // Atomic caller-owned durable transaction path: prepare outside any writer,
            // refuse unprepared/prepare calls inside the writer with zero field reads or encodes,
            // and settle prepared values with zero further field reads or encodes under the writer.
            const inverse = yield* journal.reserve(
              { ...input("encode-undo", "/encode/undo"), kind: "setup", steps: oneStep },
              admissionOf([rootClaim], {
                related: { opId: orig.operation.opId, purpose: "undo" },
              }),
            );
            readWhileWriterHeld.length = 0;
            encodeWhileWriterHeld.length = 0;
            const preparedReceipt = yield* journal.prepareStepReceipt(receipt);
            const preparedDetails = yield* journal.prepareFinishDetails(finishDetails);
            assert.isAtLeast(readWhileWriterHeld.length, 2);
            assert.isTrue(readWhileWriterHeld.every((held) => !held));
            assert.deepEqual(encodeWhileWriterHeld, [false, false]);

            readWhileWriterHeld.length = 0;
            encodeWhileWriterHeld.length = 0;
            yield* durable(
              Effect.gen(function* () {
                assert.propertyVal(
                  yield* journal.prepareStepReceipt(receipt).pipe(Effect.flip),
                  "reason",
                  "invalid-transition",
                );
                assert.propertyVal(
                  yield* journal.prepareFinishDetails(finishDetails).pipe(Effect.flip),
                  "reason",
                  "invalid-transition",
                );
                assert.propertyVal(
                  yield* journal.markStepDone(inverse.operation.opId, 0, receipt).pipe(Effect.flip),
                  "reason",
                  "invalid-transition",
                );
                assert.propertyVal(
                  yield* journal
                    .finish(inverse.operation.opId, "applied", finishDetails)
                    .pipe(Effect.flip),
                  "reason",
                  "invalid-transition",
                );
                yield* journal.markStepDone(inverse.operation.opId, 0, preparedReceipt);
                yield* journal.finish(inverse.operation.opId, "applied", preparedDetails);
                yield* journal.recordUndo(orig.operation.opId, inverse.operation.opId);
              }),
            );
            assert.deepEqual(readWhileWriterHeld, []);
            assert.deepEqual(encodeWhileWriterHeld, []);

            const settled = yield* journal.findById(inverse.operation.opId, { includePaths: true });
            assert.deepEqual(settled?.details?.steps[0]?.receipt, receiptValue);
            assert.deepEqual(settled?.finishDetails, finishDetailsValue);
            assert.equal(
              (yield* journal.findById(orig.operation.opId, { includePaths: false }))?.undoneByOpId,
              inverse.operation.opId,
            );
          }),
        );
      } finally {
        probeDb.close();
      }
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "listHistory reads committed rows without taking a writer transaction when readerWorker is unavailable",
  () =>
    Effect.gen(function* () {
      const { dbPath, use: open } = yield* fixture(false, "FULL", false);
      const lockDb = new NodeSqlite.DatabaseSync(dbPath);
      let locked = false;
      try {
        yield* open(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const journal = yield* SkillOperationJournal;
            const finishDetails: Journal.SkillFinishDetails = {
              version: 1,
              reason: "done",
              targets: [{ ordinal: 0, status: "applied" }],
            };
            const { operation } = yield* journal.reserve({
              ...input("history-read", "/history/read"),
              steps: [{ preimage: "before", postimage: "after", undo: null }],
            });
            yield* journal.markStepDone(operation.opId, 0);
            yield* journal.finish(operation.opId, "applied", finishDetails);

            yield* sql`PRAGMA busy_timeout = 0`;
            lockDb.exec("BEGIN IMMEDIATE;");
            locked = true;

            const history = yield* journal.listHistory({ includePaths: false });
            assert.lengthOf(history, 1);
            assert.equal(history[0]?.opId, operation.opId);
            assert.equal(history[0]?.targetIdentity, null);
            assert.deepEqual(history[0]?.finishDetails, finishDetails);
            const page = yield* journal.listHistoryPage({ includePaths: true, limit: 50 });
            assert.lengthOf(page, 1);
            assert.equal(page[0]?.targets[0]?.status, "applied");
          }),
        );
      } finally {
        if (locked) lockDb.exec("ROLLBACK;");
        lockDb.close();
      }
    }).pipe(Effect.provide(setup)),
);

it.effect("keeps the 100-row finished cap when 101 Undo inverses settle as repair-required", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture();
    yield* open(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* SkillOperationJournal;
        const oneStep = [{ preimage: "before", postimage: "after", undo: null }];

        for (let i = 0; i < 101; i++) {
          yield* TestClock.adjust("1 millis");
          const rootClaim = claim(`logical:cap-${i}`, `physical:12:${i}`, null);
          const orig = yield* journal.reserve(
            { ...input(`cap-orig-${i}`, `/cap/orig/${i}`), kind: "setup", steps: oneStep },
            admissionOf([rootClaim]),
          );
          yield* journal.markStepDone(orig.operation.opId, 0);
          yield* journal.finish(orig.operation.opId, "applied");

          const inverse = yield* journal.reserve(
            { ...input(`cap-undo-${i}`, `/cap/undo/${i}`), kind: "setup", steps: oneStep },
            admissionOf([rootClaim], {
              related: { opId: orig.operation.opId, purpose: "undo" },
            }),
          );
          yield* journal.finish(inverse.operation.opId, "repair-required");
        }

        const [counts] = yield* sql<{ finished: number; repair: number }>`
          SELECT
            SUM(status IN ('applied', 'conflict', 'partial', 'retired')) AS finished,
            SUM(status = 'repair-required') AS repair
          FROM skill_operations
        `;
        assert.equal(counts?.finished, 100);
        assert.equal(counts?.repair, 101);
      }),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect(
  "classifyOnStart reads pending steps without a writer transaction when readerWorker is unavailable",
  () =>
    Effect.gen(function* () {
      const { dbPath, use: open } = yield* fixture(false, "FULL", false);
      const lockDb = new NodeSqlite.DatabaseSync(dbPath);
      let locked = false;
      try {
        yield* open(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const journal = yield* SkillOperationJournal;
            const { operation } = yield* journal.reserve({
              ...input("startup-lock", "/startup/lock"),
              steps: [{ preimage: "before", postimage: "after", undo: null }],
            });

            yield* sql`PRAGMA busy_timeout = 0`;
            let tookLock = false;
            const lockAtPendingSelect: Statement.Transformer = (statement) => {
              const [text] = statement.compile();
              if (!tookLock && text.includes("FROM skill_operations WHERE status = 'pending'")) {
                tookLock = true;
                lockDb.exec("BEGIN IMMEDIATE;");
                locked = true;
              }
              return Effect.succeed(statement);
            };

            let observedOpId: SkillOperationId | null = null;
            const reports = yield* journal
              .classifyOnStart((pending) =>
                Effect.sync(() => {
                  observedOpId = pending.opId;
                  assert.isTrue(locked);
                  lockDb.exec("ROLLBACK;");
                  locked = false;
                  return ["before"];
                }),
              )
              .pipe(Effect.provideService(Statement.CurrentTransformer, lockAtPendingSelect));

            assert.isTrue(tookLock);
            assert.equal(observedOpId, operation.opId);
            assert.deepEqual(reports, [{ kind: "closed", opId: operation.opId }]);
            assert.equal(
              (yield* journal.findById(operation.opId, { includePaths: false }))?.status,
              "conflict",
            );
          }),
        );
      } finally {
        if (locked) lockDb.exec("ROLLBACK;");
        lockDb.close();
      }
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "allocates identity-bound capture slots from a held undo-root descriptor and bounds them against the undo budget (R-82)",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (
        (platform !== "darwin" && platform !== "linux") ||
        (architecture !== "arm64" && architecture !== "x64")
      ) {
        return;
      }
      const { root, stateDir, use: open } = yield* fixture();
      const openFds = new Set<number>();
      let statFdCalls = 0;
      const trackedLoad: typeof openSkillTreeNative = (p, a) => {
        const lib = openSkillTreeNative(p, a);
        return {
          [Symbol.dispose]: () => lib[Symbol.dispose](),
          native: {
            ...lib.native,
            openRoot: (absPath) => {
              const fd = lib.native.openRoot(absPath);
              openFds.add(fd);
              return fd;
            },
            stat: (fd) => {
              if (openFds.has(fd)) statFdCalls += 1;
              return lib.native.stat(fd);
            },
            close: (fd) => {
              openFds.delete(fd);
              lib.native.close(fd);
            },
          },
        };
      };

      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const journal = yield* SkillOperationJournal;

          // 1. Allocates undoRoot (0o700), reads identity from held descriptor, matches fixed grammar, closes fd on scope exit.
          const firstScope = yield* Scope.make();
          const slot = yield* journal.allocateCaptureSlot().pipe(Scope.provide(firstScope));
          assert.strictEqual(slot.locator.directory.path, root);
          assert.isTrue(Journal.isCaptureSlotFileName(slot.locator.fileName));
          assert.match(slot.locator.fileName, /^\.staging-[a-f0-9]{32}\.bin$/u);
          assert.strictEqual(slot.maxBytes, 16 * MiB);
          assert.isAbove(statFdCalls, 0);
          assert.strictEqual(openFds.size, 1);

          const rootStat = NodeFS.lstatSync(root, { bigint: true });
          assert.strictEqual(Number(rootStat.mode & 0o777n), 0o700);
          assert.strictEqual(slot.locator.directory.identity.dev, rootStat.dev);
          assert.strictEqual(slot.locator.directory.identity.ino, rootStat.ino);
          if (
            rootStat.birthtimeNs !== 0n ||
            slot.locator.directory.identity.birthtimeNs !== undefined
          ) {
            assert.strictEqual(slot.locator.directory.identity.birthtimeNs, rootStat.birthtimeNs);
          }
          assert.isTrue(Object.isFrozen(slot));
          assert.isTrue(Object.isFrozen(slot.locator));

          yield* Scope.close(firstScope, Exit.void);
          assert.strictEqual(openFds.size, 0);

          // 2. Validates bounds and transaction nesting.
          assert.propertyVal(
            yield* Effect.scoped(journal.allocateCaptureSlot({ maxBytes: 16 * MiB + 1 })).pipe(
              Effect.flip,
            ),
            "reason",
            "undo-capacity",
          );
          for (const bad of [0, -1, 1.5, Number.NaN]) {
            assert.propertyVal(
              yield* Effect.scoped(journal.allocateCaptureSlot({ maxBytes: bad })).pipe(
                Effect.flip,
              ),
              "reason",
              "invalid-plan",
            );
          }
          assert.propertyVal(
            yield* sql
              .withTransaction(Effect.scoped(journal.allocateCaptureSlot()))
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // 3. Budget exhaustion: 16 * 16 MiB fills the 256 MiB quota; 17th slot and concurrent inline reserve refuse undo-capacity.
          const scopes: Scope.Closeable[] = [];
          try {
            for (let i = 0; i < 16; i += 1) {
              const s = yield* Scope.make();
              scopes.push(s);
              yield* journal.allocateCaptureSlot().pipe(Scope.provide(s));
            }
            assert.strictEqual(openFds.size, 16);
            assert.propertyVal(
              yield* Effect.scoped(journal.allocateCaptureSlot({ maxBytes: 1 })).pipe(Effect.flip),
              "reason",
              "undo-capacity",
            );
            assert.propertyVal(
              yield* journal
                .reserve({
                  ...input("inline-blocked-by-slots", "/slot/blocked"),
                  steps: [{ preimage: "b", postimage: "a", undo: new Uint8Array([1]) }],
                })
                .pipe(Effect.flip),
              "reason",
              "undo-capacity",
            );

            // Releasing one slot frees 16 MiB immediately.
            yield* Scope.close(scopes.pop()!, Exit.void);
            assert.strictEqual(openFds.size, 15);
            const reopened = yield* Effect.scoped(journal.allocateCaptureSlot());
            assert.isTrue(Journal.isCaptureSlotFileName(reopened.locator.fileName));
          } finally {
            for (const s of scopes) yield* Scope.close(s, Exit.void);
          }
          assert.strictEqual(openFds.size, 0);

          // 4. Bounded permit cap (16 tiny slots) and pinned SQLite usage + in-flight slot combined quota.
          const smallScopes: Scope.Closeable[] = [];
          try {
            for (let i = 0; i < 16; i += 1) {
              const s = yield* Scope.make();
              smallScopes.push(s);
              yield* journal.allocateCaptureSlot({ maxBytes: 1024 }).pipe(Scope.provide(s));
            }
            assert.propertyVal(
              yield* Effect.scoped(journal.allocateCaptureSlot({ maxBytes: 1024 })).pipe(
                Effect.flip,
              ),
              "reason",
              "undo-capacity",
            );
          } finally {
            for (const s of smallScopes) yield* Scope.close(s, Exit.void);
          }
          assert.strictEqual(openFds.size, 0);

          // Seed 248 MiB of pinned (pending) committed undo bytes across 16 valid rows (15 * 16 MiB + 8 MiB) ->
          // 16 MiB slot refuses, 8 MiB slot succeeds, 2nd 1-byte slot refuses.
          for (let i = 0; i < 16; i += 1) {
            const bytes = i < 15 ? 16 * MiB : 8 * MiB;
            const seededOpId = i.toString(16).padStart(32, "0");
            yield* sql`
              INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
                operation_kind, schema_version, status, precondition_digest, plan_json, preimage_ref,
                reserved_bytes, created_at)
              VALUES (${seededOpId}, 'fixture', ${`pinned-${i}`}, ${`/pinned/${i}`},
                'update', 1, 'pending', ${"a".repeat(64)}, '{}', ${seededOpId},
                ${bytes}, 1)
            `;
          }
          assert.propertyVal(
            yield* Effect.scoped(journal.allocateCaptureSlot()).pipe(Effect.flip),
            "reason",
            "undo-capacity",
          );
          const halfScope = yield* Scope.make();
          try {
            const halfSlot = yield* journal
              .allocateCaptureSlot({ maxBytes: 8 * MiB })
              .pipe(Scope.provide(halfScope));
            assert.strictEqual(halfSlot.maxBytes, 8 * MiB);
            assert.propertyVal(
              yield* Effect.scoped(journal.allocateCaptureSlot({ maxBytes: 1 })).pipe(Effect.flip),
              "reason",
              "undo-capacity",
            );
          } finally {
            yield* Scope.close(halfScope, Exit.void);
          }
          assert.strictEqual(openFds.size, 0);

          // 5. Symlinked undoRoot is refused (O_NOFOLLOW on openRoot).
          const outside = `${stateDir}/outside-undo`;
          NodeFS.mkdirSync(outside, { mode: 0o700 });
          NodeFS.rmSync(root, { recursive: true, force: true });
          NodeFS.symlinkSync(outside, root);
          assert.propertyVal(
            yield* Effect.scoped(journal.allocateCaptureSlot({ maxBytes: 8 * MiB })).pipe(
              Effect.flip,
            ),
            "reason",
            "undo-unavailable",
          );
          assert.strictEqual(openFds.size, 0);
        }).pipe(Effect.provideService(Journal.LoadSkillTreeNative, trackedLoad)),
      );
    }).pipe(Effect.provide(setup)),
);

const isPosixNativeHost = Effect.all([HostProcess.Platform, HostProcess.Architecture]).pipe(
  Effect.map(
    ([platform, architecture]) =>
      (platform === "darwin" || platform === "linux") &&
      (architecture === "arm64" || architecture === "x64"),
  ),
);

function makeSampleArchiveBytes(content = "hello archived skill\n"): {
  readonly bytes: Uint8Array;
  readonly sha256: LibraryContentDigest;
  readonly byteLength: number;
} {
  const encoded = encodeSkillTreeArchive([
    { kind: "directory", path: "", mode: 0o755 },
    { kind: "file", path: "SKILL.md", mode: 0o644, bytes: new TextEncoder().encode(content) },
  ]);
  if (!encoded.ok) {
    throw new Error(`Failed to encode test archive: ${encoded.detail}`);
  }
  return {
    bytes: encoded.archive.bytes,
    sha256: encoded.archive.sha256,
    byteLength: encoded.archive.byteLength,
  };
}

function writeStagedSlotFile(
  locator: Journal.SkillOperationCaptureSlotLocator,
  bytes: Uint8Array,
): {
  readonly filePath: string;
  readonly fileIdentity: { readonly dev: bigint; readonly ino: bigint };
} {
  const filePath = `${locator.directory.path}/${locator.fileName}`;
  NodeFS.writeFileSync(filePath, bytes, { mode: 0o600 });
  const stat = NodeFS.lstatSync(filePath, { bigint: true });
  return { filePath, fileIdentity: { dev: stat.dev, ino: stat.ino } };
}

it.live(
  "adopts a real-worker captured archive at reserve by same-filesystem rename with zero server-loop reads (R-21, R-73)",
  () =>
    Effect.gen(function* () {
      if (!(yield* isPosixNativeHost)) return;
      const { dbPath, fs, path, root, stateDir, use: open } = yield* fixture();
      const checkout = path.join(stateDir, "checkout");
      const agents = path.join(checkout, ".agents");
      const skills = path.join(agents, "skills");
      const leafDir = path.join(skills, "demo-skill");
      NodeFS.mkdirSync(leafDir, { recursive: true });
      NodeFS.writeFileSync(path.join(leafDir, "SKILL.md"), "# Demo\n", { mode: 0o644 });
      const dirInfo = (dirPath: string) => {
        const st = NodeFS.lstatSync(dirPath, { bigint: true });
        return { path: dirPath, identity: { dev: st.dev, ino: st.ino } };
      };
      const leafStat = NodeFS.lstatSync(leafDir, { bigint: true });
      const proof: ProvedTarget = {
        rootKind: ".agents/skills",
        boundary: dirInfo(checkout),
        parents: [dirInfo(agents), dirInfo(skills)],
        parent: dirInfo(skills),
        leaf: "demo-skill",
        entry: {
          kind: "present",
          type: "Directory",
          identity: { dev: leafStat.dev, ino: leafStat.ino },
        },
        sourceDefinition: null,
        projectId: null,
        checkoutKey: null,
        git: { kind: "none", reason: "environment" },
        projectWideLink: "unavailable",
        operationClasses: ["filesystem"],
        targetIdentity: SkillOperationTargetIdentity.make("environment:.agents/skills:demo-skill"),
        observedAt: "2026-01-01T00:00:00.000Z",
      };

      let serverReads = 0;
      let nativeReads = 0;
      let nativeRenames = 0;
      const openFds = new Set<number>();
      const observedFs = FileSystem.make({
        ...fs,
        readFile: (target) => {
          serverReads += 1;
          return fs.readFile(target);
        },
      });
      const trackedLoad: typeof openSkillTreeNative = (p, a) => {
        const lib = openSkillTreeNative(p, a);
        return {
          [Symbol.dispose]: () => lib[Symbol.dispose](),
          native: {
            ...lib.native,
            openRoot: (absPath) => {
              const fd = lib.native.openRoot(absPath);
              openFds.add(fd);
              return fd;
            },
            openDirectory: (dirFd, name) => {
              const fd = lib.native.openDirectory(dirFd, name);
              openFds.add(fd);
              return fd;
            },
            read: (fd, buf) => {
              nativeReads += 1;
              return lib.native.read(fd, buf);
            },
            rename: (from, src, to, dst, mode) => {
              nativeRenames += 1;
              // Verify SQLite writer is NOT held during the filesystem rename (B1 P1-1).
              const probe = new NodeSqlite.DatabaseSync(dbPath);
              probe.exec("PRAGMA busy_timeout = 0;");
              try {
                probe.exec("BEGIN IMMEDIATE; ROLLBACK;");
              } finally {
                probe.close();
              }
              return lib.native.rename(from, src, to, dst, mode);
            },
            close: (fd) => {
              openFds.delete(fd);
              lib.native.close(fd);
            },
          },
        };
      };

      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const worker = yield* Worker.SkillMutationWorker;
          const sql = yield* SqlClient.SqlClient;

          // Seed 240 MiB pinned so a 16 MiB slot succeeds and adoption must NOT double-count itself.
          for (let i = 0; i < 15; i += 1) {
            const seededOpId = (i + 1).toString(16).padStart(32, "0");
            yield* sql`
              INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
                operation_kind, schema_version, status, precondition_digest, plan_json, preimage_ref,
                reserved_bytes, created_at)
              VALUES (${seededOpId}, 'fixture', ${`pin-${i}`}, ${`/pin/${i}`},
                'update', 1, 'pending', ${"a".repeat(64)}, '{}', ${seededOpId},
                ${16 * MiB}, 1)
            `;
          }

          const slotScope = yield* Scope.make();
          const slot = yield* journal.allocateCaptureSlot().pipe(Scope.provide(slotScope));
          const captured = yield* worker.captureTree(proof, slot.locator);
          assert.strictEqual(captured.kind, "captured");
          if (captured.kind !== "captured") return;
          yield* slot.recordCaptured(captured.archive.fileIdentity);

          const stagedPath = path.join(root, slot.locator.fileName);
          assert.deepStrictEqual(
            captured.archive.fileIdentity,
            yield* nativeEntryIdentity(root, slot.locator.fileName),
          );

          // Digest spelling boundary: bare hex (missing "sha256:") is refused with invalid-plan.
          const bareHexRefusal = yield* journal
            .reserve({
              ...input("bare-digest", "/adopt/bare"),
              steps: [
                {
                  preimage: "before:0",
                  postimage: "after:0",
                  undo: {
                    kind: "staged-archive",
                    slot,
                    sha256: captured.archive.sha256.slice("sha256:".length) as LibraryContentDigest,
                    byteLength: captured.archive.byteLength,
                    fileIdentity: captured.archive.fileIdentity,
                  },
                },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(bareHexRefusal.reason, "invalid-plan");

          // Adopt via reserve.
          serverReads = 0;
          nativeReads = 0;
          nativeRenames = 0;
          const reserved = yield* journal.reserve({
            ...input("adopt-real", "/adopt/real"),
            steps: [
              {
                preimage: "before:0",
                postimage: "after:0",
                undo: {
                  kind: "staged-archive",
                  slot,
                  sha256: captured.archive.sha256,
                  byteLength: captured.archive.byteLength,
                  fileIdentity: captured.archive.fileIdentity,
                },
              },
            ],
          });
          assert.strictEqual(reserved.kind, "reserved");
          assert.strictEqual(serverReads, 0);
          assert.strictEqual(nativeReads, 0);
          assert.strictEqual(nativeRenames, 1);
          assert.strictEqual(openFds.size, 0);
          assert.strictEqual(reserved.operation.preimageRef, reserved.operation.opId);
          assert.strictEqual(reserved.operation.reservedBytes, captured.archive.byteLength);
          assert.deepStrictEqual(reserved.operation.steps[0]?.undo, {
            sha256: captured.archive.sha256.slice("sha256:".length),
            size: captured.archive.byteLength,
            format: "tree-archive-v1",
          });

          // Same inode moved into <undoRoot>/<opId>/0.bin; staging filename is gone.
          assert.isFalse(NodeFS.existsSync(stagedPath));
          const finalPath = path.join(root, reserved.operation.opId, "0.bin");
          const finalStat = NodeFS.lstatSync(finalPath, { bigint: true });
          assert.deepStrictEqual(
            yield* nativeEntryIdentity(path.dirname(finalPath), "0.bin"),
            captured.archive.fileIdentity,
          );
          assert.strictEqual(finalStat.size, BigInt(captured.archive.byteLength));

          // Reusing an already-adopted handle is refused; closing slotScope leaves the adopted file intact.
          const reuseErr = yield* journal
            .reserve({
              ...input("adopt-reuse", "/adopt/reuse"),
              steps: [
                {
                  preimage: "before:0",
                  postimage: "after:0",
                  undo: {
                    kind: "staged-archive",
                    slot,
                    sha256: captured.archive.sha256,
                    byteLength: captured.archive.byteLength,
                    fileIdentity: captured.archive.fileIdentity,
                  },
                },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(reuseErr.reason, "invalid-transition");

          yield* Scope.close(slotScope, Exit.void);
          assert.isTrue(NodeFS.existsSync(finalPath));
        }).pipe(
          Effect.provide(Layer.fresh(Worker.layer)),
          Effect.provideService(Journal.LoadSkillTreeNative, trackedLoad),
        ),
        observedFs,
      );
    }).pipe(Effect.provide(setup)),
);

it.effect.each([
  "swapped",
  "grown",
  "truncated",
  "hard-linked",
  "replaced-by-symlink",
  "replaced-by-directory",
  "missing",
  "root-replaced",
] as const)("refuses staged file tampered (%s) before adoption without reading bytes", (tamper) =>
  Effect.gen(function* () {
    if (!(yield* isPosixNativeHost)) return;
    const { fs, path, root, stateDir, use: open } = yield* fixture();
    const archive = makeSampleArchiveBytes("tamper-fixture\n");
    let serverReads = 0;
    const observedFs = FileSystem.make({
      ...fs,
      readFile: (target) => {
        serverReads += 1;
        return fs.readFile(target);
      },
    });

    yield* open(
      Effect.gen(function* () {
        const journal = yield* SkillOperationJournal;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const slot = yield* journal.allocateCaptureSlot();
            const { filePath, fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
            yield* slot.recordCaptured(fileIdentity);

            if (tamper === "swapped") {
              const replacement = path.join(stateDir, "replacement.bin");
              NodeFS.writeFileSync(replacement, Buffer.alloc(archive.byteLength, 0x41), {
                mode: 0o600,
              });
              NodeFS.renameSync(replacement, filePath);
            } else if (tamper === "grown") {
              NodeFS.appendFileSync(filePath, "X");
            } else if (tamper === "truncated") {
              NodeFS.truncateSync(filePath, archive.byteLength - 1);
            } else if (tamper === "hard-linked") {
              NodeFS.linkSync(filePath, path.join(stateDir, "extra-hard-link.bin"));
            } else if (tamper === "replaced-by-symlink") {
              const target = path.join(stateDir, "symlink-target.bin");
              NodeFS.writeFileSync(target, archive.bytes, { mode: 0o600 });
              NodeFS.unlinkSync(filePath);
              NodeFS.symlinkSync(target, filePath);
            } else if (tamper === "replaced-by-directory") {
              NodeFS.unlinkSync(filePath);
              NodeFS.mkdirSync(filePath, { mode: 0o700 });
            } else if (tamper === "missing") {
              NodeFS.unlinkSync(filePath);
            } else if (tamper === "root-replaced") {
              const moved = path.join(stateDir, "moved-undo-root");
              NodeFS.renameSync(root, moved);
              NodeFS.mkdirSync(root, { mode: 0o700 });
            }

            serverReads = 0;
            const err = yield* journal
              .reserve({
                ...input(`tamper-${tamper}`, `/tamper/${tamper}`),
                steps: [
                  {
                    preimage: "before:0",
                    postimage: "after:0",
                    undo: {
                      kind: "staged-archive",
                      slot,
                      sha256: archive.sha256,
                      byteLength: archive.byteLength,
                      fileIdentity,
                    },
                  },
                ],
              })
              .pipe(Effect.flip);
            assert.strictEqual(err.reason, "undo-unavailable");
            assert.strictEqual(serverReads, 0);
            assert.isUndefined(
              yield* journal.findByRequest(
                AuthSessionId.make("session-a"),
                SkillOperationRequestId.make(`tamper-${tamper}`),
              ),
            );
          }),
        );
      }),
      observedFs,
    );
  }).pipe(Effect.provide(setup)),
);

it.effect.each([
  "interrupt-proof",
  "interrupt-sync-state",
  "proof-defect",
  "proof-defect-swapped",
  "mkdir",
  "rename",
  "rename-second",
  "sync-op",
  "sync-root",
  "sync-undo",
  "sync-library",
  "sync-state",
  "rollback-checkLive",
  "rollback-sql",
  "concurrent-existing",
  "lost-ack-after-commit",
] as const)("adoption cut at %s keeps B1 before/after COMMIT invariants across restart", (cut) =>
  Effect.gen(function* () {
    if (!(yield* isPosixNativeHost)) return;
    const { dbPath, fs, path, root, stateDir, use: open } = yield* fixture();
    const archive = makeSampleArchiveBytes(`cut-${cut}\n`);
    const archive2 = makeSampleArchiveBytes(`cut-${cut}-second\n`);
    const request = input(`adopt-cut-${cut}`, `/adopt/cut/${cut}`);
    const directories = {
      "sync-undo": path.dirname(root),
      "sync-library": path.join(stateDir, "library"),
      "sync-state": stateDir,
    } as const;

    let stagedIno: bigint | null = null;
    let swappedSlotFileName = "";
    let opDirFd = -1;
    let rootFd = -1;
    let injectedSql = false;
    let renameCalls = 0;
    const openRootFds = new Set<number>();
    let reserveFiber: Fiber.Fiber<unknown, unknown> | null = null;
    let proofArmed = false;
    const evictedOpId = SkillOperationId.make("e".repeat(32));
    const existingRaceOpId = SkillOperationId.make("9".repeat(32));
    const afterCommitEntered = yield* Deferred.make<void>();
    const afterCommitResume = yield* Deferred.make<void>();

    const faultFs = FileSystem.make({
      ...fs,
      open: (target, options) =>
        fs.open(target, options).pipe(
          Effect.map((file) => {
            if (
              (cut === "sync-undo" || cut === "sync-library" || cut === "sync-state") &&
              options?.flag === "r" &&
              target === directories[cut]
            ) {
              Object.defineProperty(file, "sync", {
                value: file.sync.pipe(Effect.andThen(Effect.die("injected crash"))),
              });
            }
            if (cut === "interrupt-sync-state" && options?.flag === "r" && target === stateDir) {
              Object.defineProperty(file, "sync", {
                value: file.sync.pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      reserveFiber?.interruptUnsafe();
                    }),
                  ),
                ),
              });
            }
            return file;
          }),
        ),
      remove: (target, options) =>
        cut === "lost-ack-after-commit" && target === path.join(root, evictedOpId)
          ? Deferred.succeed(afterCommitEntered, undefined).pipe(
              Effect.andThen(Deferred.await(afterCommitResume)),
              Effect.andThen(fs.remove(target, options)),
            )
          : fs.remove(target, options),
    });

    const faultLoad: typeof openSkillTreeNative = (p, a) => {
      const lib = openSkillTreeNative(p, a);
      return {
        [Symbol.dispose]: () => lib[Symbol.dispose](),
        native: {
          ...lib.native,
          openRoot: (absPath) => {
            const fd = lib.native.openRoot(absPath);
            if (absPath === root) {
              openRootFds.add(fd);
              if (rootFd === -1) rootFd = fd;
            }
            return fd;
          },
          statAt: (dirFd, name) => {
            const result = lib.native.statAt(dirFd, name);
            if (proofArmed && Journal.isCaptureSlotFileName(name)) {
              if (cut === "interrupt-proof" && reserveFiber !== null) {
                proofArmed = false;
                reserveFiber.interruptUnsafe();
              } else if (cut === "proof-defect" || cut === "proof-defect-swapped") {
                proofArmed = false;
                throw new Error("injected crash");
              }
            }
            return result;
          },
          mkdir: (dirFd, name) => {
            lib.native.mkdir(dirFd, name);
            if (cut === "mkdir") throw new Error("injected crash");
          },
          openDirectory: (dirFd, name) => {
            const fd = lib.native.openDirectory(dirFd, name);
            opDirFd = fd;
            return fd;
          },
          rename: (from, src, to, dst, mode) => {
            renameCalls += 1;
            if (cut === "rename-second" && renameCalls === 2) {
              throw new Error("injected crash");
            }
            lib.native.rename(from, src, to, dst, mode);
            if (cut === "rename") throw new Error("injected crash");
            if (cut === "concurrent-existing") {
              const other = new NodeSqlite.DatabaseSync(dbPath);
              try {
                other.exec(`
                  INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
                    operation_kind, schema_version, status, precondition_digest, plan_json, preimage_ref,
                    reserved_bytes, created_at)
                  VALUES ('${existingRaceOpId}', '${request.issuerSessionId}', '${request.requestId}',
                    '${request.targetIdentity}', '${request.kind}', 1, 'pending', '${request.preconditionDigest}',
                    '${JSON.stringify(request.plan)}', NULL, 0, 1);
                  INSERT INTO skill_operation_steps (op_id, ordinal, state, expected_preimage, expected_postimage)
                  VALUES ('${existingRaceOpId}', 0, 'pending', '{"fingerprint":"before:0","undo":null}', 'after:0');
                `);
              } finally {
                other.close();
              }
            }
          },
          sync: (fd) => {
            lib.native.sync(fd);
            if (cut === "sync-op" && fd === opDirFd) throw new Error("injected crash");
            if (cut === "sync-root" && fd === rootFd) throw new Error("injected crash");
          },
          close: (fd) => {
            openRootFds.delete(fd);
            if (fd === opDirFd) opDirFd = -1;
            if (fd === rootFd) rootFd = -1;
            lib.native.close(fd);
          },
        },
      };
    };

    const runResult = yield* open(
      Effect.gen(function* () {
        const journal = yield* SkillOperationJournal;
        const sql = yield* SqlClient.SqlClient;
        if (cut === "lost-ack-after-commit") {
          // Seed one aged terminal row so commit triggers afterCommit(removeUndo(evictedOpId))
          // right after COMMIT + committed = true, letting us simulate lost acknowledgement after COMMIT.
          yield* TestClock.adjust(`${31 * 24 * 60 * 60 * 1000} millis`);
          yield* sql`
            INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
              operation_kind, schema_version, status, precondition_digest, plan_json, preimage_ref,
              reserved_bytes, created_at, finished_at)
            VALUES (${evictedOpId}, 'fixture', 'aged-evict', '/aged/evict',
              'update', 1, 'applied', ${"b".repeat(64)}, '{}', NULL, 0, 1, 2)
          `;
        }
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const slotScope = yield* Scope.make();
            const slot = yield* journal.allocateCaptureSlot().pipe(Scope.provide(slotScope));
            const { filePath, fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
            stagedIno = fileIdentity.ino;
            yield* slot.recordCaptured(fileIdentity);

            if (cut === "proof-defect-swapped") {
              // Replace the staging file with a foreign regular file (different inode) before proof defects.
              swappedSlotFileName = slot.locator.fileName;
              const replacement = path.join(stateDir, "swapped-foreign-file.bin");
              NodeFS.writeFileSync(replacement, "foreign-replacement", { mode: 0o600 });
              NodeFS.renameSync(replacement, filePath);
            }

            let slot2: Journal.SkillOperationCaptureSlot | null = null;
            let fileIdentity2: Journal.SkillOperationDirectoryIdentity | null = null;
            if (cut === "rename-second") {
              slot2 = yield* journal
                .allocateCaptureSlot({ maxBytes: 8 * MiB })
                .pipe(Scope.provide(slotScope));
              const staged2 = writeStagedSlotFile(slot2.locator, archive2.bytes);
              fileIdentity2 = staged2.fileIdentity;
              yield* slot2.recordCaptured(fileIdentity2);
            }

            let checkLiveCount = 0;
            const liveCheck =
              cut === "rollback-checkLive"
                ? Effect.sync(() => {
                    checkLiveCount += 1;
                    return checkLiveCount === 1;
                  })
                : Effect.succeed(true);

            const sqlTransformer: Statement.Transformer = (statement) => {
              const [text] = statement.compile();
              if (
                cut === "rollback-sql" &&
                !injectedSql &&
                text.includes("INSERT INTO skill_operation_steps")
              ) {
                injectedSql = true;
                return Effect.die("injected sql rollback") as never;
              }
              return Effect.succeed(statement);
            };

            const steps = [
              {
                preimage: "before:0",
                postimage: "after:0",
                undo: {
                  kind: "staged-archive" as const,
                  slot,
                  sha256: archive.sha256,
                  byteLength: archive.byteLength,
                  fileIdentity,
                },
              },
              ...(slot2 !== null && fileIdentity2 !== null
                ? [
                    {
                      preimage: "before:1",
                      postimage: "after:1",
                      undo: {
                        kind: "staged-archive" as const,
                        slot: slot2,
                        sha256: archive2.sha256,
                        byteLength: archive2.byteLength,
                        fileIdentity: fileIdentity2,
                      },
                    },
                  ]
                : []),
            ];

            const reserveEffect = journal
              .reserve(
                {
                  ...request,
                  steps,
                },
                cut === "rollback-checkLive"
                  ? { projectId: null, claims: [], checkLive: liveCheck }
                  : undefined,
              )
              .pipe(Effect.provideService(Statement.CurrentTransformer, sqlTransformer));

            if (cut === "interrupt-proof" || cut === "interrupt-sync-state") {
              proofArmed = cut === "interrupt-proof";
              const fiber = yield* Effect.forkChild(reserveEffect);
              reserveFiber = fiber as Fiber.Fiber<unknown, unknown>;
              const fiberExit = yield* Fiber.await(fiber);
              yield* Scope.close(slotScope, Exit.void);
              assert.isTrue(Exit.isFailure(fiberExit) && Cause.hasInterruptsOnly(fiberExit.cause));
              // Slot must be cleanly aborted (idempotent), root empty, fd closed, and all 16 permits free.
              yield* slot.abort();
              assert.deepStrictEqual(NodeFS.readdirSync(root), []);
              assert.strictEqual(openRootFds.size, 0);
              const permitScopes: Array<Scope.Closeable> = [];
              for (let index = 0; index < 16; index += 1) {
                const permitScope = yield* Scope.make();
                permitScopes.push(permitScope);
                yield* journal.allocateCaptureSlot().pipe(Scope.provide(permitScope));
              }
              for (const permitScope of permitScopes) {
                yield* Scope.close(permitScope, Exit.void);
              }
              if (Exit.isFailure(fiberExit)) {
                return yield* Effect.failCause(fiberExit.cause);
              }
              return fiberExit.value;
            }

            if (cut === "lost-ack-after-commit") {
              // Interrupt the reserving fiber while SQLite's post-COMMIT afterCommit callback runs:
              // COMMIT already succeeded and committed=true, so the interrupt fires at mask exit
              // without removing the adopted archive or rolling back the row.
              const fiber = yield* Effect.forkChild(reserveEffect);
              yield* Deferred.await(afterCommitEntered);
              const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber), {
                startImmediately: true,
              });
              yield* Deferred.succeed(afterCommitResume, undefined);
              yield* Fiber.join(interruption);
              const fiberExit = yield* Fiber.await(fiber);
              yield* Scope.close(slotScope, Exit.void);
              assert.isTrue(Exit.isFailure(fiberExit) && Cause.hasInterruptsOnly(fiberExit.cause));
              if (Exit.isFailure(fiberExit)) {
                return yield* Effect.failCause(fiberExit.cause);
              }
              return fiberExit.value;
            }

            if (cut === "proof-defect" || cut === "proof-defect-swapped") {
              proofArmed = true;
            }
            const exit = yield* Effect.exit(reserveEffect);
            yield* Scope.close(slotScope, Exit.void);
            if (cut === "concurrent-existing") {
              assert.isTrue(Exit.isSuccess(exit), String(exit));
              if (Exit.isSuccess(exit)) {
                assert.strictEqual(exit.value.kind, "existing");
                assert.strictEqual(exit.value.operation.opId, existingRaceOpId);
                assert.deepStrictEqual(NodeFS.readdirSync(root), []);
                return exit.value;
              }
            }
            // For every pre-COMMIT defect or rollback cut, cleanup runs immediately before exit propagates.
            yield* slot.abort();
            if (slot2 !== null) {
              yield* slot2.abort();
            }
            assert.strictEqual(openRootFds.size, 0, `no leaked root fds for ${cut}`);
            if (cut === "proof-defect-swapped") {
              assert.deepStrictEqual(NodeFS.readdirSync(root), [swappedSlotFileName]);
              assert.strictEqual(
                NodeFS.readFileSync(path.join(root, swappedSlotFileName), "utf8"),
                "foreign-replacement",
              );
            } else {
              assert.deepStrictEqual(
                NodeFS.readdirSync(root),
                [],
                `disk cleaned immediately on ${cut}`,
              );
            }
            // All 16 permits and full budget must be immediately available after cleanup.
            const permitScopes: Array<Scope.Closeable> = [];
            for (let index = 0; index < 16; index += 1) {
              const permitScope = yield* Scope.make();
              permitScopes.push(permitScope);
              yield* journal.allocateCaptureSlot().pipe(Scope.provide(permitScope));
            }
            for (const permitScope of permitScopes) {
              yield* Scope.close(permitScope, Exit.void);
            }
            return yield* exit;
          }),
        );
      }).pipe(Effect.provideService(Journal.LoadSkillTreeNative, faultLoad)),
      faultFs,
    ).pipe(Effect.exit);

    if (cut === "concurrent-existing") {
      assert.isTrue(Exit.isSuccess(runResult), String(runResult));
      return;
    }

    assert.isTrue(Exit.isFailure(runResult));
    if (cut === "rollback-checkLive") {
      assert.include(String(runResult), "invalid-transition");
    } else if (cut === "rollback-sql") {
      assert.isTrue(injectedSql);
      assert.include(String(runResult), "injected sql rollback");
    } else if (
      cut === "lost-ack-after-commit" ||
      cut === "interrupt-proof" ||
      cut === "interrupt-sync-state"
    ) {
      assert.isTrue(Exit.isFailure(runResult) && Cause.hasInterruptsOnly(runResult.cause));
    } else {
      assert.include(String(runResult), "injected crash");
    }

    // Restart and compare SQLite rows and files on disk.
    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const found = yield* journal.findByRequest(request.issuerSessionId, request.requestId);
          if (cut === "lost-ack-after-commit") {
            assert.isDefined(found);
            assert.strictEqual(found?.status, "pending");
            assert.strictEqual(found?.preimageRef, found?.opId);
            assert.strictEqual(found?.reservedBytes, archive.byteLength);
            const adoptedFile = path.join(root, found!.opId, "0.bin");
            assert.isTrue(NodeFS.existsSync(adoptedFile));
            const st = NodeFS.lstatSync(adoptedFile, { bigint: true });
            assert.strictEqual(st.ino, stagedIno);
            assert.strictEqual(sha256Digest(NodeFS.readFileSync(adoptedFile)), archive.sha256);
            return;
          }

          // Every cut before COMMIT leaves zero SQLite row for this request.
          assert.isUndefined(found);
          if (cut === "proof-defect-swapped") {
            // Swapped foreign file survived identity-checked defect cleanup and is swept at startup.
            yield* journal.classifyOnStart(() => Effect.die("no pending rows expected"));
            assert.deepStrictEqual(NodeFS.readdirSync(root), []);
          } else {
            // Every other pre-COMMIT cut already left undoRoot empty before restart.
            assert.deepStrictEqual(NodeFS.readdirSync(root), []);
          }
        }),
      ),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect(
  "aborts unadopted slots by identity or reserved name, syncs root, is idempotent, refuses abort after adopt, and runs as finalizer",
  () =>
    Effect.gen(function* () {
      if (!(yield* isPosixNativeHost)) return;
      const { path, root, stateDir, use: open } = yield* fixture();
      const archive = makeSampleArchiveBytes("abort-cases\n");
      const openFds = new Set<number>();
      let rootSyncs = 0;
      const trackedLoad: typeof openSkillTreeNative = (p, a) => {
        const lib = openSkillTreeNative(p, a);
        return {
          [Symbol.dispose]: () => lib[Symbol.dispose](),
          native: {
            ...lib.native,
            openRoot: (absPath) => {
              const fd = lib.native.openRoot(absPath);
              openFds.add(fd);
              return fd;
            },
            sync: (fd) => {
              if (openFds.has(fd)) rootSyncs += 1;
              lib.native.sync(fd);
            },
            close: (fd) => {
              openFds.delete(fd);
              lib.native.close(fd);
            },
          },
        };
      };

      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;

          // Seed a foreign file of another grammar in undoRoot; no abort may ever touch it.
          NodeFS.mkdirSync(root, { recursive: true, mode: 0o700 });
          const foreignFile = path.join(root, "foreign-keep.txt");
          NodeFS.writeFileSync(foreignFile, "do not touch", { mode: 0o600 });

          // 1. Known identity -> removes exact file, syncs root, double abort is idempotent, releases budget.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const slot = yield* journal.allocateCaptureSlot();
              const { filePath, fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
              yield* slot.recordCaptured(fileIdentity);
              rootSyncs = 0;
              yield* slot.abort();
              assert.isFalse(NodeFS.existsSync(filePath));
              assert.strictEqual(rootSyncs, 1);
              assert.strictEqual(openFds.size, 0);

              // Double abort (both via handle and journal method) is idempotent and does not re-sync.
              yield* slot.abort();
              yield* journal.abortCaptureSlot(slot);
              assert.strictEqual(rootSyncs, 1);
            }),
          );

          // 2. Known identity swapped to a different inode -> abort leaves the foreign inode untouched.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const slot = yield* journal.allocateCaptureSlot();
              const { filePath, fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
              yield* slot.recordCaptured(fileIdentity);
              const swapped = path.join(stateDir, "swapped-inode.bin");
              NodeFS.writeFileSync(swapped, "different-owner", { mode: 0o600 });
              NodeFS.renameSync(swapped, filePath);
              const swappedIno = NodeFS.lstatSync(filePath, { bigint: true }).ino;
              assert.notStrictEqual(swappedIno, fileIdentity.ino);

              rootSyncs = 0;
              yield* slot.abort();
              assert.isTrue(NodeFS.existsSync(filePath));
              assert.strictEqual(NodeFS.lstatSync(filePath, { bigint: true }).ino, swappedIno);
              assert.strictEqual(rootSyncs, 0);
              assert.strictEqual(openFds.size, 0);
              NodeFS.unlinkSync(filePath);
            }),
          );

          // 3. fileMayRemain (identity unknown, e.g. worker failed fstat after create) -> removes by exact reserved name & syncs root.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const slot = yield* journal.allocateCaptureSlot();
              const { filePath } = writeStagedSlotFile(slot.locator, new Uint8Array([1, 2, 3]));
              rootSyncs = 0;
              yield* slot.abort({ fileMayRemain: true });
              assert.isFalse(NodeFS.existsSync(filePath));
              assert.strictEqual(rootSyncs, 1);
              assert.strictEqual(openFds.size, 0);
            }),
          );

          // 4. Scope finalizer cleans up on interruption / error / failed reservation without explicit abort call.
          let interruptedPath = "";
          const interrupted = yield* Effect.scoped(
            Effect.gen(function* () {
              const slot = yield* journal.allocateCaptureSlot();
              const { filePath } = writeStagedSlotFile(slot.locator, archive.bytes);
              interruptedPath = filePath;
              return yield* Effect.interrupt;
            }),
          ).pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause));
          assert.isFalse(NodeFS.existsSync(interruptedPath));
          assert.strictEqual(openFds.size, 0);

          let failedReservePath = "";
          const failedReserve = yield* Effect.scoped(
            Effect.gen(function* () {
              const slot = yield* journal.allocateCaptureSlot();
              const { filePath, fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
              failedReservePath = filePath;
              yield* slot.recordCaptured(fileIdentity);
              // Force a precheck refusal (invalid-plan due to identical pre/post images).
              return yield* journal.reserve({
                ...input("abort-failed-reserve", "/abort/failed"),
                steps: [
                  {
                    preimage: "same",
                    postimage: "same",
                    undo: {
                      kind: "staged-archive",
                      slot,
                      sha256: archive.sha256,
                      byteLength: archive.byteLength,
                      fileIdentity,
                    },
                  },
                ],
              });
            }),
          ).pipe(Effect.flip);
          assert.strictEqual(failedReserve.reason, "invalid-plan");
          assert.isFalse(NodeFS.existsSync(failedReservePath));
          assert.strictEqual(openFds.size, 0);

          // 5. Abort after adopt is REFUSED (invalid-transition), leaving adopted archive intact.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const slot = yield* journal.allocateCaptureSlot();
              const { fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
              yield* slot.recordCaptured(fileIdentity);
              const reserved = yield* journal.reserve({
                ...input("adopt-then-abort", "/abort/adopted"),
                steps: [
                  {
                    preimage: "before:0",
                    postimage: "after:0",
                    undo: {
                      kind: "staged-archive",
                      slot,
                      sha256: archive.sha256,
                      byteLength: archive.byteLength,
                      fileIdentity,
                    },
                  },
                ],
              });
              assert.strictEqual(reserved.kind, "reserved");
              assert.propertyVal(
                yield* slot.abort().pipe(Effect.flip),
                "reason",
                "invalid-transition",
              );
              assert.propertyVal(
                yield* journal.abortCaptureSlot(slot).pipe(Effect.flip),
                "reason",
                "invalid-transition",
              );
              const adoptedPath = path.join(root, reserved.operation.opId, "0.bin");
              assert.isTrue(NodeFS.existsSync(adoptedPath));
            }),
          );
          assert.strictEqual(openFds.size, 0);

          // 6. Forged handle is refused with invalid-plan.
          const forgedErr = yield* journal
            .abortCaptureSlot({
              locator: { directory: { path: root, identity: { dev: 1n, ino: 1n } }, fileName: "x" },
              maxBytes: 1024,
            } as unknown as Journal.SkillOperationCaptureSlot)
            .pipe(Effect.flip);
          assert.strictEqual(forgedErr.reason, "invalid-plan");

          // 7. Full budget is available again (16 * 16 MiB - 1 small adopted op fits 15 slots cleanly) and foreign file untouched.
          assert.strictEqual(NodeFS.readFileSync(foreignFile, "utf8"), "do not touch");
        }).pipe(Effect.provideService(Journal.LoadSkillTreeNative, trackedLoad)),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "start-up sweep removes only unadopted regular files of the capture slot grammar and unreferenced op directories",
  () =>
    Effect.gen(function* () {
      if (!(yield* isPosixNativeHost)) return;
      const { path, root, stateDir, use: open } = yield* fixture();
      const archive = makeSampleArchiveBytes("adopted-archive\n");

      // 1. Create one committed operation with an adopted archive, then close the first journal instance.
      const adoptedOpId = yield* open(
        SkillOperationJournal.use((journal) =>
          Effect.scoped(
            Effect.gen(function* () {
              const slot = yield* journal.allocateCaptureSlot();
              const { fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
              yield* slot.recordCaptured(fileIdentity);
              const reserved = yield* journal.reserve({
                ...input("sweep-adopted", "/sweep/adopted"),
                steps: [
                  {
                    preimage: "before:0",
                    postimage: "after:0",
                    undo: {
                      kind: "staged-archive",
                      slot,
                      sha256: archive.sha256,
                      byteLength: archive.byteLength,
                      fileIdentity,
                    },
                  },
                ],
              });
              yield* journal.markStepDone(reserved.operation.opId, 0);
              yield* journal.finish(reserved.operation.opId, "applied");
              return reserved.operation.opId;
            }),
          ),
        ),
      );

      // 2. Populate undoRoot with every category of entry before restart.
      const orphanSlot1 = `.staging-${"a".repeat(32)}.bin`;
      const orphanSlot2 = `.staging-${"0123456789abcdef".repeat(2)}.bin`;
      const unreferencedOpDir = "f".repeat(32);
      const foreignFiles = [
        "notes.txt",
        ".staging-short.bin",
        `.staging-${"B".repeat(32)}.bin`,
        `.staging-${"b".repeat(32)}.tmp`,
        `.staging-${"c".repeat(33)}.bin`,
        "staging-without-dot.bin",
      ];
      const symlinkSlot = `.staging-${"d".repeat(32)}.bin`;
      const dirSlot = `.staging-${"e".repeat(32)}.bin`;
      const externalTarget = path.join(stateDir, "external-symlink-target.txt");

      NodeFS.writeFileSync(path.join(root, orphanSlot1), "abandoned-1", { mode: 0o600 });
      NodeFS.writeFileSync(path.join(root, orphanSlot2), "abandoned-2", { mode: 0o600 });
      NodeFS.mkdirSync(path.join(root, unreferencedOpDir), { mode: 0o700 });
      NodeFS.writeFileSync(path.join(root, unreferencedOpDir, "0.bin"), "stale-op", {
        mode: 0o600,
      });
      for (const name of foreignFiles) {
        NodeFS.writeFileSync(path.join(root, name), `keep:${name}`, { mode: 0o600 });
      }
      NodeFS.writeFileSync(externalTarget, "must-survive", { mode: 0o600 });
      NodeFS.symlinkSync(externalTarget, path.join(root, symlinkSlot));
      NodeFS.mkdirSync(path.join(root, dirSlot), { mode: 0o700 });
      NodeFS.writeFileSync(path.join(root, dirSlot, "inside.txt"), "keep-dir", { mode: 0o600 });

      // 3. Restart and run classifyOnStart while one live capture slot is allocated:
      // verifies orphans are swept, undoRoot is synced, no fds leak, and the live slot is preserved and adoptable.
      let sweepRootSyncs = 0;
      const openFds = new Set<number>();
      const trackedLoad: typeof openSkillTreeNative = (p, a) => {
        const lib = openSkillTreeNative(p, a);
        return {
          [Symbol.dispose]: () => lib[Symbol.dispose](),
          native: {
            ...lib.native,
            openRoot: (absPath) => {
              const fd = lib.native.openRoot(absPath);
              openFds.add(fd);
              return fd;
            },
            sync: (fd) => {
              if (openFds.has(fd)) sweepRootSyncs += 1;
              lib.native.sync(fd);
            },
            close: (fd) => {
              openFds.delete(fd);
              lib.native.close(fd);
            },
          },
        };
      };

      const liveAdoptedOpId = yield* open(
        SkillOperationJournal.use((journal) =>
          Effect.scoped(
            Effect.gen(function* () {
              const liveSlot = yield* journal.allocateCaptureSlot();
              const liveArchive = makeSampleArchiveBytes("live-slot-during-sweep\n");
              const liveStaged = writeStagedSlotFile(liveSlot.locator, liveArchive.bytes);
              yield* liveSlot.recordCaptured(liveStaged.fileIdentity);

              yield* journal.classifyOnStart(() => Effect.die("no pending rows expected"));
              assert.strictEqual(sweepRootSyncs, 1);

              // Live slot file must survive the sweep and remain adoptable.
              assert.isTrue(NodeFS.existsSync(liveStaged.filePath));
              const adoptedLive = yield* journal.reserve({
                ...input("sweep-live-slot", "/sweep/live-slot"),
                steps: [
                  {
                    preimage: "before:0",
                    postimage: "after:0",
                    undo: {
                      kind: "staged-archive",
                      slot: liveSlot,
                      sha256: liveArchive.sha256,
                      byteLength: liveArchive.byteLength,
                      fileIdentity: liveStaged.fileIdentity,
                    },
                  },
                ],
              });
              return adoptedLive.operation.opId;
            }),
          ),
        ).pipe(Effect.provideService(Journal.LoadSkillTreeNative, trackedLoad)),
      );

      assert.strictEqual(openFds.size, 0);

      // Swept: unadopted regular slot files + unreferenced op directory.
      assert.isFalse(NodeFS.existsSync(path.join(root, orphanSlot1)));
      assert.isFalse(NodeFS.existsSync(path.join(root, orphanSlot2)));
      assert.isFalse(NodeFS.existsSync(path.join(root, unreferencedOpDir)));

      // Preserved: adopted op directories & files, foreign files, symlink + target, directory matching slot grammar.
      assert.isTrue(NodeFS.existsSync(path.join(root, adoptedOpId, "0.bin")));
      assert.isTrue(NodeFS.existsSync(path.join(root, liveAdoptedOpId, "0.bin")));
      for (const name of foreignFiles) {
        assert.strictEqual(NodeFS.readFileSync(path.join(root, name), "utf8"), `keep:${name}`);
      }
      assert.isTrue(NodeFS.lstatSync(path.join(root, symlinkSlot)).isSymbolicLink());
      assert.strictEqual(NodeFS.readFileSync(externalTarget, "utf8"), "must-survive");
      assert.strictEqual(
        NodeFS.readFileSync(path.join(root, dirSlot, "inside.txt"), "utf8"),
        "keep-dir",
      );
    }).pipe(Effect.provide(setup)),
);

it.live(
  "locateUndo enforces class, purpose, status and age without reading archive bytes, refuses tree archives from readUndo, and feeds worker verifyArchive and publishArchive",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (
        (platform !== "darwin" && platform !== "linux") ||
        (architecture !== "arm64" && architecture !== "x64")
      ) {
        return;
      }

      const { use: open, stateDir } = yield* fixture();
      const path = yield* Path.Path;
      const baseFs = yield* FileSystem.FileSystem;
      const undoRoot = path.join(stateDir, "library", "undo", "v1");

      const encoded = encodeSkillTreeArchive([
        { kind: "directory", path: "", mode: 0o755 },
        {
          kind: "file",
          path: "SKILL.md",
          mode: 0o644,
          bytes: new TextEncoder().encode("---\nname: located\n---\nbody\n"),
        },
      ]);
      assert.isTrue(encoded.ok);
      if (!encoded.ok) return;

      const archiveReads: Array<string> = [];
      const trackingFs = FileSystem.make({
        ...baseFs,
        readFile: (filePath) => {
          if (filePath.startsWith(undoRoot)) {
            archiveReads.push(filePath);
          }
          return baseFs.readFile(filePath);
        },
      });

      const classCases = [
        {
          kind: "update" as const,
          expectedClass: "filesystem" as const,
          wrongClasses: ["library", "filesystem-and-library"] as const,
        },
        {
          kind: "remove-local-revision" as const,
          expectedClass: "library" as const,
          wrongClasses: ["filesystem", "filesystem-and-library"] as const,
        },
        {
          kind: "move-into-library" as const,
          expectedClass: "filesystem-and-library" as const,
          wrongClasses: ["filesystem", "library"] as const,
        },
      ] as const;

      const purposeCases = [
        {
          purpose: "undo" as const,
          status: "applied" as const,
          wrongPurposes: ["continuation", "repair"] as const,
        },
        {
          purpose: "undo" as const,
          status: "partial" as const,
          wrongPurposes: ["continuation", "repair"] as const,
        },
        {
          purpose: "continuation" as const,
          status: "pending" as const,
          wrongPurposes: ["undo", "repair"] as const,
        },
        {
          purpose: "repair" as const,
          status: "repair-required" as const,
          wrongPurposes: ["undo", "continuation"] as const,
        },
      ] as const;

      let locateOpIdForWorker: SkillOperationId | null = null;
      let missingDirOpId: SkillOperationId | null = null;

      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;

          const adoptTreeOp = (
            reqName: string,
            targetName: string,
            kind: (typeof classCases)[number]["kind"],
            status: "pending" | "applied" | "partial" | "repair-required",
          ) =>
            Effect.scoped(
              Effect.gen(function* () {
                const slot = yield* journal.allocateCaptureSlot();
                const stagedPath = path.join(slot.locator.directory.path, slot.locator.fileName);
                NodeFS.writeFileSync(stagedPath, encoded.archive.bytes, { mode: 0o600 });
                const st = NodeFS.lstatSync(stagedPath, { bigint: true });
                const fileIdentity = { dev: st.dev, ino: st.ino };
                yield* slot.recordCaptured(fileIdentity);
                const reserved = yield* journal.reserve({
                  ...input(reqName, targetName),
                  kind,
                  steps: [
                    {
                      preimage: "tree:pre-0",
                      postimage: "tree:post-0",
                      undo: {
                        kind: "staged-archive",
                        slot,
                        sha256: encoded.archive.sha256,
                        byteLength: encoded.archive.byteLength,
                        fileIdentity,
                      },
                    },
                    {
                      preimage: "tree:pre-1",
                      postimage: "tree:post-1",
                      undo: null,
                    },
                  ],
                });
                const opId = reserved.operation.opId;
                if (status === "applied") {
                  yield* journal.markStepDone(opId, 0);
                  yield* journal.markStepDone(opId, 1);
                  yield* journal.finish(opId, "applied");
                } else if (status === "partial") {
                  yield* journal.markStepDone(opId, 0);
                  yield* journal.finish(opId, "partial");
                } else if (status === "repair-required") {
                  yield* journal.finish(opId, "repair-required");
                }
                return opId;
              }),
            );

          // 1. Matrix: every class x every purpose/status.
          for (const classCase of classCases) {
            for (const purposeCase of purposeCases) {
              const tag = `${classCase.expectedClass}-${purposeCase.purpose}-${purposeCase.status}`;
              const opId = yield* adoptTreeOp(
                `req-locate-${tag}`,
                `/locate/${tag}`,
                classCase.kind,
                purposeCase.status,
              );
              if (
                classCase.expectedClass === "filesystem" &&
                purposeCase.status === "applied" &&
                locateOpIdForWorker === null
              ) {
                locateOpIdForWorker = opId;
              }
              if (
                classCase.expectedClass === "filesystem" &&
                purposeCase.status === "partial" &&
                missingDirOpId === null
              ) {
                missingDirOpId = opId;
              }

              // Wrong class refused without reading bytes.
              for (const wrongClass of classCase.wrongClasses) {
                assert.propertyVal(
                  yield* Effect.flip(journal.locateUndo(opId, wrongClass, purposeCase.purpose)),
                  "reason",
                  "undo-unavailable",
                  `wrong class ${wrongClass} for ${tag}`,
                );
              }

              // Wrong purpose refused without reading bytes.
              for (const wrongPurpose of purposeCase.wrongPurposes) {
                assert.propertyVal(
                  yield* Effect.flip(
                    journal.locateUndo(opId, classCase.expectedClass, wrongPurpose),
                  ),
                  "reason",
                  "undo-unavailable",
                  `wrong purpose ${wrongPurpose} for ${tag}`,
                );
              }

              // Matching class + purpose succeeds with exact directory identity and sha256:<hex>.
              const located = yield* journal.locateUndo(
                opId,
                classCase.expectedClass,
                purposeCase.purpose,
              );
              assert.strictEqual(located.operation.opId, opId);
              assert.lengthOf(located.locators, 2);
              const opDirPath = path.join(undoRoot, opId);
              assert.deepStrictEqual(located.locators[0], {
                directory: {
                  path: opDirPath,
                  identity: yield* nativeEntryIdentity(undoRoot, opId),
                },
                fileName: "0.bin",
                sha256: encoded.archive.sha256,
                byteLength: encoded.archive.byteLength,
              });
              assert.isNull(located.locators[1]);

              // readUndo and verifyUndo refuse tree-archive-v1 without reading archive bytes on the server loop.
              assert.propertyVal(
                yield* Effect.flip(
                  journal.readUndo(opId, classCase.expectedClass, purposeCase.purpose),
                ),
                "reason",
                "undo-unavailable",
              );
              assert.propertyVal(
                yield* Effect.flip(journal.verifyUndo(located.operation)),
                "reason",
                "undo-unavailable",
              );
            }
          }

          assert.deepStrictEqual(archiveReads, []);

          // 2. Expired (>30 days) finished operation is refused for purpose "undo".
          const expiredOpId = yield* adoptTreeOp(
            "req-locate-expired",
            "/locate/expired",
            "update",
            "applied",
          );
          const expiredAgeMs = 31 * 24 * 60 * 60 * 1000;
          yield* sql`
            UPDATE skill_operations SET finished_at = finished_at - ${expiredAgeMs} WHERE op_id = ${expiredOpId}
          `;
          assert.propertyVal(
            yield* Effect.flip(journal.locateUndo(expiredOpId, "filesystem", "undo")),
            "reason",
            "undo-unavailable",
          );

          // 3. Removed operation directory on disk refuses locateUndo with undo-unavailable.
          assert.isNotNull(missingDirOpId);
          NodeFS.rmSync(path.join(undoRoot, missingDirOpId!), { recursive: true, force: true });
          assert.propertyVal(
            yield* Effect.flip(journal.locateUndo(missingDirOpId!, "filesystem", "undo")),
            "reason",
            "undo-unavailable",
          );

          // 4. Existing inline Setup Undo path keeps working on readUndo and refuses locateUndo.
          const setupBytes = new TextEncoder().encode('{"kind":"setup-undo"}');
          const setupOp = yield* journal.reserve({
            ...input("req-inline-setup", "/locate/inline-setup"),
            kind: "setup",
            steps: [{ preimage: "setup:pre", postimage: "setup:post", undo: setupBytes }],
          });
          yield* journal.markStepDone(setupOp.operation.opId, 0);
          yield* journal.finish(setupOp.operation.opId, "applied");
          const setupRead = yield* journal.readUndo(setupOp.operation.opId, "filesystem", "undo");
          assert.deepStrictEqual(setupRead.preimages, [setupBytes]);
          assert.propertyVal(
            yield* Effect.flip(journal.locateUndo(setupOp.operation.opId, "filesystem", "undo")),
            "reason",
            "undo-unavailable",
          );
          assert.strictEqual(archiveReads.length, 1);

          // 5. Real worker verifyArchive + publishArchive consume the locator from locateUndo directly.
          assert.isNotNull(locateOpIdForWorker);
          const forWorker = yield* journal.locateUndo(locateOpIdForWorker!, "filesystem", "undo");
          const locator = forWorker.locators[0]!;
          const workerScope = yield* Scope.make();
          const workerCtx = yield* Layer.buildWithScope(Layer.fresh(Worker.layer), workerScope);
          const worker = workerCtx.mapUnsafe.get(Worker.SkillMutationWorker.key) as
            | Worker.SkillMutationWorker["Service"]
            | undefined;
          assert.isDefined(worker);
          yield* Effect.gen(function* () {
            const verified = yield* worker!.verifyArchive(locator);
            assert.deepStrictEqual(verified, {
              ok: true,
              version: 1,
              sha256: encoded.archive.sha256,
              byteLength: encoded.archive.byteLength,
              entryCount: 2,
              fileCount: 1,
              directoryCount: 1,
              totalBytes: new TextEncoder().encode("---\nname: located\n---\nbody\n").byteLength,
            });

            const checkout = path.join(stateDir, "locate-publish-checkout");
            const agentsDir = path.join(checkout, ".agents");
            const skillsDir = path.join(agentsDir, "skills");
            NodeFS.mkdirSync(skillsDir, { recursive: true, mode: 0o755 });
            const dirId = (dirPath: string) => {
              const st = NodeFS.lstatSync(dirPath, { bigint: true });
              return { path: dirPath, identity: { dev: st.dev, ino: st.ino } };
            };
            const proof: ProvedTarget = {
              rootKind: ".agents/skills",
              boundary: dirId(checkout),
              parents: [dirId(agentsDir), dirId(skillsDir)],
              parent: dirId(skillsDir),
              leaf: "restored-from-locator",
              entry: { kind: "absent" },
              sourceDefinition: null,
              projectId: null,
              checkoutKey: null,
              git: { kind: "none", reason: "environment" },
              projectWideLink: "unavailable",
              operationClasses: ["filesystem"],
              targetIdentity: SkillOperationTargetIdentity.make("locate-publish"),
              observedAt: "2026-12-03T00:00:00.000Z",
            };
            const published = yield* worker!.publishArchive(
              proof,
              { kind: "absent" },
              locateOpIdForWorker!,
              locator,
            );
            assert.strictEqual(published.kind, "tree-summary");
            assert.strictEqual(published.fileCount, 1);
            assert.strictEqual(
              NodeFS.readFileSync(
                path.join(skillsDir, "restored-from-locator", "SKILL.md"),
                "utf8",
              ),
              "---\nname: located\n---\nbody\n",
            );
          }).pipe(Effect.ensuring(Scope.close(workerScope, Exit.void)));
        }),
        trackingFs,
      );
    }).pipe(Effect.provide(setup)),
);

it.effect.each(["inline-then-archive", "archive-then-inline"] as const)(
  "reserve refuses a mixed inline and tree-archive undo plan (%s) before staging anything",
  (order) =>
    Effect.gen(function* () {
      if (!(yield* isPosixNativeHost)) return;
      const { root, use: open } = yield* fixture();
      const archive = makeSampleArchiveBytes(`mixed-${order}\n`);
      const inlineBytes = new TextEncoder().encode("inline-undo-bytes");

      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const slotScope = yield* Scope.make();
          const slot = yield* journal.allocateCaptureSlot().pipe(Scope.provide(slotScope));
          const { fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
          yield* slot.recordCaptured(fileIdentity);

          const archiveStep = {
            preimage: "before:archive",
            postimage: "after:archive",
            undo: {
              kind: "staged-archive" as const,
              slot,
              sha256: archive.sha256,
              byteLength: archive.byteLength,
              fileIdentity,
            },
          };
          const inlineStep = {
            preimage: "before:inline",
            postimage: "after:inline",
            undo: inlineBytes,
          };
          const steps =
            order === "inline-then-archive" ? [inlineStep, archiveStep] : [archiveStep, inlineStep];

          const refused = yield* Effect.flip(
            journal.reserve({
              ...input(`mixed-${order}`, `/mixed/${order}`),
              steps,
            }),
          );
          assert.strictEqual(refused.reason, "invalid-plan");

          // Nothing staged and no row inserted: only the unadopted slot file remains until scope closes.
          assert.deepStrictEqual(NodeFS.readdirSync(root), [slot.locator.fileName]);
          const [count] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM skill_operations`;
          assert.strictEqual(count?.n, 0);

          // Closing the slot scope cleanly aborts the unadopted slot.
          yield* Scope.close(slotScope, Exit.void);
          assert.deepStrictEqual(NodeFS.readdirSync(root), []);
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "pins own and inverse source archives across pending and repair-required, accounts pinned bytes in reserve and allocateCaptureSlot, and unpins on retirement (R-84)",
  () =>
    Effect.gen(function* () {
      if (!(yield* isPosixNativeHost)) return;
      const { path, root, use: open } = yield* fixture();
      const archiveA = makeSampleArchiveBytes("r84-source-a\n");
      const archiveB = makeSampleArchiveBytes("r84-source-b\n");
      const archiveBChild = makeSampleArchiveBytes("r84-child-b\n");

      const reserveWithArchive = (
        journal: Journal.SkillOperationJournal["Service"],
        requestId: string,
        target: string,
        archive: ReturnType<typeof makeSampleArchiveBytes>,
        admission?: Parameters<Journal.SkillOperationJournal["Service"]["reserve"]>[1],
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const slot = yield* journal.allocateCaptureSlot({ maxBytes: archive.byteLength });
            const { fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
            yield* slot.recordCaptured(fileIdentity);
            return yield* journal.reserve(
              {
                ...input(requestId, target),
                steps: [
                  {
                    preimage: "before:0",
                    postimage: "after:0",
                    undo: {
                      kind: "staged-archive",
                      slot,
                      sha256: archive.sha256,
                      byteLength: archive.byteLength,
                      fileIdentity,
                    },
                  },
                ],
              },
              admission,
            );
          }),
        );

      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project-r84");
          const claimA = claim("logical:r84-a", "physical:84:1", "leaf:a");
          const claimB = claim("logical:r84-b", "physical:84:2", "leaf:b");
          const claimC = claim("logical:r84-c", "physical:84:3", "leaf:c");

          // Source A (like remove-copy, carries archive) and Source B (like update-copy, carries archive).
          const sourceA = yield* reserveWithArchive(
            journal,
            "r84-src-a",
            "/r84/a",
            archiveA,
            admissionOf([claimA], { projectId }),
          );
          yield* journal.markStepDone(sourceA.operation.opId, 0);
          yield* journal.finish(sourceA.operation.opId, "applied");

          const sourceB = yield* reserveWithArchive(
            journal,
            "r84-src-b",
            "/r84/b",
            archiveB,
            admissionOf([claimB], { projectId }),
          );
          yield* journal.markStepDone(sourceB.operation.opId, 0);
          yield* journal.finish(sourceB.operation.opId, "applied");

          // Inverse A (like undo-remove-copy: no own archive, depends on source A's archive).
          const inverseA = yield* journal.reserve(
            {
              ...input("r84-inv-a", "/r84/inv-a"),
              steps: [{ preimage: "before:inv-a", postimage: "after:inv-a", undo: null }],
            },
            admissionOf([claimA], {
              projectId,
              related: { opId: sourceA.operation.opId, purpose: "undo" },
            }),
          );

          // Inverse B (like undo-update-copy: carries own archive AND depends on source B's archive).
          const inverseB = yield* reserveWithArchive(
            journal,
            "r84-inv-b",
            "/r84/inv-b",
            archiveBChild,
            admissionOf([claimB], {
              projectId,
              related: { opId: sourceB.operation.opId, purpose: "undo" },
            }),
          );

          // Push both sources past the 100-row finished cap AND past the 30-day retention window.
          yield* TestClock.adjust("31 days");
          const now = yield* Clock.currentTimeMillis;
          yield* sql`
            WITH RECURSIVE filler(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM filler WHERE i < 105)
            INSERT INTO skill_operations (
              op_id, issuer_session_id, request_id, target_identity, operation_kind,
              schema_version, status, precondition_digest, plan_json, reserved_bytes,
              created_at, finished_at
            )
            SELECT printf('a1%030x', i), 'fixture', 'r84-fill:' || i, 'r84-fill:' || i,
              'update', 1, 'conflict', ${"a".repeat(64)}, '{}', 0, ${now - 1000}, ${now - 500}
            FROM filler
          `;

          // Transition both inverses to repair-required and run startup eviction sweep.
          yield* journal.finish(inverseA.operation.opId, "repair-required");
          yield* journal.finish(inverseB.operation.opId, "repair-required");
          yield* journal.classifyOnStart(() => Effect.succeed(null));

          // Both sources, their undo_of_op_id links, and all three archive files must survive.
          const persistedSourceA = yield* journal.findById(sourceA.operation.opId, {
            includePaths: false,
          });
          const persistedSourceB = yield* journal.findById(sourceB.operation.opId, {
            includePaths: false,
          });
          const persistedInvA = yield* journal.findById(inverseA.operation.opId, {
            includePaths: false,
          });
          const persistedInvB = yield* journal.findById(inverseB.operation.opId, {
            includePaths: false,
          });
          assert.strictEqual(persistedSourceA?.status, "applied");
          assert.strictEqual(persistedSourceB?.status, "applied");
          assert.strictEqual(persistedInvA?.undoOfOpId, sourceA.operation.opId);
          assert.strictEqual(persistedInvB?.undoOfOpId, sourceB.operation.opId);
          assert.isTrue(NodeFS.existsSync(path.join(root, sourceA.operation.opId, "0.bin")));
          assert.isTrue(NodeFS.existsSync(path.join(root, sourceB.operation.opId, "0.bin")));
          assert.isTrue(NodeFS.existsSync(path.join(root, inverseB.operation.opId, "0.bin")));

          // Accounting check: assign large pinned byte sizes to sourceA (12 MiB), sourceB (12 MiB),
          // and inverseB (8 MiB) -> 32 MiB pinned; seed 220 MiB of other repair-required rows ->
          // 252 MiB total pinned (only 4 MiB headroom under 256 MiB cap).
          const mib = 1024 * 1024;
          yield* sql`UPDATE skill_operations SET reserved_bytes = ${12 * mib} WHERE op_id = ${sourceA.operation.opId}`;
          yield* sql`UPDATE skill_operations SET reserved_bytes = ${12 * mib} WHERE op_id = ${sourceB.operation.opId}`;
          yield* sql`UPDATE skill_operations SET reserved_bytes = ${8 * mib} WHERE op_id = ${inverseB.operation.opId}`;
          yield* sql`
            WITH RECURSIVE quota_seed(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM quota_seed WHERE i < 14)
            INSERT INTO skill_operations (
              op_id, issuer_session_id, request_id, target_identity, operation_kind,
              schema_version, status, precondition_digest, plan_json, preimage_ref, reserved_bytes,
              created_at, finished_at
            )
            SELECT printf('b2%030x', i), 'fixture', 'r84-quota:' || i, 'r84-quota:' || i,
              'update', 1, 'repair-required', ${"b".repeat(64)}, '{}', printf('b2%030x', i),
              CASE WHEN i < 14 THEN ${16 * mib} ELSE ${12 * mib} END, ${now}, ${now}
            FROM quota_seed
          `;

          // Both allocateCaptureSlot and reserve must count pinned source + child bytes and refuse 5 MiB.
          const slotRefused = yield* Effect.scoped(
            Effect.flip(journal.allocateCaptureSlot({ maxBytes: 5 * mib })),
          );
          assert.strictEqual(slotRefused.reason, "undo-capacity");

          const reserveRefused = yield* Effect.flip(
            journal.reserve({
              ...input("r84-over-quota", "/r84/over"),
              steps: [{ preimage: "before", postimage: "after", undo: new Uint8Array(5 * mib) }],
            }),
          );
          assert.strictEqual(reserveRefused.reason, "undo-capacity");

          // Within the remaining 4 MiB headroom, allocateCaptureSlot succeeds.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const slot = yield* journal.allocateCaptureSlot({ maxBytes: 4 * mib });
              assert.strictEqual(slot.maxBytes, 4 * mib);
            }),
          );

          // allocateCaptureSlot with related undo source pins that source the same way reserve does.
          const sourceC = yield* reserveWithArchive(
            journal,
            "r84-src-c",
            "/r84/c",
            archiveA,
            admissionOf([claimC], { projectId }),
          );
          yield* journal.markStepDone(sourceC.operation.opId, 0);
          yield* journal.finish(sourceC.operation.opId, "applied");
          yield* sql`UPDATE skill_operations SET reserved_bytes = ${3 * mib} WHERE op_id = ${sourceC.operation.opId}`;
          // Now pinned = 252 MiB, unpinned sourceC = 3 MiB. Requesting 2 MiB WITHOUT related can
          // evict sourceC (252 + 2 = 254 <= 256), while WITH related(sourceC) it cannot (252 + 3 + 2 = 257 > 256).
          const relatedSlotRefused = yield* Effect.scoped(
            Effect.flip(
              journal.allocateCaptureSlot({
                maxBytes: 2 * mib,
                related: { opId: sourceC.operation.opId, purpose: "undo" },
              }),
            ),
          );
          assert.strictEqual(relatedSlotRefused.reason, "undo-capacity");

          // Retiring inverseA releases the pin on expired sourceA and deletes sourceA + its archive.
          yield* journal.retireRepair(inverseA.operation.opId);
          assert.isUndefined(
            yield* journal.findById(sourceA.operation.opId, { includePaths: false }),
          );
          assert.isFalse(NodeFS.existsSync(path.join(root, sourceA.operation.opId)));
          // sourceB and inverseB remain pinned until inverseB is retired.
          assert.isDefined(
            yield* journal.findById(sourceB.operation.opId, { includePaths: false }),
          );
          assert.isTrue(NodeFS.existsSync(path.join(root, sourceB.operation.opId, "0.bin")));

          yield* journal.retireRepair(inverseB.operation.opId);
          assert.isUndefined(
            yield* journal.findById(sourceB.operation.opId, { includePaths: false }),
          );
          assert.isFalse(NodeFS.existsSync(path.join(root, sourceB.operation.opId)));
          assert.isFalse(NodeFS.existsSync(path.join(root, inverseB.operation.opId)));
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "enforces repair and acknowledge admission rules, claim relations, single active filesystem repair child, and racing repairs (C4 part 3)",
  () =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const projectA = ProjectId.make("project-repair-a");
          const projectB = ProjectId.make("project-repair-b");
          const claimA = claim("logical:rep-a", "physical:90:1", "leaf-a");
          const claimB = claim("logical:rep-b", "physical:90:2", "leaf-b");
          const claimRootA = claim("logical:rep-a", "physical:90:1", null);
          const noUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: null }];
          const withUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: payload }];

          // Parent in repair-required holding claimA.
          const parent = yield* journal.reserve(
            { ...input("rep-parent", "/rep/parent"), kind: "update", steps: withUndoStep },
            admissionOf([claimA], { projectId: projectA }),
          );
          yield* journal.finish(parent.operation.opId, "repair-required");

          // Non-repair-required parent statuses refuse.
          const pendingOp = yield* journal.reserve(
            { ...input("rep-pending", "/rep/pending"), kind: "update", steps: noUndoStep },
            admissionOf([claimB], { projectId: projectA }),
          );
          assert.propertyVal(
            yield* journal
              .reserve(
                {
                  ...input("rep-on-pending", "/rep/repair-pending"),
                  kind: "update",
                  steps: noUndoStep,
                },
                admissionOf([claimB], {
                  projectId: projectA,
                  related: { opId: pendingOp.operation.opId, purpose: "repair" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          yield* journal.finish(pendingOp.operation.opId, "conflict");

          // Table of invalid filesystem repair admissions against repair-required parent.
          const invalidCases: ReadonlyArray<{
            readonly name: string;
            readonly req: Parameters<Journal.SkillOperationJournal["Service"]["reserve"]>[0];
            readonly admission: Parameters<Journal.SkillOperationJournal["Service"]["reserve"]>[1];
            readonly expected: "invalid-transition" | "target-conflict" | "invalid-plan";
          }> = [
            {
              name: "wrong operation class (library repairing filesystem)",
              req: {
                ...input("rep-wrong-class", "/rep/wrong-class"),
                kind: "add-to-library",
                steps: noUndoStep,
              },
              admission: admissionOf([claimA], {
                projectId: projectA,
                related: { opId: parent.operation.opId, purpose: "repair" },
              }),
              expected: "invalid-transition",
            },
            {
              name: "wrong projectId",
              req: {
                ...input("rep-wrong-proj", "/rep/wrong-proj"),
                kind: "update",
                steps: noUndoStep,
              },
              admission: admissionOf([claimA], {
                projectId: projectB,
                related: { opId: parent.operation.opId, purpose: "repair" },
              }),
              expected: "invalid-transition",
            },
            {
              name: "same targetIdentity as parent",
              req: {
                ...input("rep-same-target", "/rep/parent"),
                kind: "update",
                steps: noUndoStep,
              },
              admission: admissionOf([claimA], {
                projectId: projectA,
                related: { opId: parent.operation.opId, purpose: "repair" },
              }),
              expected: "target-conflict",
            },
            {
              name: "claim outside original parent claim",
              req: {
                ...input("rep-wrong-claim", "/rep/wrong-claim"),
                kind: "update",
                steps: noUndoStep,
              },
              admission: admissionOf([claimB], {
                projectId: projectA,
                related: { opId: parent.operation.opId, purpose: "repair" },
              }),
              expected: "invalid-transition",
            },
            {
              name: "widening leaf claim to null root claim",
              req: {
                ...input("rep-widen-claim", "/rep/widen-claim"),
                kind: "update",
                steps: noUndoStep,
              },
              admission: admissionOf([claimRootA], {
                projectId: projectA,
                related: { opId: parent.operation.opId, purpose: "repair" },
              }),
              expected: "invalid-transition",
            },
            {
              name: "omitting claim on filesystem repair when parent holds claim",
              req: { ...input("rep-no-claim", "/rep/no-claim"), kind: "update", steps: noUndoStep },
              admission: admissionOf([], {
                projectId: projectA,
                related: { opId: parent.operation.opId, purpose: "repair" },
              }),
              expected: "invalid-transition",
            },
            {
              name: "filesystem repair passing priorRepairId",
              req: { ...input("rep-fs-prior", "/rep/fs-prior"), kind: "update", steps: noUndoStep },
              admission: admissionOf([claimA], {
                projectId: projectA,
                related: {
                  opId: parent.operation.opId,
                  purpose: "repair",
                  mode: "filesystem",
                  priorRepairId: SkillOperationId.make("e".repeat(32)),
                },
              }),
              expected: "invalid-plan",
            },
            {
              name: "metadata-only acknowledge carrying non-null undo bytes",
              req: {
                ...input("rep-ack-bytes", "/rep/ack-bytes"),
                kind: "update",
                steps: withUndoStep,
              },
              admission: admissionOf([claimA], {
                projectId: projectA,
                related: {
                  opId: parent.operation.opId,
                  purpose: "repair",
                  mode: "acknowledge",
                },
              }),
              expected: "invalid-plan",
            },
          ];

          for (const testCase of invalidCases) {
            const refused = yield* Effect.flip(journal.reserve(testCase.req, testCase.admission));
            assert.strictEqual(refused.reason, testCase.expected, testCase.name);
          }

          // Two filesystem repairs racing for the same parent claim: exactly one succeeds, one gets target-conflict.
          const [raceLeft, raceRight] = yield* Effect.all(
            [
              Effect.result(
                journal.reserve(
                  { ...input("rep-race-1", "/rep/race-1"), kind: "update", steps: noUndoStep },
                  admissionOf([claimA], {
                    projectId: projectA,
                    related: { opId: parent.operation.opId, purpose: "repair" },
                  }),
                ),
              ),
              Effect.result(
                journal.reserve(
                  { ...input("rep-race-2", "/rep/race-2"), kind: "update", steps: noUndoStep },
                  admissionOf([claimA], {
                    projectId: projectA,
                    related: { opId: parent.operation.opId, purpose: "repair" },
                  }),
                ),
              ),
            ],
            { concurrency: "unbounded" },
          );
          const raceOutcomes = [raceLeft, raceRight];
          const winners = raceOutcomes.filter((outcome) => outcome._tag === "Success");
          const losers = raceOutcomes.filter((outcome) => outcome._tag === "Failure");
          assert.strictEqual(winners.length, 1);
          assert.strictEqual(losers.length, 1);
          assert.strictEqual(losers[0]!.failure.reason, "target-conflict");
          const repairChild = winners[0]!.success.operation;
          assert.strictEqual(repairChild.repairsOpId, parent.operation.opId);
          assert.strictEqual(repairChild.undoOfOpId, null);

          // While repairChild is pending, acknowledge cannot admit without finishing it, and parent cannot retireRepair.
          assert.propertyVal(
            yield* journal
              .reserve(
                {
                  ...input("rep-ack-while-pending", "/rep/ack-1"),
                  kind: "update",
                  steps: noUndoStep,
                },
                admissionOf([claimA], {
                  projectId: projectA,
                  related: { opId: parent.operation.opId, purpose: "repair", mode: "acknowledge" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "target-conflict",
          );
          assert.propertyVal(
            yield* journal.retireRepair(parent.operation.opId).pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // Repair child settles repair-required: no recursive repair chain, no second filesystem repair,
          // and acknowledge MUST name exact priorRepairId.
          yield* journal.finish(repairChild.opId, "repair-required");

          assert.propertyVal(
            yield* journal
              .reserve(
                { ...input("rep-recursive", "/rep/recursive"), kind: "update", steps: noUndoStep },
                admissionOf([claimA], {
                  projectId: projectA,
                  related: { opId: repairChild.opId, purpose: "repair" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
          assert.propertyVal(
            yield* journal
              .reserve(
                { ...input("rep-second-fs", "/rep/second-fs"), kind: "update", steps: noUndoStep },
                admissionOf([claimA], {
                  projectId: projectA,
                  related: { opId: parent.operation.opId, purpose: "repair" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "target-conflict",
          );
          assert.propertyVal(
            yield* journal
              .reserve(
                {
                  ...input("rep-ack-missing-prior", "/rep/ack-missing-prior"),
                  kind: "update",
                  steps: noUndoStep,
                },
                admissionOf([claimA], {
                  projectId: projectA,
                  related: { opId: parent.operation.opId, purpose: "repair", mode: "acknowledge" },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "target-conflict",
          );
          assert.propertyVal(
            yield* journal
              .reserve(
                {
                  ...input("rep-ack-wrong-prior", "/rep/ack-wrong-prior"),
                  kind: "update",
                  steps: noUndoStep,
                },
                admissionOf([claimA], {
                  projectId: projectA,
                  related: {
                    opId: parent.operation.opId,
                    purpose: "repair",
                    mode: "acknowledge",
                    priorRepairId: SkillOperationId.make("d".repeat(32)),
                  },
                }),
              )
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // Another conflicting third-party claim on the same physical root (different logical root) STILL refuses acknowledge.
          const conflictingThird = yield* journal
            .reserve(
              { ...input("rep-third", "/rep/third"), kind: "update", steps: noUndoStep },
              admissionOf([claim("logical:other-proj", "physical:90:1", "leaf-a")], {
                projectId: projectB,
              }),
            )
            .pipe(Effect.flip);
          assert.strictEqual(conflictingThird.reason, "target-conflict");

          // Acknowledge naming exact known parent + priorRepairId succeeds!
          const ack = yield* journal.reserve(
            { ...input("rep-ack-both", "/rep/ack-both"), kind: "update", steps: noUndoStep },
            admissionOf([claimA], {
              projectId: projectA,
              related: {
                opId: parent.operation.opId,
                purpose: "repair",
                mode: "acknowledge",
                priorRepairId: repairChild.opId,
              },
            }),
          );
          assert.strictEqual(ack.kind, "reserved");
          assert.strictEqual(ack.operation.repairsOpId, parent.operation.opId);
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "authorizes repair-authority archive reads on expired pinned Undo sources and pins parent+source through repair children (C4 part 3)",
  () =>
    Effect.gen(function* () {
      if (!(yield* isPosixNativeHost)) return;
      const { path, root, use: open } = yield* fixture();
      const archive = makeSampleArchiveBytes("expired-source-for-repair\n");

      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project-repair-locate");
          const claimA = claim("logical:loc-a", "physical:91:1", "leaf-loc");
          const noUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: null }];

          const source = yield* Effect.scoped(
            Effect.gen(function* () {
              const slot = yield* journal.allocateCaptureSlot({ maxBytes: archive.byteLength });
              const { fileIdentity } = writeStagedSlotFile(slot.locator, archive.bytes);
              yield* slot.recordCaptured(fileIdentity);
              return yield* journal.reserve(
                {
                  ...input("loc-src", "/loc/src"),
                  kind: "remove-copy",
                  steps: [
                    {
                      preimage: "before:0",
                      postimage: "after:0",
                      undo: {
                        kind: "staged-archive",
                        slot,
                        sha256: archive.sha256,
                        byteLength: archive.byteLength,
                        fileIdentity,
                      },
                    },
                  ],
                },
                admissionOf([claimA], { projectId }),
              );
            }),
          );
          yield* journal.markStepDone(source.operation.opId, 0);
          yield* journal.finish(source.operation.opId, "applied");

          // Undo Remove fails and settles repair-required.
          const undoRemove = yield* journal.reserve(
            { ...input("loc-undo", "/loc/undo"), kind: "install-copy", steps: noUndoStep },
            admissionOf([claimA], {
              projectId,
              related: { opId: source.operation.opId, purpose: "undo" },
            }),
          );
          yield* journal.finish(undoRemove.operation.opId, "repair-required");

          // Age past 30 days and insert 105 filler terminal rows so ordinary Undo retention has expired.
          yield* TestClock.adjust("31 days");
          const now = yield* Clock.currentTimeMillis;
          yield* sql`
            WITH RECURSIVE filler(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM filler WHERE i < 105)
            INSERT INTO skill_operations (
              op_id, issuer_session_id, request_id, target_identity, operation_kind,
              schema_version, status, precondition_digest, plan_json, reserved_bytes,
              created_at, finished_at
            )
            SELECT printf('c1%030x', i), 'fixture', 'loc-fill:' || i, 'loc-fill:' || i,
              'update', 1, 'conflict', ${"a".repeat(64)}, '{}', 0, ${now - 1000}, ${now - 500}
            FROM filler
          `;
          yield* journal.classifyOnStart(() => Effect.succeed(null));

          // Ordinary undo and ordinary repair locators refuse the expired applied source.
          assert.propertyVal(
            yield* journal
              .locateUndo(source.operation.opId, "filesystem", "undo")
              .pipe(Effect.flip),
            "reason",
            "undo-unavailable",
          );
          assert.propertyVal(
            yield* journal
              .locateUndo(source.operation.opId, "filesystem", "repair")
              .pipe(Effect.flip),
            "reason",
            "undo-unavailable",
          );

          // Relationship-aware repair-authority read succeeds for the repair-required Undo Remove.
          const locatedViaUndo = yield* journal.locateUndo(
            source.operation.opId,
            "filesystem",
            "repair",
            { forRepairOfOpId: undoRemove.operation.opId },
          );
          assert.strictEqual(locatedViaUndo.operation.opId, source.operation.opId);
          assert.strictEqual(locatedViaUndo.locators[0]?.sha256, archive.sha256);
          assert.strictEqual(locatedViaUndo.locators[0]?.byteLength, archive.byteLength);

          // Wrong class or unrelated forRepairOfOpId refuses.
          assert.propertyVal(
            yield* journal
              .locateUndo(source.operation.opId, "library", "repair", {
                forRepairOfOpId: undoRemove.operation.opId,
              })
              .pipe(Effect.flip),
            "reason",
            "undo-unavailable",
          );
          assert.propertyVal(
            yield* journal
              .locateUndo(source.operation.opId, "filesystem", "repair", {
                forRepairOfOpId: SkillOperationId.make("f".repeat(32)),
              })
              .pipe(Effect.flip),
            "reason",
            "undo-unavailable",
          );

          // Pending repair child can also read the pinned Undo source archive with repair authority.
          const repairChild = yield* journal.reserve(
            { ...input("loc-repair", "/loc/repair"), kind: "install-copy", steps: noUndoStep },
            admissionOf([claimA], {
              projectId,
              related: { opId: undoRemove.operation.opId, purpose: "repair" },
            }),
          );
          const locatedViaChild = yield* journal.locateUndo(
            source.operation.opId,
            "filesystem",
            "repair",
            { forRepairOfOpId: repairChild.operation.opId },
          );
          assert.strictEqual(locatedViaChild.locators[0]?.sha256, archive.sha256);

          // If repairChild fails and settles repair-required, both parent and expired source remain pinned across restart.
          yield* journal.finish(repairChild.operation.opId, "repair-required");
          yield* journal.classifyOnStart(() => Effect.succeed(null));
          assert.strictEqual(
            (yield* journal.findById(source.operation.opId, { includePaths: false }))?.status,
            "applied",
          );
          assert.isTrue(NodeFS.existsSync(path.join(root, source.operation.opId, "0.bin")));

          // A single acknowledge covering undoRemove + repairChild finishes via finishRepair and unpins/evicts expired source!
          const ack = yield* journal.reserve(
            { ...input("loc-ack", "/loc/ack"), kind: "install-copy", steps: noUndoStep },
            admissionOf([claimA], {
              projectId,
              related: {
                opId: undoRemove.operation.opId,
                purpose: "repair",
                mode: "acknowledge",
                priorRepairId: repairChild.operation.opId,
              },
            }),
          );
          yield* journal.markStepDone(ack.operation.opId, 0, {
            version: 1,
            kind: "repair-ack",
            disposition: "resolved",
            placementId: null,
          });
          yield* journal.finishRepair(
            ack.operation.opId,
            undoRemove.operation.opId,
            "resolved",
            repairChild.operation.opId,
          );

          assert.strictEqual(
            (yield* journal.findById(ack.operation.opId, { includePaths: false }))?.status,
            "applied",
          );
          assert.strictEqual(
            (yield* journal.findById(undoRemove.operation.opId, { includePaths: false }))?.status,
            "retired",
          );
          assert.strictEqual(
            (yield* journal.findById(repairChild.operation.opId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isUndefined(
            yield* journal.findById(source.operation.opId, { includePaths: false }),
          );
          assert.isFalse(NodeFS.existsSync(path.join(root, source.operation.opId)));
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "accounts for terminal receipt headroom and released pins/bytes so regular work refuses at saturation while acknowledge closes debt (C4 part 3)",
  () =>
    Effect.gen(function* () {
      const { path, root, use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* Clock.currentTimeMillis;
          const noUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: null }];

          // 1. Terminal receipt headroom saturation: 100 pinned archive-bearing applied sources + 100 repair-required Undo children.
          for (let i = 1; i <= 100; i += 1) {
            const srcId = SkillOperationId.make(`d1${i.toString(16).padStart(30, "0")}`);
            const undoId = SkillOperationId.make(`d2${i.toString(16).padStart(30, "0")}`);
            yield* sql`
              INSERT INTO skill_operations (
                op_id, issuer_session_id, request_id, target_identity, operation_kind,
                schema_version, status, precondition_digest, plan_json, preimage_ref, reserved_bytes,
                created_at, finished_at
              ) VALUES (
                ${srcId}, 'fixture', ${`hr-src-${i}`}, ${`/hr/src/${i}`}, 'remove-copy',
                1, 'applied', ${"a".repeat(64)}, '{}', ${srcId}, 1024,
                ${now - 2000 + i}, ${now - 1000 + i}
              )
            `;
            yield* sql`
              INSERT INTO skill_operations (
                op_id, issuer_session_id, request_id, target_identity, operation_kind,
                schema_version, status, precondition_digest, plan_json, preimage_ref, reserved_bytes,
                created_at, finished_at, undo_of_op_id
              ) VALUES (
                ${undoId}, 'fixture', ${`hr-undo-${i}`}, ${`/hr/undo/${i}`}, 'install-copy',
                1, 'repair-required', ${"b".repeat(64)}, '{}', NULL, 0,
                ${now - 500 + i}, ${now - 400 + i}, ${srcId}
              )
            `;
            yield* sql`
              INSERT INTO skill_operation_claims (op_id, ordinal, logical_root_key, physical_root_key, leaf_key)
              VALUES (${undoId}, 0, ${`logical:hr-${i}`}, ${`physical:92:${i}`}, ${`leaf-${i}`})
            `;
          }

          // Regular work cannot fit because 100 terminal rows are pinned (100 + 1 > 100).
          const regularRefused = yield* Effect.flip(
            journal.reserve(
              { ...input("hr-regular", "/hr/regular"), kind: "update", steps: noUndoStep },
              admissionOf([claim("logical:hr-new", "physical:92:999", "leaf-new")]),
            ),
          );
          assert.strictEqual(regularRefused.reason, "undo-capacity");

          // Acknowledge of the 1st repair-required Undo child counts the 1 pin it releases atomically (100 - 1 + 1 = 100 <= 100)!
          const firstSrcId = SkillOperationId.make(`d1${(1).toString(16).padStart(30, "0")}`);
          const firstUndoId = SkillOperationId.make(`d2${(1).toString(16).padStart(30, "0")}`);
          const firstClaim = claim("logical:hr-1", "physical:92:1", "leaf-1");
          const ack = yield* journal.reserve(
            { ...input("hr-ack-1", "/hr/ack/1"), kind: "install-copy", steps: noUndoStep },
            admissionOf([firstClaim], {
              related: { opId: firstUndoId, purpose: "repair", mode: "acknowledge" },
            }),
          );
          yield* journal.markStepDone(ack.operation.opId, 0, {
            version: 1,
            kind: "repair-ack",
            disposition: "checkout-gone",
            placementId: null,
          });
          yield* journal.finishRepair(ack.operation.opId, firstUndoId, "checkout-gone");

          // Acknowledge receipt survived, firstSrcId was evicted, all 99 other pinned sources remain, finished count <= 100.
          assert.strictEqual(
            (yield* journal.findById(ack.operation.opId, { includePaths: false }))?.status,
            "applied",
          );
          assert.isUndefined(yield* journal.findById(firstSrcId, { includePaths: false }));
          const [counts] = yield* sql<{ finished: number }>`
            SELECT COUNT(*) AS finished FROM skill_operations
            WHERE status IN ('applied', 'conflict', 'partial', 'retired')
          `;
          assert.strictEqual(counts?.finished, 100);

          // 2. Byte quota saturation (256 MiB across repair-required rows): regular byte-bearing reserve refuses,
          // while zero-byte acknowledge succeeds and frees its 16 MiB debt.
          const mib = 1024 * 1024;
          const debtIds: Array<SkillOperationId> = [];
          for (let i = 1; i <= 16; i += 1) {
            const debtId = SkillOperationId.make(`e1${i.toString(16).padStart(30, "0")}`);
            debtIds.push(debtId);
            yield* sql`
              INSERT INTO skill_operations (
                op_id, issuer_session_id, request_id, target_identity, operation_kind,
                schema_version, status, precondition_digest, plan_json, preimage_ref, reserved_bytes,
                created_at, finished_at
              ) VALUES (
                ${debtId}, 'fixture', ${`byte-debt-${i}`}, ${`/debt/${i}`}, 'update',
                1, 'repair-required', ${"c".repeat(64)}, '{}', ${debtId}, ${16 * mib},
                ${now + i}, ${now + i}
              )
            `;
            yield* sql`
              INSERT INTO skill_operation_claims (op_id, ordinal, logical_root_key, physical_root_key, leaf_key)
              VALUES (${debtId}, 0, ${`logical:debt-${i}`}, ${`physical:93:${i}`}, ${`debt-${i}`})
            `;
            NodeFS.mkdirSync(path.join(root, debtId), { recursive: true });
            NodeFS.writeFileSync(path.join(root, debtId, "0.bin"), "debt");
          }
          // Release 2 more pinned terminal rows so terminal headroom is open while 256 MiB byte quota is full.
          yield* sql`DELETE FROM skill_operations WHERE op_id LIKE 'd1%' OR op_id LIKE 'd2%'`;

          const byteRefused = yield* Effect.flip(
            journal.reserve({
              ...input("debt-over", "/debt/over"),
              steps: [{ preimage: "before", postimage: "after", undo: new Uint8Array(1024) }],
            }),
          );
          assert.strictEqual(byteRefused.reason, "undo-capacity");

          const debtClaim = claim("logical:debt-1", "physical:93:1", "debt-1");
          const debtAck = yield* journal.reserve(
            { ...input("debt-ack", "/debt/ack-1"), kind: "update", steps: noUndoStep },
            admissionOf([debtClaim], {
              related: { opId: debtIds[0]!, purpose: "repair", mode: "acknowledge" },
            }),
          );
          yield* journal.markStepDone(debtAck.operation.opId, 0, {
            version: 1,
            kind: "repair-ack",
            disposition: "resolved",
            placementId: null,
          });
          yield* journal.finishRepair(debtAck.operation.opId, debtIds[0]!, "resolved");

          assert.strictEqual(
            (yield* journal.findById(debtIds[0]!, { includePaths: false }))?.status,
            "retired",
          );
          const [debtRow] = yield* sql<{ preimageRef: string | null; reservedBytes: number }>`
            SELECT preimage_ref AS preimageRef, reserved_bytes AS reservedBytes
            FROM skill_operations WHERE op_id = ${debtIds[0]!}
          `;
          assert.isNull(debtRow?.preimageRef);
          assert.strictEqual(debtRow?.reservedBytes, 0);
          assert.isFalse(NodeFS.existsSync(path.join(root, debtIds[0]!)));
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "finishRepair validates marked steps and relation, runs inside caller durable transaction with rollback preservation, and removes archives only after commit (C4 part 3)",
  () =>
    Effect.gen(function* () {
      const { path, root, use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const durable = NodeSqliteClient.withDurableTransaction(sql);
          const projectId = ProjectId.make("project-finish-repair");
          const claimA = claim("logical:fr-a", "physical:94:1", "leaf-fr");
          const noUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: null }];
          const withUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: payload }];

          const parent = yield* journal.reserve(
            { ...input("fr-parent", "/fr/parent"), kind: "update", steps: withUndoStep },
            admissionOf([claimA], { projectId }),
          );
          yield* journal.finish(parent.operation.opId, "repair-required");
          assert.isTrue(NodeFS.existsSync(path.join(root, parent.operation.opId, "0.bin")));

          const repair = yield* journal.reserve(
            { ...input("fr-repair", "/fr/repair"), kind: "update", steps: noUndoStep },
            admissionOf([claimA], {
              projectId,
              related: { opId: parent.operation.opId, purpose: "repair" },
            }),
          );

          // Refuses before all repair steps are marked done.
          assert.propertyVal(
            yield* journal
              .finishRepair(repair.operation.opId, parent.operation.opId, "restored")
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // Refuses wrong originalId.
          assert.propertyVal(
            yield* journal
              .finishRepair(
                repair.operation.opId,
                SkillOperationId.make("a".repeat(32)),
                "restored",
              )
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );

          // Rollback of enclosing durable transaction preserves pending repair, repair-required parent, claims, and private archive!
          const rollbackError = yield* Effect.flip(
            durable(
              Effect.gen(function* () {
                yield* journal.markStepDone(repair.operation.opId, 0);
                yield* journal.finishRepair(
                  repair.operation.opId,
                  parent.operation.opId,
                  "restored",
                );
                return yield* Effect.fail("abort-before-commit");
              }),
            ),
          );
          assert.strictEqual(rollbackError, "abort-before-commit");

          assert.strictEqual(
            (yield* journal.findById(repair.operation.opId, { includePaths: false }))?.status,
            "pending",
          );
          assert.strictEqual(
            (yield* journal.findById(parent.operation.opId, { includePaths: false }))?.status,
            "repair-required",
          );
          const [claimsBeforeCommit] = yield* sql<{ n: number }>`
            SELECT COUNT(*) AS n FROM skill_operation_claims
            WHERE op_id IN (${parent.operation.opId}, ${repair.operation.opId})
          `;
          assert.strictEqual(claimsBeforeCommit?.n, 2);
          assert.isTrue(NodeFS.existsSync(path.join(root, parent.operation.opId, "0.bin")));

          // Commit in one durable transaction finishes repair, retires parent, clears claims and preimage_ref, and deletes archive after commit!
          yield* durable(
            Effect.gen(function* () {
              yield* journal.markStepDone(repair.operation.opId, 0);
              yield* journal.finishRepair(repair.operation.opId, parent.operation.opId, "restored");
            }),
          );

          const finishedRepair = yield* journal.findById(repair.operation.opId, {
            includePaths: true,
          });
          const retiredParent = yield* journal.findById(parent.operation.opId, {
            includePaths: true,
          });
          assert.strictEqual(finishedRepair?.status, "applied");
          assert.strictEqual(finishedRepair?.finishDetails?.reason, "restored");
          assert.strictEqual(retiredParent?.status, "retired");
          assert.strictEqual(retiredParent?.details?.preimageRef, null);
          assert.strictEqual(retiredParent?.details?.reservedBytes, 0);
          const [claimsAfterCommit] = yield* sql<{ n: number }>`
            SELECT COUNT(*) AS n FROM skill_operation_claims
            WHERE op_id IN (${parent.operation.opId}, ${repair.operation.opId})
          `;
          assert.strictEqual(claimsAfterCommit?.n, 0);
          assert.isFalse(NodeFS.existsSync(path.join(root, parent.operation.opId)));

          // Idempotent repeat with same disposition succeeds; mismatched disposition refuses.
          yield* journal.finishRepair(repair.operation.opId, parent.operation.opId, "restored");
          assert.propertyVal(
            yield* journal
              .finishRepair(repair.operation.opId, parent.operation.opId, "resolved")
              .pipe(Effect.flip),
            "reason",
            "invalid-transition",
          );
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "findActiveClaimForRoots probes logical and physical claim indexes for pending, repair-required, repair-child, remounted, and aliased claims (C4 part 4)",
  () =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project-maint-claims");
          const otherProjectId = ProjectId.make("project-maint-claims-other");
          const logicalNeutral = "logical:v1:neutral:maint-wt-1";
          const logicalClaude = "logical:v1:claude:maint-wt-1";
          const physicalNeutral = "physical:v1:neutral:dev:101:ino:202";
          const physicalClaude = "physical:v1:claude:dev:101:ino:202";
          const remountedPhysicalNeutral = "physical:v1:neutral:dev:999:ino:202";
          const noUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: null }];

          // 0. Rejects empty or malformed root key inputs.
          assert.propertyVal(
            yield* journal
              .findActiveClaimForRoots({ logicalRootKeys: [], physicalRootKeys: [] })
              .pipe(Effect.flip),
            "reason",
            "invalid-plan",
          );
          assert.propertyVal(
            yield* journal
              .findActiveClaimForRoots({
                logicalRootKeys: ["invalid key with spaces"],
                physicalRootKeys: [],
              })
              .pipe(Effect.flip),
            "reason",
            "invalid-plan",
          );

          // 1. Clean checkout with no claims returns null.
          assert.isNull(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalNeutral, logicalClaude],
              physicalRootKeys: [physicalNeutral, physicalClaude],
            }),
          );

          // 2. Verify SQLite uses covering indexes on both logical_root_key and physical_root_key.
          const explainRows = yield* sql<{ detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT c.op_id AS opId, op.status AS status, op.repairs_op_id AS repairsOpId
            FROM (
              SELECT op_id FROM skill_operation_claims WHERE logical_root_key IN (${logicalNeutral}, ${logicalClaude})
              UNION
              SELECT op_id FROM skill_operation_claims WHERE physical_root_key IN (${physicalNeutral}, ${physicalClaude})
            ) c
            LEFT JOIN skill_operations op ON op.op_id = c.op_id
            ORDER BY CASE WHEN op.status = 'pending' THEN 0 WHEN op.status = 'repair-required' THEN 1 ELSE 2 END, c.op_id
            LIMIT 1
          `;
          const planText = explainRows.map((row) => row.detail).join("\n");
          assert.include(planText, "skill_operation_claims_logical_idx");
          assert.include(planText, "skill_operation_claims_physical_idx");
          assert.notInclude(planText, "SCAN skill_operation_claims");

          // 3. Pending operation matches by logical or physical root; remounted physical key matches via logical; gone checkout matches via logical-only.
          const pendingOp = yield* journal.reserve(
            { ...input("maint-pending", "/maint/wt1/leaf-a"), kind: "update", steps: noUndoStep },
            admissionOf([claim(logicalNeutral, physicalNeutral, "leaf-a")], { projectId }),
          );
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalNeutral, logicalClaude],
              physicalRootKeys: [physicalNeutral, physicalClaude],
            }),
            {
              opId: pendingOp.operation.opId,
              kind: "update",
              status: "pending",
              repairsOpId: null,
            },
          );
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalNeutral],
              physicalRootKeys: [remountedPhysicalNeutral],
            }),
            {
              opId: pendingOp.operation.opId,
              kind: "update",
              status: "pending",
              repairsOpId: null,
            },
          );
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalNeutral],
              physicalRootKeys: [],
            }),
            {
              opId: pendingOp.operation.opId,
              kind: "update",
              status: "pending",
              repairsOpId: null,
            },
          );

          // 4. Transition to repair-required keeps the claim and reports status = repair-required.
          yield* journal.finish(pendingOp.operation.opId, "repair-required");
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalNeutral],
              physicalRootKeys: [physicalNeutral],
            }),
            {
              opId: pendingOp.operation.opId,
              kind: "update",
              status: "repair-required",
              repairsOpId: null,
            },
          );

          // 5. Pending repair child takes precedence over repair-required parent and reports repairsOpId.
          const repairChild = yield* journal.reserve(
            { ...input("maint-repair", "/maint/wt1/repair"), kind: "update", steps: noUndoStep },
            admissionOf([claim(logicalNeutral, physicalNeutral, "leaf-a")], {
              projectId,
              related: { opId: pendingOp.operation.opId, purpose: "repair" },
            }),
          );
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalNeutral],
              physicalRootKeys: [physicalNeutral],
            }),
            {
              opId: repairChild.operation.opId,
              kind: "update",
              status: "pending",
              repairsOpId: pendingOp.operation.opId,
            },
          );

          // 6. Cross-project alias matches via physicalRootKey alone even with unrelated logical key.
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: ["logical:v1:neutral:unrelated-project"],
              physicalRootKeys: [physicalNeutral],
            }),
            {
              opId: repairChild.operation.opId,
              kind: "update",
              status: "pending",
              repairsOpId: pendingOp.operation.opId,
            },
          );

          // 7. After finishRepair commits, all claims for both parent and child are gone -> null.
          yield* journal.markStepDone(repairChild.operation.opId, 0);
          yield* journal.finishRepair(
            repairChild.operation.opId,
            pendingOp.operation.opId,
            "restored",
          );
          assert.isNull(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalNeutral, logicalClaude],
              physicalRootKeys: [physicalNeutral, physicalClaude],
            }),
          );

          // 8. Claude-family Setup (null leaf) claim is matched and cleared on applied finish.
          const setupOp = yield* journal.reserve(
            { ...input("maint-setup", "/maint/wt1/setup"), kind: "setup", steps: noUndoStep },
            admissionOf([claim(logicalClaude, physicalClaude, null)], {
              projectId: otherProjectId,
            }),
          );
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalNeutral, logicalClaude],
              physicalRootKeys: [physicalNeutral, physicalClaude],
            }),
            { opId: setupOp.operation.opId, kind: "setup", status: "pending", repairsOpId: null },
          );
          yield* journal.markStepDone(setupOp.operation.opId, 0);
          yield* journal.finish(setupOp.operation.opId, "applied");
          assert.isNull(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalNeutral, logicalClaude],
              physicalRootKeys: [physicalNeutral, physicalClaude],
            }),
          );
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "findActiveClaimForRoots returns operation kind and ranks pending and Copy repair-required claims above Setup repair-required (R-94d)",
  () =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const outerProjectId = ProjectId.make("project-r94d-outer");
          const nestedProjectId = ProjectId.make("project-r94d-nested");
          const nestedPath = "/maint/r94d-outer/nested";
          const noUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: null }];

          const logicalOuterNeutral = `logical:v1:neutral:worktree:${outerProjectId}:outer`;
          const physicalOuterNeutral = "physical:v1:neutral:dev:701:ino:801";
          const logicalOuterClaude = `logical:v1:claude:worktree:${outerProjectId}:outer`;
          const physicalOuterClaude = "physical:v1:claude:dev:701:ino:801";

          // 1. Setup claim reports kind = "setup" for both pending and repair-required.
          const setupOp = yield* journal.reserve(
            {
              ...input("r94d-setup", "/maint/r94d-outer/setup"),
              kind: "setup",
              steps: noUndoStep,
            },
            admissionOf([claim(logicalOuterClaude, physicalOuterClaude, null)], {
              projectId: outerProjectId,
            }),
          );
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalOuterNeutral, logicalOuterClaude],
              physicalRootKeys: [physicalOuterNeutral, physicalOuterClaude],
            }),
            {
              opId: setupOp.operation.opId,
              kind: "setup",
              status: "pending",
              repairsOpId: null,
            },
          );
          yield* journal.finish(setupOp.operation.opId, "repair-required");
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalOuterNeutral, logicalOuterClaude],
              physicalRootKeys: [physicalOuterNeutral, physicalOuterClaude],
            }),
            {
              opId: setupOp.operation.opId,
              kind: "setup",
              status: "repair-required",
              repairsOpId: null,
            },
          );

          // 2a. An exact-root Copy repair-required claim strictly outranks Setup repair-required on the same root.
          const sameRootCopyOp = yield* journal.reserve(
            {
              ...input("r94d-same-copy", "/maint/r94d-outer/leaf-same"),
              kind: "remove-copy",
              plan: {
                executorVersion: 1,
                plan: {
                  copyVersion: 1,
                  mode: "remove-copy",
                  witness: { boundaryPath: "/maint/r94d-outer" },
                },
              },
              steps: noUndoStep,
            },
            admissionOf([claim(logicalOuterNeutral, physicalOuterNeutral, "leaf-same")], {
              projectId: outerProjectId,
            }),
          );
          yield* journal.finish(sameRootCopyOp.operation.opId, "repair-required");
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalOuterNeutral, logicalOuterClaude],
              physicalRootKeys: [physicalOuterNeutral, physicalOuterClaude],
            }),
            {
              opId: sameRootCopyOp.operation.opId,
              kind: "remove-copy",
              status: "repair-required",
              repairsOpId: null,
            },
          );
          yield* journal.retireRepair(sameRootCopyOp.operation.opId);

          // 2b. With activeCopyLimit, a nested Copy repair-required claim is returned alongside exact Setup repair-required.
          const copyOp = yield* journal.reserve(
            {
              ...input("r94d-copy", "/maint/r94d-outer/nested/leaf"),
              kind: "remove-copy",
              plan: {
                executorVersion: 1,
                plan: {
                  copyVersion: 1,
                  mode: "remove-copy",
                  witness: { boundaryPath: nestedPath },
                },
              },
              steps: noUndoStep,
            },
            admissionOf(
              [
                claim(
                  "logical:v1:neutral:registered:r94d-nested",
                  "physical:v1:neutral:dev:702:ino:802",
                  "leaf",
                ),
              ],
              { projectId: nestedProjectId },
            ),
          );
          yield* journal.finish(copyOp.operation.opId, "repair-required");
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalOuterNeutral, logicalOuterClaude],
              physicalRootKeys: [physicalOuterNeutral, physicalOuterClaude],
              activeCopyLimit: 8,
            }),
            {
              opId: setupOp.operation.opId,
              kind: "setup",
              status: "repair-required",
              repairsOpId: null,
              activeCopyClaims: [
                {
                  opId: copyOp.operation.opId,
                  kind: "remove-copy",
                  status: "repair-required",
                  repairsOpId: null,
                  boundaryPath: nestedPath,
                },
              ],
              activeCopyClaimsTruncated: false,
            },
          );

          // 3. A pending Setup claim on a sibling root strictly outranks repair-required.
          const pendingSetup = yield* journal.reserve(
            {
              ...input("r94d-pending-setup", "/maint/r94d-outer/pending-setup"),
              kind: "setup",
              steps: noUndoStep,
            },
            admissionOf([claim(logicalOuterNeutral, physicalOuterNeutral, null)], {
              projectId: outerProjectId,
            }),
          );
          assert.deepStrictEqual(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: [logicalOuterNeutral, logicalOuterClaude],
              physicalRootKeys: [physicalOuterNeutral, physicalOuterClaude],
            }),
            {
              opId: pendingSetup.operation.opId,
              kind: "setup",
              status: "pending",
              repairsOpId: null,
            },
          );
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "findActiveClaimForRoots lists active Copy claim boundaries in one indexed SQL statement without path string matching or projection_projects (R-96b)",
  () =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project-r96b");
          const noUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: null }];

          const copyNested = yield* journal.reserve(
            {
              ...input("r96b-copy-nested", "/r96b/outer/child/leaf-a"),
              kind: "remove-copy",
              plan: {
                executorVersion: 1,
                plan: {
                  copyVersion: 1,
                  mode: "remove-copy",
                  witness: { boundaryPath: "/r96b/outer-📚/child" },
                },
              },
              steps: noUndoStep,
            },
            admissionOf(
              [
                claim(
                  "logical:v1:neutral:registered:r96b-child",
                  "physical:v1:neutral:dev:901:ino:902",
                  "leaf-a",
                ),
              ],
              { projectId },
            ),
          );
          yield* journal.finish(copyNested.operation.opId, "repair-required");

          const copyUnc = yield* journal.reserve(
            {
              ...input("r96b-copy-unc", "/r96b/unc/leaf-b"),
              kind: "update",
              plan: {
                witness: { boundaryPath: "\\\\server\\share\\repo\\child" },
              },
              steps: noUndoStep,
            },
            admissionOf(
              [
                claim(
                  "logical:v1:neutral:registered:r96b-unc",
                  "physical:v1:neutral:dev:903:ino:904",
                  "leaf-b",
                ),
              ],
              { projectId },
            ),
          );

          // Pending Setup on a registered project must NOT appear in activeCopyClaims (exact keys only).
          yield* sql`
            INSERT INTO projection_projects (
              project_id, title, workspace_root, scripts_json, created_at, updated_at
            ) VALUES (
              ${projectId}, 'R96b Setup', '/r96b/wrong-sibling/child', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
            )
          `;
          const pendingSetup = yield* journal.reserve(
            {
              ...input("r96b-setup-pending", "/r96b/setup"),
              kind: "setup",
              steps: noUndoStep,
            },
            admissionOf(
              [
                claim(
                  "logical:v1:neutral:registered:r96b-setup",
                  "physical:v1:neutral:dev:905:ino:906",
                  null,
                ),
              ],
              { projectId },
            ),
          );

          // Capture the REAL SQL emitted by findActiveClaimForRoots and verify 1 statement + EXPLAIN QUERY PLAN.
          const captured: Array<{ sql: string; params: ReadonlyArray<unknown> }> = [];
          const recordSql: Statement.Transformer = (statement) => {
            const [text, params] = statement.compile();
            captured.push({ sql: text, params });
            return Effect.succeed(statement);
          };

          const result = yield* journal
            .findActiveClaimForRoots({
              logicalRootKeys: ["logical:v1:neutral:worktree:outer"],
              physicalRootKeys: ["physical:v1:neutral:dev:1:ino:2"],
              activeCopyLimit: 4,
            })
            .pipe(Effect.provideService(Statement.CurrentTransformer, recordSql));

          assert.strictEqual(captured.length, 1);
          const emittedSql = captured[0]!.sql;
          assert.notInclude(emittedSql, "projection_projects");
          assert.notInclude(emittedSql, "substr(");
          const explainRows = yield* sql.unsafe<{ detail: string }>(
            `EXPLAIN QUERY PLAN ${emittedSql}`,
            captured[0]!.params,
          );
          const planText = explainRows.map((row) => row.detail).join("\n");
          assert.include(planText, "skill_operation_claims_logical_idx");
          assert.include(planText, "skill_operation_claims_physical_idx");
          assert.include(planText, "sqlite_autoindex_skill_operation_claims_1");
          assert.notInclude(planText, "SCAN op");
          assert.notInclude(planText, "SCAN skill_operations");

          // Returns both active Copy boundaries (pending first, then repair-required) and excludes Setup!
          assert.isNotNull(result);
          assert.isNull(result!.opId);
          assert.strictEqual(result!.activeCopyClaimsTruncated, false);
          assert.deepStrictEqual(
            result!.activeCopyClaims?.map((c) => ({
              opId: c.opId,
              status: c.status,
              boundaryPath: c.boundaryPath,
            })),
            [
              {
                opId: copyUnc.operation.opId,
                status: "pending",
                boundaryPath: "\\\\server\\share\\repo\\child",
              },
              {
                opId: copyNested.operation.opId,
                status: "repair-required",
                boundaryPath: "/r96b/outer-📚/child",
              },
            ],
          );

          // Exact-key lookup still matches pending Setup by its own root keys.
          const setupExact = yield* journal.findActiveClaimForRoots({
            logicalRootKeys: ["logical:v1:neutral:registered:r96b-setup"],
            physicalRootKeys: ["physical:v1:neutral:dev:905:ino:906"],
            activeCopyLimit: 4,
          });
          assert.strictEqual(setupExact?.opId, pendingSetup.operation.opId);
          assert.strictEqual(setupExact?.kind, "setup");

          // activeCopyLimit=1 truncates and reports overflowClaimPath.
          const truncated = yield* journal.findActiveClaimForRoots({
            logicalRootKeys: ["logical:v1:neutral:worktree:outer"],
            physicalRootKeys: ["physical:v1:neutral:dev:1:ino:2"],
            activeCopyLimit: 1,
          });
          assert.strictEqual(truncated?.activeCopyClaims?.length, 1);
          assert.strictEqual(truncated?.activeCopyClaimsTruncated, true);
          assert.strictEqual(truncated?.overflowClaimPath, "/r96b/outer-📚/child");

          // Once all claims are cleared, returns null in 1 SQL statement.
          yield* journal.retireRepair(copyNested.operation.opId);
          yield* journal.finish(copyUnc.operation.opId, "conflict");
          yield* journal.finish(pendingSetup.operation.opId, "conflict");
          assert.isNull(
            yield* journal.findActiveClaimForRoots({
              logicalRootKeys: ["logical:v1:neutral:worktree:outer"],
              physicalRootKeys: ["physical:v1:neutral:dev:1:ino:2"],
              activeCopyLimit: 4,
            }),
          );
        }),
      );
    }).pipe(Effect.provide(setup)),
);

const historyEnvironment = EnvironmentId.make("history-fixture");
const historyOpId = SkillOperationId.make("a".repeat(32));
const isHistoryResult = Schema.is(SkillListOperationsResult);
const decodeHistoryResult = Schema.decodeUnknownSync(SkillListOperationsResult);

it("round-trips an opaque history cursor and rejects malformed and foreign cursors", () => {
  const before = { time: 23, opId: historyOpId };
  const entry = decodeHistoryResult({
    operations: [
      {
        opId: historyOpId,
        action: { kind: "setup" },
        direction: "forward",
        operationClass: "filesystem",
        status: "pending",
        createdAt: before.time,
        finishedAt: null,
        targetIdentity: null,
        targets: [],
      },
    ],
    nextCursor: null,
  }).operations[0]!;
  const cursor = toSkillHistoryResult(historyEnvironment, [entry, entry], 1).nextCursor!;
  assert.deepEqual(decodeSkillHistoryCursor(historyEnvironment, cursor), before);
  assert.isNull(decodeSkillHistoryCursor(EnvironmentId.make("other-environment"), cursor));
  for (const invalid of [
    "",
    cursor + "=",
    cursor + "a",
    "a".repeat(513),
    Buffer.from(JSON.stringify(["skill-inventory:v1", 23, historyOpId])).toString("base64url"),
    Buffer.from(JSON.stringify(["skill-history:v1", "f".repeat(64), -1, historyOpId])).toString(
      "base64url",
    ),
  ]) {
    assert.isNull(decodeSkillHistoryCursor(historyEnvironment, invalid));
  }
});

it.effect(
  "uses a stable time and id cursor with one sentinel and the same eligibility for exact lookup",
  () =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const options = { includePaths: true, limit: 1 };
          const reserve = (name: string, kind: "update" | "setup" | "move" = "update") =>
            journal
              .reserve({
                ...input(name, `/private/${name}`),
                kind,
                steps: [{ preimage: "before", postimage: "after", undo: null }],
              })
              .pipe(Effect.map(({ operation }) => operation.opId));
          const age = 30 * 24 * 60 * 60 * 1000;
          const old = yield* reserve("old");
          yield* journal.finish(old, "conflict");
          const repair = yield* reserve("repair", "setup");
          yield* journal.finish(repair, "repair-required");
          yield* TestClock.setTime(age);
          const older = yield* reserve("older");
          yield* journal.finish(older, "conflict");
          yield* TestClock.setTime(age + 1);
          const sameTime = [yield* reserve("same-time-1"), yield* reserve("same-time-2")]
            .sort()
            .reverse();
          yield* TestClock.setTime(age + 2);
          const moving = yield* reserve("moving");
          yield* TestClock.setTime(age + 3);
          const nonC = yield* reserve("non-c", "move");

          const first = yield* journal.listHistoryPage(options);
          assert.deepEqual(
            first.map(({ opId }) => opId),
            [moving, sameTime[0]],
          );
          const result = toSkillHistoryResult(historyEnvironment, first, options.limit);
          assert.deepEqual(
            result.operations.map(({ opId }) => opId),
            [moving],
          );
          assert.isNotNull(result.nextCursor);

          yield* journal.finish(moving, "conflict");
          const seen = result.operations.map(({ opId }) => opId);
          let next: string | null = result.nextCursor;
          for (const expected of [...sameTime, older, repair]) {
            const before = decodeSkillHistoryCursor(historyEnvironment, next!);
            assert.isNotNull(before);
            const page = yield* journal.listHistoryPage({ ...options, before: before! });
            const projected = toSkillHistoryResult(historyEnvironment, page, options.limit);
            assert.deepEqual(
              projected.operations.map(({ opId }) => opId),
              [expected],
            );
            seen.push(...projected.operations.map(({ opId }) => opId));
            next = projected.nextCursor;
          }
          assert.deepEqual(seen, [moving, ...sameTime, older, repair]);
          assert.isNull(next);
          assert.deepEqual(
            (yield* journal.listHistoryPage({ ...options, onlyOpId: moving })).map(
              ({ opId, status }) => [opId, status],
            ),
            [[moving, "conflict"]],
          );
          for (const onlyOpId of [old, nonC, historyOpId]) {
            assert.deepEqual(yield* journal.listHistoryPage({ ...options, onlyOpId }), []);
          }
          const redacted = yield* journal.listHistoryPage({
            ...options,
            includePaths: false,
            onlyOpId: moving,
          });
          assert.isNull(redacted[0]?.targetIdentity);
          assert.deepEqual(redacted[0]?.targets, []);
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect(
  "reads target outcomes from one bounded marker snapshot without opening missing inverse files",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, use: open } = yield* fixture();
      let reads = 0;
      const watchReads = FileSystem.make({
        ...fs,
        open: (file, options) => {
          if (file.startsWith(root)) reads++;
          return fs.open(file, options);
        },
        readFile: (file) => {
          if (file.startsWith(root)) reads++;
          return fs.readFile(file);
        },
        stat: (file) => {
          if (file.startsWith(root)) reads++;
          return fs.stat(file);
        },
      });

      const targetIdentity = SkillOperationTargetIdentity.make(`skill:v1:${"a".repeat(64)}`);
      const opId = yield* open(
        Effect.gen(function* () {
          const journal = yield* SkillOperationJournal;
          const { operation } = yield* journal.reserve({
            ...input("history-targets"),
            plan: {
              executorVersion: 1,
              direction: "undo",
              plan: {
                mode: "link",
                originalTargetIdentity: targetIdentity,
                witness: { path: "/private/checkout" },
              },
            },
            steps: threeSteps,
          });
          yield* journal.markStepDone(operation.opId, 0, { version: 1, kind: "absent" });
          yield* journal.finish(operation.opId, "partial", {
            version: 1,
            targets: [{ ordinal: 0, status: "partial", reason: "changed-copy" }],
          });
          yield* fs.remove(path.join(root, operation.opId), { recursive: true });
          return operation.opId;
        }),
      );

      const page = yield* open(
        SkillOperationJournal.use((journal) =>
          journal.listHistoryPage({ includePaths: true, limit: 50 }),
        ),
        watchReads,
      );
      const result = toSkillHistoryResult(historyEnvironment, page, 50);
      assert.isTrue(isHistoryResult(result));
      assert.equal(reads, 0);
      assert.deepEqual(result.operations[0]?.action, { kind: "update", mode: "link" });
      assert.equal(result.operations[0]?.direction, "undo");
      assert.equal(result.operations[0]?.opId, opId);
      assert.deepEqual(result.operations[0]?.targets, [
        { targetIdentity, status: "partial", reason: "changed-copy" },
      ]);
      const wire = JSON.stringify(result);
      for (const privateValue of [
        "/private/",
        "session-a",
        "history-targets",
        "planJson",
        "preimage",
        "receiptJson",
      ]) {
        assert.notInclude(wire, privateValue);
      }
    }).pipe(Effect.provide(setup)),
);

const linkHistoryEnvelope = {
  executorVersion: 1,
  direction: "undo",
  plan: { mode: "link", originalTargetIdentity: `skill:v1:${"a".repeat(64)}` },
};

const tolerantHistoryCases = [
  { scenario: "settlement" },
  { scenario: "marker" },
  { scenario: "marker blob" },
  { scenario: "redacted direction" },
  {
    scenario: "wide mode",
    plan: { ...linkHistoryEnvelope, plan: { ...linkHistoryEnvelope.plan, mode: 2 ** 53 } },
  },
  { scenario: "wide direction", plan: { ...linkHistoryEnvelope, direction: 2 ** 53 } },
  {
    scenario: "wide original identity",
    plan: {
      ...linkHistoryEnvelope,
      plan: { ...linkHistoryEnvelope.plan, originalTargetIdentity: 2 ** 53 },
    },
  },
  { scenario: "boolean version", plan: { ...linkHistoryEnvelope, executorVersion: true } },
  {
    scenario: "object original identity",
    plan: {
      ...linkHistoryEnvelope,
      plan: { ...linkHistoryEnvelope.plan, originalTargetIdentity: { version: 2 } },
    },
  },
  {
    scenario: "missing direction",
    plan: { executorVersion: 1, plan: linkHistoryEnvelope.plan },
  },
  { scenario: "unrecognized direction", plan: { ...linkHistoryEnvelope, direction: "legacy" } },
] as const;

it.effect.each(tolerantHistoryCases)(
  "preserves history metadata with $scenario evidence",
  (variant) =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const journal = yield* SkillOperationJournal;
          const { scenario } = variant;
          const journalTarget = `skill:v1:${"b".repeat(64)}`;
          const old = yield* journal.reserve({
            ...input("evidence-old", "plan" in variant ? journalTarget : "/private/old"),
            plan:
              "plan" in variant
                ? variant.plan
                : {
                    executorVersion: 1,
                    direction: "undo",
                    plan: { mode: "link", witness: { path: "/private/old" } },
                  },
            steps: [{ preimage: "before", postimage: "after", undo: null }],
          });
          const { opId } = old.operation;
          yield* journal.markStepDone(opId, 0, { version: 1, kind: "absent" });
          yield* journal.finish(opId, "applied", {
            version: 1,
            reason: "resolved",
            targets: [{ ordinal: 0, status: "applied" }],
          });
          yield* TestClock.setTime(1);
          const healthy = yield* journal.reserve(input("evidence-new", "/private/new"));
          if ("plan" in variant) {
            for (const includePaths of [true, false]) {
              for (const [view, filter] of [
                ["sentinel", { limit: 1 }],
                ["visible", { limit: 2 }],
                ["exact", { limit: 1, onlyOpId: opId }],
              ] as const) {
                const read = yield* Effect.exit(
                  journal.listHistoryPage({ includePaths, ...filter }),
                );
                const label = `${includePaths ? "detailed" : "redacted"} ${view}`;
                expect.soft(read, label).toMatchObject({ _tag: "Success" });
                if (Exit.isFailure(read)) continue;

                const rows = read.value;
                expect
                  .soft(
                    rows.map((item) => item.opId),
                    label,
                  )
                  .toEqual(view === "exact" ? [opId] : [healthy.operation.opId, opId]);
                expect.soft(rows.at(-1), label).toMatchObject({
                  status: "applied",
                  action: { kind: "update", mode: "copy" },
                  direction: "forward",
                  targetIdentity: includePaths ? journalTarget : null,
                  targets:
                    includePaths && view !== "sentinel"
                      ? [{ targetIdentity: journalTarget, status: "applied", reason: "resolved" }]
                      : [],
                });
                if (view === "sentinel") {
                  const first = toSkillHistoryResult(historyEnvironment, rows, 1);
                  assert.isTrue(isHistoryResult(first));
                  assert.deepEqual(first.operations, [rows[0]!]);
                  const before = decodeSkillHistoryCursor(historyEnvironment, first.nextCursor!);
                  assert.deepEqual(before, { time: 1, opId: healthy.operation.opId });
                  const continued = yield* journal.listHistoryPage({
                    includePaths,
                    limit: 1,
                    before: before!,
                  });
                  assert.deepEqual(
                    continued.map((item) => item.opId),
                    [opId],
                  );
                }
              }
            }
            return;
          }
          if (scenario === "redacted direction") {
            const [detail] = yield* journal.listHistoryPage({
              includePaths: true,
              limit: 1,
              onlyOpId: opId,
            });
            const [redacted] = yield* journal.listHistoryPage({
              includePaths: false,
              limit: 1,
              onlyOpId: opId,
            });
            assert.deepEqual(redacted, { ...detail!, targetIdentity: null, targets: [] });
            return;
          }

          if (scenario === "settlement") {
            yield* sql`UPDATE skill_operations SET finish_details_json = '{"version":2}' WHERE op_id = ${opId}`;
          } else {
            const receipt = '{"version":2,"kind":"absent"}';
            yield* sql`UPDATE skill_operation_steps SET receipt_json =
              ${scenario === "marker blob" ? sql`CAST(${receipt} AS BLOB)` : sql`${receipt}`}
              WHERE op_id = ${opId}`;
          }
          const page = yield* journal.listHistoryPage({ includePaths: true, limit: 1 });
          assert.deepEqual(
            page.map((item) => item.opId),
            [healthy.operation.opId, opId],
          );
          assert.deepEqual(page[1]?.targets, []);
          assert.isNotNull(toSkillHistoryResult(historyEnvironment, page, 1).nextCursor);
          const both = yield* journal.listHistoryPage({ includePaths: true, limit: 2 });
          assert.deepEqual(
            both.map((item) => item.opId),
            [healthy.operation.opId, opId],
          );
          assert.equal(both[1]?.targets[0]?.status, "repair-required");
          const [entry] = yield* journal.listHistoryPage({
            includePaths: true,
            limit: 1,
            onlyOpId: opId,
          });
          assert.include(entry, {
            opId,
            status: "applied",
            operationClass: "filesystem",
            createdAt: 0,
            finishedAt: 0,
          });
          assert.deepEqual(entry?.targets, [
            { targetIdentity: entry!.targetIdentity!, status: "repair-required" },
          ]);
          const [redacted] = yield* journal.listHistoryPage({
            includePaths: false,
            limit: 1,
            onlyOpId: opId,
          });
          assert.deepEqual(redacted, { ...entry!, targetIdentity: null, targets: [] });
          assert.equal(
            (yield* Effect.flip(journal.findById(opId, { includePaths: true })))._tag,
            "SkillOperationJournalRefused",
          );
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect.each([
  {
    scenario: "contradictory disposition",
    ordinal: 0,
    disposition: "conflict",
    removeMarkers: false,
  },
  { scenario: "missing markers", ordinal: 0, disposition: "applied", removeMarkers: true },
  { scenario: "ordinal one", ordinal: 1, disposition: "conflict", removeMarkers: false },
] as const)(
  "omits the reason from an unproved target with $scenario",
  ({ ordinal, disposition, removeMarkers }) =>
    Effect.gen(function* () {
      const { use: open } = yield* fixture();
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const journal = yield* SkillOperationJournal;
          const {
            operation: { opId },
          } = yield* journal.reserve({
            ...input("history-unproved"),
            steps: [{ preimage: "before", postimage: "after", undo: null }],
          });
          yield* journal.markStepDone(opId, 0, { version: 1, kind: "absent" });
          yield* journal.finish(opId, "applied", {
            version: 1,
            reason: "resolved",
            targets: [{ ordinal, status: disposition, reason: "resolved" }],
          });
          if (removeMarkers) yield* sql`DELETE FROM skill_operation_steps WHERE op_id = ${opId}`;

          const [paged] = yield* journal.listHistoryPage({ includePaths: true, limit: 2 });
          const [exact] = yield* journal.listHistoryPage({
            includePaths: true,
            limit: 1,
            onlyOpId: opId,
          });
          assert.deepEqual(paged, exact);
          assert.equal(exact?.status, "applied");
          assert.deepEqual(exact?.targets, [
            { targetIdentity: exact!.targetIdentity!, status: "repair-required" },
          ]);
        }),
      );
    }).pipe(Effect.provide(setup)),
);

it.effect("keeps the reasons of an explicit repair settlement and an acknowledgement receipt", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture();
    yield* open(
      SkillOperationJournal.use((journal) =>
        Effect.gen(function* () {
          const steps = [{ preimage: "before", postimage: "after", undo: null }];
          const { operation: original } = yield* journal.reserve({
            ...input("history-repair"),
            steps,
          });
          yield* journal.finish(original.opId, "repair-required", {
            version: 1,
            targets: [{ ordinal: 0, status: "repair-required", reason: "changed-copy" }],
          });
          const [before] = yield* journal.listHistoryPage({
            includePaths: true,
            limit: 1,
            onlyOpId: original.opId,
          });
          const unresolved = [
            {
              targetIdentity: before!.targetIdentity!,
              status: "repair-required",
              reason: "changed-copy",
            },
          ] as const;
          assert.deepEqual(before?.targets, unresolved);

          const { operation: repair } = yield* journal.reserve(
            { ...input("history-acknowledge", "/private/repair"), steps },
            admissionOf([], {
              related: { opId: original.opId, purpose: "repair", mode: "acknowledge" },
            }),
          );
          yield* journal.markStepDone(repair.opId, 0, {
            version: 1,
            kind: "repair-ack",
            disposition: "checkout-gone",
            placementId: null,
          });
          yield* journal.finishRepair(repair.opId, original.opId, "checkout-gone", undefined, {
            version: 1,
            targets: [],
          });
          const history = yield* journal.listHistoryPage({ includePaths: true, limit: 2 });
          const retired = history.find(({ opId }) => opId === original.opId);
          const applied = history.find(({ opId }) => opId === repair.opId);
          assert.equal(retired?.status, "retired");
          assert.deepEqual(retired?.targets, unresolved);
          assert.deepEqual(applied?.targets, [
            {
              targetIdentity: applied!.targetIdentity!,
              status: "applied",
              reason: "checkout-gone",
            },
          ]);
        }),
      ),
    );
  }).pipe(Effect.provide(setup)),
);

it.effect("uses the history index for the first page and a deep seek", () =>
  Effect.gen(function* () {
    const { dbPath, use: open } = yield* fixture();
    yield* open(
      Effect.gen(function* () {
        const journal = yield* SkillOperationJournal;
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1000)
            INSERT INTO skill_operations(op_id,issuer_session_id,request_id,target_identity,operation_kind,schema_version,status,precondition_digest,plan_json,reserved_bytes,created_at,finished_at)
            SELECT printf('%032x',i),'qa',printf('r%d',i),printf('target%d',i),CASE WHEN i%12=0 THEN 'move' ELSE 'setup' END,1,
              CASE WHEN i<=50 THEN 'conflict' WHEN i<=52 THEN 'pending' ELSE 'repair-required' END,
              'qa','{}',0,i,CASE WHEN i NOT IN (51,52) THEN i ELSE NULL END FROM seq`);
          db.exec(`INSERT INTO skill_operation_steps(op_id,ordinal,expected_preimage,expected_postimage,state)
            SELECT op_id,0,'{}','after','pending' FROM skill_operations`);
          const opId = SkillOperationId.make((100).toString(16).padStart(32, "0"));
          for (const filter of [{}, { before: { time: 100, opId } }, { onlyOpId: opId }]) {
            const captured: Array<readonly [string, ReadonlyArray<unknown>]> = [];
            const observer: Statement.Transformer = (statement) => {
              captured.push(statement.compile());
              return Effect.succeed(statement);
            };
            yield* journal
              .listHistoryPage({ includePaths: true, limit: 20, ...filter })
              .pipe(Effect.provideService(Statement.CurrentTransformer, observer));
            assert.lengthOf(captured, 1);
            const [query, parameters] = captured[0]!;
            const args = parameters as ReadonlyArray<NodeSqlite.SQLInputValue>;
            const explain = db
              .prepare("EXPLAIN QUERY PLAN " + query)
              .all(...args)
              .map((row) => String(row.detail));
            const diagnostic = explain.join("\n");
            if (filter.onlyOpId !== undefined) {
              assert.match(diagnostic, /sqlite_autoindex_skill_operations_1.*op_id=/);
            } else {
              assert.include(diagnostic, "skill_operations_history_page_idx");
              assert.notMatch(diagnostic, /^SCAN skill_operations$/m);
              assert.notMatch(diagnostic, /TEMP B-TREE FOR (?:.* )?ORDER BY/);
              if (filter.before !== undefined)
                assert.match(diagnostic, /SEARCH.*history_time,op_id/);
            }
          }
        } finally {
          db.close();
        }
      }),
    );
  }).pipe(Effect.provide(setup)),
);

it("truncates the serialized page at the last encoded item and retains its cursor", () => {
  const entry = decodeHistoryResult({
    operations: [
      {
        opId: historyOpId,
        action: { kind: "setup" },
        direction: "forward",
        operationClass: "filesystem",
        status: "repair-required",
        createdAt: 1,
        finishedAt: 2,
        targetIdentity: null,
        targets: Array.from({ length: 64 }, () => ({
          targetIdentity: `skill:v1:${"f".repeat(64)}`,
          status: "repair-required",
        })),
      },
    ],
    nextCursor: null,
  }).operations[0]!;
  const entries = Array.from({ length: 101 }, (_, index) => ({
    ...entry,
    opId: SkillOperationId.make((100 - index).toString(16).padStart(32, "0")),
  }));
  const partial = toSkillHistoryResult(historyEnvironment, entries, 100);
  const last = partial.operations.at(-1)!;
  assert.isAbove(partial.operations.length, 0);
  assert.isBelow(partial.operations.length, 100);
  assert.isTrue(isHistoryResult(partial));
  assert.deepEqual(decodeSkillHistoryCursor(historyEnvironment, partial.nextCursor!), {
    time: last.finishedAt,
    opId: last.opId,
  });
  assert.isFalse(
    isHistoryResult({
      ...partial,
      operations: [...partial.operations, entries[partial.operations.length]],
    }),
  );
});
