// @effect-diagnostics-next-line nodeBuiltinImport:off - Persisted identifiers and file checksums use Node crypto.
import * as NodeCrypto from "node:crypto";
import type { AuthSessionId } from "@t3tools/contracts";
import {
  SkillOperationFinishedStatus,
  SkillOperationId,
  SkillOperationKind,
  SkillOperationRefusalReason,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
  type SkillOperationStatus,
  type SkillOperationStepState,
} from "@t3tools/contracts/skillOperations";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";

const schemaVersion = 1;
const undoBytesPerOperation = 16 * 1024 * 1024;
const undoBytesTotal = 256 * 1024 * 1024;
const finishedLimit = 100;
const historyAgeMs = 30 * 24 * 60 * 60 * 1000;
const planBytesLimit = 256 * 1024;
const stepLimit = 256;
const imageBytesLimit = 4096;

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const StoredPreimage = Schema.fromJsonString(
  Schema.Struct({
    fingerprint: Schema.String,
    undo: Schema.NullOr(
      Schema.Struct({
        sha256: Digest,
        size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: undoBytesPerOperation })),
      }),
    ),
  }),
);
const decodePreimage = Schema.decodeUnknownEffect(StoredPreimage);
const encodePreimage = Schema.encodeEffect(StoredPreimage);
const encodePlan = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const isDigest = Schema.is(Digest);
const isOpId = Schema.is(SkillOperationId);
const isRequestId = Schema.is(SkillOperationRequestId);
const isTargetIdentity = Schema.is(SkillOperationTargetIdentity);
const isKind = Schema.is(SkillOperationKind);
const isFinishedStatus = Schema.is(SkillOperationFinishedStatus);

class SkillOperationJournalRefused extends Schema.TaggedError<
  SkillOperationJournalRefused,
  { readonly brand: unique symbol }
>()("SkillOperationJournalRefused", {
  reason: SkillOperationRefusalReason,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return `Skill operation journal refused: ${this.reason}.`;
  }
}

type Failure = SkillOperationJournalRefused | SqlError.SqlError;
type UndoRef = NonNullable<(typeof StoredPreimage.Type)["undo"]>;

interface Reservation {
  readonly issuerSessionId: AuthSessionId;
  readonly requestId: SkillOperationRequestId;
  readonly targetIdentity: SkillOperationTargetIdentity;
  readonly kind: SkillOperationKind;
  readonly preconditionDigest: string;
  readonly plan: Schema.Json;
  readonly steps: ReadonlyArray<{
    readonly preimage: string;
    readonly postimage: string;
    readonly undo: Uint8Array | null;
  }>;
}

interface OperationHistory {
  readonly opId: SkillOperationId;
  readonly kind: SkillOperationKind;
  readonly status: SkillOperationStatus;
  readonly createdAt: number;
  readonly finishedAt: number | null;
  readonly targetIdentity: SkillOperationTargetIdentity | null;
}

interface OperationRow extends OperationHistory {
  readonly targetIdentity: SkillOperationTargetIdentity;
  readonly issuerSessionId: AuthSessionId;
  readonly requestId: SkillOperationRequestId;
  readonly schemaVersion: number;
  readonly preconditionDigest: string;
  readonly planJson: string;
  readonly preimageRef: SkillOperationId | null;
  readonly reservedBytes: number;
}

interface JournalStep {
  readonly ordinal: number;
  readonly preimage: string;
  readonly postimage: string;
  readonly undo: UndoRef | null;
  readonly state: SkillOperationStepState;
  readonly outcome: SkillOperationFinishedStatus | null;
}
type Operation = OperationRow & { readonly steps: ReadonlyArray<JournalStep> };
type ReservationResult = {
  readonly kind: "reserved" | "existing";
  readonly operation: Operation;
};
type StartClassification =
  | { readonly kind: "closed" | "repair-required"; readonly opId: SkillOperationId }
  | { readonly kind: "continuable"; readonly operation: Operation; readonly visibleSteps: number };
type Observe = (operation: Operation) => Effect.Effect<ReadonlyArray<string | null> | null>;

