// @effect-diagnostics-next-line nodeBuiltinImport:off - Persisted identifiers and file checksums use Node crypto.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId, type ProjectId } from "@t3tools/contracts";
import { LibraryContentDigest } from "@t3tools/contracts/library";
import {
  SkillOperationFinishedStatus,
  SkillOperationId,
  SkillOperationHistoryLimit,
  SkillOperationKind,
  SkillOperationRefusalReason,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
  SkillPlacementActionKind,
  skillOperationClass,
  type SkillOperationClass,
  type SkillOperationStatus,
  type SkillOperationStepState,
} from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { ensureProtectedDirectory } from "../auth/protectedDirectory.ts";
import * as ServerConfig from "../config.ts";
import { SkillSerializedIdentitySchema } from "./skillCheckoutWitness.ts";
import {
  toSkillOperationHistoryEntry,
  type SkillHistoryCursor,
  type SkillOperationHistoryEntry,
} from "./skillOperationHistory.ts";
import { SkillTreeIdentity, pickSkillTreeIdentity, sameIdentity } from "./skillIdentity.ts";
import {
  isSkillTreeNativeError,
  openSkillTreeNative,
  SkillTreeNativeError,
} from "./skillTreeNative.ts";

const isTreeIdentity = Schema.is(SkillTreeIdentity);

const schemaVersion = 1;
const undoBytesPerOperation = 16 * 1024 * 1024;
const undoBytesTotal = 256 * 1024 * 1024;
const maxInFlightCaptureSlots = 16;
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

const CAPTURE_SLOT_FILENAME_PATTERN = /^\.staging-[a-f0-9]{32}\.bin$/u;

export function isCaptureSlotFileName(name: string): boolean {
  return CAPTURE_SLOT_FILENAME_PATTERN.test(name);
}

export const LoadSkillTreeNative = Context.Reference<typeof openSkillTreeNative>(
  "t3/skills/SkillOperationJournal/LoadSkillTreeNative",
  { defaultValue: () => openSkillTreeNative },
);

