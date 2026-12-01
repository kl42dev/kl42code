// @effect-diagnostics-next-line nodeBuiltinImport:off - Persisted identifiers and file checksums use Node crypto.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId, type ProjectId } from "@t3tools/contracts";
import {
  SkillOperationFinishedStatus,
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
const claimLimit = 64;
const claimKeyBytesLimit = 1024;
const receiptBytesLimit = 4096;
const finishDetailsBytesLimit = 8192;
const finishTargetLimit = 64;
const strictSchema = { onExcessProperty: "error" } as const;

const { Struct, Literal, Literals, NullOr, optionalKey } = Schema;
const pattern = (re: RegExp) => Schema.String.check(Schema.isPattern(re));
const OpaqueId = pattern(/^[a-f0-9]{32}$/u);
const Digest = pattern(/^[a-f0-9]{64}$/u);
const ReceiptDigest = pattern(/^(?:sha256:)?[a-f0-9]{64}$/u);
const DecimalId = pattern(/^-?(?:0|[1-9][0-9]{0,20})$/u);
const SafeToken = pattern(/^[A-Za-z0-9._:-]{1,128}$/u);
const ReceiptIdentity = Struct({ dev: DecimalId, ino: DecimalId });
const receipt = <K extends string, F extends Schema.Struct.Fields>(kind: K, fields: F) =>
  Struct({ version: Literal(1), kind: Literal(kind), ...fields });

const SkillStepReceiptSchema = Schema.Union([
  receipt("absent", {}),
  receipt("setup", {
    parents: Schema.Array(NullOr(ReceiptIdentity)).check(Schema.isMaxLength(4)),
    alias: NullOr(Struct({ identity: ReceiptIdentity, targetDigest: ReceiptDigest })),
  }),
  receipt("link", { identity: ReceiptIdentity, literalDigest: ReceiptDigest }),
  receipt("tree", {
    identity: ReceiptIdentity,
    contentModeDigest: ReceiptDigest,
    descriptorDigest: optionalKey(ReceiptDigest),
  }),
  receipt("git-exclude", { blockPresent: Schema.Boolean, ruleDigest: NullOr(ReceiptDigest) }).check(
    Schema.makeFilter((value) => value.blockPresent === (value.ruleDigest !== null)),
  ),
  receipt("placement-cas", {
    placementId: OpaqueId,
    marker: SafeToken,
    realizationId: optionalKey(OpaqueId),
  }),
]);
/** @public Consumed by S2-C when the executor lands. */
export type SkillStepReceipt = typeof SkillStepReceiptSchema.Type;

const SkillFinishTargetDispositionSchema = Struct({
  ordinal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: finishTargetLimit - 1 })),
  status: Literals([...SkillOperationFinishedStatus.literals, "not-attempted"]),
  reason: optionalKey(SafeToken),
});
/** @public Consumed by S2-C when the executor lands. */
export type SkillFinishTargetDisposition = typeof SkillFinishTargetDispositionSchema.Type;

const SkillFinishDetailsSchema = Struct({
  version: Literal(1),
  reason: optionalKey(SafeToken),
  targets: Schema.Array(SkillFinishTargetDispositionSchema).check(
    Schema.isMaxLength(finishTargetLimit),
    Schema.makeFilter((ts) => new Set(ts.map((t) => t.ordinal)).size === ts.length),
  ),
});
/** @public Consumed by S2-C when the executor lands. */
export type SkillFinishDetails = typeof SkillFinishDetailsSchema.Type;

const preparedReceiptTag: unique symbol = Symbol("PreparedStepReceipt");
const preparedFinishDetailsTag: unique symbol = Symbol("PreparedFinishDetails");
/** @public Consumed by S2-C when the executor lands. */
export type PreparedStepReceipt = { readonly [preparedReceiptTag]: string };
/** @public Consumed by S2-C when the executor lands. */
export type PreparedFinishDetails = { readonly [preparedFinishDetailsTag]: string };
const isPreparedReceipt = (
  value: SkillStepReceipt | PreparedStepReceipt,
): value is PreparedStepReceipt =>
  typeof value === "object" && value !== null && preparedReceiptTag in value;
