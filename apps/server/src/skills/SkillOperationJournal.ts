// @effect-diagnostics-next-line nodeBuiltinImport:off - Persisted identifiers and file checksums use Node crypto.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId } from "@t3tools/contracts";
import {
  type SkillOperationFinishedStatus,
  SkillOperationId,
  SkillOperationKind,
  SkillOperationRefusalReason,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
  skillOperationClass,
  type SkillOperationClass,
  type SkillOperationStatus,
  type SkillOperationStepState,
} from "@t3tools/contracts/skillOperations";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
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
import * as Semaphore from "effect/Semaphore";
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
const isOpId = Schema.is(SkillOperationId);
const ReservationIdentity = Schema.Struct({
  issuerSessionId: AuthSessionId.check(Schema.isPattern(/^[^\0]+$/u)),
  requestId: SkillOperationRequestId,
  targetIdentity: SkillOperationTargetIdentity,
  kind: SkillOperationKind,
  preconditionDigest: Digest,
});
const isReservationIdentity = Schema.is(ReservationIdentity);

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

type Reservation = typeof ReservationIdentity.Type & {
  readonly plan: Schema.Json;
  readonly steps: ReadonlyArray<{
    readonly preimage: string;
    readonly postimage: string;
    readonly undo: Uint8Array | null;
  }>;
};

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
}
type Operation = OperationRow & { readonly steps: ReadonlyArray<JournalStep> };
type HistoryOptions = { readonly includePaths: boolean };
type UndoPurpose = "undo" | "continuation" | "repair";
type StartClassification =
  | { readonly kind: "closed" | "repair-required"; readonly opId: SkillOperationId }
  | { readonly kind: "continuable"; readonly operation: Operation; readonly visibleSteps: number };