export class SkillOperationJournal extends Context.Service<
  SkillOperationJournal,
  {
    readonly reserve: (input: Reservation) => Effect.Effect<ReservationResult, Failure>;
    readonly findByRequest: (
      issuerSessionId: AuthSessionId,
      requestId: SkillOperationRequestId,
    ) => Effect.Effect<Operation | undefined, Failure>;
    readonly markStepDone: (
      opId: SkillOperationId,
      ordinal: number,
      outcome: SkillOperationFinishedStatus,
    ) => Effect.Effect<void, Failure>;
    readonly finish: (
      opId: SkillOperationId,
      status: SkillOperationFinishedStatus,
    ) => Effect.Effect<void, Failure>;
    readonly listHistory: (
      includePaths: boolean,
    ) => Effect.Effect<ReadonlyArray<OperationHistory>, Failure>;
    readonly readUndo: (
      opId: SkillOperationId,
      purpose?: "undo" | "continuation",
    ) => Effect.Effect<
      {
        readonly operation: Operation;
        readonly preimages: ReadonlyArray<Uint8Array | null>;
      },
      Failure
    >;
    /** Call once under server ownership before admitting mutation callers. */
    readonly classifyOnStart: (
      observe: Observe,
    ) => Effect.Effect<ReadonlyArray<StartClassification>, Failure>;
  }
>()("t3/skills/SkillOperationJournal") {}

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const undoError = (cause: PlatformError.PlatformError) =>
  new SkillOperationJournalRefused({ reason: "undo-unavailable", cause });
const planError = (cause: Schema.SchemaError) =>
  new SkillOperationJournalRefused({ reason: "invalid-plan", cause });

function validImages(preimage: string, postimage: string): boolean {
  return (
    preimage !== postimage &&
    [preimage, postimage].every(
      (image) => image.length > 0 && Buffer.byteLength(image) <= imageBytesLimit,
    )
  );
}