const { Struct, Literal, Literals, NullOr, optionalKey } = Schema;
const pattern = (re: RegExp) => Schema.String.check(Schema.isPattern(re));
const OpaqueId = pattern(/^[a-f0-9]{32}$/u);
const Digest = pattern(/^[a-f0-9]{64}$/u);
const ReceiptDigest = pattern(/^sha256:[a-f0-9]{64}$/u);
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
  receipt("link", { identity: SkillSerializedIdentitySchema, literalDigest: ReceiptDigest }),
  receipt("tree", {
    identity: SkillSerializedIdentitySchema,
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
  receipt("repair-ack", {
    disposition: Literals(["resolved", "checkout-gone", "checkout-unregistered"]),
    placementId: NullOr(OpaqueId),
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
const captureSlotTag: unique symbol = Symbol("SkillOperationCaptureSlot");
/** @public Consumed by S2-C when the executor lands. */
export type PreparedStepReceipt = { readonly [preparedReceiptTag]: string };
/** @public Consumed by S2-C when the executor lands. */
export type PreparedFinishDetails = { readonly [preparedFinishDetailsTag]: string };

export type SkillOperationDirectoryIdentity = SkillTreeIdentity;

export type SkillOperationCaptureSlotLocator = {
  readonly directory: {
    readonly path: string;
    readonly identity: SkillOperationDirectoryIdentity;
  };
  readonly fileName: string;
};

export interface SkillOperationCaptureSlot {
  readonly [captureSlotTag]: string;
  readonly locator: SkillOperationCaptureSlotLocator;
  readonly maxBytes: number;
  readonly recordCaptured: (
    identity: SkillOperationDirectoryIdentity,
  ) => Effect.Effect<void, SkillOperationJournalRefused>;
  readonly abort: (options?: {
    readonly fileMayRemain?: boolean;
  }) => Effect.Effect<void, SkillOperationJournalRefused>;
}

export type SkillOperationStagedArchive = {
  readonly kind: "staged-archive";
  readonly slot: SkillOperationCaptureSlot;
  readonly sha256: LibraryContentDigest;
  readonly byteLength: number;
  readonly fileIdentity: SkillOperationDirectoryIdentity;
};

export type SkillOperationUndoLocator = {
  readonly directory: {
    readonly path: string;
    readonly identity: SkillOperationDirectoryIdentity;
  };
  readonly fileName: string;
  readonly sha256: LibraryContentDigest;
  readonly byteLength: number;
};

export type SkillOperationTreeArchiveVerifier = (
  locator: SkillOperationUndoLocator,
) => Effect.Effect<boolean>;

export type SkillOperationStepUndo = Uint8Array | SkillOperationStagedArchive | null;

const TREE_ARCHIVE_UNDO_FORMAT = "tree-archive-v1" as const;
const ARCHIVE_DIGEST_BOUNDARY_PATTERN = /^sha256:([a-f0-9]{64})$/u;

function toStoredArchiveDigest(digest: unknown): string | null {
  if (typeof digest !== "string") {
    return null;
  }
  const matched = ARCHIVE_DIGEST_BOUNDARY_PATTERN.exec(digest);
  return matched?.[1] ?? null;
}

function fromStoredArchiveDigest(storedSha256: string): LibraryContentDigest {
  return LibraryContentDigest.make(`sha256:${storedSha256}`);
}

function isStagedArchiveInput(value: unknown): value is SkillOperationStagedArchive {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    value.kind === "staged-archive"
  );
}

const StoredPreimage = Schema.fromJsonString(
  Struct({
    fingerprint: Schema.String,
    undo: NullOr(
      Struct({
        sha256: Digest,
        size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: undoBytesPerOperation })),
        format: optionalKey(Literal(TREE_ARCHIVE_UNDO_FORMAT)),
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

const SkillOperationJournalRefusalReason = Schema.Literals([
  ...SkillOperationRefusalReason.literals,
  "storage-error",
]);
type SkillOperationJournalRefusalReason = typeof SkillOperationJournalRefusalReason.Type;

class SkillOperationJournalRefused extends Schema.TaggedError<
  SkillOperationJournalRefused,
  { readonly brand: unique symbol }
>()("SkillOperationJournalRefused", {
  reason: SkillOperationJournalRefusalReason,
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
/** @public Consumed by automated maintenance gating (S2-C4 part 4 / R-96b). */
export type ActiveCopyClaimBoundary = {
  readonly opId: SkillOperationId;
  readonly kind: SkillOperationKind;
  readonly status: "pending" | "repair-required";
  readonly repairsOpId: SkillOperationId | null;
  readonly boundaryPath: string | null;
};
/** @public Consumed by automated maintenance gating (S2-C4 part 4). */
export type ActiveRootClaimMatch = {
  readonly opId: SkillOperationId | null;
  readonly kind: SkillOperationKind | null;
  readonly status: SkillOperationStatus | null;
  readonly repairsOpId: SkillOperationId | null;
  readonly activeCopyClaims?: ReadonlyArray<ActiveCopyClaimBoundary>;
  readonly activeCopyClaimsTruncated?: boolean;
  readonly overflowClaimPath?: string | null;
};
/** @public Consumed by S2-C repair admission. */
export type SkillOperationRepairMode = "filesystem" | "acknowledge";
/** @public Consumed by S2-C undo and repair admission. */
export type SkillOperationAdmissionRelated =
  | {
      readonly opId: SkillOperationId;
      readonly purpose: "undo";
    }
  | {
      readonly opId: SkillOperationId;
      readonly purpose: "repair";
      readonly mode?: SkillOperationRepairMode;
      readonly priorRepairId?: SkillOperationId;
    };
/** @public Consumed by S2-C repair settlement. */
export type SkillRepairFinishDisposition =
  | "restored"
  | "resolved"
  | "checkout-gone"
  | "checkout-unregistered";
/** @public Consumed by S2-C repair archive locator reads. */
export type LocateUndoOptions = {
  readonly forRepairOfOpId?: SkillOperationId;
};
/** @public Consumed by S2-C when the executor lands. */
export type SkillOperationAdmission = {
  readonly projectId: ProjectId | null;
  readonly claims: ReadonlyArray<SkillOperationClaim>;
  readonly related?: SkillOperationAdmissionRelated;
  readonly checkLive: Effect.Effect<boolean, Failure>;
};
type Reservation = typeof ReservationIdentity.Type & {
  readonly plan: Schema.Json;
  readonly steps: ReadonlyArray<{
    readonly preimage: string;
    readonly postimage: string;
    readonly undo: SkillOperationStepUndo;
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
type HistoryPageRow = Pick<
  OperationHistoryRow,
  | "opId"
  | "status"
  | "targetIdentity"
  | "createdAt"
  | "finishedAt"
  | "undoOfOpId"
  | "repairsOpId"
  | "finishDetailsJson"
> & {
  readonly kind: SkillPlacementActionKind;
  readonly planMetadata: string | null;
};
export type SkillHistoryMarker = Pick<JournalStep, "ordinal" | "state" | "receipt">;
type HistoryOptions = { readonly includePaths: boolean };
type UndoPurpose = "undo" | "continuation" | "repair";
type StartClassification =
  | { readonly kind: "closed" | "repair-required"; readonly opId: SkillOperationId }
  | { readonly kind: "continuable"; readonly operation: Operation; readonly visibleSteps: number };
type Observe = (operation: Operation) => Effect.Effect<ReadonlyArray<string | null> | null>;

type Refused<A> = Effect.Effect<A, SkillOperationJournalRefused>;
const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const refuse = (reason: SkillOperationJournalRefusalReason, cause?: unknown) =>
  new SkillOperationJournalRefused(cause === undefined ? { reason } : { reason, cause });
const undoError = (cause: unknown) => refuse("undo-unavailable", cause);
const planError = (cause: Schema.SchemaError) => refuse("invalid-plan", cause);

// Pure codec helpers run inside their calling journal operation's span.
const boundedJsonCodec = <A>(schema: Schema.Codec<A, Schema.Json>, maxBytes: number) => {
  const stored = Schema.fromJsonString(schema);
  const checkSize = (json: string): Refused<string> =>
    Buffer.byteLength(json) <= maxBytes
      ? Effect.succeed(json)
      : Effect.fail(refuse("invalid-plan"));
  return {
    encode: (value: A): Refused<string> =>
      Schema.encodeUnknownEffect(stored)(value, strictSchema).pipe(
        Effect.mapError(planError),
        Effect.flatMap(checkSize),
      ),
    decodeOrNull: (json: string | null): Refused<A | null> =>
      json === null
        ? Effect.succeed(null)
        : checkSize(json).pipe(
            Effect.flatMap((raw) =>
              Schema.decodeEffect(stored)(raw, strictSchema).pipe(Effect.mapError(planError)),
            ),
          ),
  };
};
const receiptCodec = boundedJsonCodec(SkillStepReceiptSchema, receiptBytesLimit);
const finishDetailsCodec = boundedJsonCodec(SkillFinishDetailsSchema, finishDetailsBytesLimit);
const historyMarkersCodec = boundedJsonCodec(
  Schema.Array(
    Struct({
      ordinal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: stepLimit - 1 })),
      state: Literals(["done", "pending"]),
      receiptJson: NullOr(Schema.String),
    }),
  ).check(Schema.isMaxLength(stepLimit)),
  stepLimit * (2 * receiptBytesLimit + 64),
);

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

function validRelated(related: SkillOperationAdmission["related"]): boolean {
  if (related === undefined) return true;
  if (typeof related !== "object" || related === null || !isOpId(related.opId)) return false;
  if (related.purpose === "undo") {
    const raw = related as Record<string, unknown>;
    return raw.mode === undefined && raw.priorRepairId === undefined;
  }
  if (related.purpose === "repair") {
    const mode = related.mode ?? "filesystem";
    if (mode !== "filesystem" && mode !== "acknowledge") return false;
    if (related.priorRepairId !== undefined) {
      if (mode !== "acknowledge") return false;
      if (!isOpId(related.priorRepairId) || related.priorRepairId === related.opId) return false;
    }
    return true;
  }
  return false;
}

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
      !validRootKey(c.logicalRootKey) ||
      !validRootKey(c.physicalRootKey) ||
      !validLeafKey(c.leafKey)
    )
      return false;
    for (let j = 0; j < i; j++) if (claimsOverlap(c, claims[j]!)) return false;
  }
  return validRelated(related);
}

const boundPrecondition = (
  preconditionDigest: string,
  related: SkillOperationAdmission["related"],
) => {
  if (!related) return preconditionDigest;
  if (related.purpose === "repair" && related.priorRepairId !== undefined) {
    return `repair:${related.opId}:${related.priorRepairId}:${preconditionDigest}`;
  }
  return `${related.purpose}:${related.opId}:${preconditionDigest}`;
};
const rawPrecondition = (stored: string) =>
  /^(?:undo|repair):[a-f0-9]{32}(?::[a-f0-9]{32})?:([a-f0-9]{64})$/u.exec(stored)?.[1] ?? stored;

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
  const retiringProjects = new Set<ProjectId>();
  const snapshot: typeof sql.withTransaction = (effect) =>
    NodeSqlite.readOnly(sql.withTransaction(effect));

  const undoRoot = path.join(stateDir, "library", "undo", "v1");
  const directoryFor = (opId: SkillOperationId) => path.join(undoRoot, opId);
  const fileFor = (opId: SkillOperationId, ordinal: number) =>
    path.join(directoryFor(opId), `${ordinal}.bin`);

  type HeldUndoRoot = {
    readonly library: ReturnType<typeof openSkillTreeNative>;
    readonly rootFd: number;
  };
  type CaptureSlotState = {
    readonly id: string;
    readonly fileName: string;
    readonly rootIdentity: SkillOperationDirectoryIdentity;
    readonly maxBytes: number;
    readonly locator: SkillOperationCaptureSlotLocator;
    status: "allocated" | "adopting" | "adopted" | "aborted";
    knownIdentity: SkillOperationDirectoryIdentity | null;
    held: HeldUndoRoot | null;
  };
  const activeCaptureSlots = new Map<string, CaptureSlotState>();
  const slotStatesByHandle = new WeakMap<SkillOperationCaptureSlot, CaptureSlotState>();
  let inFlightCaptureBytes = 0;

  const releaseCaptureSlotBudget = (slotState: CaptureSlotState): void => {
    if (activeCaptureSlots.delete(slotState.id)) {
      inFlightCaptureBytes -= slotState.maxBytes;
    }
  };

  const closeHeldUndoRoot = (slotState: CaptureSlotState): void => {
    const held = slotState.held;
    if (held === null) {
      return;
    }
    slotState.held = null;
    try {
      held.library.native.close(held.rootFd);
    } catch {
      // Preserve primary outcome if closing the held directory descriptor fails.
    }
    try {
      held.library[Symbol.dispose]();
    } catch {
      // Ignore native library release errors during cleanup.
    }
  };

  const openHeldUndoRoot = Effect.fnUntraced(function* () {
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    const loadNative = yield* LoadSkillTreeNative;
    return yield* Effect.try({
      try: () => {
        const library = loadNative(platform, architecture);
        try {
          const rootFd = library.native.openRoot(undoRoot);
          try {
            const rootStat = library.native.stat(rootFd);
            if (rootStat.kind !== "directory") {
              throw new SkillTreeNativeError({ call: "fstat", reason: "changed" });
            }
            const rootIdentity = Object.freeze(pickSkillTreeIdentity(rootStat));
            return { held: { library, rootFd } satisfies HeldUndoRoot, rootIdentity };
          } catch (caught) {
            try {
              library.native.close(rootFd);
            } catch {
              // Ignore secondary close error.
            }
            throw caught;
          }
        } catch (caught) {
          try {
            library[Symbol.dispose]();
          } catch {
            // Ignore secondary dispose error.
          }
          throw caught;
        }
      },
      catch: (cause) => refuse("undo-unavailable", cause),
    });
  });

  const abortCaptureSlotState = Effect.fn("SkillOperationJournal.abortCaptureSlot")(function* (
    slotState: CaptureSlotState,
    options?: { readonly fileMayRemain?: boolean },
  ): Effect.fn.Return<void, SkillOperationJournalRefused> {
    if (slotState.status === "adopted" || slotState.status === "adopting") {
      return yield* refuse("invalid-transition");
    }
    if (slotState.status === "aborted") {
      return;
    }
    yield* Effect.uninterruptible(
      Effect.suspend(() => {
        if (slotState.status === "adopted" || slotState.status === "adopting") {
          return Effect.fail(refuse("invalid-transition"));
        }
        if (slotState.status === "aborted") {
          return Effect.void;
        }
        let ioError: unknown = undefined;
        const held = slotState.held;
        try {
          if (held !== null) {
            const native = held.library.native;
            const rootStat = native.stat(held.rootFd);
            if (rootStat.kind === "directory" && sameIdentity(rootStat, slotState.rootIdentity)) {
              const current = native.statAt(held.rootFd, slotState.fileName);
              if (current !== null) {
                const shouldUnlink =
                  slotState.knownIdentity !== null
                    ? current.kind === "file" && sameIdentity(current, slotState.knownIdentity)
                    : options?.fileMayRemain !== false &&
                      current.kind === "file" &&
                      current.dev === slotState.rootIdentity.dev;
                if (shouldUnlink) {
                  native.unlink(held.rootFd, slotState.fileName, "file");
                  native.sync(held.rootFd);
                }
              }
            }
          }
        } catch (caught) {
          ioError = caught;
        } finally {
          closeHeldUndoRoot(slotState);
          releaseCaptureSlotBudget(slotState);
          slotState.status = "aborted";
        }
        return ioError === undefined
          ? Effect.void
          : Effect.fail(refuse("undo-unavailable", ioError));
      }),
    );
  });

  const abortCaptureSlot = Effect.fn("SkillOperationJournal.abortCaptureSlotHandle")(function* (
    slot: SkillOperationCaptureSlot,
    options?: { readonly fileMayRemain?: boolean },
  ) {
    const rawSlot = slot as unknown;
    if (typeof rawSlot !== "object" || rawSlot === null || !(captureSlotTag in rawSlot)) {
      return yield* refuse("invalid-plan");
    }
    const slotState = slotStatesByHandle.get(rawSlot as SkillOperationCaptureSlot);
    if (slotState === undefined) {
      return yield* refuse("invalid-plan");
    }
    yield* abortCaptureSlotState(slotState, options);
  });

  const makeCaptureSlotHandle = (slotState: CaptureSlotState): SkillOperationCaptureSlot => {
    const handle: SkillOperationCaptureSlot = Object.freeze({
      [captureSlotTag]: slotState.id,
      locator: slotState.locator,
      maxBytes: slotState.maxBytes,
      recordCaptured: Effect.fn("SkillOperationJournal.recordCaptured")(function* (
        identity: SkillOperationDirectoryIdentity,
      ) {
        if (slotState.status !== "allocated") {
          return yield* refuse("invalid-transition");
        }
        if (!isTreeIdentity(identity) || identity.dev !== slotState.rootIdentity.dev) {
          return yield* refuse("undo-unavailable");
        }
        if (slotState.knownIdentity !== null) {
          if (!sameIdentity(slotState.knownIdentity, identity))
            return yield* refuse("invalid-transition");
          if (slotState.knownIdentity.birthtimeNs !== undefined) return;
        }
        slotState.knownIdentity = Object.freeze(pickSkillTreeIdentity(identity));
      }),
      abort: (options?: { readonly fileMayRemain?: boolean }) =>
        abortCaptureSlotState(slotState, options),
    });
    slotStatesByHandle.set(handle, slotState);
    return handle;
  };

  const allocateCaptureSlot = Effect.fn("SkillOperationJournal.allocateCaptureSlot")(
    function* (options?: {
      readonly maxBytes?: number;
      readonly related?: {
        readonly opId: SkillOperationId;
        readonly purpose: "undo";
      };
    }): Effect.fn.Return<SkillOperationCaptureSlot, Failure, Scope.Scope> {
      const acquireSlot = Effect.gen(function* () {
        yield* requireStandalone();
        const maxBytes = options?.maxBytes ?? undoBytesPerOperation;
        if (!Number.isInteger(maxBytes) || maxBytes < 1) {
          return yield* refuse("invalid-plan");
        }
        if (
          options?.related !== undefined &&
          (!isOpId(options.related.opId) || options.related.purpose !== "undo")
        ) {
          return yield* refuse("invalid-plan");
        }
        if (maxBytes > undoBytesPerOperation) {
          return yield* refuse("undo-capacity");
        }
        return yield* reservations.withPermit(
          Effect.gen(function* () {
            if (
              activeCaptureSlots.size >= maxInFlightCaptureSlots ||
              inFlightCaptureBytes + maxBytes > undoBytesTotal
            ) {
              return yield* refuse("undo-capacity");
            }
            const now = yield* Clock.currentTimeMillis;
            const pinned =
              options?.related?.purpose === "undo" ? [options.related.opId] : undefined;
            yield* snapshot(
              evictionPlan(now, inFlightCaptureBytes + maxBytes, pinned, {
                releasedPins: 0,
                isAcknowledge: false,
              }),
            );
            yield* fs
              .makeDirectory(undoRoot, { recursive: true, mode: 0o700 })
              .pipe(Effect.mapError(undoError));
            const { held, rootIdentity } = yield* openHeldUndoRoot();
            const slotId = NodeCrypto.randomBytes(16).toString("hex");
            const fileName = `.staging-${slotId}.bin`;
            const occupied = yield* Effect.try({
              try: () => held.library.native.statAt(held.rootFd, fileName) !== null,
              catch: (cause) => refuse("undo-unavailable", cause),
            }).pipe(
              Effect.onError(() =>
                Effect.sync(() => {
                  try {
                    held.library.native.close(held.rootFd);
                  } catch {
                    // Ignore secondary close error.
                  }
                  try {
                    held.library[Symbol.dispose]();
                  } catch {
                    // Ignore secondary dispose error.
                  }
                }),
              ),
            );
            if (occupied) {
              yield* Effect.sync(() => {
                try {
                  held.library.native.close(held.rootFd);
                } catch {
                  // Ignore secondary close error.
                }
                try {
                  held.library[Symbol.dispose]();
                } catch {
                  // Ignore secondary dispose error.
                }
              });
              return yield* refuse("undo-unavailable");
            }
            const locator: SkillOperationCaptureSlotLocator = Object.freeze({
              directory: Object.freeze({
                path: undoRoot,
                identity: rootIdentity,
              }),
              fileName,
            });
            const slotState: CaptureSlotState = {
              id: slotId,
              fileName,
              rootIdentity,
              maxBytes,
              locator,
              status: "allocated",
              knownIdentity: null,
              held,
            };
            activeCaptureSlots.set(slotId, slotState);
            inFlightCaptureBytes += maxBytes;
            return slotState;
          }),
        );
      });

      const slotState = yield* Effect.acquireRelease(acquireSlot, (state) =>
        state.status !== "allocated"
          ? Effect.void
          : abortCaptureSlotState(state).pipe(
              Effect.catchTags({
                SkillOperationJournalRefused: () =>
                  Effect.logWarning("Could not abort unadopted skill capture slot."),
              }),
            ),
      );
      return makeCaptureSlotHandle(slotState);
    },
  );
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
    if (row.schemaVersion !== schemaVersion || records.length === 0 || records.length > stepLimit)
      return yield* refuse("invalid-plan");
    const finishDetails =
      decodedFinishDetails !== undefined
        ? decodedFinishDetails
        : yield* finishDetailsCodec.decodeOrNull(row.finishDetailsJson);
    const steps: JournalStep[] = [];
    for (const { preimageJson, receiptJson, ...step } of records) {
      const { fingerprint, undo } = yield* decodePreimage(preimageJson).pipe(
        Effect.mapError(planError),
      );
      if (
        step.ordinal !== steps.length ||
        !validImages(fingerprint, step.postimage) ||
        (step.state === "pending" && receiptJson !== null)
      )
        return yield* refuse("invalid-plan");
      const receipt = yield* receiptCodec.decodeOrNull(receiptJson);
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

  type AdmissionHeadroom = {
    readonly releasedPins: number;
    readonly isAcknowledge: boolean;
  };

  // Unified R-84 pin query across Undo and Repair relations: pending operations pin their inverse
  // source (and repaired parent/source) for recordUndo/recovery, and repair-required inverses or
  // repair children pin archive-bearing sources until resolved while archive-free repair-required
  // inverses preserve B1's 100-row finished cap.
  const pinnedTerminalOpIds = Effect.fnUntraced(function* () {
    const rows = yield* sql<{ opId: SkillOperationId }>`
      SELECT DISTINCT source.op_id AS opId
      FROM skill_operations source
      WHERE ${sql.literal("source.status IN ('applied', 'conflict', 'partial', 'retired')")}
        AND EXISTS (
          SELECT 1
          FROM skill_operations holder
          LEFT JOIN skill_operations repaired ON repaired.op_id = holder.repairs_op_id
          WHERE holder.status IN ('pending', 'repair-required')
            AND (
              (
                holder.undo_of_op_id = source.op_id
                AND (
                  holder.status = 'pending'
                  OR (
                    holder.status = 'repair-required'
                    AND (source.preimage_ref IS NOT NULL OR source.reserved_bytes > 0)
                  )
                )
              )
              OR holder.repairs_op_id = source.op_id
              OR (
                repaired.undo_of_op_id = source.op_id
                AND (
                  holder.status = 'pending'
                  OR (
                    holder.status = 'repair-required'
                    AND (source.preimage_ref IS NOT NULL OR source.reserved_bytes > 0)
                  )
                )
              )
            )
        )
    `;
    return new Set(rows.map((row) => row.opId));
  });

  const evictionPlan = Effect.fn("SkillOperationJournal.evictionPlan")(function* (
    now: number,
    incoming?: number,
    protectedIds?: ReadonlyArray<SkillOperationId>,
    admissionHeadroom?: AdmissionHeadroom,
  ) {
    const [usage] = yield* sql<{ bytes: number }>`
      SELECT COALESCE(SUM(reserved_bytes), 0) AS bytes FROM skill_operations
    `;
    let total = (usage?.bytes ?? 0) + (incoming ?? 0);
    const pinned = yield* pinnedTerminalOpIds();
    if (protectedIds) {
      for (const id of protectedIds) {
        pinned.add(id);
      }
    }
    const terminal = yield* sql<{ opId: SkillOperationId; bytes: number; finishedAt: number }>`
      SELECT op_id AS opId, reserved_bytes AS bytes, finished_at AS finishedAt
      FROM skill_operations WHERE ${evictableStatus} ORDER BY finished_at ASC, op_id ASC
    `;
    if (admissionHeadroom !== undefined) {
      let pinnedTerminalCount = 0;
      for (const row of terminal) {
        if (pinned.has(row.opId)) {
          pinnedTerminalCount += 1;
        }
      }
      const [pendingRow] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM skill_operations WHERE status = 'pending'
      `;
      const pendingCount = pendingRow?.count ?? 0;
      if (pinnedTerminalCount - admissionHeadroom.releasedPins + pendingCount + 1 > finishedLimit) {
        return yield* refuse("undo-capacity");
      }
    }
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
    if (
      admissionHeadroom?.isAcknowledge !== true &&
      incoming !== undefined &&
      total > undoBytesTotal
    ) {
      return yield* refuse("undo-capacity");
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

  const sweepOrphanedCaptureSlots = Effect.fn("SkillOperationJournal.sweepOrphanedCaptureSlots")(
    function* (slotEntries: ReadonlyArray<string>) {
      if (slotEntries.length === 0) {
        return;
      }
      const opened = yield* openHeldUndoRoot().pipe(Effect.result);
      if (opened._tag === "Success") {
        const { held, rootIdentity } = opened.success;
        const native = held.library.native;
        let unlinkedAny = false;
        const catchSweepError = (cause: unknown): SkillTreeNativeError =>
          isSkillTreeNativeError(cause)
            ? cause
            : new SkillTreeNativeError({ call: "sweep", reason: "io" });
        yield* Effect.forEach(
          slotEntries,
          (entry) =>
            Effect.try({
              try: () => {
                const stat = native.statAt(held.rootFd, entry);
                if (stat !== null && stat.kind === "file" && stat.dev === rootIdentity.dev) {
                  native.unlink(held.rootFd, entry, "file");
                  unlinkedAny = true;
                }
              },
              catch: catchSweepError,
            }).pipe(
              Effect.catch((cause) => {
                if (cause.reason === "missing") {
                  return Effect.void;
                }
                return Effect.logWarning("Could not reclaim orphaned skill capture slot.");
              }),
            ),
          { discard: true },
        ).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (!unlinkedAny) {
                return Effect.void;
              }
              return Effect.try({
                try: () => {
                  native.sync(held.rootFd);
                },
                catch: catchSweepError,
              }).pipe(
                Effect.catch(() =>
                  Effect.logWarning("Could not sync skill undo root after capture slot sweep."),
                ),
              );
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              try {
                native.close(held.rootFd);
              } catch {
                // Ignore secondary close failure.
              }
              try {
                held.library[Symbol.dispose]();
              } catch {
                // Ignore secondary dispose failure.
              }
            }),
          ),
        );
        return;
      }

      const cause = opened.failure.cause;
      if (!isSkillTreeNativeError(cause) || cause.reason !== "unsupported") {
        yield* Effect.logWarning("Could not open skill undo root for capture slot sweep.");
        return;
      }
      for (const entry of slotEntries) {
        const target = path.join(undoRoot, entry);
        const info = yield* fs.lstat(target).pipe(
          Effect.catchTags({
            PlatformError: () => Effect.succeed(null),
          }),
        );
        if (info !== null && info.type === "File") {
          yield* fs.remove(target).pipe(
            Effect.catchTags({
              PlatformError: () =>
                Effect.logWarning("Could not reclaim orphaned skill capture slot."),
            }),
          );
        }
      }
    },
  );

  // Startup runs before reservation admission, so unreferenced directories and unadopted slots cannot be in flight.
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
    const activeSlotNames = new Set(
      Array.from(activeCaptureSlots.values(), (slotState) => slotState.fileName),
    );
    const orphanSlotEntries: Array<string> = [];
    for (const entry of entries) {
      if (isOpId(entry) && !referenced.has(entry)) {
        yield* removeUndo(entry);
      } else if (isCaptureSlotFileName(entry) && !activeSlotNames.has(entry)) {
        orphanSlotEntries.push(entry);
      }
    }
    yield* sweepOrphanedCaptureSlots(orphanSlotEntries);
  });

  const writeUndo = Effect.fn("SkillOperationJournal.writeUndo")(function* (
    opId: SkillOperationId,
    preimages: ReadonlyArray<Uint8Array | null>,
  ) {
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const directory = directoryFor(opId);
        yield* ensureProtectedDirectory(path.join(stateDir, "library", "undo"));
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

  const validateUndoAccounting = (operation: Operation): boolean => {
    const bytes = operation.steps.reduce((sum, step) => sum + (step.undo?.size ?? 0), 0);
    const reference = operation.steps.some((step) => step.undo !== null) ? operation.opId : null;
    return operation.preimageRef === reference && bytes === operation.reservedBytes;
  };

  const verifyInlineStep = Effect.fnUntraced(function* (
    opId: SkillOperationId,
    ordinal: number,
    undo: UndoRef,
  ) {
    const file = fileFor(opId, ordinal);
    const info = yield* fs.stat(file).pipe(Effect.mapError(undoError));
    if (info.type !== "File" || info.size !== BigInt(undo.size)) {
      return yield* refuse("undo-unavailable");
    }
    const bytes = yield* fs.readFile(file).pipe(Effect.mapError(undoError));
    if (bytes.byteLength !== undo.size || sha256(bytes) !== undo.sha256) {
      return yield* refuse("undo-unavailable");
    }
    return bytes;
  });

  const isMissingUndoDirectoryError = (cause: unknown): boolean =>
    isSkillTreeNativeError(cause) && cause.reason === "missing";

  const proveOperationUndoDirectory = Effect.fn(
    "SkillOperationJournal.proveOperationUndoDirectory",
  )(function* (opId: SkillOperationId) {
    // R-89 (A.29): only ENOENT proves the undo directory is absent ("undo-unavailable");
    // failure to open or stat the undo root or operation directory (EACCES, EMFILE, EIO,
    // native load failure, non-directory/cross-device) is "storage-error".
    const opened = yield* openHeldUndoRoot().pipe(
      Effect.mapError((error) => {
        const rawCause = error.cause;
        return refuse(
          isMissingUndoDirectoryError(rawCause) ? "undo-unavailable" : "storage-error",
          rawCause,
        );
      }),
    );
    const { held, rootIdentity } = opened;
    return yield* Effect.try({
      try: () => {
        const native = held.library.native;
        const opDirFd = native.openDirectory(held.rootFd, opId);
        try {
          const opDirStat = native.stat(opDirFd);
          if (opDirStat.kind !== "directory" || opDirStat.dev !== rootIdentity.dev) {
            throw new SkillTreeNativeError({ call: "fstat", reason: "changed" });
          }
          return {
            path: directoryFor(opId),
            identity: pickSkillTreeIdentity(opDirStat),
          };
        } finally {
          native.close(opDirFd);
        }
      },
      catch: (cause) =>
        refuse(isMissingUndoDirectoryError(cause) ? "undo-unavailable" : "storage-error", cause),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          try {
            held.library.native.close(held.rootFd);
          } catch {
            // Ignore secondary close failure.
          }
          try {
            held.library[Symbol.dispose]();
          } catch {
            // Ignore secondary dispose failure.
          }
        }),
      ),
    );
  });

  const verifyUndo = Effect.fn("SkillOperationJournal.verifyUndo")(function* (
    operation: Operation,
  ) {
    if (!validateUndoAccounting(operation)) {
      return yield* refuse("undo-unavailable");
    }
    // R-21 / R-73: tree archive bytes are never read or hashed on the server event loop.
    if (operation.steps.some((step) => step.undo?.format === TREE_ARCHIVE_UNDO_FORMAT)) {
      return yield* refuse("undo-unavailable");
    }
    const preimages: Array<Uint8Array | null> = [];
    for (const step of operation.steps) {
      if (step.undo === null) {
        preimages.push(null);
        continue;
      }
      preimages.push(yield* verifyInlineStep(operation.opId, step.ordinal, step.undo));
    }
    return preimages;
  });

  const locateOperationUndo = Effect.fn("SkillOperationJournal.locateOperationUndo")(function* (
    operation: Operation,
  ) {
    if (!validateUndoAccounting(operation)) {
      return yield* refuse("undo-unavailable");
    }
    if (
      operation.steps.some(
        (step) => step.undo !== null && step.undo.format !== TREE_ARCHIVE_UNDO_FORMAT,
      )
    ) {
      return yield* refuse("undo-unavailable");
    }
    if (!operation.steps.some((step) => step.undo !== null)) {
      return operation.steps.map(() => null);
    }
    const directory = yield* proveOperationUndoDirectory(operation.opId);
    return operation.steps.map((step): SkillOperationUndoLocator | null =>
      step.undo === null
        ? null
        : {
            directory,
            fileName: `${step.ordinal}.bin`,
            sha256: fromStoredArchiveDigest(step.undo.sha256),
            byteLength: step.undo.size,
          },
    );
  });

  const verifyOperationUndo = Effect.fn("SkillOperationJournal.verifyOperationUndo")(function* (
    operation: Operation,
    verifyTreeArchive?: SkillOperationTreeArchiveVerifier,
  ) {
    if (!validateUndoAccounting(operation)) {
      return yield* refuse("undo-unavailable");
    }
    if (!operation.steps.some((step) => step.undo !== null)) {
      return;
    }
    const hasTreeArchive = operation.steps.some(
      (step) => step.undo?.format === TREE_ARCHIVE_UNDO_FORMAT,
    );
    if (!hasTreeArchive) {
      yield* verifyUndo(operation);
      return;
    }
    if (verifyTreeArchive === undefined) {
      return yield* refuse("undo-unavailable");
    }
    const locators = yield* locateOperationUndo(operation);
    for (const locator of locators) {
      if (locator === null) {
        continue;
      }
      const exit = yield* Effect.exit(Effect.suspend(() => verifyTreeArchive(locator)));
      if (!Exit.isSuccess(exit) || !exit.value) {
        return yield* refuse("undo-unavailable");
      }
    }
  });

  const requireStandalone = Effect.fn("SkillOperationJournal.requireStandalone")(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
      return yield* refuse("invalid-transition");
  });

  const withProjectRetirementFence = Effect.fn("SkillOperationJournal.withProjectRetirementFence")(
    function* <A, E, R>(projectId: ProjectId, effect: Effect.Effect<A, E, R>) {
      yield* requireStandalone();
      return yield* Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (retiringProjects.has(projectId)) return refuse("target-conflict");
          retiringProjects.add(projectId);
          return Effect.void;
        }),
        () => effect,
        () =>
          Effect.sync(() => {
            retiringProjects.delete(projectId);
          }),
      );
    },
  );

  const checkProjectRetirement = Effect.fn("SkillOperationJournal.checkProjectRetirement")(
    function* (projectId: ProjectId) {
      // Borrow the writer for this read so an in-flight reservation's commit is visible.
      const [active] = yield* sql<{ status: "pending" | "repair-required" }>`
        SELECT status FROM skill_operations
        WHERE project_id = ${projectId} AND ${activeStatus}
          AND (status = 'pending' OR operation_kind <> 'setup')
        ORDER BY status LIMIT 1
      `;
      return active?.status ?? "clear";
    },
  );

  const retireProjectOperations = Effect.fn("SkillOperationJournal.retireProjectOperations")(
    function* (projectId: ProjectId) {
      if (Option.isNone(yield* Effect.serviceOption(sql.transactionService))) {
        return yield* refuse("invalid-transition");
      }
      const retirableStatus = sql`status IN ('applied', 'conflict', 'partial')`;
      const rows = yield* sql<{
        opId: SkillOperationId;
        kind: SkillOperationKind;
        status: SkillOperationStatus;
      }>`
        SELECT op_id AS opId, operation_kind AS kind, status FROM skill_operations
        WHERE project_id = ${projectId} AND status IN ('pending', 'repair-required', 'applied', 'conflict', 'partial')
      `;
      if (
        rows.some(
          ({ kind, status }) =>
            status === "pending" || (status === "repair-required" && kind !== "setup"),
        )
      ) {
        return yield* refuse("target-conflict");
      }
      if (rows.length === 0) return;
      const setupRepairs = rows.filter(({ status }) => status === "repair-required");
      for (const { opId } of setupRepairs) {
        yield* retireRepair(opId, { projectRetirement: true });
      }
      if (setupRepairs.length < rows.length) {
        yield* sql`
          UPDATE skill_operations SET status = 'retired', preimage_ref = NULL, reserved_bytes = 0
          WHERE project_id = ${projectId} AND ${retirableStatus}
        `;
      }
      return Effect.forEach(rows, ({ opId }) => removeUndo(opId), { discard: true });
    },
  );

  // Separate indexed equality probes covered by checkReservation's span.
  const checkClaims = Effect.fnUntraced(function* (
    claims: ReadonlyArray<SkillOperationClaim>,
    allowedOwners?: ReadonlyArray<SkillOperationId>,
  ) {
    const excludeOwners =
      allowedOwners && allowedOwners.length > 0
        ? sql`AND NOT (${sql.in("op_id", allowedOwners)})`
        : sql``;
    for (const { logicalRootKey, physicalRootKey, leafKey } of claims) {
      for (const [col, rootKey] of [
        [sql`logical_root_key`, logicalRootKey],
        [sql`physical_root_key`, physicalRootKey],
      ] as const) {
        const [hit] =
          leafKey === null
            ? yield* sql`SELECT 1 FROM skill_operation_claims WHERE ${col} = ${rootKey} ${excludeOwners} LIMIT 1`
            : (yield* sql`SELECT 1 FROM skill_operation_claims WHERE ${col} = ${rootKey} AND leaf_key IS NULL ${excludeOwners} LIMIT 1`)[0]
              ? [1]
              : yield* sql`SELECT 1 FROM skill_operation_claims WHERE ${col} = ${rootKey} AND leaf_key = ${leafKey} ${excludeOwners} LIMIT 1`;
        if (hit) return yield* refuse("target-conflict");
      }
    }
  });

  type RelatedAdmissionPlan = {
    readonly allowedClaimOwners: ReadonlyArray<SkillOperationId>;
    readonly protectedIds: ReadonlyArray<SkillOperationId>;
    readonly releasedPins: number;
    readonly isAcknowledge: boolean;
    readonly extraClaimsToCheck: ReadonlyArray<SkillOperationClaim>;
  };

  // Indexed Undo and Repair target admission checks covered by checkReservation's span.
  const checkRelated = Effect.fnUntraced(function* (
    input: Reservation,
    admission: SkillOperationAdmission,
    related: SkillOperationAdmissionRelated,
  ): Effect.fn.Return<RelatedAdmissionPlan, Failure> {
    if (related.purpose === "undo") {
      const [target] = yield* sql<Pick<OperationHistory, "status" | "projectId" | "undoneByOpId">>`
        SELECT status, project_id AS projectId, undone_by_op_id AS undoneByOpId
        FROM skill_operations WHERE op_id = ${related.opId}
      `;
      if (
        !target ||
        target.projectId !== admission.projectId ||
        (target.status !== "applied" && target.status !== "partial") ||
        target.undoneByOpId !== null
      )
        return yield* refuse("invalid-transition");
      const [active] = yield* sql`
        SELECT 1 FROM skill_operations WHERE undo_of_op_id = ${related.opId} AND ${activeStatus} LIMIT 1
      `;
      if (active) return yield* refuse("target-conflict");
      return {
        allowedClaimOwners: [],
        protectedIds: [related.opId],
        releasedPins: 0,
        isAcknowledge: false,
        extraClaimsToCheck: [],
      };
    }

    const mode: SkillOperationRepairMode = related.mode ?? "filesystem";
    const [parent] = yield* sql<{
      opId: SkillOperationId;
      kind: SkillOperationKind;
      status: SkillOperationStatus;
      projectId: ProjectId | null;
      targetIdentity: SkillOperationTargetIdentity;
      undoOfOpId: SkillOperationId | null;
      repairsOpId: SkillOperationId | null;
    }>`
      SELECT op_id AS opId, operation_kind AS kind, status, project_id AS projectId,
        target_identity AS targetIdentity, undo_of_op_id AS undoOfOpId, repairs_op_id AS repairsOpId
      FROM skill_operations WHERE op_id = ${related.opId}
    `;
    if (
      !parent ||
      parent.status !== "repair-required" ||
      parent.repairsOpId !== null ||
      parent.projectId !== admission.projectId ||
      skillOperationClass(parent.kind) !== skillOperationClass(input.kind)
    ) {
      return yield* refuse("invalid-transition");
    }
    if (parent.targetIdentity === input.targetIdentity) {
      return yield* refuse("target-conflict");
    }

    const activeChildren = yield* sql<{ opId: SkillOperationId; status: SkillOperationStatus }>`
      SELECT op_id AS opId, status FROM skill_operations
      WHERE repairs_op_id = ${related.opId} AND ${activeStatus}
    `;
    if (activeChildren.some((child) => child.status === "pending")) {
      return yield* refuse("target-conflict");
    }

    if (mode === "filesystem") {
      if (activeChildren.length > 0) {
        return yield* refuse("target-conflict");
      }
    } else if (related.priorRepairId === undefined) {
      if (activeChildren.length > 0) {
        return yield* refuse("target-conflict");
      }
    } else {
      const [prior] = yield* sql<{
        opId: SkillOperationId;
        kind: SkillOperationKind;
        status: SkillOperationStatus;
        projectId: ProjectId | null;
        repairsOpId: SkillOperationId | null;
      }>`
        SELECT op_id AS opId, operation_kind AS kind, status, project_id AS projectId,
          repairs_op_id AS repairsOpId
        FROM skill_operations WHERE op_id = ${related.priorRepairId}
      `;
      if (
        !prior ||
        prior.repairsOpId !== related.opId ||
        prior.status !== "repair-required" ||
        prior.projectId !== admission.projectId ||
        skillOperationClass(prior.kind) !== skillOperationClass(input.kind)
      ) {
        return yield* refuse("invalid-transition");
      }
      if (activeChildren.some((child) => child.opId !== related.priorRepairId)) {
        return yield* refuse("target-conflict");
      }
    }

    const parentClaims = yield* sql<SkillOperationClaim>`
      SELECT logical_root_key AS logicalRootKey, physical_root_key AS physicalRootKey,
        leaf_key AS leafKey
      FROM skill_operation_claims WHERE op_id = ${related.opId} ORDER BY ordinal
    `;
    const isCoveredByParent = (claim: SkillOperationClaim) =>
      parentClaims.some(
        (parentClaim) =>
          parentClaim.logicalRootKey === claim.logicalRootKey &&
          parentClaim.physicalRootKey === claim.physicalRootKey &&
          (parentClaim.leafKey === null || parentClaim.leafKey === claim.leafKey),
      );
    if (!admission.claims.every(isCoveredByParent)) {
      return yield* refuse("invalid-transition");
    }
    if (mode === "filesystem" && parentClaims.length > 0 && admission.claims.length === 0) {
      return yield* refuse("invalid-transition");
    }

    const allowedClaimOwners: ReadonlyArray<SkillOperationId> =
      related.priorRepairId !== undefined ? [related.opId, related.priorRepairId] : [related.opId];
    const protectedIds: ReadonlyArray<SkillOperationId> =
      parent.undoOfOpId !== null ? [parent.undoOfOpId] : [];
    let releasedPins = 0;
    if (mode === "acknowledge" && parent.undoOfOpId !== null) {
      const [source] = yield* sql<{
        status: SkillOperationStatus;
        preimageRef: SkillOperationId | null;
        reservedBytes: number;
      }>`
        SELECT status, preimage_ref AS preimageRef, reserved_bytes AS reservedBytes
        FROM skill_operations WHERE op_id = ${parent.undoOfOpId}
      `;
      const sourceIsPinnedTerminal =
        source !== undefined &&
        (source.status === "applied" ||
          source.status === "conflict" ||
          source.status === "partial" ||
          source.status === "retired") &&
        (source.preimageRef !== null || source.reservedBytes > 0);
      if (sourceIsPinnedTerminal) {
        const [otherHolder] = yield* sql`
          SELECT 1
          FROM skill_operations holder
          LEFT JOIN skill_operations repaired ON repaired.op_id = holder.repairs_op_id
          WHERE holder.status IN ('pending', 'repair-required')
            AND NOT (${sql.in("holder.op_id", allowedClaimOwners)})
            AND (
              holder.undo_of_op_id = ${parent.undoOfOpId}
              OR holder.repairs_op_id = ${parent.undoOfOpId}
              OR repaired.undo_of_op_id = ${parent.undoOfOpId}
            )
          LIMIT 1
        `;
        if (!otherHolder) {
          releasedPins = 1;
        }
      }
    }

    return {
      allowedClaimOwners,
      protectedIds,
      releasedPins,
      isAcknowledge: mode === "acknowledge",
      extraClaimsToCheck:
        mode === "acknowledge" && admission.claims.length === 0 ? parentClaims : [],
    };
  });

  const checkReservation = Effect.fn("SkillOperationJournal.checkReservation")(function* (
    input: Reservation,
    admission: SkillOperationAdmission | undefined,
    now: number,
    reservedBytes: number,
  ) {
    const existing = yield* lookupRequest(input.issuerSessionId, input.requestId);
    if (existing) {
      if (
        existing.kind !== input.kind ||
        existing.targetIdentity !== input.targetIdentity ||
        existing.preconditionDigest !==
          boundPrecondition(input.preconditionDigest, admission?.related) ||
        existing.projectId !== (admission?.projectId ?? null)
      )
        return yield* refuse("request-conflict");
      return {
        kind: "existing-raw",
        row: existing,
        rawSteps: yield* readStepsRaw(existing.opId),
      } as const;
    }
    if (admission?.projectId != null && retiringProjects.has(admission.projectId)) {
      return yield* refuse("target-conflict");
    }
    const [active] = yield* sql`
      SELECT 1 FROM skill_operations WHERE target_identity = ${input.targetIdentity} AND ${activeStatus}
    `;
    if (active) return yield* refuse("target-conflict");
    let relatedPlan: RelatedAdmissionPlan = {
      allowedClaimOwners: [],
      protectedIds: [],
      releasedPins: 0,
      isAcknowledge: false,
      extraClaimsToCheck: [],
    };
    if (admission !== undefined) {
      if (admission.related) {
        relatedPlan = yield* checkRelated(input, admission, admission.related);
      }
      yield* checkClaims(admission.claims, relatedPlan.allowedClaimOwners);
      if (relatedPlan.extraClaimsToCheck.length > 0) {
        yield* checkClaims(relatedPlan.extraClaimsToCheck, relatedPlan.allowedClaimOwners);
      }
      if (!(yield* admission.checkLive)) return yield* refuse("invalid-transition");
    }
    const evictions = yield* evictionPlan(
      now,
      relatedPlan.isAcknowledge ? 0 : reservedBytes,
      relatedPlan.protectedIds.length > 0 ? relatedPlan.protectedIds : undefined,
      {
        releasedPins: relatedPlan.releasedPins,
        isAcknowledge: relatedPlan.isAcknowledge,
      },
    );
    return { kind: "admit", evictions } as const;
  });

  const decodeExisting = (found: { row: OperationRow; rawSteps: ReadonlyArray<StepRow> }) =>
    Effect.map(
      decodeOperation(found.row, found.rawSteps),
      (operation) => ({ kind: "existing", operation }) as const,
    );

  type ResolvedStepUndo =
    | null
    | { readonly kind: "inline"; readonly bytes: Uint8Array }
    | {
        readonly kind: "staged";
        readonly slotState: CaptureSlotState;
        readonly storedSha256: string;
        readonly byteLength: number;
        readonly fileIdentity: SkillOperationDirectoryIdentity;
      };

  const syncUndoAncestors = Effect.fnUntraced(function* () {
    for (let ancestor = path.dirname(undoRoot); ; ancestor = path.dirname(ancestor)) {
      yield* fs.open(ancestor, { flag: "r" }).pipe(
        Effect.flatMap((file) => file.sync),
        Effect.scoped,
      );
      if (ancestor === stateDir) break;
    }
  });

  const settleMovedSlotsAborted = Effect.fnUntraced(function* (
    opId: SkillOperationId,
    participatingSlots: ReadonlyArray<CaptureSlotState>,
    movedSlots: ReadonlyArray<CaptureSlotState>,
    removeOperationDirectory: boolean,
  ) {
    const primaryHeld = movedSlots[0]?.held ?? participatingSlots[0]?.held ?? null;
    if (removeOperationDirectory) {
      yield* removeUndo(opId);
      if (primaryHeld !== null) {
        yield* Effect.sync(() => {
          try {
            primaryHeld.library.native.sync(primaryHeld.rootFd);
          } catch {
            // Best-effort root sync after rollback cleanup; preserve the primary error.
          }
        });
      }
    }
    const movedSet = new Set(movedSlots);
    for (const slotState of participatingSlots) {
      if (movedSet.has(slotState)) {
        closeHeldUndoRoot(slotState);
        releaseCaptureSlotBudget(slotState);
        slotState.status = "aborted";
      } else if (slotState.status === "adopting") {
        slotState.status = "allocated";
      }
    }
  });

  const stageAdoptedUndo = Effect.fn("SkillOperationJournal.stageAdoptedUndo")(function* (
    opId: SkillOperationId,
    resolvedSteps: ReadonlyArray<ResolvedStepUndo>,
    participatingSlots: ReadonlyArray<CaptureSlotState>,
    movedSlots: Array<CaptureSlotState>,
  ) {
    const stagedSteps = resolvedSteps.flatMap((step, ordinal) =>
      step !== null && step.kind === "staged" ? [{ ordinal, ...step }] : [],
    );
    const primarySlot = stagedSteps[0]!.slotState;

    let defectCleaned = false;
    const cleanupAdoptionOnDefect = Effect.fnUntraced(function* (mayHaveOpDir: boolean) {
      if (defectCleaned) {
        return;
      }
      defectCleaned = true;
      const movedSet = new Set(movedSlots);
      const primaryHeld = movedSlots[0]?.held ?? primarySlot.held ?? null;
      if (mayHaveOpDir) {
        yield* removeUndo(opId);
      }
      for (const step of stagedSteps) {
        const slotState = step.slotState;
        if (!movedSet.has(slotState) && slotState.held !== null) {
          const expectedIdentity = step.fileIdentity;
          yield* Effect.sync(() => {
            try {
              const held = slotState.held;
              if (held === null) {
                return;
              }
              const native = held.library.native;
              const rootStat = native.stat(held.rootFd);
              if (rootStat.kind === "directory" && sameIdentity(rootStat, slotState.rootIdentity)) {
                const current = native.statAt(held.rootFd, slotState.fileName);
                if (
                  current !== null &&
                  current.kind === "file" &&
                  sameIdentity(current, expectedIdentity)
                ) {
                  native.unlink(held.rootFd, slotState.fileName, "file");
                  native.sync(held.rootFd);
                }
              }
            } catch {
              // Best-effort identity-checked unlink during defect cleanup; preserve primary defect.
            }
          });
        }
      }
      if (mayHaveOpDir && primaryHeld !== null) {
        yield* Effect.sync(() => {
          try {
            primaryHeld.library.native.sync(primaryHeld.rootFd);
          } catch {
            // Best-effort root sync after defect cleanup; preserve primary defect.
          }
        });
      }
      for (const slotState of participatingSlots) {
        closeHeldUndoRoot(slotState);
        releaseCaptureSlotBudget(slotState);
        slotState.status = "aborted";
      }
    });

    type NativeStageCatch =
      | { readonly kind: "refused"; readonly error: SkillOperationJournalRefused }
      | { readonly kind: "defect"; readonly defect: unknown };
    const catchNativeStage = (cause: unknown): NativeStageCatch =>
      isSkillTreeNativeError(cause)
        ? { kind: "refused", error: refuse("undo-unavailable", cause) }
        : { kind: "defect", defect: cause };

    // Proof (Step 1) and exclusive rename (Step 2) share one uninterruptible region so an
    // interruption can never leave a slot stuck in "adopting".
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        for (const slotState of participatingSlots) {
          slotState.status = "adopting";
        }

        // Step 1: Prove every staged file under its held root descriptor before mutating disk.
        const verified = yield* Effect.try({
          try: () => {
            const primaryHeld = primarySlot.held;
            if (primaryHeld === null) {
              return false;
            }
            const liveRootFd = primaryHeld.library.native.openRoot(undoRoot);
            let liveRootStat;
            try {
              liveRootStat = primaryHeld.library.native.stat(liveRootFd);
            } finally {
              primaryHeld.library.native.close(liveRootFd);
            }
            if (
              liveRootStat.kind !== "directory" ||
              !sameIdentity(liveRootStat, primarySlot.rootIdentity)
            ) {
              return false;
            }

            for (const step of stagedSteps) {
              const held = step.slotState.held;
              if (
                held === null ||
                !sameIdentity(step.slotState.rootIdentity, primarySlot.rootIdentity)
              ) {
                return false;
              }
              const rootStat = held.library.native.stat(held.rootFd);
              if (
                rootStat.kind !== "directory" ||
                !sameIdentity(rootStat, step.slotState.rootIdentity)
              ) {
                return false;
              }
              const fileStat = held.library.native.statAt(held.rootFd, step.slotState.fileName);
              if (
                fileStat === null ||
                fileStat.kind !== "file" ||
                fileStat.nlink !== 1 ||
                fileStat.dev !== rootStat.dev ||
                !sameIdentity(fileStat, step.fileIdentity) ||
                fileStat.size !== BigInt(step.byteLength)
              ) {
                return false;
              }
            }
            return true;
          },
          catch: catchNativeStage,
        }).pipe(
          Effect.catch((caught) => {
            if (caught.kind === "refused") {
              for (const slotState of participatingSlots) {
                if (slotState.status === "adopting") {
                  slotState.status = "allocated";
                }
              }
              return Effect.fail(caught.error);
            }
            return cleanupAdoptionOnDefect(false).pipe(Effect.andThen(Effect.die(caught.defect)));
          }),
        );
        if (!verified) {
          for (const slotState of participatingSlots) {
            if (slotState.status === "adopting") {
              slotState.status = "allocated";
            }
          }
          return yield* refuse("undo-unavailable");
        }

        // Step 2: Create <opId>, rename staged files into <opId>/<ordinal>.bin, write any inline steps,
        // and sync destination dir, undoRoot, and ancestors up to stateDir.
        const primaryHeld = primarySlot.held!;
        const native = primaryHeld.library.native;
        let opDirCreated = false;
        let opDirFd = -1;

        const closeOpDir = () => {
          if (opDirFd < 0) {
            return;
          }
          const fd = opDirFd;
          opDirFd = -1;
          try {
            native.close(fd);
          } catch {
            // Ignore secondary close failure.
          }
        };

        const nativeStageResult = yield* Effect.try({
          try: () => {
            opDirCreated = true;
            native.mkdir(primaryHeld.rootFd, opId);
            opDirFd = native.openDirectory(primaryHeld.rootFd, opId);
            const opDirStat = native.stat(opDirFd);
            if (opDirStat.kind !== "directory" || opDirStat.dev !== primarySlot.rootIdentity.dev) {
              throw new SkillTreeNativeError({ call: "fstat", reason: "changed" });
            }
            for (const step of stagedSteps) {
              const slotHeld = step.slotState.held!;
              native.rename(
                slotHeld.rootFd,
                step.slotState.fileName,
                opDirFd,
                `${step.ordinal}.bin`,
                "exclusive",
              );
              movedSlots.push(step.slotState);
            }
            return "staged" as const;
          },
          catch: catchNativeStage,
        }).pipe(Effect.result);

        if (nativeStageResult._tag === "Failure") {
          closeOpDir();
          if (nativeStageResult.failure.kind === "refused") {
            yield* settleMovedSlotsAborted(opId, participatingSlots, movedSlots, opDirCreated);
            return yield* nativeStageResult.failure.error;
          }
          yield* cleanupAdoptionOnDefect(opDirCreated);
          return yield* Effect.die(nativeStageResult.failure.defect);
        }

        const syncAdoptedDirs = Effect.gen(function* () {
          const syncDirsResult = yield* Effect.try({
            try: () => {
              native.sync(opDirFd);
              closeOpDir();
              native.sync(primaryHeld.rootFd);
            },
            catch: catchNativeStage,
          }).pipe(Effect.result);

          if (syncDirsResult._tag === "Failure") {
            closeOpDir();
            if (syncDirsResult.failure.kind === "refused") {
              return yield* syncDirsResult.failure.error;
            }
            return yield* Effect.die(syncDirsResult.failure.defect);
          }

          yield* syncUndoAncestors();
        });

        yield* restore(syncAdoptedDirs).pipe(
          Effect.onInterrupt(() => {
            closeOpDir();
            return settleMovedSlotsAborted(opId, participatingSlots, movedSlots, opDirCreated);
          }),
          Effect.catchTags({
            PlatformError: (cause) => {
              closeOpDir();
              return settleMovedSlotsAborted(
                opId,
                participatingSlots,
                movedSlots,
                opDirCreated,
              ).pipe(Effect.andThen(Effect.fail(undoError(cause))));
            },
            SkillOperationJournalRefused: (error) => {
              closeOpDir();
              return settleMovedSlotsAborted(
                opId,
                participatingSlots,
                movedSlots,
                opDirCreated,
              ).pipe(Effect.andThen(Effect.fail(error)));
            },
          }),
          Effect.onExit((exit) => {
            if (exit._tag === "Failure" && exit.cause.reasons.some((r) => r._tag === "Die")) {
              closeOpDir();
              return cleanupAdoptionOnDefect(opDirCreated);
            }
            return Effect.void;
          }),
        );
      }),
    );
  });

  const reserve = Effect.fn("SkillOperationJournal.reserve")(function* (
    input: Reservation,
    admission?: SkillOperationAdmission,
  ) {
    yield* requireStandalone();
    if (
      !isReservationIdentity(input) ||
      !Arr.isReadonlyArrayNonEmpty(input.steps) ||
      input.steps.length > stepLimit ||
      input.steps.some((step) => !validImages(step.preimage, step.postimage)) ||
      (admission !== undefined && !validAdmission(admission))
    )
      return yield* refuse("invalid-plan");

    const resolvedSteps: Array<ResolvedStepUndo> = [];
    const participatingSlots: Array<CaptureSlotState> = [];
    const seenSlotIds = new Set<string>();
    let hasInlineUndo = false;
    let hasStagedUndo = false;
    let reservedBytes = 0;
    let adoptingSlotBudgetBytes = 0;

    for (const step of input.steps) {
      if (step.undo === null) {
        resolvedSteps.push(null);
        continue;
      }
      if (step.undo instanceof Uint8Array) {
        if (hasStagedUndo) {
          return yield* refuse("invalid-plan");
        }
        hasInlineUndo = true;
        const copy = new Uint8Array(step.undo);
        reservedBytes += copy.byteLength;
        resolvedSteps.push({ kind: "inline", bytes: copy });
        continue;
      }
      if (!isStagedArchiveInput(step.undo)) {
        return yield* refuse("invalid-plan");
      }
      if (hasInlineUndo) {
        return yield* refuse("invalid-plan");
      }
      hasStagedUndo = true;
      const rawSlot = step.undo.slot as unknown;
      if (typeof rawSlot !== "object" || rawSlot === null || !(captureSlotTag in rawSlot)) {
        return yield* refuse("invalid-plan");
      }
      const slotHandle = rawSlot as SkillOperationCaptureSlot;
      const ownedSlotState = slotStatesByHandle.get(slotHandle);
      if (ownedSlotState === undefined) {
        return yield* refuse("invalid-plan");
      }
      if (seenSlotIds.has(ownedSlotState.id)) {
        return yield* refuse("invalid-plan");
      }
      seenSlotIds.add(ownedSlotState.id);
      const slotState = activeCaptureSlots.get(ownedSlotState.id);
      if (slotState === undefined || slotState.status !== "allocated") {
        return yield* refuse("invalid-transition");
      }
      const storedSha256 = toStoredArchiveDigest(step.undo.sha256);
      if (storedSha256 === null) {
        return yield* refuse("invalid-plan");
      }
      const byteLength = step.undo.byteLength;
      if (!Number.isInteger(byteLength) || byteLength < 1) {
        return yield* refuse("invalid-plan");
      }
      if (byteLength > slotState.maxBytes || byteLength > undoBytesPerOperation) {
        return yield* refuse("undo-capacity");
      }
      if (!isTreeIdentity(step.undo.fileIdentity)) return yield* refuse("invalid-plan");
      const verifiedIdentity = pickSkillTreeIdentity(step.undo.fileIdentity);
      if (verifiedIdentity.dev !== slotState.rootIdentity.dev) {
        return yield* refuse("undo-unavailable");
      }
      if (
        slotState.knownIdentity !== null &&
        !sameIdentity(slotState.knownIdentity, verifiedIdentity)
      ) {
        return yield* refuse("invalid-plan");
      }
      reservedBytes += byteLength;
      adoptingSlotBudgetBytes += slotState.maxBytes;
      participatingSlots.push(slotState);
      resolvedSteps.push({
        kind: "staged",
        slotState,
        storedSha256,
        byteLength,
        fileIdentity:
          slotState.knownIdentity?.birthtimeNs !== undefined
            ? slotState.knownIdentity
            : verifiedIdentity,
      });
    }

    const planJson = yield* encodePlan(input.plan).pipe(Effect.mapError(planError));
    if (Buffer.byteLength(planJson) > planBytesLimit) return yield* refuse("invalid-plan");
    if (
      admission?.related?.purpose === "repair" &&
      admission.related.mode === "acknowledge" &&
      (reservedBytes > 0 || hasInlineUndo || hasStagedUndo)
    ) {
      return yield* refuse("invalid-plan");
    }
    if (reservedBytes > undoBytesPerOperation) return yield* refuse("undo-capacity");

    const otherInFlightBytes = inFlightCaptureBytes - adoptingSlotBudgetBytes;
    const incomingQuotaBytes = reservedBytes + otherInFlightBytes;
    const now = yield* Clock.currentTimeMillis;
    const precheck = yield* snapshot(checkReservation(input, admission, now, incomingQuotaBytes));
    if (precheck.kind === "existing-raw") return yield* decodeExisting(precheck);

    const opId = SkillOperationId.make(NodeCrypto.randomBytes(16).toString("hex"));
    const projectId = admission?.projectId ?? null;
    const undoOfOpId = admission?.related?.purpose === "undo" ? admission.related.opId : null;
    const repairsOpId = admission?.related?.purpose === "repair" ? admission.related.opId : null;
    const preimageRef = resolvedSteps.some((step) => step !== null) ? opId : null;
    const steps = Arr.map(input.steps, (step, ordinal): JournalStep => {
      const resolved = resolvedSteps[ordinal]!;
      return {
        ordinal,
        preimage: step.preimage,
        postimage: step.postimage,
        undo:
          resolved === null
            ? null
            : resolved.kind === "inline"
              ? { sha256: sha256(resolved.bytes), size: resolved.bytes.byteLength }
              : {
                  sha256: resolved.storedSha256,
                  size: resolved.byteLength,
                  format: TREE_ARCHIVE_UNDO_FORMAT,
                },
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
    const hasStagedArchives = participatingSlots.length > 0;
    const movedSlots: Array<CaptureSlotState> = [];
    let committed = false;
    const commit = durable(
      Effect.gen(function* () {
        const checked = yield* checkReservation(input, admission, now, incomingQuotaBytes);
        if (checked.kind === "existing-raw") return checked;
        yield* sql.afterCommit(
          Effect.sync(() => {
            committed = true;
            for (const slotState of movedSlots) {
              slotState.status = "adopted";
              closeHeldUndoRoot(slotState);
              releaseCaptureSlotBudget(slotState);
            }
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
      : !hasStagedArchives
        ? yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const inlinePreimages = resolvedSteps.map((step) =>
                step !== null && step.kind === "inline" ? step.bytes : null,
              );
              yield* restore(writeUndo(opId, inlinePreimages)).pipe(Effect.mapError(undoError));
              const result = yield* restore(commit).pipe(
                Effect.onError(() => (committed ? Effect.void : removeUndo(opId))),
              );
              if (result.kind === "existing-raw") yield* removeUndo(opId);
              return result;
            }),
          )
        : yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* restore(stageAdoptedUndo(opId, resolvedSteps, participatingSlots, movedSlots));
              const result = yield* restore(commit).pipe(
                Effect.onError(() =>
                  committed
                    ? Effect.void
                    : settleMovedSlotsAborted(opId, participatingSlots, movedSlots, true),
                ),
              );
              if (result.kind === "existing-raw") {
                yield* settleMovedSlotsAborted(opId, participatingSlots, movedSlots, true);
              }
              return result;
            }),
          );
    return rawResult.kind === "existing-raw" ? yield* decodeExisting(rawResult) : rawResult;
  }, reservations.withPermit);

  const findByRequest = Effect.fn("SkillOperationJournal.findByRequest")(function* (
    issuerSessionId: AuthSessionId,
    requestId: SkillOperationRequestId,
  ) {
    const found = yield* readOperation(lookupRequest(issuerSessionId, requestId));
    return found ? yield* decodeOperation(found.row, found.rawSteps) : undefined;
  });

  const toHistory = (row: OperationHistoryRow, includePaths: boolean): Refused<OperationHistory> =>
    Effect.map(finishDetailsCodec.decodeOrNull(row.finishDetailsJson), (finishDetails) => ({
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

  const preparedField = <A, K extends symbol>(tag: K, encode: (value: A) => Refused<string>) => {
    const prepare = (value: A): Refused<Readonly<Record<K, string>>> =>
      Effect.flatMap(requireStandalone(), () => encode(value)).pipe(
        Effect.map((json) => Object.freeze({ [tag]: json }) as Readonly<Record<K, string>>),
      );
    const resolve = (value: A | Readonly<Record<K, string>> | undefined): Refused<string | null> =>
      value === undefined
        ? Effect.succeed(null)
        : typeof value === "object" && value !== null && tag in value
          ? Effect.succeed((value as Record<K, string>)[tag])
          : Effect.map(prepare(value as A), (prepared) => prepared[tag]);
    return { prepare, resolve };
  };
  const receiptField = preparedField(preparedReceiptTag, receiptCodec.encode);
  const detailsField = preparedField(preparedFinishDetailsTag, finishDetailsCodec.encode);

  const markStepDone = Effect.fn("SkillOperationJournal.markStepDone")(function* (
    opId: SkillOperationId,
    ordinal: number,
    receipt?: SkillStepReceipt | PreparedStepReceipt,
  ) {
    const receiptJson = yield* receiptField.resolve(receipt);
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
          return yield* refuse("invalid-transition");
        }
        if (step?.status !== "pending" || step.state !== "pending" || step.earlierPending)
          return yield* refuse("invalid-transition");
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
    projectRetirement = false,
  ) {
    const detailsJson = yield* detailsField.resolve(details);
    yield* durable(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const [current] = yield* sql<{
          status: SkillOperationStatus;
          undoOfOpId: SkillOperationId | null;
          finishDetailsJson: string | null;
          total: number;
          done: number;
        }>`
          SELECT op.status, op.undo_of_op_id AS undoOfOpId, op.finish_details_json AS finishDetailsJson,
            COUNT(step.ordinal) AS total, COALESCE(SUM(step.state = 'done'), 0) AS done
          FROM skill_operations op LEFT JOIN skill_operation_steps step USING (op_id)
          WHERE op.op_id = ${opId} GROUP BY op.op_id
        `;
        if (current?.status !== "pending" && current?.status === status) {
          if (status === "retired" || current.finishDetailsJson === detailsJson) return;
          return yield* refuse("invalid-transition");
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
        if (!allowed || !current) return yield* refuse("invalid-transition");
        if (status === "retired") {
          const [activeChild] = yield* sql`
            SELECT 1 FROM skill_operations
            WHERE repairs_op_id = ${opId} AND ${activeStatus}
            LIMIT 1
          `;
          if (activeChild) return yield* refuse("invalid-transition");
        }
        yield* sql`
          UPDATE skill_operations SET status = ${status}, finished_at = ${projectRetirement ? sql`finished_at` : now}
            ${
              status === "retired"
                ? sql`, preimage_ref = NULL, reserved_bytes = 0`
                : sql`, finish_details_json = ${detailsJson}`
            }
          WHERE op_id = ${opId}
        `;
        if (status !== "repair-required")
          yield* sql`DELETE FROM skill_operation_claims WHERE op_id = ${opId}`;
        if (projectRetirement) return;
        if (status === "retired") yield* sql.afterCommit(removeUndo(opId));
        const pinned =
          status === "applied" && current.undoOfOpId ? [opId, current.undoOfOpId] : [opId];
        yield* evict(yield* evictionPlan(now, undefined, pinned));
      }),
    );
  });

  const finish = (
    opId: SkillOperationId,
    status: SkillOperationFinishedStatus,
    details?: SkillFinishDetails | PreparedFinishDetails,
  ) => transition(opId, status, details);
  const retireRepair = (opId: SkillOperationId, options?: { readonly projectRetirement: true }) =>
    transition(opId, "retired", undefined, options?.projectRetirement);

  const validRepairDisposition = (value: unknown): value is SkillRepairFinishDisposition =>
    value === "restored" ||
    value === "resolved" ||
    value === "checkout-gone" ||
    value === "checkout-unregistered";

  const finishRepair = Effect.fn("SkillOperationJournal.finishRepair")(function* (
    repairId: SkillOperationId,
    originalId: SkillOperationId,
    disposition: SkillRepairFinishDisposition,
    priorRepairId?: SkillOperationId,
    details?: SkillFinishDetails | PreparedFinishDetails,
  ) {
    if (
      !isOpId(repairId) ||
      !isOpId(originalId) ||
      repairId === originalId ||
      !validRepairDisposition(disposition) ||
      (priorRepairId !== undefined &&
        (!isOpId(priorRepairId) || priorRepairId === repairId || priorRepairId === originalId))
    ) {
      return yield* refuse("invalid-transition");
    }
    const detailsJson =
      details === undefined
        ? yield* finishDetailsCodec.encode({ version: 1, reason: disposition, targets: [] })
        : yield* detailsField.resolve(details);

    yield* durable(
      Effect.gen(function* () {
        const lookupIds: ReadonlyArray<SkillOperationId> =
          priorRepairId !== undefined
            ? [repairId, originalId, priorRepairId]
            : [repairId, originalId];
        type RepairRow = {
          readonly opId: SkillOperationId;
          readonly kind: SkillOperationKind;
          readonly status: SkillOperationStatus;
          readonly projectId: ProjectId | null;
          readonly undoOfOpId: SkillOperationId | null;
          readonly repairsOpId: SkillOperationId | null;
          readonly finishDetailsJson: string | null;
          readonly total: number;
          readonly done: number;
        };
        const rows = yield* sql<RepairRow>`
          SELECT op.op_id AS opId, op.operation_kind AS kind, op.status,
            op.project_id AS projectId, op.undo_of_op_id AS undoOfOpId,
            op.repairs_op_id AS repairsOpId, op.finish_details_json AS finishDetailsJson,
            COUNT(step.ordinal) AS total, COALESCE(SUM(step.state = 'done'), 0) AS done
          FROM skill_operations op LEFT JOIN skill_operation_steps step USING (op_id)
          WHERE ${sql.in("op.op_id", lookupIds)} GROUP BY op.op_id
        `;
        const repair = rows.find((row) => row.opId === repairId);
        const original = rows.find((row) => row.opId === originalId);
        const prior =
          priorRepairId !== undefined ? rows.find((row) => row.opId === priorRepairId) : undefined;
        if (
          !repair ||
          repair.repairsOpId !== originalId ||
          repair.undoOfOpId !== null ||
          repair.total === 0 ||
          repair.done !== repair.total
        ) {
          return yield* refuse("invalid-transition");
        }

        const accountedChildren: ReadonlyArray<SkillOperationId> =
          priorRepairId !== undefined ? [repairId, priorRepairId] : [repairId];
        const [unaccountedChild] = yield* sql`
          SELECT 1 FROM skill_operations
          WHERE repairs_op_id = ${originalId}
            AND ${activeStatus}
            AND NOT (${sql.in("op_id", accountedChildren)})
          LIMIT 1
        `;
        if (unaccountedChild) {
          return yield* refuse("invalid-transition");
        }

        // Idempotent replay when already committed with exact disposition/details and retired targets.
        if (repair.status === "applied") {
          const originalRetired = original === undefined || original.status === "retired";
          const priorRetired =
            priorRepairId === undefined ||
            prior === undefined ||
            (prior.status === "retired" && prior.repairsOpId === originalId);
          if (repair.finishDetailsJson === detailsJson && originalRetired && priorRetired) {
            return;
          }
          return yield* refuse("invalid-transition");
        }

        if (
          repair.status !== "pending" ||
          !original ||
          original.status !== "repair-required" ||
          original.repairsOpId !== null ||
          original.projectId !== repair.projectId ||
          skillOperationClass(original.kind) !== skillOperationClass(repair.kind)
        ) {
          return yield* refuse("invalid-transition");
        }
        if (priorRepairId !== undefined) {
          if (
            disposition === "restored" ||
            !prior ||
            prior.repairsOpId !== originalId ||
            prior.status !== "repair-required" ||
            prior.projectId !== repair.projectId ||
            skillOperationClass(prior.kind) !== skillOperationClass(repair.kind)
          ) {
            return yield* refuse("invalid-transition");
          }
        }

        // Verify the marked step receipts match the requested recovery disposition.
        const stepReceipts = yield* sql<{ receiptJson: string | null }>`
          SELECT receipt_json AS receiptJson FROM skill_operation_steps
          WHERE op_id = ${repairId} ORDER BY ordinal
        `;
        const ackDispositions: Array<"resolved" | "checkout-gone" | "checkout-unregistered"> = [];
        for (const stepRow of stepReceipts) {
          const decoded = yield* receiptCodec.decodeOrNull(stepRow.receiptJson);
          if (decoded?.kind === "repair-ack") {
            ackDispositions.push(decoded.disposition);
          }
        }
        if (disposition === "restored") {
          if (ackDispositions.length > 0) {
            return yield* refuse("invalid-transition");
          }
        } else {
          if (
            ackDispositions.length === 0 ||
            ackDispositions.some((recorded) => recorded !== disposition)
          ) {
            return yield* refuse("invalid-transition");
          }
        }

        const now = yield* Clock.currentTimeMillis;
        const retiredIds: ReadonlyArray<SkillOperationId> =
          priorRepairId !== undefined ? [originalId, priorRepairId] : [originalId];
        yield* sql`
          UPDATE skill_operations
          SET status = 'applied', finished_at = ${now}, finish_details_json = ${detailsJson}
          WHERE op_id = ${repairId}
        `;
        yield* sql`
          UPDATE skill_operations
          SET status = 'retired', finished_at = ${now}, preimage_ref = NULL, reserved_bytes = 0
          WHERE ${sql.in("op_id", retiredIds)}
        `;
        yield* sql`
          DELETE FROM skill_operation_claims WHERE ${sql.in("op_id", [repairId, ...retiredIds])}
        `;
        yield* sql.afterCommit(Effect.forEach(retiredIds, removeUndo, { discard: true }));

        const activePins = yield* pinnedTerminalOpIds();
        const preferredProtected = [repairId, ...retiredIds];
        const combinedCount = new Set([...activePins, ...preferredProtected]).size;
        const protectedIds = combinedCount <= finishedLimit ? preferredProtected : [repairId];
        yield* evict(yield* evictionPlan(now, undefined, protectedIds));
      }),
    );
  });

  const recordUndo = Effect.fn("SkillOperationJournal.recordUndo")(function* (
    originalId: SkillOperationId,
    inverseId: SkillOperationId,
  ) {
    if (!isOpId(originalId) || !isOpId(inverseId) || originalId === inverseId)
      return yield* refuse("invalid-transition");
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
    if (!valid) return yield* refuse("invalid-transition");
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

  const isHistoryLimit = Schema.is(SkillOperationHistoryLimit);
  const listHistoryPage = Effect.fn("SkillOperationJournal.listHistoryPage")(function* ({
    includePaths,
    limit,
    before,
    onlyOpId,
  }: HistoryOptions & {
    readonly limit: number;
    readonly before?: SkillHistoryCursor;
    readonly onlyOpId?: SkillOperationId;
  }): Effect.fn.Return<ReadonlyArray<SkillOperationHistoryEntry>, Failure> {
    if (
      !isHistoryLimit(limit) ||
      (onlyOpId !== undefined && (!isOpId(onlyOpId) || before !== undefined)) ||
      (before !== undefined &&
        (!isOpId(before.opId) || !Number.isSafeInteger(before.time) || before.time < 0))
    )
      return yield* refuse("invalid-plan");

    const cutoff = (yield* Clock.currentTimeMillis) - historyAgeMs;
    const table =
      onlyOpId === undefined
        ? sql`skill_operations INDEXED BY skill_operations_history_page_idx`
        : sql`skill_operations`;
    const inRange =
      onlyOpId !== undefined
        ? sql`AND op_id = ${onlyOpId}`
        : before !== undefined
          ? sql`AND (history_time, op_id) < (${before.time}, ${before.opId})`
          : sql``;
    // A single read keeps settlement and markers in the same SQLite snapshot, even without a reader worker.
    const rows = yield* NodeSqlite.readOnly(sql<
      HistoryPageRow & { readonly markersJson: string | null }
    >`
      SELECT op_id AS opId, operation_kind AS kind, status, created_at AS createdAt, finished_at AS finishedAt,
        undo_of_op_id AS undoOfOpId, repairs_op_id AS repairsOpId,
        CASE
          WHEN typeof(plan_json) <> 'text' OR length(CAST(plan_json AS BLOB)) > ${planBytesLimit}
            OR NOT json_valid(plan_json) THEN NULL
          WHEN json_type(plan_json) = 'object'
            AND json_type(plan_json, '$.executorVersion') = 'integer'
            AND json_extract(plan_json, '$.executorVersion') = 1
            AND json_extract(plan_json, '$.direction') IN ('forward', 'undo', 'repair')
            AND COALESCE(json_type(plan_json, '$.plan.mode'), 'text') = 'text'
            AND COALESCE(json_type(plan_json, '$.plan.originalTargetIdentity'), 'text') = 'text'
          THEN json_object(
            'direction', json_extract(plan_json, '$.direction'),
            'mode', json_extract(plan_json, '$.plan.mode'),
            'originalTargetIdentity', ${includePaths ? sql`json_extract(plan_json, '$.plan.originalTargetIdentity')` : sql`NULL`}
          )
        END AS planMetadata,
        ${includePaths ? sql`target_identity` : sql`NULL`} AS targetIdentity,
        ${includePaths ? sql`finish_details_json` : sql`NULL`} AS finishDetailsJson,
        ${
          includePaths
            ? sql`(
          SELECT json_group_array(json_object('ordinal', ordinal, 'state', state,
            'receiptJson', CASE
              WHEN receipt_json IS NULL THEN NULL
              WHEN typeof(receipt_json) = 'text' AND length(CAST(receipt_json AS BLOB)) <= ${receiptBytesLimit}
                THEN receipt_json
              ELSE '' END) ORDER BY ordinal)
          FROM skill_operation_steps WHERE op_id = skill_operations.op_id AND ordinal <= ${stepLimit}
        )`
            : sql`NULL`
        } AS markersJson
      FROM ${table}
      WHERE ${sql.in("operation_kind", SkillPlacementActionKind.literals)}
        AND (${activeStatus} OR finished_at > ${cutoff})
        ${inRange}
      ${onlyOpId === undefined ? sql`ORDER BY history_time DESC, op_id DESC` : sql``}
      LIMIT ${onlyOpId === undefined ? limit + 1 : 1}
    `);
    return yield* Effect.forEach(rows, (row, index) =>
      Effect.gen(function* () {
        if (!includePaths || index === limit) return toSkillOperationHistoryEntry(row);
        const evidence = yield* Effect.option(
          Effect.gen(function* () {
            const finish = yield* finishDetailsCodec.decodeOrNull(row.finishDetailsJson);
            const records = yield* historyMarkersCodec.decodeOrNull(row.markersJson);
            const steps = yield* Effect.forEach(records ?? [], ({ ordinal, state, receiptJson }) =>
              Effect.map(receiptCodec.decodeOrNull(receiptJson), (receipt) => ({
                ordinal,
                state,
                receipt,
              })),
            );
            return { steps, finish };
          }),
        );
        return toSkillOperationHistoryEntry(row, Option.getOrNull(evidence));
      }),
    );
  });

  const findActiveClaimForRoots = Effect.fn("SkillOperationJournal.findActiveClaimForRoots")(
    function* ({
      logicalRootKeys,
      physicalRootKeys,
      activeCopyLimit,
    }: {
      readonly logicalRootKeys: ReadonlyArray<string>;
      readonly physicalRootKeys: ReadonlyArray<string>;
      readonly activeCopyLimit?: number;
    }): Effect.fn.Return<ActiveRootClaimMatch | null, Failure> {
      if (
        !Array.isArray(logicalRootKeys) ||
        !Array.isArray(physicalRootKeys) ||
        logicalRootKeys.length > claimLimit ||
        physicalRootKeys.length > claimLimit ||
        !logicalRootKeys.every(validRootKey) ||
        !physicalRootKeys.every(validRootKey) ||
        (activeCopyLimit !== undefined &&
          (!Number.isInteger(activeCopyLimit) ||
            activeCopyLimit < 1 ||
            activeCopyLimit > claimLimit))
      ) {
        return yield* refuse("invalid-plan");
      }
      const logical = [...new Set(logicalRootKeys)];
      const physical = [...new Set(physicalRootKeys)];
      if (logical.length === 0 && physical.length === 0 && activeCopyLimit === undefined) {
        return yield* refuse("invalid-plan");
      }
      const logicalSql =
        logical.length > 0
          ? sql`SELECT op_id FROM skill_operation_claims WHERE ${sql.in("logical_root_key", logical)}`
          : null;
      const physicalSql =
        physical.length > 0
          ? sql`SELECT op_id FROM skill_operation_claims WHERE ${sql.in("physical_root_key", physical)}`
          : null;
      const exactIds =
        logicalSql && physicalSql
          ? sql`${logicalSql} UNION ${physicalSql}`
          : (logicalSql ?? physicalSql);
      const exactSelect =
        exactIds === null
          ? null
          : sql`SELECT 'exact' AS source, c.op_id AS opId, op.operation_kind AS kind, op.status AS status, op.repairs_op_id AS repairsOpId, NULL AS boundaryPath
            FROM (${logicalSql && physicalSql ? exactIds : sql`SELECT DISTINCT op_id FROM (${exactIds})`}) c
            LEFT JOIN skill_operations op ON op.op_id = c.op_id
            ORDER BY CASE WHEN op.status = 'pending' THEN 0 WHEN op.status = 'repair-required' AND op.operation_kind <> 'setup' THEN 1 WHEN op.status = 'repair-required' AND op.operation_kind = 'setup' THEN 3 ELSE 2 END, c.op_id LIMIT 1`;
      type CombinedRow = ActiveRootClaimMatch & {
        readonly source: "exact" | "copy";
        readonly opId: SkillOperationId;
        readonly boundaryPath: unknown;
      };
      if (activeCopyLimit === undefined) {
        const [row] = yield* NodeSqlite.readOnly(sql<CombinedRow>`${exactSelect!}`);
        return row
          ? { opId: row.opId, kind: row.kind, status: row.status, repairsOpId: row.repairsOpId }
          : null;
      }
      const copySelect = sql`SELECT 'copy' AS source, sc.op_id AS opId, op.operation_kind AS kind, op.status AS status, op.repairs_op_id AS repairsOpId,
        COALESCE(json_extract(op.plan_json, '$.plan.witness.boundaryPath'), json_extract(op.plan_json, '$.witness.boundaryPath')) AS boundaryPath
        FROM (SELECT DISTINCT op_id FROM skill_operation_claims) sc
        CROSS JOIN skill_operations op ON op.op_id = sc.op_id
        WHERE op.status IN ('pending', 'repair-required') AND op.operation_kind <> 'setup'
        ORDER BY CASE WHEN op.status = 'pending' THEN 0 ELSE 1 END, sc.op_id LIMIT ${activeCopyLimit + 1}`;
      const rows = yield* NodeSqlite.readOnly(
        exactSelect === null
          ? sql<CombinedRow>`${copySelect}`
          : sql<CombinedRow>`SELECT * FROM (${exactSelect}) UNION ALL SELECT * FROM (${copySelect})`,
      );
      if (rows.length === 0) return null;
      const exactRow = rows.find((row) => row.source === "exact");
      const copyRows = rows.filter((row) => row.source === "copy");
      const overflow = copyRows[activeCopyLimit];
      return {
        opId: exactRow?.opId ?? null,
        kind: exactRow?.kind ?? null,
        status: exactRow?.status ?? null,
        repairsOpId: exactRow?.repairsOpId ?? null,
        activeCopyClaims: copyRows.slice(0, activeCopyLimit).map((row) => ({
          opId: row.opId,
          kind: row.kind!,
          status: row.status as "pending" | "repair-required",
          repairsOpId: row.repairsOpId,
          boundaryPath: typeof row.boundaryPath === "string" ? row.boundaryPath : null,
        })),
        activeCopyClaimsTruncated: overflow !== undefined,
        ...(overflow === undefined
          ? {}
          : {
              overflowClaimPath:
                typeof overflow.boundaryPath === "string" ? overflow.boundaryPath : overflow.opId,
            }),
      };
    },
  );

  const lookupUndo = Effect.fn("SkillOperationJournal.lookupUndo")(function* (
    opId: SkillOperationId,
    expectedClass: SkillOperationClass,
    purpose: UndoPurpose,
    options?: LocateUndoOptions,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const kinds = SkillOperationKind.literals.filter(
      (kind) => skillOperationClass(kind) === expectedClass,
    );
    const forRepairOfOpId = options?.forRepairOfOpId;
    if (forRepairOfOpId !== undefined && (purpose !== "repair" || !isOpId(forRepairOfOpId))) {
      return yield* refuse("undo-unavailable");
    }

    const found =
      purpose === "repair" && forRepairOfOpId !== undefined
        ? yield* snapshot(
            Effect.gen(function* () {
              const [holder] = yield* sql<{
                opId: SkillOperationId;
                kind: SkillOperationKind;
                status: SkillOperationStatus;
                projectId: ProjectId | null;
                undoOfOpId: SkillOperationId | null;
                repairsOpId: SkillOperationId | null;
              }>`
                SELECT op_id AS opId, operation_kind AS kind, status, project_id AS projectId,
                  undo_of_op_id AS undoOfOpId, repairs_op_id AS repairsOpId
                FROM skill_operations WHERE op_id = ${forRepairOfOpId}
              `;
              if (!holder || skillOperationClass(holder.kind) !== expectedClass) {
                return undefined;
              }
              let authorized = false;
              let allowedStatuses: ReadonlyArray<SkillOperationStatus> = [];
              let expectedProjectId: ProjectId | null = holder.projectId;

              if (holder.opId === opId && holder.status === "repair-required") {
                authorized = true;
                allowedStatuses = ["repair-required"];
              } else if (
                holder.status === "repair-required" &&
                holder.repairsOpId === null &&
                holder.undoOfOpId === opId
              ) {
                // Repair-required Undo operation reading its pinned applied/partial source, even past 30d.
                authorized = true;
                allowedStatuses = ["applied", "partial"];
              } else if (
                (holder.status === "pending" || holder.status === "repair-required") &&
                holder.repairsOpId !== null
              ) {
                const [parent] = yield* sql<{
                  opId: SkillOperationId;
                  kind: SkillOperationKind;
                  status: SkillOperationStatus;
                  projectId: ProjectId | null;
                  undoOfOpId: SkillOperationId | null;
                  repairsOpId: SkillOperationId | null;
                }>`
                  SELECT op_id AS opId, operation_kind AS kind, status, project_id AS projectId,
                    undo_of_op_id AS undoOfOpId, repairs_op_id AS repairsOpId
                  FROM skill_operations WHERE op_id = ${holder.repairsOpId}
                `;
                if (
                  parent &&
                  parent.status === "repair-required" &&
                  parent.repairsOpId === null &&
                  parent.projectId === holder.projectId &&
                  skillOperationClass(parent.kind) === expectedClass
                ) {
                  expectedProjectId = parent.projectId;
                  if (opId === parent.opId) {
                    authorized = true;
                    allowedStatuses = ["repair-required"];
                  } else if (parent.undoOfOpId === opId) {
                    authorized = true;
                    allowedStatuses = ["applied", "partial"];
                  }
                }
              }

              if (!authorized || allowedStatuses.length === 0) {
                return undefined;
              }
              const [row] = yield* sql<OperationRow>`
                SELECT ${operationColumns} FROM skill_operations
                WHERE op_id = ${opId}
                  AND ${sql.in("status", allowedStatuses)}
                  AND ${sql.in("operation_kind", kinds)}
              `;
              if (!row || row.projectId !== expectedProjectId) {
                return undefined;
              }
              return { row, rawSteps: yield* readStepsRaw(row.opId) };
            }),
          )
        : yield* readOperation(
            sql<OperationRow>`
              SELECT ${operationColumns} FROM skill_operations
              WHERE op_id = ${opId}
                AND ${
                  purpose === "repair"
                    ? sql`status = 'repair-required'`
                    : purpose === "continuation"
                      ? sql`status = 'pending'`
                      : sql`status IN ('applied', 'partial') AND finished_at > ${now - historyAgeMs}`
                }
                AND ${sql.in("operation_kind", kinds)}
            `.pipe(Effect.map((rows) => rows[0])),
          );
    if (!found) return yield* refuse("undo-unavailable");
    return yield* decodeOperation(found.row, found.rawSteps).pipe(
      Effect.catchTags({
        SkillOperationJournalRefused: (cause) => refuse("undo-unavailable", cause),
      }),
    );
  });

  const readUndo = Effect.fn("SkillOperationJournal.readUndo")(function* (
    opId: SkillOperationId,
    expectedClass: SkillOperationClass,
    purpose: UndoPurpose = "undo",
    options?: LocateUndoOptions,
  ) {
    yield* requireStandalone();
    const operation = yield* lookupUndo(opId, expectedClass, purpose, options);
    return { operation, preimages: yield* verifyUndo(operation) };
  });

  const locateUndo = Effect.fn("SkillOperationJournal.locateUndo")(function* (
    opId: SkillOperationId,
    expectedClass: SkillOperationClass,
    purpose: UndoPurpose = "undo",
    options?: LocateUndoOptions,
  ) {
    yield* requireStandalone();
    const operation = yield* lookupUndo(opId, expectedClass, purpose, options);
    return { operation, locators: yield* locateOperationUndo(operation) };
  });

  const classify = Effect.fn("SkillOperationJournal.classify")(function* (
    row: OperationRow,
    observe: Observe,
    verifyTreeArchive?: SkillOperationTreeArchiveVerifier,
  ): Effect.fn.Return<StartClassification, Failure> {
    const rawSteps = yield* NodeSqlite.readOnly(readStepsRaw(row.opId));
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
        (yield* Effect.option(verifyOperationUndo(operation, verifyTreeArchive)))._tag === "Some"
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
    options?: {
      readonly verifyTreeArchive?: SkillOperationTreeArchiveVerifier;
    },
  ) {
    yield* requireStandalone();
    const now = yield* Clock.currentTimeMillis;
    yield* durable(Effect.flatMap(evictionPlan(now), evict));
    const pending = yield* sql<OperationRow>`
      SELECT ${operationColumns} FROM skill_operations WHERE status = 'pending' ORDER BY created_at, op_id
    `;
    const reports = yield* Effect.forEach(pending, (row) =>
      classify(row, observe, options?.verifyTreeArchive),
    );
    yield* reclaimUndo().pipe(
      Effect.catchTags({
        PlatformError: () => Effect.logWarning("Could not reclaim orphaned skill undo data."),
      }),
    );
    return reports;
  });

  return {
    allocateCaptureSlot,
    abortCaptureSlot,
    reserve,
    findByRequest,
    findById,
    retireRepair,
    finishRepair,
    withProjectRetirementFence,
    checkProjectRetirement,
    retireProjectOperations,
    prepareStepReceipt: receiptField.prepare,
    prepareFinishDetails: detailsField.prepare,
    markStepDone,
    finish,
    recordUndo,
    listHistory,
    listHistoryPage,
    findActiveClaimForRoots,
    readUndo,
    locateUndo,
    locateOperationUndo,
    verifyUndo,
    verifyOperationUndo,
    classifyOnStart,
  };
});

export class SkillOperationJournal extends Context.Service<SkillOperationJournal>()(
  "t3/skills/SkillOperationJournal",
  { make },
) {}

export const layer = Layer.effect(SkillOperationJournal, SkillOperationJournal.make);