type Observe = (operation: Operation) => Effect.Effect<ReadonlyArray<string | null> | null>;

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
  const durable = NodeSqlite.withDurableTransaction(sql);
  const reservations = yield* Semaphore.make(1);
  const snapshot: typeof sql.withTransaction = (effect) =>
    NodeSqlite.readOnly(sql.withTransaction(effect));

  const undoRoot = path.join(stateDir, "library", "undo", "v1");
  const directoryFor = (opId: SkillOperationId) => path.join(undoRoot, opId);
  const fileFor = (opId: SkillOperationId, ordinal: number) =>
    path.join(directoryFor(opId), `${ordinal}.bin`);
  const activeStatus = sql`status IN ('pending', 'repair-required')`;
  const evictableStatus = sql`status IN ('applied', 'conflict', 'partial', 'retired')`;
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
      SELECT ordinal, expected_preimage AS preimageJson, expected_postimage AS postimage, state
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

  const evictionPlan = Effect.fn("SkillOperationJournal.evictionPlan")(function* (
    now: number,
    incoming?: number,
    protectedId?: SkillOperationId,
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
      if (row.opId === protectedId) continue;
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
    return evicted;
  });

  const removeUndo = Effect.fn("SkillOperationJournal.removeUndo")(function* (
    opId: SkillOperationId,
  ) {
    yield* fs.remove(directoryFor(opId), { recursive: true, force: true }).pipe(
      Effect.catchTags({
        PlatformError: () => Effect.logWarning("Could not reclaim skill undo data."),
      }),
    );
  });

  const evict = Effect.fn("SkillOperationJournal.evict")(function* (
    ids: ReadonlyArray<SkillOperationId>,
  ) {
    if (ids.length === 0) return;
    yield* sql`DELETE FROM skill_operations WHERE ${sql.in("op_id", ids)}`;
    yield* sql.afterCommit(Effect.forEach(ids, removeUndo, { discard: true }));
  });

  // Startup runs before reservation admission, so unreferenced directories cannot be in flight.
  const reclaimUndo = Effect.fn("SkillOperationJournal.reclaimUndo")(function* () {
    const entries = yield* fs.readDirectory(undoRoot).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" ? Effect.succeed([]) : Effect.fail(cause),
      }),
    );
    if (entries.length === 0) return;
    const retained = yield* sql<{ opId: SkillOperationId }>`
      SELECT op_id AS opId FROM skill_operations WHERE status <> 'retired'
    `;
    const referenced = new Set(retained.map(({ opId }) => opId));
    for (const entry of entries) {
      if (isOpId(entry) && !referenced.has(entry)) yield* removeUndo(entry);
    }
  });

  const writeUndo = Effect.fn("SkillOperationJournal.writeUndo")(function* (
    opId: SkillOperationId,
    preimages: ReadonlyArray<Uint8Array | null>,
  ) {
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const directory = directoryFor(opId);
        yield* fs.makeDirectory(undoRoot, { recursive: true, mode: 0o700 });
        yield* fs.makeDirectory(directory, { mode: 0o700 });
        yield* restore(
          Effect.gen(function* () {
            for (const [ordinal, bytes] of preimages.entries()) {
              if (bytes === null) continue;
              yield* fs.open(fileFor(opId, ordinal), { flag: "wx", mode: 0o600 }).pipe(
                Effect.flatMap((file) => file.writeAll(bytes).pipe(Effect.andThen(file.sync))),
                Effect.scoped,
              );
            }
            for (let ancestor = directory; ; ancestor = path.dirname(ancestor)) {
              yield* fs.open(ancestor, { flag: "r" }).pipe(
                Effect.flatMap((file) => file.sync),
                Effect.scoped,
              );
              if (ancestor === stateDir) break;
            }
          }),
        ).pipe(
          Effect.onInterrupt(() => removeUndo(opId)),
          Effect.catchTags({
            PlatformError: (cause) => removeUndo(opId).pipe(Effect.andThen(Effect.fail(cause))),
          }),
        );
      }),
    );
  });

  const verifyUndo = Effect.fn("SkillOperationJournal.verifyUndo")(function* (
    operation: Operation,
  ) {
    const bytes = operation.steps.reduce((sum, step) => sum + (step.undo?.size ?? 0), 0);
    const reference = operation.steps.some((step) => step.undo !== null) ? operation.opId : null;
    if (operation.preimageRef !== reference || bytes !== operation.reservedBytes) {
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

  const checkReservation = Effect.fn("SkillOperationJournal.checkReservation")(function* (
    input: Reservation,
    now: number,
    reservedBytes: number,
  ) {
    const existing = yield* lookupRequest(input.issuerSessionId, input.requestId);
    if (existing) {
      if (
        existing.kind !== input.kind ||
        existing.targetIdentity !== input.targetIdentity ||
        existing.preconditionDigest !== input.preconditionDigest
      ) {
        return yield* new SkillOperationJournalRefused({ reason: "request-conflict" });
      }
      return { kind: "existing", operation: yield* loadOperation(existing) } as const;
    }
    const [active] = yield* sql`
      SELECT 1 FROM skill_operations WHERE target_identity = ${input.targetIdentity} AND ${activeStatus}
    `;
    if (active) return yield* new SkillOperationJournalRefused({ reason: "target-conflict" });
    return { kind: "admit", evictions: yield* evictionPlan(now, reservedBytes) } as const;
  });

  const reserve = Effect.fn("SkillOperationJournal.reserve")(function* (input: Reservation) {
    yield* requireStandalone();
    if (
      !isReservationIdentity(input) ||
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
    const now = yield* Clock.currentTimeMillis;
    const admission = yield* NodeSqlite.readOnly(checkReservation(input, now, reservedBytes));
    if (admission.kind === "existing") return admission;

    const opId = SkillOperationId.make(NodeCrypto.randomBytes(16).toString("hex"));
    const preimages = input.steps.map((step) =>
      step.undo === null ? null : new Uint8Array(step.undo),
    );
    const preimageRef = preimages.some((bytes) => bytes !== null) ? opId : null;
    const steps = Arr.map(input.steps, (step, ordinal): JournalStep => {
      const bytes = preimages[ordinal]!;
      return {
        ordinal,
        preimage: step.preimage,
        postimage: step.postimage,
        undo: bytes === null ? null : { sha256: sha256(bytes), size: bytes.byteLength },
        state: "pending",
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
    let committed = false;
    const commit = durable(
      Effect.gen(function* () {
        const checked = yield* checkReservation(input, now, reservedBytes);
        if (checked.kind === "existing") return checked;
        yield* sql.afterCommit(
          Effect.sync(() => {
            committed = true;
          }),
        );
        yield* evict(checked.evictions);
        yield* sql`
        INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
          operation_kind, schema_version, status, precondition_digest, plan_json, preimage_ref,
          reserved_bytes, created_at)
        VALUES (${opId}, ${operation.issuerSessionId}, ${operation.requestId}, ${operation.targetIdentity},
          ${operation.kind}, ${schemaVersion}, 'pending', ${operation.preconditionDigest}, ${planJson},
          ${preimageRef}, ${reservedBytes}, ${now})
      `;
        yield* sql`INSERT INTO skill_operation_steps ${sql.insert(records)}`;
        return { kind: "reserved", operation } as const;
      }),
    );
    if (!preimageRef) return yield* commit;
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* restore(writeUndo(opId, preimages)).pipe(Effect.mapError(undoError));
        const result = yield* restore(commit).pipe(
          Effect.onError(() => (committed ? Effect.void : removeUndo(opId))),
        );
        if (result.kind === "existing") yield* removeUndo(opId);
        return result;
      }),
    );
  }, reservations.withPermit);

  const findByRequest = Effect.fn("SkillOperationJournal.findByRequest")(function* (
    issuerSessionId: AuthSessionId,
    requestId: SkillOperationRequestId,
  ) {
    const row = yield* lookupRequest(issuerSessionId, requestId);
    return row ? yield* loadOperation(row) : undefined;
  }, snapshot);

  const findById = Effect.fn("SkillOperationJournal.findById")(function* (
    opId: SkillOperationId,
    { includePaths }: HistoryOptions,
  ) {
    const [row] = yield* sql<OperationRow>`
      SELECT ${operationColumns} FROM skill_operations WHERE op_id = ${opId}
    `;
    if (!row) return undefined;
    const { kind, status, createdAt, finishedAt, targetIdentity } = row;
    return {
      opId,
      kind,
      status,
      createdAt,
      finishedAt,
      operationClass: skillOperationClass(kind),
      targetIdentity: includePaths ? targetIdentity : null,
      details: includePaths ? yield* loadOperation(row) : null,
    };
  }, snapshot);

  const markStepDone = Effect.fn("SkillOperationJournal.markStepDone")(function* (
    opId: SkillOperationId,
    ordinal: number,
  ) {
    const [step] = yield* sql<{
      status: SkillOperationStatus;
      state: SkillOperationStepState;
      earlierPending: number;
    }>`
      SELECT op.status, step.state, EXISTS (
        SELECT 1 FROM skill_operation_steps
        WHERE op_id = ${opId} AND ordinal < ${ordinal} AND state = 'pending'
      ) AS earlierPending
      FROM skill_operation_steps step JOIN skill_operations op USING (op_id)
      WHERE step.op_id = ${opId} AND step.ordinal = ${ordinal}
    `;
    if (step?.state === "done") return;
    if (step?.status !== "pending" || step.state !== "pending" || step.earlierPending) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
    }
    yield* sql`
      UPDATE skill_operation_steps SET state = 'done'
      WHERE op_id = ${opId} AND ordinal = ${ordinal}
    `;
  }, durable);

  const transition = Effect.fn("SkillOperationJournal.transition")(function* (
    opId: SkillOperationId,
    status: SkillOperationFinishedStatus | "retired",
  ) {
    const now = yield* Clock.currentTimeMillis;
    const [current] = yield* sql<{ status: SkillOperationStatus; total: number; done: number }>`
      SELECT op.status, COUNT(step.ordinal) AS total, COALESCE(SUM(step.state = 'done'), 0) AS done
      FROM skill_operations op LEFT JOIN skill_operation_steps step USING (op_id)
      WHERE op.op_id = ${opId} GROUP BY op.op_id
    `;
    if (current?.status !== "pending" && current?.status === status) return;
    const progress =
      current?.done === 0 ? "conflict" : current?.done === current?.total ? "applied" : "partial";
    const allowed =
      status === "retired"
        ? current?.status === "repair-required"
        : current?.status === "pending" && (status === "repair-required" || status === progress);
    if (!allowed) return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
    yield* sql`
      UPDATE skill_operations SET status = ${status}, finished_at = ${now}
        ${status === "retired" ? sql`, preimage_ref = NULL, reserved_bytes = 0` : sql``}
      WHERE op_id = ${opId}
    `;
    if (status === "retired") yield* sql.afterCommit(removeUndo(opId));
    yield* evict(yield* evictionPlan(now, undefined, opId));
  }, durable);

  const finish = (opId: SkillOperationId, status: SkillOperationFinishedStatus) =>
    transition(opId, status);
  const retireRepair = (opId: SkillOperationId) => transition(opId, "retired");

  const listHistory = Effect.fn("SkillOperationJournal.listHistory")(function* ({
    includePaths,
  }: HistoryOptions) {
    const now = yield* Clock.currentTimeMillis;
    return yield* sql<OperationHistory>`
      SELECT ${historyColumns}, ${includePaths ? sql`target_identity` : sql`NULL`} AS targetIdentity
      FROM skill_operations WHERE ${activeStatus} OR finished_at > ${now - historyAgeMs}
      ORDER BY COALESCE(finished_at, created_at) DESC, op_id DESC
    `;
  });

  const lookupUndo = Effect.fn("SkillOperationJournal.lookupUndo")(function* (
    opId: SkillOperationId,
    expectedClass: SkillOperationClass,
    purpose: UndoPurpose,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const eligible =
      purpose === "repair"
        ? sql`status = 'repair-required'`
        : purpose === "continuation"
          ? sql`status = 'pending'`
          : sql`status IN ('applied', 'partial') AND finished_at > ${now - historyAgeMs}`;
    const kinds = SkillOperationKind.literals.filter(
      (kind) => skillOperationClass(kind) === expectedClass,
    );
    const [row] = yield* sql<OperationRow>`
      SELECT ${operationColumns} FROM skill_operations
      WHERE op_id = ${opId} AND ${eligible} AND ${sql.in("operation_kind", kinds)}
    `;
    if (!row) return yield* new SkillOperationJournalRefused({ reason: "undo-unavailable" });
    return yield* loadOperation(row).pipe(
      Effect.catchTags({
        SkillOperationJournalRefused: (cause) =>
          new SkillOperationJournalRefused({ reason: "undo-unavailable", cause }),
      }),
    );
  }, snapshot);

  const readUndo = Effect.fn("SkillOperationJournal.readUndo")(function* (
    opId: SkillOperationId,
    expectedClass: SkillOperationClass,
    purpose: UndoPurpose = "undo",
  ) {
    yield* requireStandalone();
    const operation = yield* lookupUndo(opId, expectedClass, purpose);
    return { operation, preimages: yield* verifyUndo(operation) };
  });

  const classify = Effect.fn("SkillOperationJournal.classify")(function* (
    row: OperationRow,
    observe: Observe,
  ): Effect.fn.Return<StartClassification, Failure> {
    const operation = yield* loadOperation(row).pipe(
      Effect.catchTags({ SkillOperationJournalRefused: () => Effect.undefined }),
    );
    const observed = operation ? yield* observe(operation) : null;
    if (operation && observed !== null) {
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
    yield* finish(row.opId, "repair-required");
    return { kind: "repair-required", opId: row.opId };
  });

  // The server owner calls this before admitting mutations.
  const classifyOnStart = Effect.fn("SkillOperationJournal.classifyOnStart")(function* (
    observe: Observe,
  ) {
    yield* requireStandalone();
    const now = yield* Clock.currentTimeMillis;
    yield* durable(Effect.flatMap(evictionPlan(now), evict));
    const pending = yield* sql<OperationRow>`
      SELECT ${operationColumns} FROM skill_operations WHERE status = 'pending' ORDER BY created_at, op_id
    `;
    const reports = yield* Effect.forEach(pending, (row) => classify(row, observe));
    yield* reclaimUndo().pipe(
      Effect.catchTags({
        PlatformError: () => Effect.logWarning("Could not reclaim orphaned skill undo data."),
      }),
    );
    return reports;
  });

  return {
    reserve,
    findByRequest,
    findById,
    retireRepair,
    markStepDone,
    finish,
    listHistory,
    readUndo,
    classifyOnStart,
  };
});

export class SkillOperationJournal extends Context.Service<SkillOperationJournal>()(
  "t3/skills/SkillOperationJournal",
  { make },
) {}

export const layer = Layer.effect(SkillOperationJournal, SkillOperationJournal.make);