const isPreparedFinishDetails = (
  value: SkillFinishDetails | PreparedFinishDetails,
): value is PreparedFinishDetails =>
  typeof value === "object" && value !== null && preparedFinishDetailsTag in value;

const StoredPreimage = Schema.fromJsonString(
  Struct({
    fingerprint: Schema.String,
    undo: NullOr(
      Struct({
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
const ReservationIdentity = Struct({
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
  cause: optionalKey(Schema.Defect()),
}) {
  override get message() {
    return `Skill operation journal refused: ${this.reason}.`;
  }
}

type Failure = SkillOperationJournalRefused | SqlError.SqlError;
type UndoRef = NonNullable<(typeof StoredPreimage.Type)["undo"]>;

/** @public Consumed by S2-C when the executor lands. */
export type SkillOperationClaim = {
  readonly logicalRootKey: string;
  readonly physicalRootKey: string;
  readonly leafKey: string | null;
};
/** @public Consumed by S2-C when the executor lands. */
export type SkillOperationAdmission = {
  readonly projectId: ProjectId | null;
  readonly claims: ReadonlyArray<SkillOperationClaim>;
  readonly related?: { readonly opId: SkillOperationId; readonly purpose: "undo" | "repair" };
  readonly checkLive: Effect.Effect<boolean, Failure>;
};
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
  readonly projectId: ProjectId | null;
  readonly undoOfOpId: SkillOperationId | null;
  readonly repairsOpId: SkillOperationId | null;
  readonly undoneByOpId: SkillOperationId | null;
  readonly finishDetails: SkillFinishDetails | null;
}
type OperationHistoryRow = Omit<OperationHistory, "finishDetails"> & {
  readonly finishDetailsJson: string | null;
};
interface OperationRow extends OperationHistoryRow {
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
  readonly receipt: SkillStepReceipt | null;
}
type StepRow = Omit<JournalStep, "preimage" | "undo" | "receipt"> & {
  readonly preimageJson: string;
  readonly receiptJson: string | null;
};
type Operation = Omit<OperationRow, "finishDetailsJson"> & {
  readonly finishDetails: SkillFinishDetails | null;
  readonly steps: ReadonlyArray<JournalStep>;
};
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

// Pure codec helpers run inside their calling journal operation's span.
const boundedJsonCodec = <A>(schema: Schema.Codec<A, Schema.Json>, maxBytes: number) => {
  const stored = Schema.fromJsonString(schema);
  const encodeRaw = Schema.encodeUnknownEffect(stored);
  const decodeRaw = Schema.decodeUnknownEffect(stored);
  const checkSize = (json: string): Effect.Effect<string, SkillOperationJournalRefused> =>
    Buffer.byteLength(json) <= maxBytes
      ? Effect.succeed(json)
      : Effect.fail(new SkillOperationJournalRefused({ reason: "invalid-plan" }));
  return {
    encode: (value: A): Effect.Effect<string, SkillOperationJournalRefused> =>
      encodeRaw(value, strictSchema).pipe(Effect.mapError(planError), Effect.flatMap(checkSize)),
    decode: (json: string): Effect.Effect<A, SkillOperationJournalRefused> =>
      checkSize(json).pipe(
        Effect.flatMap((raw) => decodeRaw(raw, strictSchema).pipe(Effect.mapError(planError))),
      ),
  };
};
const receiptCodec = boundedJsonCodec(SkillStepReceiptSchema, receiptBytesLimit);
const finishDetailsCodec = boundedJsonCodec(SkillFinishDetailsSchema, finishDetailsBytesLimit);
const decodeFinish = (
  json: string | null,
): Effect.Effect<SkillFinishDetails | null, SkillOperationJournalRefused> =>
  json === null ? Effect.succeed(null) : finishDetailsCodec.decode(json);

const validImages = (preimage: string, postimage: string) =>
  preimage !== postimage &&
  [preimage, postimage].every((s) => s.length > 0 && Buffer.byteLength(s) <= imageBytesLimit);
const validRootKey = (v: unknown): v is string =>
  typeof v === "string" && /^[!-~]+$/u.test(v) && Buffer.byteLength(v) <= claimKeyBytesLimit;
const validLeafKey = (v: unknown): v is string | null =>
  v === null ||
  (typeof v === "string" &&
    v.length > 0 &&
    v.isWellFormed() &&
    Buffer.byteLength(v) <= claimKeyBytesLimit &&
    v !== "." &&
    v !== ".." &&
    !/[\u0000-\u001f\u007f/\\]/u.test(v) &&
    v === v.normalize("NFC").toLowerCase().normalize("NFC"));
const claimsOverlap = (a: SkillOperationClaim, b: SkillOperationClaim) =>
  (a.logicalRootKey === b.logicalRootKey || a.physicalRootKey === b.physicalRootKey) &&
  (a.leafKey === null || b.leafKey === null || a.leafKey === b.leafKey);

function validAdmission({ projectId, claims, related }: SkillOperationAdmission): boolean {
  const validProject =
    projectId === null ||
    (typeof projectId === "string" &&
      projectId.length > 0 &&
      projectId.trim() === projectId &&
      !projectId.includes("\0"));
  if (!validProject || !Array.isArray(claims) || claims.length > claimLimit) return false;
  for (let i = 0; i < claims.length; i++) {
    const c = claims[i]!;
    if (
      typeof c !== "object" ||
      c === null ||
      Object.keys(c).length !== 3 ||
      !validRootKey(c.logicalRootKey) ||
      !validRootKey(c.physicalRootKey) ||
      !validLeafKey(c.leafKey)
    )
      return false;
    for (let j = 0; j < i; j++) if (claimsOverlap(c, claims[j]!)) return false;
  }
  return (
    related === undefined ||
    (isOpId(related.opId) && (related.purpose === "undo" || related.purpose === "repair"))
  );
}

const relatedIds = (admission: SkillOperationAdmission | undefined) => ({
  undoOfOpId: admission?.related?.purpose === "undo" ? admission.related.opId : null,
  repairsOpId: admission?.related?.purpose === "repair" ? admission.related.opId : null,
});
const boundPrecondition = (
  preconditionDigest: string,
  related: SkillOperationAdmission["related"],
) => (related ? `${related.purpose}:${related.opId}:${preconditionDigest}` : preconditionDigest);
const rawPrecondition = (stored: string) =>
  /^(?:undo|repair):[a-f0-9]{32}:([a-f0-9]{64})$/u.exec(stored)?.[1] ?? stored;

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
    op_id AS opId, operation_kind AS kind, status, created_at AS createdAt, finished_at AS finishedAt,
    project_id AS projectId, undo_of_op_id AS undoOfOpId, repairs_op_id AS repairsOpId,
    undone_by_op_id AS undoneByOpId, finish_details_json AS finishDetailsJson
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

  // Raw SQL reads stay inside the caller's snapshot/transaction; JSON decoding runs outside it.
  const readStepsRaw = Effect.fnUntraced(function* (opId: SkillOperationId) {
    return yield* sql<StepRow>`
      SELECT ordinal, expected_preimage AS preimageJson, expected_postimage AS postimage, state,
        receipt_json AS receiptJson
      FROM skill_operation_steps WHERE op_id = ${opId} ORDER BY ordinal
    `;
  });

  const readOperation = (readRow: Effect.Effect<OperationRow | undefined, SqlError.SqlError>) =>
    snapshot(
      Effect.flatMap(readRow, (row) =>
        row
          ? Effect.map(readStepsRaw(row.opId), (rawSteps) => ({ row, rawSteps }))
          : Effect.undefined,
      ),
    );

  const decodeOperation = Effect.fn("SkillOperationJournal.decodeOperation")(function* (
    row: OperationRow,
    records: ReadonlyArray<StepRow>,
    decodedFinishDetails?: SkillFinishDetails | null,
  ) {
    if (row.schemaVersion !== schemaVersion || records.length === 0 || records.length > stepLimit) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-plan" });
    }
    const finishDetails =
      decodedFinishDetails !== undefined
        ? decodedFinishDetails
        : yield* decodeFinish(row.finishDetailsJson);
    const steps: JournalStep[] = [];
    for (const { preimageJson, receiptJson, ...step } of records) {
      const { fingerprint, undo } = yield* decodePreimage(preimageJson).pipe(
        Effect.mapError(planError),
      );
      if (
        step.ordinal !== steps.length ||
        !validImages(fingerprint, step.postimage) ||
        (step.state === "pending" && receiptJson !== null)
      ) {
        return yield* new SkillOperationJournalRefused({ reason: "invalid-plan" });
      }
      const receipt = receiptJson === null ? null : yield* receiptCodec.decode(receiptJson);
      steps.push({ ...step, preimage: fingerprint, undo, receipt });
    }
    const { finishDetailsJson: _finishDetailsJson, ...rest } = row;
    return {
      ...rest,
      preconditionDigest: rawPrecondition(rest.preconditionDigest),
      finishDetails,
      steps,
    } satisfies Operation;
  });

  const evictionPlan = Effect.fn("SkillOperationJournal.evictionPlan")(function* (
    now: number,
    incoming?: number,
    protectedIds?: ReadonlySet<SkillOperationId>,
  ) {
    const [usage] = yield* sql<{ bytes: number }>`
      SELECT COALESCE(SUM(reserved_bytes), 0) AS bytes FROM skill_operations
    `;
    let total = (usage?.bytes ?? 0) + (incoming ?? 0);
    const pinned = new Set<SkillOperationId>(protectedIds);
    for (const { opId } of yield* sql<{ opId: SkillOperationId }>`
      SELECT undo_of_op_id AS opId FROM skill_operations WHERE undo_of_op_id IS NOT NULL AND ${activeStatus}
      UNION SELECT repairs_op_id AS opId FROM skill_operations WHERE repairs_op_id IS NOT NULL AND ${activeStatus}
    `) {
      pinned.add(opId);
    }
    const terminal = yield* sql<{ opId: SkillOperationId; bytes: number; finishedAt: number }>`
      SELECT op_id AS opId, reserved_bytes AS bytes, finished_at AS finishedAt
      FROM skill_operations WHERE ${evictableStatus} ORDER BY finished_at ASC, op_id ASC
    `;
    const evicted: SkillOperationId[] = [];
    for (const row of terminal) {
      if (pinned.has(row.opId)) continue;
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

  // Separate indexed equality probes covered by checkReservation's span.
  const checkClaims = Effect.fnUntraced(function* (
    claims: ReadonlyArray<SkillOperationClaim>,
    excludedOpId?: SkillOperationId,
  ) {
    const exclude = excludedOpId === undefined ? sql`` : sql`AND op_id <> ${excludedOpId}`;
    for (const { logicalRootKey, physicalRootKey, leafKey } of claims) {
      for (const [col, rootKey] of [
        [sql`logical_root_key`, logicalRootKey],
        [sql`physical_root_key`, physicalRootKey],
      ] as const) {
        const [hit] =
          leafKey === null
            ? yield* sql`SELECT 1 FROM skill_operation_claims WHERE ${col} = ${rootKey} ${exclude} LIMIT 1`
            : (yield* sql`SELECT 1 FROM skill_operation_claims WHERE ${col} = ${rootKey} AND leaf_key IS NULL ${exclude} LIMIT 1`)[0]
              ? [1]
              : yield* sql`SELECT 1 FROM skill_operation_claims WHERE ${col} = ${rootKey} AND leaf_key = ${leafKey} ${exclude} LIMIT 1`;
        if (hit) return yield* new SkillOperationJournalRefused({ reason: "target-conflict" });
      }
    }
  });

  // Indexed related-row admission check covered by checkReservation's span.
  const checkRelated = Effect.fnUntraced(function* (
    related: NonNullable<SkillOperationAdmission["related"]>,
    projectId: ProjectId | null,
  ) {
    const [target] = yield* sql<Pick<OperationHistory, "status" | "projectId" | "undoneByOpId">>`
      SELECT status, project_id AS projectId, undone_by_op_id AS undoneByOpId
      FROM skill_operations WHERE op_id = ${related.opId}
    `;
    const valid =
      target !== undefined &&
      target.projectId === projectId &&
      (related.purpose === "undo"
        ? (target.status === "applied" || target.status === "partial") &&
          target.undoneByOpId === null
        : target.status === "repair-required");
    if (!valid) return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
    const col = related.purpose === "undo" ? sql`undo_of_op_id` : sql`repairs_op_id`;
    const [active] = yield* sql`
      SELECT 1 FROM skill_operations WHERE ${col} = ${related.opId} AND ${activeStatus} LIMIT 1
    `;
    if (active) return yield* new SkillOperationJournalRefused({ reason: "target-conflict" });
  });

  const checkReservation = Effect.fn("SkillOperationJournal.checkReservation")(function* (
    input: Reservation,
    admission: SkillOperationAdmission | undefined,
    now: number,
    reservedBytes: number,
  ) {
    const { repairsOpId } = relatedIds(admission);
    const existing = yield* lookupRequest(input.issuerSessionId, input.requestId);
    if (existing) {
      if (
        existing.kind !== input.kind ||
        existing.targetIdentity !== input.targetIdentity ||
        existing.preconditionDigest !==
          boundPrecondition(input.preconditionDigest, admission?.related) ||
        existing.projectId !== (admission?.projectId ?? null)
      ) {
        return yield* new SkillOperationJournalRefused({ reason: "request-conflict" });
      }
      return {
        kind: "existing-raw",
        row: existing,
        rawSteps: yield* readStepsRaw(existing.opId),
      } as const;
    }
    const [active] = yield* sql`
      SELECT 1 FROM skill_operations WHERE target_identity = ${input.targetIdentity} AND ${activeStatus}
    `;
    if (active) return yield* new SkillOperationJournalRefused({ reason: "target-conflict" });
    if (admission !== undefined) {
      if (admission.related) yield* checkRelated(admission.related, admission.projectId);
      yield* checkClaims(admission.claims, repairsOpId ?? undefined);
      if (!(yield* admission.checkLive))
        return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
    }
    const protectedIds = admission?.related ? new Set([admission.related.opId]) : undefined;
    return {
      kind: "admit",
      evictions: yield* evictionPlan(now, reservedBytes, protectedIds),
    } as const;
  });

  const decodeExisting = (row: OperationRow, rawSteps: ReadonlyArray<StepRow>) =>
    Effect.map(
      decodeOperation(row, rawSteps),
      (operation) => ({ kind: "existing", operation }) as const,
    );

  const reserve = Effect.fn("SkillOperationJournal.reserve")(function* (
    input: Reservation,
    admission?: SkillOperationAdmission,
  ) {
    yield* requireStandalone();
    if (
      !isReservationIdentity(input) ||
      !Arr.isReadonlyArrayNonEmpty(input.steps) ||
      input.steps.length > stepLimit ||
      input.steps.some(
        (step) =>
          !validImages(step.preimage, step.postimage) ||
          (step.undo !== null && !(step.undo instanceof Uint8Array)),
      ) ||
      (admission !== undefined && !validAdmission(admission))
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
    const precheck = yield* snapshot(checkReservation(input, admission, now, reservedBytes));
    if (precheck.kind === "existing-raw")
      return yield* decodeExisting(precheck.row, precheck.rawSteps);

    const opId = SkillOperationId.make(NodeCrypto.randomBytes(16).toString("hex"));
    const projectId = admission?.projectId ?? null;
    const { undoOfOpId, repairsOpId } = relatedIds(admission);
    const preimages = input.steps.map((s) => (s.undo === null ? null : new Uint8Array(s.undo)));
    const preimageRef = preimages.some((bytes) => bytes !== null) ? opId : null;
    const steps = Arr.map(input.steps, (step, ordinal): JournalStep => {
      const bytes = preimages[ordinal]!;
      return {
        ordinal,
        preimage: step.preimage,
        postimage: step.postimage,
        undo: bytes === null ? null : { sha256: sha256(bytes), size: bytes.byteLength },
        state: "pending",
        receipt: null,
      };
    });
    const operation: Operation = {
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
      projectId,
      undoOfOpId,
      repairsOpId,
      undoneByOpId: null,
      finishDetails: null,
      steps,
    };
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
    const claimRecords =
      admission && Arr.isReadonlyArrayNonEmpty(admission.claims)
        ? Arr.map(admission.claims, (c, ordinal) => ({
            op_id: opId,
            ordinal,
            logical_root_key: c.logicalRootKey,
            physical_root_key: c.physicalRootKey,
            leaf_key: c.leafKey,
          }))
        : null;
    let committed = false;
    const commit = durable(
      Effect.gen(function* () {
        const checked = yield* checkReservation(input, admission, now, reservedBytes);
        if (checked.kind === "existing-raw") return checked;
        yield* sql.afterCommit(
          Effect.sync(() => {
            committed = true;
          }),
        );
        yield* evict(checked.evictions);
        yield* sql`
          INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
            operation_kind, schema_version, status, precondition_digest, plan_json, preimage_ref,
            reserved_bytes, created_at, project_id, undo_of_op_id, repairs_op_id)
          VALUES (${opId}, ${operation.issuerSessionId}, ${operation.requestId}, ${operation.targetIdentity},
            ${operation.kind}, ${schemaVersion}, 'pending',
            ${boundPrecondition(operation.preconditionDigest, admission?.related)}, ${planJson},
            ${preimageRef}, ${reservedBytes}, ${now}, ${projectId}, ${undoOfOpId}, ${repairsOpId})
        `;
        yield* sql`INSERT INTO skill_operation_steps ${sql.insert(records)}`;
        if (claimRecords !== null)
          yield* sql`INSERT INTO skill_operation_claims ${sql.insert(claimRecords)}`;
        return { kind: "reserved", operation } as const;
      }),
    );
    const rawResult = !preimageRef
      ? yield* commit
      : yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* restore(writeUndo(opId, preimages)).pipe(Effect.mapError(undoError));
            const result = yield* restore(commit).pipe(
              Effect.onError(() => (committed ? Effect.void : removeUndo(opId))),
            );
            if (result.kind === "existing-raw") yield* removeUndo(opId);
            return result;
          }),
        );
    return rawResult.kind === "existing-raw"
      ? yield* decodeExisting(rawResult.row, rawResult.rawSteps)
      : rawResult;
  }, reservations.withPermit);

  const findByRequest = Effect.fn("SkillOperationJournal.findByRequest")(function* (
    issuerSessionId: AuthSessionId,
    requestId: SkillOperationRequestId,
  ) {
    const found = yield* readOperation(lookupRequest(issuerSessionId, requestId));
    return found ? yield* decodeOperation(found.row, found.rawSteps) : undefined;
  });

  const toHistory = (
    row: OperationHistoryRow,
    includePaths: boolean,
  ): Effect.Effect<OperationHistory, SkillOperationJournalRefused> =>
    Effect.map(decodeFinish(row.finishDetailsJson), (finishDetails) => ({
      opId: row.opId,
      kind: row.kind,
      status: row.status,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
      targetIdentity: includePaths ? row.targetIdentity : null,
      projectId: row.projectId,
      undoOfOpId: row.undoOfOpId,
      repairsOpId: row.repairsOpId,
      undoneByOpId: row.undoneByOpId,
      finishDetails,
    }));

  const findById = Effect.fn("SkillOperationJournal.findById")(function* (
    opId: SkillOperationId,
    { includePaths }: HistoryOptions,
  ) {
    const found = yield* snapshot(
      Effect.gen(function* () {
        const [row] = yield* sql<OperationRow>`
          SELECT ${operationColumns} FROM skill_operations WHERE op_id = ${opId}
        `;
        return row
          ? { row, rawSteps: includePaths ? yield* readStepsRaw(row.opId) : null }
          : undefined;
      }),
    );
    if (!found) return undefined;
    const { row, rawSteps } = found;
    const history = yield* toHistory(row, includePaths);
    return {
      ...history,
      operationClass: skillOperationClass(row.kind),
      details:
        rawSteps === null ? null : yield* decodeOperation(row, rawSteps, history.finishDetails),
    };
  });

  const prepareStepReceipt = Effect.fn("SkillOperationJournal.prepareStepReceipt")(function* (
    receipt: SkillStepReceipt,
  ): Effect.fn.Return<PreparedStepReceipt, SkillOperationJournalRefused> {
    yield* requireStandalone();
    return Object.freeze({ [preparedReceiptTag]: yield* receiptCodec.encode(receipt) });
  });

  const prepareFinishDetails = Effect.fn("SkillOperationJournal.prepareFinishDetails")(function* (
    details: SkillFinishDetails,
  ): Effect.fn.Return<PreparedFinishDetails, SkillOperationJournalRefused> {
    yield* requireStandalone();
    return Object.freeze({ [preparedFinishDetailsTag]: yield* finishDetailsCodec.encode(details) });
  });

  const markStepDone = Effect.fn("SkillOperationJournal.markStepDone")(function* (
    opId: SkillOperationId,
    ordinal: number,
    receipt?: SkillStepReceipt | PreparedStepReceipt,
  ) {
    const receiptJson =
      receipt === undefined
        ? null
        : isPreparedReceipt(receipt)
          ? receipt[preparedReceiptTag]
          : (yield* prepareStepReceipt(receipt))[preparedReceiptTag];
    yield* durable(
      Effect.gen(function* () {
        const [step] = yield* sql<{
          status: SkillOperationStatus;
          state: SkillOperationStepState;
          receiptJson: string | null;
          earlierPending: number;
        }>`
          SELECT op.status, step.state, step.receipt_json AS receiptJson, EXISTS (
            SELECT 1 FROM skill_operation_steps
            WHERE op_id = ${opId} AND ordinal < ${ordinal} AND state = 'pending'
          ) AS earlierPending
          FROM skill_operation_steps step JOIN skill_operations op USING (op_id)
          WHERE step.op_id = ${opId} AND step.ordinal = ${ordinal}
        `;
        if (step?.state === "done") {
          if (step.receiptJson === receiptJson) return;
          return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
        }
        if (step?.status !== "pending" || step.state !== "pending" || step.earlierPending) {
          return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
        }
        yield* sql`
          UPDATE skill_operation_steps SET state = 'done', receipt_json = ${receiptJson}
          WHERE op_id = ${opId} AND ordinal = ${ordinal}
        `;
      }),
    );
  });

  const transition = Effect.fn("SkillOperationJournal.transition")(function* (
    opId: SkillOperationId,
    status: SkillOperationFinishedStatus | "retired",
    details?: SkillFinishDetails | PreparedFinishDetails,
  ) {
    const detailsJson =
      details === undefined
        ? null
        : isPreparedFinishDetails(details)
          ? details[preparedFinishDetailsTag]
          : (yield* prepareFinishDetails(details))[preparedFinishDetailsTag];
    yield* durable(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const [current] = yield* sql<{
          status: SkillOperationStatus;
          undoOfOpId: SkillOperationId | null;
          repairsOpId: SkillOperationId | null;
          finishDetailsJson: string | null;
          total: number;
          done: number;
        }>`
          SELECT op.status, op.undo_of_op_id AS undoOfOpId, op.repairs_op_id AS repairsOpId,
            op.finish_details_json AS finishDetailsJson,
            COUNT(step.ordinal) AS total, COALESCE(SUM(step.state = 'done'), 0) AS done
          FROM skill_operations op LEFT JOIN skill_operation_steps step USING (op_id)
          WHERE op.op_id = ${opId} GROUP BY op.op_id
        `;
        if (current?.status !== "pending" && current?.status === status) {
          if (status === "retired" || current.finishDetailsJson === detailsJson) return;
          return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
        }
        const progress =
          current?.done === 0
            ? "conflict"
            : current?.done === current?.total
              ? "applied"
              : "partial";
        const allowed =
          status === "retired"
            ? current?.status === "repair-required"
            : current?.status === "pending" &&
              (status === "repair-required" || status === progress);
        if (!allowed || !current) {
          return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
        }
        yield* sql`
          UPDATE skill_operations SET status = ${status}, finished_at = ${now}
            ${
              status === "retired"
                ? sql`, preimage_ref = NULL, reserved_bytes = 0`
                : sql`, finish_details_json = ${detailsJson}`
            }
          WHERE op_id = ${opId}
        `;
        if (status !== "repair-required")
          yield* sql`DELETE FROM skill_operation_claims WHERE op_id = ${opId}`;
        if (status === "retired") yield* sql.afterCommit(removeUndo(opId));
        const protectedIds = new Set(
          [opId, current.undoOfOpId, current.repairsOpId].filter(
            (id): id is SkillOperationId => id !== null,
          ),
        );
        yield* evict(yield* evictionPlan(now, undefined, protectedIds));
      }),
    );
  });

  const finish = (
    opId: SkillOperationId,
    status: SkillOperationFinishedStatus,
    details?: SkillFinishDetails | PreparedFinishDetails,
  ) => transition(opId, status, details);
  const retireRepair = (opId: SkillOperationId) => transition(opId, "retired");

  const recordUndo = Effect.fn("SkillOperationJournal.recordUndo")(function* (
    originalId: SkillOperationId,
    inverseId: SkillOperationId,
  ) {
    if (!isOpId(originalId) || !isOpId(inverseId) || originalId === inverseId) {
      return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
    }
    type UndoRow = Pick<
      OperationHistory,
      "opId" | "status" | "projectId" | "undoOfOpId" | "repairsOpId" | "undoneByOpId"
    > & { total: number; done: number };
    const rows = yield* sql<UndoRow>`
      SELECT op.op_id AS opId, op.status, op.project_id AS projectId,
        op.undo_of_op_id AS undoOfOpId, op.repairs_op_id AS repairsOpId,
        op.undone_by_op_id AS undoneByOpId,
        COUNT(step.ordinal) AS total, COALESCE(SUM(step.state = 'done'), 0) AS done
      FROM skill_operations op LEFT JOIN skill_operation_steps step USING (op_id)
      WHERE op.op_id IN (${originalId}, ${inverseId}) GROUP BY op.op_id
    `;
    const original = rows.find((row) => row.opId === originalId);
    const inverse = rows.find((row) => row.opId === inverseId);
    const valid =
      original !== undefined &&
      inverse !== undefined &&
      (original.status === "applied" || original.status === "partial") &&
      inverse.undoOfOpId === originalId &&
      inverse.repairsOpId === null &&
      original.projectId === inverse.projectId &&
      inverse.status === "applied" &&
      inverse.total > 0 &&
      inverse.done === inverse.total &&
      (original.undoneByOpId === null || original.undoneByOpId === inverseId);
    if (!valid) return yield* new SkillOperationJournalRefused({ reason: "invalid-transition" });
    if (original.undoneByOpId === inverseId) return;
    yield* sql`
      UPDATE skill_operations SET undone_by_op_id = ${inverseId}
      WHERE op_id = ${originalId} AND undone_by_op_id IS NULL
    `;
  }, durable);

  const listHistory = Effect.fn("SkillOperationJournal.listHistory")(function* ({
    includePaths,
  }: HistoryOptions) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* NodeSqlite.readOnly(sql<OperationHistoryRow>`
      SELECT ${historyColumns}, ${includePaths ? sql`target_identity` : sql`NULL`} AS targetIdentity
      FROM skill_operations WHERE ${activeStatus} OR finished_at > ${now - historyAgeMs}
      ORDER BY COALESCE(finished_at, created_at) DESC, op_id DESC
    `);
    return yield* Effect.forEach(rows, (row) => toHistory(row, includePaths));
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
    const found = yield* readOperation(
      sql<OperationRow>`
        SELECT ${operationColumns} FROM skill_operations
        WHERE op_id = ${opId} AND ${eligible} AND ${sql.in("operation_kind", kinds)}
      `.pipe(Effect.map((rows) => rows[0])),
    );
    if (!found) return yield* new SkillOperationJournalRefused({ reason: "undo-unavailable" });
    return yield* decodeOperation(found.row, found.rawSteps).pipe(
      Effect.catchTags({
        SkillOperationJournalRefused: (cause) =>
          new SkillOperationJournalRefused({ reason: "undo-unavailable", cause }),
      }),
    );
  });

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
    const rawSteps = yield* snapshot(readStepsRaw(row.opId));
    const operation = yield* decodeOperation(row, rawSteps).pipe(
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
    prepareStepReceipt,
    prepareFinishDetails,
    markStepDone,
    finish,
    recordUndo,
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
