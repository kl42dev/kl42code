import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId } from "@t3tools/contracts";
import {
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Journal from "./SkillOperationJournal.ts";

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
