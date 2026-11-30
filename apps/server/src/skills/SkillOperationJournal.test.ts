import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId } from "@t3tools/contracts";
import {
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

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
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath, writerWorker })));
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
  return { fs, path, root, stateDir, use };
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
            yield* write(journal.markStepDone(operation.opId, ordinal, "applied"));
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
              (yield* journal.readUndo(recovery.operation.opId, "continuation")).preimages,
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
          const retry = yield* journal.reserve(input("request", "/different"));
          assert.equal(retry.kind, "existing");
          assert.equal(retry.operation.opId, first.operation.opId);
          yield* journal.finish(first.operation.opId, "conflict");
          const finished = yield* journal.reserve(prepared);
          assert.equal(finished.kind, "existing");
          assert.equal(finished.operation.status, "conflict");
          const other = yield* journal.reserve(input("request", "/private/target", "session-b"));
          assert.equal(other.kind, "reserved");
          assert.notEqual(other.operation.opId, first.operation.opId);

          const hidden = yield* journal.listHistory(false);
          assert.sameMembers(
            hidden.map(({ opId }) => opId),
            [first.operation.opId, other.operation.opId],
          );
          assert.notInclude(JSON.stringify(hidden), "private");
          assert.notInclude(JSON.stringify(hidden), "session-a");
          assert.include(JSON.stringify(yield* journal.listHistory(true)), "/private/target");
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
          yield* journal.markStepDone(operation.opId, 1, "applied").pipe(Effect.flip),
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
          yield* journal.markStepDone(operation.opId, 0, "applied");
          yield* journal.finish(operation.opId, "partial");
        });
        const rolledBack = yield* sql
          .withTransaction(publish.pipe(Effect.andThen(Effect.fail("caller aborted"))))
          .pipe(Effect.flip);
        assert.equal(rolledBack, "caller aborted");
        assert.deepEqual(yield* sql`SELECT id FROM fixture_placement`, []);
        const pending = yield* journal.findByRequest(prepared.issuerSessionId, prepared.requestId);
        assert.equal(pending?.status, "pending");
        assert.equal(pending?.steps[0]?.state, "pending");
        yield* sql.withTransaction(publish);
        assert.deepEqual(yield* sql`SELECT id FROM fixture_placement`, [{ id: "placement" }]);
        const { operation: done } = yield* journal.readUndo(operation.opId);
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
            assert.lengthOf(yield* journal.listHistory(false), 102);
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
            assert.lengthOf(yield* journal.listHistory(false), 2);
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
        assert.lengthOf(yield* journal.listHistory(false), 16);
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
              yield* journal.markStepDone(operation.opId, ordinal, "applied");
            }
            yield* journal.finish(operation.opId, "applied");

            const directory = path.join(root, operation.opId);
            const file = path.join(directory, "0.bin");
            assert.equal((yield* fs.stat(directory)).mode & 0o777, 0o700);
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.deepEqual((yield* journal.readUndo(operation.opId)).preimages, [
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
              (yield* journal.listHistory(false)).map((record) => record.opId),
              [opId],
            );
            assert.propertyVal(
              yield* journal.readUndo(opId).pipe(Effect.flip),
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

it.effect("requires a connection that syncs every journal commit", () =>
  Effect.gen(function* () {
    const { use: open } = yield* fixture(false, "NORMAL");
    assert.propertyVal(
      yield* open(SkillOperationJournal.use((journal) => journal.listHistory(false))).pipe(
        Effect.flip,
      ),
      "reason",
      "durability-required",
    );
  }).pipe(Effect.provide(setup)),
);