function visiblePrefix(operation: Operation, observed: ReadonlyArray<string | null>) {
  if (observed.length !== operation.steps.length) return undefined;
  let visible = 0;
  let unrecorded = false;
  for (const step of operation.steps) {
    const image = observed[step.ordinal];
    if (image === step.preimage && step.state === "pending") continue;
    if (image !== step.postimage || step.ordinal !== visible || unrecorded) return undefined;
    unrecorded = step.state === "pending";
    visible++;
  }
  return visible;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const stateDir = path.resolve(config.stateDir);
  const [settings] = yield* sql<{ synchronous: number; foreignKeys: number; journalMode: string }>`
    SELECT (SELECT synchronous FROM pragma_synchronous) AS synchronous,
      (SELECT foreign_keys FROM pragma_foreign_keys) AS foreignKeys,
      (SELECT journal_mode FROM pragma_journal_mode) AS journalMode
  `;
  if (
    !settings ||
    settings.synchronous < 2 ||
    settings.foreignKeys !== 1 ||
    settings.journalMode === "off" ||
    settings.journalMode === "memory"
  ) {
    return yield* new SkillOperationJournalRefused({ reason: "durability-required" });
  }

  const undoRoot = path.join(stateDir, "library", "undo", "v1");
  const directoryFor = (opId: SkillOperationId) => path.join(undoRoot, opId);
  const fileFor = (opId: SkillOperationId, ordinal: number) =>
    path.join(directoryFor(opId), `${ordinal}.bin`);
  const removeDirectory = (directory: string) =>
    fs.remove(directory, { recursive: true, force: true });
  const syncDirectory = Effect.fn("SkillOperationJournal.syncUndoDirectory")(function* (
    directory: string,
  ) {
    yield* (yield* fs.open(directory, { flag: "r" })).sync;
  }, Effect.scoped);
  const writeFile = Effect.fn("SkillOperationJournal.writeUndoFile")(function* (
    filePath: string,
    bytes: Uint8Array,
  ) {
    const file = yield* fs.open(filePath, { flag: "wx", mode: 0o600 });
    yield* file.writeAll(bytes);
    yield* file.sync;
  }, Effect.scoped);

  const activeStatus = sql`status IN ('pending', 'repair-required')`;
  const evictableStatus = sql`status IN ('applied', 'conflict', 'partial')`;
  const historyColumns = sql`
    op_id AS opId, operation_kind AS kind, status, created_at AS createdAt, finished_at AS finishedAt
  `;
  const operationColumns = sql`
    ${historyColumns}, target_identity AS targetIdentity, issuer_session_id AS issuerSessionId,
    request_id AS requestId, schema_version AS schemaVersion, precondition_digest AS preconditionDigest,
    plan_json AS planJson, preimage_ref AS preimageRef, reserved_bytes AS reservedBytes
  `;
  const lookupRequest = Effect.fn("SkillOperationJournal.lookupRequest")(function* (
    issuerSessionId: AuthSessionId,
    requestId: SkillOperationRequestId,
  ) {
    const [row] = yield* sql<OperationRow>`
      SELECT ${operationColumns} FROM skill_operations
      WHERE issuer_session_id = ${issuerSessionId} AND request_id = ${requestId}
    `;
    return row;
  });

  const loadOperation = Effect.fn("SkillOperationJournal.loadOperation")(function* (
    row: OperationRow,
  ) {
    if (row.schemaVersion !== schemaVersion) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-plan" });
    }
    const records = yield* sql<Omit<JournalStep, "preimage" | "undo"> & { preimageJson: string }>`
      SELECT ordinal, expected_preimage AS preimageJson, expected_postimage AS postimage, state, outcome
      FROM skill_operation_steps WHERE op_id = ${row.opId} ORDER BY ordinal
    `;
    if (records.length === 0 || records.length > stepLimit) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-plan" });
    }
    const steps: JournalStep[] = [];
    for (const { preimageJson, ...step } of records) {
      const { fingerprint, undo } = yield* decodePreimage(preimageJson).pipe(
        Effect.mapError(planError),
      );
      if (step.ordinal !== steps.length || !validImages(fingerprint, step.postimage)) {
        return yield* new SkillOperationJournalRefused({ reason: "invalid-plan" });
      }
      steps.push({ ...step, preimage: fingerprint, undo });
    }
    return { ...row, steps } satisfies Operation;
  });

  const prune = Effect.fn("SkillOperationJournal.prune")(function* (
    now: number,
    incoming?: number,
  ) {
    const [usage] = yield* sql<{ bytes: number }>`
      SELECT COALESCE(SUM(reserved_bytes), 0) AS bytes FROM skill_operations
    `;
    let total = (usage?.bytes ?? 0) + (incoming ?? 0);
    const terminal = yield* sql<{ opId: SkillOperationId; bytes: number; finishedAt: number }>`
      SELECT op_id AS opId, reserved_bytes AS bytes, finished_at AS finishedAt
      FROM skill_operations WHERE ${evictableStatus} ORDER BY finished_at ASC, op_id ASC
    `;
    const evicted: SkillOperationId[] = [];
    for (const row of terminal) {
      if (
        row.finishedAt > now - historyAgeMs &&
        total <= undoBytesTotal &&
        terminal.length - evicted.length <= finishedLimit
      )
        break;
      total -= row.bytes;
      evicted.push(row.opId);
    }
    if (incoming !== undefined && total > undoBytesTotal) {
      return yield* new SkillOperationJournalRefused({ reason: "undo-capacity" });
    }
    if (evicted.length === 0) return false;
    yield* sql`DELETE FROM skill_operations WHERE ${sql.in("op_id", evicted)}`;
    return true;
  });

  // The SQLite writer excludes reservations while any unreferenced directory is removed.
  const reclaimUndo = Effect.fn("SkillOperationJournal.reclaimUndo")(function* () {
    const entries = yield* fs.readDirectory(undoRoot).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" ? Effect.succeed([]) : Effect.fail(cause),
      }),
    );
    if (entries.length === 0) return;
    const retained = yield* sql<{
      opId: SkillOperationId;
    }>`SELECT op_id AS opId FROM skill_operations`;
    const referenced = new Set(retained.map(({ opId }) => opId));
    const orphans = entries.filter((entry) => isOpId(entry) && !referenced.has(entry));
    for (const orphan of orphans) yield* removeDirectory(path.join(undoRoot, orphan));
    if (orphans.length > 0) yield* syncDirectory(undoRoot);
  });

  const writeUndo = Effect.fn("SkillOperationJournal.writeUndo")(function* (
    opId: SkillOperationId,
    preimages: ReadonlyArray<Uint8Array | null>,
  ) {
    const directory = directoryFor(opId);
    yield* fs.makeDirectory(undoRoot, { recursive: true, mode: 0o700 });
    yield* fs.makeDirectory(directory, { mode: 0o700 });
    yield* Effect.gen(function* () {
      for (const [ordinal, bytes] of preimages.entries()) {
        if (bytes !== null) yield* writeFile(fileFor(opId, ordinal), bytes);
      }
      for (let ancestor = directory; ancestor !== stateDir; ancestor = path.dirname(ancestor)) {
        yield* syncDirectory(ancestor);
      }
      yield* syncDirectory(stateDir);
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          removeDirectory(directory).pipe(
            Effect.andThen(syncDirectory(undoRoot)),
            Effect.catchTags({
              PlatformError: () => Effect.logWarning("Could not reclaim aborted skill undo data."),
            }),
            Effect.andThen(Effect.fail(cause)),
          ),
      }),
    );
  }, Effect.uninterruptible);

  const verifyUndo = Effect.fn("SkillOperationJournal.verifyUndo")(function* (
    operation: Operation,
  ) {
    const refs = operation.steps.flatMap((step) => (step.undo === null ? [] : [step.undo]));
    if (
      (refs.length > 0
        ? operation.preimageRef !== operation.opId
        : operation.preimageRef !== null) ||
      refs.reduce((sum, ref) => sum + ref.size, 0) !== operation.reservedBytes
    ) {
      return yield* new SkillOperationJournalRefused({ reason: "undo-unavailable" });
    }
    const preimages: Array<Uint8Array | null> = [];
    for (const step of operation.steps) {
      if (step.undo === null) {
        preimages.push(null);
        continue;
      }
      const file = fileFor(operation.opId, step.ordinal);
      const info = yield* fs.stat(file).pipe(Effect.mapError(undoError));
      if (info.type !== "File" || info.size !== BigInt(step.undo.size)) {
        return yield* new SkillOperationJournalRefused({ reason: "undo-unavailable" });
      }
      const bytes = yield* fs.readFile(file).pipe(Effect.mapError(undoError));
      if (bytes.byteLength !== step.undo.size || sha256(bytes) !== step.undo.sha256) {
        return yield* new SkillOperationJournalRefused({ reason: "undo-unavailable" });
      }
      preimages.push(bytes);
    }
    return preimages;
  });

  const requireStandalone = Effect.fn("SkillOperationJournal.requireStandalone")(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
    }
  });

  const reserveOnce = Effect.fn("SkillOperationJournal.reserveOnce")(function* (
    input: Reservation,
    now: number,
  ) {
    const existing = yield* lookupRequest(input.issuerSessionId, input.requestId);
    if (existing) return { kind: "existing", operation: yield* loadOperation(existing) } as const;
    if (
      !isKind(input.kind) ||
      !isRequestId(input.requestId) ||
      !isTargetIdentity(input.targetIdentity) ||
      !isDigest(input.preconditionDigest) ||
      !Arr.isReadonlyArrayNonEmpty(input.steps) ||
      input.steps.length > stepLimit ||
      input.steps.some(
        (step) =>
          !validImages(step.preimage, step.postimage) ||
          (step.undo !== null && !(step.undo instanceof Uint8Array)),
      )
    ) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-plan" });
    }
    const planJson = yield* encodePlan(input.plan).pipe(Effect.mapError(planError));
    if (Buffer.byteLength(planJson) > planBytesLimit) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-plan" });
    }
    const reservedBytes = input.steps.reduce(
      (total, step) => total + (step.undo?.byteLength ?? 0),
      0,
    );
    if (reservedBytes > undoBytesPerOperation) {
      return yield* new SkillOperationJournalRefused({ reason: "undo-capacity" });
    }
    const [active] = yield* sql`
      SELECT 1 FROM skill_operations WHERE target_identity = ${input.targetIdentity} AND ${activeStatus}
    `;
    if (active) return yield* new SkillOperationJournalRefused({ reason: "target-conflict" });

    // Commit eviction before reclaiming files, so a rollback can never resurrect a row whose undo was removed.
    if (yield* prune(now, reservedBytes)) return { kind: "pruned" } as const;
    const opId = SkillOperationId.make(NodeCrypto.randomBytes(16).toString("hex"));
    const preimages = input.steps.map((step) =>
      step.undo === null ? null : new Uint8Array(step.undo),
    );
    const preimageRef = preimages.some((bytes) => bytes !== null) ? opId : null;
    if (preimageRef)
      yield* reclaimUndo().pipe(
        Effect.mapError((cause) => (cause._tag === "PlatformError" ? undoError(cause) : cause)),
      );
    const steps = Arr.map(input.steps, (step, ordinal): JournalStep => {
      const bytes = preimages[ordinal]!;
      return {
        ordinal,
        preimage: step.preimage,
        postimage: step.postimage,
        undo: bytes === null ? null : { sha256: sha256(bytes), size: bytes.byteLength },
        state: "pending",
        outcome: null,
      };
    });
    const operation = {
      opId,
      issuerSessionId: input.issuerSessionId,
      requestId: input.requestId,
      targetIdentity: input.targetIdentity,
      kind: input.kind,
      preconditionDigest: input.preconditionDigest,
      schemaVersion,
      status: "pending",
      planJson,
      preimageRef,
      reservedBytes,
      createdAt: now,
      finishedAt: null,
      steps,
    } satisfies Operation;
    yield* sql`
      INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
        operation_kind, schema_version, status, precondition_digest, plan_json, preimage_ref,
        reserved_bytes, created_at)
      VALUES (${opId}, ${input.issuerSessionId}, ${input.requestId}, ${input.targetIdentity},
        ${input.kind}, ${schemaVersion}, 'pending', ${input.preconditionDigest}, ${planJson}, ${preimageRef},
        ${reservedBytes}, ${now})
    `;
    const records = yield* Effect.forEach(steps, (step) =>
      encodePreimage({ fingerprint: step.preimage, undo: step.undo }).pipe(
        Effect.mapError(planError),
        Effect.map((expected_preimage) => ({
          op_id: opId,
          ordinal: step.ordinal,
          state: step.state,
          expected_preimage,
          expected_postimage: step.postimage,
        })),
      ),
    );
    yield* sql`INSERT INTO skill_operation_steps ${sql.insert(records)}`;
    if (preimageRef) yield* writeUndo(opId, preimages).pipe(Effect.mapError(undoError));
    return { kind: "reserved", operation } as const;
  }, sql.withTransaction);

  const reserve = Effect.fn("SkillOperationJournal.reserve")(function* (input: Reservation) {
    yield* requireStandalone();
    const now = yield* Clock.currentTimeMillis;
    let result = yield* reserveOnce(input, now);
    while (result.kind === "pruned") result = yield* reserveOnce(input, now);
    return result;
  });

  const findByRequest = Effect.fn("SkillOperationJournal.findByRequest")(function* (
    issuerSessionId: AuthSessionId,
    requestId: SkillOperationRequestId,
  ) {
    const row = yield* lookupRequest(issuerSessionId, requestId);
    return row ? yield* loadOperation(row) : undefined;
  }, sql.withTransaction);

  const markStepDone = Effect.fn("SkillOperationJournal.markStepDone")(function* (
    opId: SkillOperationId,
    ordinal: number,
    outcome: SkillOperationFinishedStatus,
  ) {
    const [step] = yield* sql<{
      status: SkillOperationStatus;
      state: SkillOperationStepState;
      outcome: SkillOperationFinishedStatus | null;
      earlierPending: number;
    }>`
      SELECT op.status, step.state, step.outcome, EXISTS (
        SELECT 1 FROM skill_operation_steps
        WHERE op_id = ${opId} AND ordinal < ${ordinal} AND state = 'pending'
      ) AS earlierPending
      FROM skill_operation_steps step JOIN skill_operations op USING (op_id)
      WHERE step.op_id = ${opId} AND step.ordinal = ${ordinal}
    `;
    if (step?.state === "done" && step.outcome === outcome) return;
    if (
      step?.status !== "pending" ||
      step.state !== "pending" ||
      step.earlierPending ||
      !isFinishedStatus(outcome)
    ) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
    }
    yield* sql`
      UPDATE skill_operation_steps SET state = 'done', outcome = ${outcome}
      WHERE op_id = ${opId} AND ordinal = ${ordinal}
    `;
  }, sql.withTransaction);

  const finish = Effect.fn("SkillOperationJournal.finish")(function* (
    opId: SkillOperationId,
    status: SkillOperationFinishedStatus,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const [current] = yield* sql<{ status: SkillOperationStatus; total: number; done: number }>`
      SELECT op.status, COUNT(step.ordinal) AS total, COALESCE(SUM(step.state = 'done'), 0) AS done
      FROM skill_operations op LEFT JOIN skill_operation_steps step USING (op_id)
      WHERE op.op_id = ${opId} GROUP BY op.op_id
    `;
    if (isFinishedStatus(status) && current?.status === status) return;
    if (
      !current ||
      current.status !== "pending" ||
      !isFinishedStatus(status) ||
      (status === "conflict" && current.done !== 0) ||
      (status === "applied" && (current.total === 0 || current.done !== current.total)) ||
      (status === "partial" && (current.done === 0 || current.done === current.total))
    ) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
    }
    yield* sql`UPDATE skill_operations SET status = ${status}, finished_at = ${now} WHERE op_id = ${opId}`;
    yield* prune(now);
  }, sql.withTransaction);

  const listHistory = Effect.fn("SkillOperationJournal.listHistory")(function* (
    includePaths: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* sql<OperationHistory>`
      SELECT ${historyColumns}, ${includePaths ? sql`target_identity` : sql`NULL`} AS targetIdentity
      FROM skill_operations WHERE ${activeStatus} OR finished_at > ${now - historyAgeMs}
      ORDER BY COALESCE(finished_at, created_at) DESC, op_id DESC
    `;
  });

  const readUndo = Effect.fn("SkillOperationJournal.readUndo")(function* (
    opId: SkillOperationId,
    purpose: "undo" | "continuation" = "undo",
  ) {
    const now = yield* Clock.currentTimeMillis;
    const eligible =
      purpose === "continuation"
        ? sql`status = 'pending'`
        : sql`status IN ('applied', 'partial') AND finished_at > ${now - historyAgeMs}`;
    const [row] = yield* sql<OperationRow>`
      SELECT ${operationColumns} FROM skill_operations WHERE op_id = ${opId} AND ${eligible}
    `;
    if (!row) return yield* new SkillOperationJournalRefused({ reason: "undo-unavailable" });
    const operation = yield* loadOperation(row).pipe(
      Effect.mapError((cause) =>
        cause._tag === "SkillOperationJournalRefused"
          ? new SkillOperationJournalRefused({ reason: "undo-unavailable", cause })
          : cause,
      ),
    );
    return { operation, preimages: yield* verifyUndo(operation) };
  }, sql.withTransaction);

  const classify = Effect.fn("SkillOperationJournal.classify")(function* (
    row: OperationRow,
    observe: Observe,
  ): Effect.fn.Return<StartClassification, Failure> {
    const operation = yield* loadOperation(row).pipe(
      Effect.catchTags({ SkillOperationJournalRefused: () => Effect.undefined }),
    );
    if (operation) {
      const observed = yield* observe(operation);
      if (observed !== null) {
        const visibleSteps = visiblePrefix(operation, observed);
        if (visibleSteps === 0) {
          yield* finish(row.opId, "conflict");
          return { kind: "closed", opId: row.opId };
        }
        if (
          visibleSteps !== undefined &&
          (yield* Effect.option(verifyUndo(operation)))._tag === "Some"
        ) {
          return { kind: "continuable", operation, visibleSteps };
        }
      }
    }
    yield* finish(row.opId, "repair-required");
    return { kind: "repair-required", opId: row.opId };
  });

  const classifyOnStart = Effect.fn("SkillOperationJournal.classifyOnStart")(function* (
    observe: Observe,
  ) {
    yield* requireStandalone();
    const now = yield* Clock.currentTimeMillis;
    yield* sql.withTransaction(prune(now));
    const pending = yield* sql<OperationRow>`
      SELECT ${operationColumns} FROM skill_operations WHERE status = 'pending' ORDER BY created_at, op_id
    `;
    const reports = yield* Effect.forEach(pending, (row) => classify(row, observe));
    yield* sql.withTransaction(reclaimUndo()).pipe(
      Effect.catchTags({
        PlatformError: () => Effect.logWarning("Could not reclaim orphaned skill undo data."),
      }),
    );
    return reports;
  });

  return SkillOperationJournal.of({
    reserve,
    findByRequest,
    markStepDone,
    finish,
    listHistory,
    readUndo,
    classifyOnStart,
  });
});

export const layer = Layer.effect(SkillOperationJournal, make);
