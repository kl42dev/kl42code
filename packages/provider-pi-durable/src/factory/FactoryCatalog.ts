// @effect-diagnostics nodeBuiltinImport:off -- the daemon's private per-instance catalog is a local synchronous SQLite file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  DELIVERY_PROOF_SCOPE,
  fingerprintOf,
  isText,
  nativeDigestOf,
  nativeRequestKeyOf,
  parseTarget,
  requireIdentity,
  reservationDigestOf,
  type ControlContinuity,
  type ControlMark,
} from "./FactoryControlProof.ts";

const Text = Schema.String.check(Schema.isMinLength(1));
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));

/** A saved T3 intake receipt (F1 shape). The catalog keeps its identity and digests, never its body. */
const SavedInput = Schema.Struct({
  receiptId: Text,
  sequence: Positive,
  fingerprint: Digest,
  environmentId: Text,
  sourceNamespace: Text,
  requestId: Text,
  instanceId: Text,
  factoryId: Text,
  revisionId: Text,
  targetReservation: Text,
  delivery: Schema.Literals(["followUp", "steer"]),
  body: Schema.String,
  attachments: Schema.Array(
    Schema.Struct({
      stagedId: Text,
      sha256: Digest,
      byteSize: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
  actor: Schema.Struct({ kind: Schema.Literals(["person", "schedule", "agent"]), id: Text }),
  releaseEligible: Schema.Boolean,
  heldByGeneration: Schema.NullOr(Positive),
});
export type FactorySavedInput = typeof SavedInput.Type;
const decodeSavedInput = Schema.decodeUnknownOption(SavedInput);

const DefinitionCommand = Schema.Struct({
  commandId: Text,
  factoryId: Text,
  revisionId: Text,
  previousRevisionId: Schema.NullOr(Text),
  projectId: Text,
  // Opaque until F6 supplies a verified workspace reservation.
  workspaceRef: Text,
  definitionDigest: Digest,
});
export type FactoryDefinitionCommand = typeof DefinitionCommand.Type;
const decodeDefinitionCommand = Schema.decodeUnknownSync(DefinitionCommand);

/** The adopted daemon. Unwired: F5 supplies the lease and the adoption T3 recorded for it. */
export interface FactoryCatalogOwner {
  /** T3's adoption ordinal. A larger one supersedes; a smaller one, or this one under another lease, is retired. */
  readonly epoch: number;
  /** The opaque lease epoch T3 adopted at `epoch`. T3 adopts each lease once (`FactoryIntakeStore.adoptOwner`). */
  readonly leaseEpoch: string;
  /** The `store_incarnation` of the T3 intake that adopted it. */
  readonly intakeIncarnation: string;
  readonly holdsLease: () => boolean;
}
const Token = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,128}$/));
const isToken = Schema.is(Token);
const decodeOwner = Schema.decodeUnknownOption(
  Schema.Struct({ epoch: Positive, leaseEpoch: Token, intakeIncarnation: Token }),
);
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const decodeMeta = Schema.decodeUnknownOption(
  Schema.Struct({
    instance_id: Text,
    owner_epoch: Count,
    owner_lease: Schema.NullOr(Token),
    intake_incarnation: Token,
    mark_sequence: Count,
    mark_owner_ordinal: Count,
    mark_owner_epoch: Schema.NullOr(Token),
    mark_digest: Digest,
  }),
);
type Meta = NonNullable<ReturnType<typeof readMeta>>;

const Mark = Schema.Struct({
  storeIncarnation: Token,
  instanceId: Text,
  sequence: Count,
  ownerOrdinal: Count,
  ownerEpoch: Schema.NullOr(Token),
  digest: Digest,
});
const decodeVerdict = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      outcome: Schema.Literal("continuous"),
      checked: Schema.NullOr(Mark),
      latest: Mark,
      claimed: Schema.Boolean,
    }),
    Schema.Struct({ outcome: Schema.Literals(["regressed", "forked"]), checked: Mark }),
  ]),
);

/** Unwired: F8a supplies authenticated, expiring grants; this only checks their scope. */
export interface FactoryDeliveryGrant {
  readonly instanceId: string;
  readonly factoryId: string;
  readonly operation: "deliver";
  /** Authenticated scheduler provenance (F9a): the one fresh side reservation this occurrence may allocate. */
  readonly scheduleReservation?: string;
}

/**
 * Unwired: F8a issues it. Lets a trusted caller read one receipt's delivery evidence; checked before anything is
 * disclosed and again after every wait.
 */
export interface FactoryLookupGrant {
  readonly instanceId: string;
  readonly factoryId: string;
  readonly receiptId: string;
  readonly operation: "lookupReceipt";
}

/** T3's current v2 intake control for one instance, read outside the receipt. A Resume releases the latest Stop. */
export interface FactoryHoldControl {
  readonly instanceId: string;
  readonly generation: number;
  readonly releasedGeneration: number;
  readonly holdGeneration: number | null;
}

/**
 * The fields this gate reads from T3's successful claim of the receipt; T3 returns more. Unwired: the caller must
 * authenticate it and check it under control before use. This gate only compares the supplied facts.
 */
export interface FactoryReceiptClaim {
  readonly claimOwner: {
    readonly storeIncarnation: string;
    readonly instanceId: string;
    /** The lease epoch T3 adopted at `ordinal`. */
    readonly epoch: string;
    readonly ordinal: number;
  };
  readonly disposition: {
    readonly receiptId: string;
    readonly sequence: number;
    readonly state: string;
  };
}
const decodeClaim = Schema.decodeUnknownOption(
  Schema.Struct({
    claimOwner: Schema.Struct({
      storeIncarnation: Token,
      instanceId: Text,
      epoch: Token,
      ordinal: Positive,
    }),
    disposition: Schema.Struct({
      receiptId: Text,
      sequence: Positive,
      state: Schema.Literal("claimed"),
    }),
  }),
);

export interface FactoryDeliveryGate {
  readonly grant: FactoryDeliveryGrant | null;
  /**
   * Only this adopted owner's own claim may reserve or submit. An earlier owner's claim in this intake only recovers an
   * exact native admission; anything else defers `recovery-pending`.
   */
  readonly claim: FactoryReceiptClaim | null;
  /** Null when T3 could not read it. Anything but an open control releasing the receipt's stamp defers. */
  readonly control: FactoryHoldControl | null;
  readonly workspace: "ready" | "missing";
  /** Read again inside the native writer turn before each mutation; a Stop or revoked grant committed late wins. */
  readonly recheck: () => "stopped" | "missing-grant" | null;
}

const NativeTarget = Schema.Struct({
  storageId: Text,
  instanceId: Text,
  factoryId: Text,
  role: Schema.Literals(["main", "side"]),
  reservationId: Text,
  /** Logical UUID the catalog allocates; the adapter binds it to one native numeric conversation. */
  conversationId: Text,
});
export type FactoryNativeTarget = typeof NativeTarget.Type;
export type FactoryRole = FactoryNativeTarget["role"];

const Claim = Schema.Struct({
  target: NativeTarget,
  revisionId: Text,
  deliveryId: Text,
  receiptId: Text,
  requestKey: Text,
  digest: Digest,
});
const NativeProof = Schema.Struct({ scope: Schema.Literal(DELIVERY_PROOF_SCOPE), ...Claim.fields });
export type FactoryNativeProof = typeof NativeProof.Type;
const decodeNativeProof = Schema.decodeUnknownSync(NativeProof);
const NativeConversation = Schema.Struct({ nativeConversationId: Positive, target: NativeTarget });
const decodeNativeConversation = Schema.decodeUnknownOption(NativeConversation);
const decodeSurvey = Schema.decodeUnknownOption(
  Schema.Struct({
    bindings: Schema.Array(NativeConversation),
    admissions: Schema.Array(
      Schema.Struct({ nativeConversationId: Positive, nativeSubmissionId: Positive, claim: Claim }),
    ),
    reads: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
);
const NativeObservation = Schema.Struct({
  record: Schema.Unknown,
  inputStatus: Schema.Literals(["queued", "placed", "done", "unanswered"]),
});
const decodeObservation = Schema.decodeUnknownOption(NativeObservation);
const decodeNativeRecord = Schema.decodeUnknownOption(
  Schema.Struct({
    nativeConversationId: Positive,
    nativeSubmissionId: Positive,
    requestKey: Text,
    proof: NativeProof,
  }),
);

export interface FactoryNativeRequest {
  readonly proof: FactoryNativeProof;
  readonly delivery: FactorySavedInput["delivery"];
  readonly body: string;
  readonly attachments: FactorySavedInput["attachments"];
}

/** The catalog's side of one writer turn. Both callbacks are synchronous and throw to stop the turn. */
export interface FactoryNativeCheck {
  /**
   * Revalidates owner and Stop. Called when the turn starts, inside the commit that creates a binding, with the
   * `{ nativeConversationId, target }` binding once it is verified, and with it again inside the admission commit.
   */
  guard(binding?: unknown): void;
  /** Proves a recovered or fresh `{ nativeConversationId, nativeSubmissionId, requestKey, proof }` record. */
  prove(record: unknown): unknown;
}

/**
 * The single native writer of one storage, serialized per writer. One turn binds the logical conversation in a commit
 * of its own, then admits the input and its proof in one later commit, or recovers an existing admission read-only.
 * It never submits to look up a key; `check` validates untrusted output. Waits, such as a paused store, throw
 * `FactoryNativeDeferral`. Refusals throw `FactoryNativeRefusal`, `unsupported` only from the request before any read.
 */
export interface FactoryNativeWriter {
  readonly storageId: string;
  deliver(request: FactoryNativeRequest, check: FactoryNativeCheck): Promise<unknown>;
  /** The proven record and its observed input status, or undefined when neither admission half exists. */
  lookup(request: FactoryNativeRequest, check: FactoryNativeCheck): Promise<unknown>;
  /** Read-only: every binding and admission of this quiescent storage, for `compareNative`. */
  survey?(query: { readonly storageId: string }): Promise<unknown>;
}

export interface FactoryDelivery {
  readonly deliveryId: string;
  readonly receiptId: string;
  readonly sequence: number;
  readonly factoryId: string;
  readonly revisionId: string;
  readonly projectId: string;
  readonly workspaceRef: string;
  readonly role: FactoryRole;
  readonly reservationId: string;
  readonly conversationId: string;
  readonly storageId: string;
  readonly nativeRequestId: string;
  readonly nativeConversationId: number;
  readonly nativeSubmissionId: number;
}

export type FactoryDeferReason =
  | "missing-grant"
  | "stale-owner"
  | "stopped"
  | "workspace-missing"
  | "revision-pending"
  | "side-pending"
  | "recovery-pending";

export type FactoryDeliveryResult =
  | { readonly outcome: "accepted" | "replayed"; readonly delivery: FactoryDelivery }
  | { readonly outcome: "conflict"; readonly deliveryId: string }
  | { readonly outcome: "deferred"; readonly reason: FactoryDeferReason }
  | {
      readonly outcome: "refused";
      readonly reason:
        | "invalid-target"
        | "wrong-instance"
        | "invalid-receipt"
        | "wrong-target"
        | "ambiguous"
        | "unsupported";
      readonly deliveryId?: string;
    };

/**
 * A passive read. `found` is the delivery that a successful adoption returns, with its native IDs, whether or not the
 * catalog acknowledged it yet. `absent` names the reservation, if any, and never authorizes a new delivery.
 */
export type FactoryLookupResult =
  | {
      readonly outcome: "found";
      readonly state: "reserved" | "accepted";
      readonly inputStatus: typeof NativeObservation.Type.inputStatus;
      readonly delivery: FactoryDelivery;
    }
  | { readonly outcome: "absent"; readonly deliveryId: string | null }
  | { readonly outcome: "conflict"; readonly deliveryId?: string }
  | Exclude<
      FactoryDeliveryResult,
      { readonly delivery: FactoryDelivery } | { readonly outcome: "conflict" }
    >;

/**
 * A passive comparison of one paused native store with its catalog. `matched` and `wait` say only that both files agree
 * on every surviving binding and admission: neither authorizes a send or proves that the set was not restored together.
 * `waiting` names reservations with no native admission. A cut before native input and a native rewind after a lost
 * reply read the same, so such a reservation is neither safe to retry nor proven unsent.
 */
export type FactoryNativeComparison =
  | {
      readonly outcome: "matched" | "wait";
      readonly waiting: readonly string[];
      readonly bindings: number;
      readonly admissions: number;
      /** Reserved rows whose admission exists natively: a lost reply, still provable read-only. */
      readonly lostReplies: number;
      /** Native Storage reads for submission pages, conversations and entries. */
      readonly reads: number;
    }
  | {
      readonly outcome: "refused";
      readonly reason:
        | "unsupported"
        | "exhausted"
        | "changed"
        | "wrong-target"
        | "unproven"
        | "native-only"
        | "catalog-only"
        | "mismatch";
    }
  | { readonly outcome: "deferred"; readonly reason: "stale-owner" };
type FactoryNativeMatch = Extract<
  FactoryNativeComparison,
  { readonly outcome: "matched" | "wait" }
>;

const DeliveryFact = Schema.Struct({
  sequence: Positive,
  receiptId: Text,
  deliveryId: Text,
  environmentId: Text,
  sourceNamespace: Text,
  requestId: Text,
  /** `factory_delivery.fingerprint`: the catalog's digest of the receipt it reserved. */
  reservationDigest: Digest,
  /** `factory_delivery.native_digest`: the digest the native proof carries. */
  nativeDigest: Digest,
  state: Schema.Literals(["reserved", "accepted"]),
  /** Accepted, or reserved with an admission this comparison verified natively: a lost reply. */
  admitted: Schema.Boolean,
  /** With the three IDs above, the fields of `FactoryDelivery`. Native IDs stay null while reserved, even if admitted. */
  delivery: Schema.Struct({
    factoryId: Text,
    revisionId: Text,
    projectId: Text,
    workspaceRef: Text,
    role: Schema.Literals(["main", "side"]),
    reservationId: Text,
    conversationId: Text,
    storageId: Text,
    nativeRequestId: Text,
    nativeConversationId: Schema.NullOr(Positive),
    nativeSubmissionId: Schema.NullOr(Positive),
  }),
});
/**
 * One catalog delivery, as the successful native comparison that returned it verified it: private input for a later
 * per-receipt comparison with T3's record. It authorizes no send, claim, retry, release or completion, and proves
 * nothing about T3. The caller must still verify the handle's adopted scope and that both stores stayed quiescent.
 */
export type FactoryCatalogDeliveryFact = typeof DeliveryFact.Type;
const decodeDeliveryFact = Schema.decodeUnknownOption(DeliveryFact);

/** `compareNative`'s verdict and, only when it matched or waits, one fact per catalog delivery by receipt sequence. */
export type FactoryCustodyComparison =
  | {
      readonly outcome: "compared";
      readonly comparison: FactoryNativeMatch;
      readonly facts: ReadonlyArray<FactoryCatalogDeliveryFact>;
    }
  | Exclude<FactoryNativeComparison, FactoryNativeMatch>;

export interface FactoryRevision {
  readonly revisionId: string;
  readonly factoryId: string;
  readonly number: number;
  readonly previousRevisionId: string | null;
  readonly projectId: string;
  readonly workspaceRef: string;
  readonly definitionDigest: string;
}

export type FactoryDefineResult =
  | { readonly outcome: "saved" | "replayed"; readonly revision: FactoryRevision }
  | { readonly outcome: "stale-revision"; readonly currentRevisionId: string | null }
  | { readonly outcome: "conflict"; readonly commandId: string }
  | { readonly outcome: "refused"; readonly reason: "rebind" }
  | { readonly outcome: "deferred"; readonly reason: "stale-owner" };

export class FactoryCatalogError extends Schema.TaggedError<
  FactoryCatalogError,
  { readonly brand: unique symbol }
>()("FactoryCatalogError", {
  code: Schema.Literals([
    "unsafe-path",
    "not-a-catalog",
    "wrong-instance",
    "file-replaced",
    "stale-owner",
    "owner-reused",
    "stale-incarnation",
    "catalog-missing",
    "control-rewound",
    "control-forked",
    "control-unproven",
  ]),
}) {}

/** Thrown by a native writer or the catalog's check: the delivery stays reserved and nothing more is written. */
export class FactoryNativeRefusal extends Schema.TaggedError<
  FactoryNativeRefusal,
  { readonly brand: unique symbol }
>()("FactoryNativeRefusal", {
  reason: Schema.Literals(["wrong-target", "ambiguous", "unsupported"]),
}) {}
/** Thrown by a native writer or the catalog's check: the delivery stays reserved and waits for the reason to clear. */
export class FactoryNativeDeferral extends Schema.TaggedError<
  FactoryNativeDeferral,
  { readonly brand: unique symbol }
>()("FactoryNativeDeferral", {
  reason: Schema.Literals(["stopped", "missing-grant", "recovery-pending"]),
}) {}
const isCatalogError = Schema.is(FactoryCatalogError);
const isNativeRefusal = Schema.is(FactoryNativeRefusal);
const isNativeDeferral = Schema.is(FactoryNativeDeferral);

const APPLICATION_ID = 0x54334643; // T3FC
const SCHEMA_VERSION = 5;
const TABLES = [
  "factory_catalog_meta",
  "factory_revision",
  "factory_command",
  "factory_conversation",
  "factory_delivery",
];
const SCHEMA = `
CREATE TABLE factory_catalog_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  instance_id TEXT NOT NULL,
  owner_epoch INTEGER NOT NULL CHECK (owner_epoch >= 0),
  owner_lease TEXT CHECK ((owner_lease IS NULL) = (owner_epoch = 0)),
  intake_incarnation TEXT NOT NULL,
  mark_sequence INTEGER NOT NULL,
  mark_owner_ordinal INTEGER NOT NULL CHECK (mark_owner_ordinal BETWEEN owner_epoch AND mark_sequence),
  mark_owner_epoch TEXT CHECK ((mark_owner_epoch IS NULL) = (mark_owner_ordinal = 0)),
  mark_digest TEXT NOT NULL,
  CHECK ((mark_owner_ordinal = owner_epoch) = (mark_owner_epoch IS owner_lease))
);
CREATE TABLE factory_revision (
  revision_id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  previous_revision_id TEXT,
  project_id TEXT NOT NULL,
  workspace_ref TEXT NOT NULL,
  definition_digest TEXT NOT NULL,
  command_id TEXT NOT NULL,
  UNIQUE (factory_id, number)
);
CREATE TABLE factory_command (
  command_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  outcome_json TEXT NOT NULL
);
CREATE TABLE factory_conversation (
  conversation_id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('main', 'side')),
  reservation_id TEXT NOT NULL,
  storage_id TEXT NOT NULL,
  native_conversation_id INTEGER CHECK (native_conversation_id > 0),
  UNIQUE (factory_id, role, reservation_id),
  UNIQUE (storage_id, native_conversation_id)
);
CREATE TABLE factory_delivery (
  delivery_id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  source_namespace TEXT NOT NULL,
  request_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL UNIQUE,
  sequence INTEGER NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  native_digest TEXT NOT NULL,
  revision_id TEXT NOT NULL REFERENCES factory_revision (revision_id),
  conversation_id TEXT NOT NULL REFERENCES factory_conversation (conversation_id),
  native_request_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  native_conversation_id INTEGER,
  native_submission_id INTEGER,
  UNIQUE (environment_id, source_namespace, request_id),
  UNIQUE (conversation_id, native_submission_id),
  CHECK ((state = 'reserved' AND native_conversation_id IS NULL AND native_submission_id IS NULL)
    OR (state = 'accepted' AND typeof(native_conversation_id) = 'integer' AND native_conversation_id > 0
      AND typeof(native_submission_id) = 'integer' AND native_submission_id > 0))
);
`;

type Row = Record<string, NodeSqlite.SQLOutputValue>;

const digestOf = (parts: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");

// SQLite replaces lone surrogates with U+FFFD, which would alias distinct keys.
function requireSqlText(values: ReadonlyArray<string>) {
  if (values.some((value) => !value.isWellFormed())) {
    throw new Error("Invalid Unicode in Factory catalog input");
  }
}

const revisionOf = (row: Row): FactoryRevision => ({
  revisionId: String(row.revision_id),
  factoryId: String(row.factory_id),
  number: Number(row.number),
  previousRevisionId: row.previous_revision_id === null ? null : String(row.previous_revision_id),
  projectId: String(row.project_id),
  workspaceRef: String(row.workspace_ref),
  definitionDigest: String(row.definition_digest),
});

function lstat(path: string) {
  try {
    return NodeFS.lstatSync(path);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  }
}

const catalogError = (code: FactoryCatalogError["code"]) => new FactoryCatalogError({ code });
// SQLITE_CORRUPT or SQLITE_NOTADB.
const sqliteRefusal = (cause: unknown) =>
  cause instanceof Error && "errcode" in cause && (cause.errcode === 11 || cause.errcode === 26)
    ? catalogError("not-a-catalog")
    : cause;

const markKey = (mark: ControlMark) =>
  JSON.stringify([
    mark.storeIncarnation,
    mark.instanceId,
    mark.sequence,
    mark.ownerOrdinal,
    mark.ownerEpoch,
    mark.digest,
  ]);
const sameMark = (a: ControlMark | null, b: ControlMark | null) =>
  a !== null && b !== null && markKey(a) === markKey(b);
/** Each adoption consumes a sequence and a lease epoch that T3 cannot adopt again. */
const follows = (from: ControlMark, to: ControlMark) =>
  to.sequence === from.sequence
    ? sameMark(from, to)
    : to.sequence > from.sequence &&
      to.ownerOrdinal - from.ownerOrdinal <= to.sequence - from.sequence &&
      (to.ownerOrdinal === from.ownerOrdinal
        ? to.ownerEpoch === from.ownerEpoch
        : to.ownerOrdinal > from.ownerOrdinal && to.ownerEpoch !== from.ownerEpoch);

/** Reads a verdict's facts once. Only a well-formed continuous verdict in this scope proves anything. */
function verdictOf(input: unknown, instanceId: string, intakeIncarnation: string) {
  const verdict = Option.getOrUndefined(decodeVerdict(input));
  const valid = (mark: ControlMark) =>
    mark.storeIncarnation === intakeIncarnation &&
    mark.instanceId === instanceId &&
    mark.ownerOrdinal <= mark.sequence &&
    (mark.ownerOrdinal === 0) === (mark.ownerEpoch === null);
  if (verdict === undefined || (verdict.checked !== null && !valid(verdict.checked))) {
    throw catalogError("control-unproven");
  }
  if (verdict.outcome !== "continuous") {
    throw catalogError(verdict.outcome === "regressed" ? "control-rewound" : "control-forked");
  }
  if (!valid(verdict.latest)) throw catalogError("control-unproven");
  return verdict;
}

const continues = (prior: ControlMark, seen: ReturnType<typeof verdictOf>) =>
  sameMark(prior, seen.checked) && follows(prior, seen.latest);

const respectsInstalledOwner = (meta: Meta, mark: ControlMark) =>
  mark.ownerOrdinal >= meta.owner_epoch &&
  (mark.ownerOrdinal === meta.owner_epoch) === (mark.ownerEpoch === meta.owner_lease);

/** The installed owner (0 while unowned) and the owner T3 had at the mark, ordered as T3 adopts them. */
function readMeta(connection: NodeSqlite.DatabaseSync) {
  const rows = connection.prepare("SELECT * FROM factory_catalog_meta LIMIT 2").all();
  const meta =
    rows.length === 1 && rows[0]?.singleton === 1
      ? Option.getOrUndefined(decodeMeta(rows[0]))
      : undefined;
  return meta !== undefined &&
    (meta.owner_epoch === 0) === (meta.owner_lease === null) &&
    (meta.mark_owner_ordinal === 0) === (meta.mark_owner_epoch === null) &&
    meta.owner_epoch <= meta.mark_owner_ordinal &&
    meta.mark_owner_ordinal <= meta.mark_sequence &&
    (meta.mark_owner_ordinal === meta.owner_epoch) === (meta.mark_owner_epoch === meta.owner_lease)
    ? meta
    : undefined;
}

/** T3's history as last recorded, scoped to this catalog. Its owner is T3's at the time, not necessarily installed. */
const storedMark = (meta: Meta): ControlMark => ({
  storeIncarnation: meta.intake_incarnation,
  instanceId: meta.instance_id,
  sequence: meta.mark_sequence,
  ownerOrdinal: meta.mark_owner_ordinal,
  ownerEpoch: meta.mark_owner_epoch,
  digest: meta.mark_digest,
});

/** This exact catalog version, with one well-formed owner row for this instance and intake incarnation. */
function requireCatalog(
  connection: NodeSqlite.DatabaseSync,
  instanceId: string,
  intakeIncarnation: string,
) {
  const version = connection.prepare("PRAGMA user_version").get()?.user_version;
  const applicationId = connection.prepare("PRAGMA application_id").get()?.application_id;
  const tables = connection
    .prepare(
      `SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name IN (${TABLES.map(() => "?").join()})`,
    )
    .get(...TABLES)?.n;
  if (applicationId !== APPLICATION_ID || version !== SCHEMA_VERSION || tables !== 5) {
    throw catalogError("not-a-catalog");
  }
  const meta = readMeta(connection);
  if (meta === undefined) throw catalogError("not-a-catalog");
  if (meta.instance_id !== instanceId) throw catalogError("wrong-instance");
  if (meta.intake_incarnation !== intakeIncarnation) throw catalogError("stale-incarnation");
  return meta;
}

const SIDECARS = ["-wal", "-shm", "-journal"];

/** The catalog file, its parent and SQLite sidecars must be private to this user; links and aliases are refused. */
function checkPath(path: string) {
  if (NodePath.normalize(path) !== path) throw new FactoryCatalogError({ code: "unsafe-path" });
  const owned = (stat: NodeFS.Stats) =>
    stat.uid === process.getuid?.() && (stat.mode & 0o777) === (stat.isDirectory() ? 0o700 : 0o600);
  const unsafe = (stat: NodeFS.Stats | undefined) =>
    stat !== undefined && (!stat.isFile() || stat.nlink !== 1 || !owned(stat));
  const parent = NodeFS.lstatSync(NodePath.dirname(path));
  const stat = lstat(path);
  if (
    !parent.isDirectory() ||
    !owned(parent) ||
    unsafe(stat) ||
    SIDECARS.some((suffix) => unsafe(lstat(path + suffix)))
  ) {
    throw new FactoryCatalogError({ code: "unsafe-path" });
  }
  return stat;
}

interface FactoryCatalogScope {
  readonly path: string;
  readonly instanceId: string;
  readonly intakeIncarnation: string;
  /** The process lease, before adoption. Called outside every catalog transaction. */
  readonly holdsLease: () => boolean;
}

/** Reads the scope once; the lease method keeps its receiver. */
function scopeOf(options: FactoryCatalogScope) {
  const { path, instanceId, intakeIncarnation, holdsLease } = options;
  requireSqlText([instanceId]);
  if (
    !NodePath.isAbsolute(path) ||
    instanceId === "" ||
    !isToken(intakeIncarnation) ||
    typeof holdsLease !== "function"
  ) {
    throw new Error("Invalid Factory catalog options");
  }
  const leased = () => {
    if (!holdsLease.call(options)) throw catalogError("stale-owner");
  };
  return { path, instanceId, intakeIncarnation, leased };
}

/**
 * The stored mark, or null when no catalog or sidecar exists at `path`: the prior for the daemon's first
 * `continuityOf`, before it records that observation and asks T3 to adopt. A passive read under the process lease that
 * never needs adoption. SQLite's read-only access may leave empty private -wal and -shm files; the catalog itself is not
 * written.
 */
export function readFactoryCatalogMark(options: FactoryCatalogScope): ControlMark | null {
  const { path, instanceId, intakeIncarnation, leased } = scopeOf(options);
  leased();
  const stat = checkPath(path);
  let mark: ControlMark | null = null;
  if (stat === undefined) {
    if (SIDECARS.some((suffix) => lstat(path + suffix) !== undefined)) {
      throw catalogError("not-a-catalog");
    }
  } else {
    try {
      using db = new NodeSqlite.DatabaseSync(path, { readOnly: true, timeout: 1000 });
      db.exec("BEGIN");
      mark = storedMark(requireCatalog(db, instanceId, intakeIncarnation));
      const current = checkPath(path);
      if (current?.dev !== stat.dev || current.ino !== stat.ino)
        throw catalogError("file-replaced");
    } catch (cause) {
      throw sqliteRefusal(cause);
    }
  }
  leased();
  return mark;
}

/**
 * Opens `path` for writing once `check` accepts it, from a read-only snapshot first when a WAL exists: closing a
 * writable SQLite handle can checkpoint a foreign WAL even after rollback. `first` runs in the first transaction.
 */
function connect(
  path: string,
  created: boolean,
  check: (connection: NodeSqlite.DatabaseSync) => unknown,
  first: (db: NodeSqlite.DatabaseSync) => void,
) {
  const identity = checkPath(path)!;
  const db = new NodeSqlite.DatabaseSync(path, {
    open: false,
    enableForeignKeyConstraints: true,
    timeout: 1000,
  });
  /** Every transaction, reads included, first proves it still holds the opened file. */
  const transaction = <A>(body: () => A, begin = "BEGIN IMMEDIATE") => {
    db.exec(begin);
    try {
      const current = checkPath(path);
      if (current?.dev !== identity.dev || current.ino !== identity.ino) {
        throw new FactoryCatalogError({ code: "file-replaced" });
      }
      const result = body();
      db.exec("COMMIT");
      return result;
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  };
  try {
    if (!created && lstat(path + "-wal") !== undefined) {
      using snapshot = new NodeSqlite.DatabaseSync(path, { readOnly: true, timeout: 1000 });
      snapshot.exec("BEGIN");
      check(snapshot);
    }
    db.open();
    db.exec("PRAGMA synchronous = FULL;");
    transaction(() => first(db));
    db.exec("PRAGMA journal_mode = WAL;");
  } catch (cause) {
    if (db.isOpen) db.close();
    throw sqliteRefusal(cause);
  }
  return { db, transaction };
}

/**
 * Records T3's history as this leased process observed it, before it asks T3 to adopt it, and returns the stored mark.
 * The mark only rises, to a `continuityOf` verdict from it, and no owner is installed. Only `create` makes a missing
 * file, from unowned, unclaimed history. An equal mark writes nothing; one committed before the lease dropped stays.
 */
export function recordFactoryObservation(
  options: FactoryCatalogScope & {
    readonly create?: boolean;
    readonly observation: ControlContinuity;
  },
): ControlMark {
  const { path, instanceId, intakeIncarnation, leased } = scopeOf(options);
  const create = options.create === true;
  const seen = verdictOf(options.observation, instanceId, intakeIncarnation);
  leased();
  const created = checkPath(path) === undefined;
  if (created) {
    if (!create || seen.checked !== null || seen.latest.ownerOrdinal !== 0 || seen.claimed) {
      throw catalogError("catalog-missing");
    }
    if (SIDECARS.some((suffix) => lstat(path + suffix) !== undefined)) {
      throw catalogError("not-a-catalog");
    }
    const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW } = NodeFS.constants;
    NodeFS.closeSync(NodeFS.openSync(path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600));
  }
  const recordable = (connection: NodeSqlite.DatabaseSync) => {
    const meta = requireCatalog(connection, instanceId, intakeIncarnation);
    const stored = storedMark(meta);
    if (!continues(stored, seen) || !respectsInstalledOwner(meta, seen.latest)) {
      throw catalogError("control-unproven");
    }
    // A claim needs an owner that installed this catalog.
    if (meta.owner_epoch === 0 && seen.claimed) throw catalogError("catalog-missing");
    return stored;
  };
  const { latest } = seen;
  const { db } = connect(path, created, recordable, (db) => {
    if (
      created &&
      db.prepare("PRAGMA application_id").get()?.application_id === 0 &&
      db.prepare("PRAGMA user_version").get()?.user_version === 0 &&
      db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() === undefined
    ) {
      db.exec(
        `${SCHEMA} PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`,
      );
      db.prepare("INSERT INTO factory_catalog_meta VALUES (1, ?, 0, NULL, ?, ?, 0, NULL, ?)").run(
        instanceId,
        intakeIncarnation,
        latest.sequence,
        latest.digest,
      );
    } else if (!sameMark(recordable(db), latest)) {
      db.prepare(
        "UPDATE factory_catalog_meta SET mark_sequence = ?, mark_owner_ordinal = ?, mark_owner_epoch = ?, mark_digest = ?",
      ).run(latest.sequence, latest.ownerOrdinal, latest.ownerEpoch, latest.digest);
    }
  });
  db.close();
  leased();
  return latest;
}

/**
 * Opens one instance's catalog for its leased owner. The exact adopted owner is the sole mutator: a handle whose lease
 * drops, or whose owner a later adoption replaced, defers every operation. No SQLite transaction spans native I/O or a
 * callback. Only `recordFactoryObservation` creates a catalog; a missing one is refused here.
 */
export function openFactoryCatalog(options: {
  readonly path: string;
  readonly instanceId: string;
  readonly owner: FactoryCatalogOwner;
  readonly writer: FactoryNativeWriter;
  /**
   * T3's two observations around this adoption, each `continuityOf` in its own fresh T3 read transaction: `pre` from
   * the mark `readFactoryCatalogMark` returned, recorded by `recordFactoryObservation` before asking T3 to adopt;
   * `post` from `pre.latest`, after it adopted. Unless both prove the adoption it is refused, and nothing is written.
   */
  readonly pre: ControlContinuity;
  readonly post: ControlContinuity;
}) {
  const { path, instanceId, writer } = options;
  requireSqlText([instanceId, writer.storageId]);
  // Captured once: a later change to the caller's object never changes this handle's identity.
  const self = Option.getOrUndefined(decodeOwner(options.owner));
  if (
    !NodePath.isAbsolute(path) ||
    instanceId === "" ||
    writer.storageId === "" ||
    self === undefined ||
    typeof options.owner.holdsLease !== "function"
  ) {
    throw new Error("Invalid Factory catalog options");
  }
  const pre = verdictOf(options.pre, instanceId, self.intakeIncarnation);
  const post = verdictOf(options.post, instanceId, self.intakeIncarnation);
  const names = (mark: ControlMark) =>
    mark.ownerOrdinal === self.epoch && mark.ownerEpoch === self.leaseEpoch;
  const mark = post.latest;
  // The second observation continues the first and names this owner, adopted by T3 at most once in between.
  if (!names(mark) || mark.ownerOrdinal > pre.latest.ownerOrdinal + 1) {
    throw catalogError("control-unproven");
  }
  const leased = options.owner.holdsLease.bind(options.owner);
  if (!leased()) throw new FactoryCatalogError({ code: "stale-owner" });
  if (checkPath(path) === undefined) throw new FactoryCatalogError({ code: "catalog-missing" });
  /** Owner refusals first, then the record: returns the stored mark only when this adoption may replace it. */
  const requireAdoptable = (connection: NodeSqlite.DatabaseSync) => {
    const meta = requireCatalog(connection, instanceId, self.intakeIncarnation);
    if (meta.owner_epoch > self.epoch) throw new FactoryCatalogError({ code: "stale-owner" });
    // T3 adopts a lease once, at one ordinal: equal ordinals must name the same lease, and only they may.
    if ((meta.owner_epoch === self.epoch) !== (meta.owner_lease === self.leaseEpoch)) {
      throw new FactoryCatalogError({ code: "owner-reused" });
    }
    const stored = storedMark(meta);
    // The first observation is the recorded one, taken before this owner's adoption unless it is installed.
    if (
      !sameMark(stored, pre.latest) ||
      (pre.checked === null
        ? pre.latest.ownerOrdinal !== 0
        : !respectsInstalledOwner(meta, pre.checked) ||
          !follows(pre.checked, pre.latest) ||
          !follows(pre.checked, mark)) ||
      !continues(pre.latest, post) ||
      (names(pre.latest) && meta.owner_epoch !== self.epoch)
    ) {
      throw catalogError("control-unproven");
    }
    if (meta.owner_epoch === 0 && (pre.claimed || post.claimed)) {
      throw catalogError("catalog-missing");
    }
    return stored;
  };
  const { db, transaction } = connect(path, false, requireAdoptable, (connection) => {
    // An equal mark names this owner, so it is already installed.
    if (!sameMark(requireAdoptable(connection), mark)) {
      connection
        .prepare(
          "UPDATE factory_catalog_meta SET owner_epoch = ?, owner_lease = ?, mark_sequence = ?, mark_owner_ordinal = ?, mark_owner_epoch = ?, mark_digest = ?",
        )
        .run(
          self.epoch,
          self.leaseEpoch,
          mark.sequence,
          mark.ownerOrdinal,
          mark.ownerEpoch,
          mark.digest,
        );
    }
  });
  /** This exact adopted owner, not retired by a later owner that T3's recorded history names. */
  const owns = () => {
    const meta = readMeta(db);
    return (
      meta?.instance_id === instanceId &&
      meta.owner_epoch === self.epoch &&
      meta.owner_lease === self.leaseEpoch &&
      meta.mark_owner_ordinal === self.epoch &&
      meta.intake_incarnation === self.intakeIncarnation
    );
  };

  /** Runs a mutation only for the adopted owner of this exact file, or returns null when stale. */
  const mutate = <A>(body: () => A): A | null => {
    if (!leased()) return null;
    return transaction(() => (owns() ? body() : null));
  };

  const commandOutcome = (commandId: string, fingerprint: string) => {
    const row = db.prepare("SELECT * FROM factory_command WHERE command_id = ?").get(commandId);
    if (row === undefined) return undefined;
    if (row.fingerprint !== fingerprint) return { outcome: "conflict" as const, commandId };
    const saved = JSON.parse(String(row.outcome_json)) as FactoryDefineResult;
    return saved.outcome === "saved" ? { ...saved, outcome: "replayed" as const } : saved;
  };

  function define(input: FactoryDefinitionCommand): FactoryDefineResult {
    const command = decodeDefinitionCommand(input);
    requireSqlText(Object.values(command).filter((value) => typeof value === "string"));
    requireIdentity(command.factoryId, command.revisionId, command.projectId, command.workspaceRef);
    const fingerprint = digestOf(command);
    const result = mutate((): FactoryDefineResult => {
      const handled = commandOutcome(command.commandId, fingerprint);
      if (handled !== undefined) return handled;
      const existing = db
        .prepare("SELECT command_id FROM factory_revision WHERE revision_id = ?")
        .get(command.revisionId);
      if (existing !== undefined) {
        return { outcome: "conflict", commandId: String(existing.command_id) };
      }
      const head = db
        .prepare("SELECT * FROM factory_revision WHERE factory_id = ? ORDER BY number DESC LIMIT 1")
        .get(command.factoryId);
      const currentRevisionId = head === undefined ? null : String(head.revision_id);
      // A factory stays bound to one project and checkout; another checkout is another factory.
      const outcome: FactoryDefineResult =
        currentRevisionId !== command.previousRevisionId
          ? { outcome: "stale-revision", currentRevisionId }
          : head !== undefined &&
              (head.project_id !== command.projectId || head.workspace_ref !== command.workspaceRef)
            ? { outcome: "refused", reason: "rebind" }
            : {
                outcome: "saved",
                revision: revisionOf(
                  db
                    .prepare(
                      "INSERT INTO factory_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
                    )
                    .get(
                      command.revisionId,
                      command.factoryId,
                      head === undefined ? 1 : Number(head.number) + 1,
                      command.previousRevisionId,
                      command.projectId,
                      command.workspaceRef,
                      command.definitionDigest,
                      command.commandId,
                    )!,
                ),
              };
      db.prepare("INSERT INTO factory_command VALUES (?, ?, ?)").run(
        command.commandId,
        fingerprint,
        JSON.stringify(outcome),
      );
      return outcome;
    });
    return result ?? { outcome: "deferred", reason: "stale-owner" };
  }

  const deliveryOf = (row: Row): FactoryDelivery => ({
    deliveryId: String(row.delivery_id),
    receiptId: String(row.receipt_id),
    sequence: Number(row.sequence),
    factoryId: String(row.factory_id),
    revisionId: String(row.revision_id),
    projectId: String(row.project_id),
    workspaceRef: String(row.workspace_ref),
    role: row.role as FactoryRole,
    reservationId: String(row.reservation_id),
    conversationId: String(row.conversation_id),
    storageId: String(row.storage_id),
    nativeRequestId: String(row.native_request_id),
    nativeConversationId: Number(row.native_conversation_id),
    nativeSubmissionId: Number(row.native_submission_id),
  });

  const DELIVERY = `SELECT d.*, r.factory_id, r.project_id, r.workspace_ref, c.role, c.reservation_id, c.storage_id,
      c.factory_id AS bound_factory_id, c.native_conversation_id AS bound_conversation_id
    FROM factory_delivery d JOIN factory_revision r USING (revision_id) JOIN factory_conversation c USING (conversation_id)`;

  /** T3 records a delivery only when these are nonblank (`requireIdentity`); surrounding whitespace is kept. */
  const acknowledgeable = (
    destination: Pick<FactoryDelivery, "factoryId" | "revisionId" | "projectId" | "workspaceRef">,
  ) =>
    [
      destination.factoryId,
      destination.revisionId,
      destination.projectId,
      destination.workspaceRef,
    ].every(isText);

  const stale = { outcome: "deferred", reason: "stale-owner" } as const;
  const holdsLease = () => {
    if (!leased()) throw new FactoryCatalogError({ code: "stale-owner" });
  };
  /** A read of this exact file by its adopted owner, or null when stale. */
  const view = <A>(body: () => A): A | null =>
    leased() ? transaction(() => (owns() ? body() : null), "BEGIN") : null;

  function validate(saved: FactorySavedInput) {
    const input = Option.getOrUndefined(decodeSavedInput(saved));
    if (input === undefined) return { outcome: "refused", reason: "invalid-receipt" } as const;
    requireSqlText([
      ...Object.values(input).filter((value) => typeof value === "string"),
      input.actor.id,
      ...input.attachments.map((ref) => ref.stagedId),
    ]);
    if (input.instanceId !== instanceId)
      return { outcome: "refused", reason: "wrong-instance" } as const;
    // The saved F1 fields are authoritative: the receipt must still prove its own bytes, actor and references.
    if (
      input.fingerprint !== fingerprintOf(input) ||
      input.releaseEligible !== (input.actor.kind === "person")
    ) {
      return { outcome: "refused", reason: "invalid-receipt" } as const;
    }
    const target = parseTarget(input.targetReservation);
    if (target === null) return { outcome: "refused", reason: "invalid-target" } as const;
    return { input, target, fingerprint: reservationDigestOf(input) };
  }

  /** Inside a transaction: this source key's delivery, or a conflict when its key, receipt or sequence differs. */
  const find = (input: FactorySavedInput, fingerprint: string) => {
    const existing = db
      .prepare(`${DELIVERY} WHERE environment_id = ? AND source_namespace = ? AND request_id = ?`)
      .get(input.environmentId, input.sourceNamespace, input.requestId);
    const reused =
      existing ??
      db
        .prepare(
          "SELECT delivery_id FROM factory_delivery WHERE receipt_id = ? OR sequence = ? ORDER BY rowid LIMIT 1",
        )
        .get(input.receiptId, input.sequence);
    const conflict =
      reused !== undefined && reused.fingerprint !== fingerprint
        ? ({ outcome: "conflict", deliveryId: String(reused.delivery_id) } as const)
        : null;
    return { existing, conflict };
  };

  const proofDigestOf = (
    input: FactorySavedInput,
    target: { readonly role: FactoryRole; readonly reservationId: string },
    conversationId: string,
    deliveryId: string,
  ) =>
    nativeDigestOf({
      instanceId,
      factoryId: input.factoryId,
      revisionId: input.revisionId,
      role: target.role,
      reservationId: target.reservationId,
      conversationId,
      deliveryId,
      receiptId: input.receiptId,
      sequence: input.sequence,
      fingerprint: input.fingerprint,
      delivery: input.delivery,
    });

  const failure = (cause: unknown, deliveryId: string) => {
    if (isCatalogError(cause) && cause.code === "stale-owner") return stale;
    if (isNativeDeferral(cause)) return { outcome: "deferred", reason: cause.reason } as const;
    if (isNativeRefusal(cause))
      return { outcome: "refused", reason: cause.reason, deliveryId } as const;
    throw cause;
  };

  type Placed = { readonly nativeConversationId: number; readonly nativeSubmissionId: number };
  type Checked = Extract<ReturnType<typeof validate>, { readonly input: FactorySavedInput }>;
  const pending = { outcome: "deferred", reason: "recovery-pending" } as const;

  /** Inside a transaction: acknowledges a reserved delivery at its proven native placement. */
  const accept = (row: Row, placed: Placed) => {
    db.prepare(
      "UPDATE factory_conversation SET native_conversation_id = ? WHERE conversation_id = ?",
    ).run(placed.nativeConversationId, String(row.conversation_id));
    db.prepare(
      "UPDATE factory_delivery SET state = 'accepted', native_conversation_id = ?, native_submission_id = ? WHERE delivery_id = ?",
    ).run(placed.nativeConversationId, placed.nativeSubmissionId, String(row.delivery_id));
  };

  /**
   * Whose claim of this receipt the decoded snapshot names: this exact adopted owner's, or an earlier owner's of this
   * instance and intake, which T3 adopted at a lower ordinal under another lease. Anything else is unproven.
   */
  const custodyOf = (value: unknown, input: FactorySavedInput) => {
    const claim = Option.getOrUndefined(decodeClaim(value));
    if (claim === undefined) return undefined;
    const { claimOwner: owner, disposition } = claim;
    if (
      owner.instanceId !== instanceId ||
      owner.storeIncarnation !== self.intakeIncarnation ||
      disposition.receiptId !== input.receiptId ||
      disposition.sequence !== input.sequence ||
      owner.ordinal > self.epoch ||
      (owner.ordinal === self.epoch) !== (owner.epoch === self.leaseEpoch)
    ) {
      return undefined;
    }
    return owner.ordinal === self.epoch ? "current" : "inherited";
  };

  /** The catalog's side of one writer turn for a reserved or accepted row, delivered or only read. */
  function turnFor(
    reserved: Row,
    input: FactorySavedInput,
    recheck: FactoryDeliveryGate["recheck"],
  ) {
    const deliveryId = String(reserved.delivery_id);
    const requestKey = String(reserved.native_request_id);
    const proof = decodeNativeProof({
      scope: DELIVERY_PROOF_SCOPE,
      target: {
        storageId: writer.storageId,
        instanceId,
        factoryId: String(reserved.factory_id),
        role: reserved.role,
        reservationId: String(reserved.reservation_id),
        conversationId: String(reserved.conversation_id),
      },
      revisionId: String(reserved.revision_id),
      deliveryId,
      receiptId: input.receiptId,
      requestKey,
      digest: String(reserved.native_digest),
    });
    const expectedProof = JSON.stringify(proof);
    const expectedTarget = JSON.stringify(proof.target);
    const wrongConversation = (id: number) =>
      db
        .prepare(
          "SELECT 1 FROM factory_conversation WHERE storage_id = ? AND native_conversation_id = ? AND conversation_id <> ?",
        )
        .get(proof.target.storageId, id, proof.target.conversationId);
    const duplicateSubmission = (id: number) =>
      db
        .prepare(
          "SELECT 1 FROM factory_delivery WHERE conversation_id = ? AND native_submission_id = ? AND delivery_id <> ?",
        )
        .get(proof.target.conversationId, id, deliveryId);
    /**
     * One read of the opened file, with no callback under its lock: the adopted owner and, for a native conversation,
     * the live logical mapping, which another delivery may have acknowledged since this one reserved.
     */
    const checkLive = (nativeConversationId?: number, nativeSubmissionId?: number) =>
      transaction(() => {
        if (!owns()) throw new FactoryCatalogError({ code: "stale-owner" });
        if (nativeConversationId === undefined) return;
        const live = db
          .prepare(
            "SELECT native_conversation_id FROM factory_conversation WHERE conversation_id = ?",
          )
          .get(proof.target.conversationId)?.native_conversation_id;
        if (
          (live !== null && live !== nativeConversationId) ||
          wrongConversation(nativeConversationId)
        ) {
          throw new FactoryNativeRefusal({ reason: "wrong-target" });
        }
        if (nativeSubmissionId !== undefined && duplicateSubmission(nativeSubmissionId)) {
          throw new FactoryNativeRefusal({ reason: "ambiguous" });
        }
      }, "BEGIN");
    // One proof for recovered and fresh records: missing, malformed or contradictory output is never acknowledged.
    let bound: number | null = null;
    const prove = (value: unknown): Placed => {
      holdsLease();
      const record = Option.getOrUndefined(decodeNativeRecord(value));
      if (
        bound === null ||
        record?.nativeConversationId !== bound ||
        record.requestKey !== requestKey ||
        JSON.stringify(record.proof) !== expectedProof
      ) {
        throw new FactoryNativeRefusal({ reason: "ambiguous" });
      }
      checkLive(bound, record.nativeSubmissionId);
      return record;
    };
    const check: FactoryNativeCheck = {
      prove,
      guard(binding) {
        holdsLease();
        const stop = recheck();
        if (stop !== null) throw new FactoryNativeDeferral({ reason: stop });
        if (binding === undefined) return checkLive();
        const conversation = Option.getOrUndefined(decodeNativeConversation(binding));
        if (conversation === undefined || JSON.stringify(conversation.target) !== expectedTarget) {
          throw new FactoryNativeRefusal({ reason: "wrong-target" });
        }
        checkLive(conversation.nativeConversationId);
        bound = conversation.nativeConversationId;
      },
    };
    /** Inside a transaction: a refusal when the live row or another delivery contradicts the placement. */
    const contradicts = (row: Row, placed: Placed) => {
      const same =
        row.state === "accepted"
          ? row.native_conversation_id === placed.nativeConversationId &&
            row.native_submission_id === placed.nativeSubmissionId
          : row.bound_conversation_id === null ||
            row.bound_conversation_id === placed.nativeConversationId;
      if (wrongConversation(placed.nativeConversationId))
        return { outcome: "refused", reason: "wrong-target", deliveryId } as const;
      if (!same || duplicateSubmission(placed.nativeSubmissionId))
        return { outcome: "refused", reason: "ambiguous", deliveryId } as const;
      return null;
    };
    const { delivery, body, attachments } = input;
    const request: FactoryNativeRequest = { proof, delivery, body, attachments };
    return { request, check, checkLive, prove, contradicts, boundId: () => bound };
  }

  async function deliver(
    saved: FactorySavedInput,
    gate: FactoryDeliveryGate,
  ): Promise<FactoryDeliveryResult> {
    const checked = validate(saved);
    if (checked.outcome !== undefined) return checked;
    const { input, target, fingerprint } = checked;
    const { grant } = gate;
    if (
      grant?.operation !== "deliver" ||
      grant.instanceId !== instanceId ||
      grant.factoryId !== input.factoryId
    ) {
      return { outcome: "deferred", reason: "missing-grant" };
    }
    const custody = custodyOf(gate.claim, input);
    if (custody === undefined) return pending;
    // Only a consistent snapshot of this instance with no hold, whose release covers the stamp, opens delivery.
    const { control } = gate;
    const released =
      control?.instanceId === instanceId &&
      control.holdGeneration === null &&
      Number.isSafeInteger(control.generation) &&
      control.releasedGeneration === control.generation &&
      control.generation >= (input.heldByGeneration ?? 0);
    const allocatesSide =
      input.actor.kind === "schedule" && grant.scheduleReservation === target.reservationId;
    // Only the scheduled owner of an unbound side may finish binding it.
    const sideWaits = (row: Row) =>
      row.role === "side" && row.bound_conversation_id === null && !allocatesSide;

    if (custody === "inherited") {
      // Never a new row, binding, submit or wake: only an exact native admission is replayed or adopted.
      const found = view(() => find(input, fingerprint));
      if (found === null) return stale;
      if (found.conflict !== null) return found.conflict;
      if (found.existing === undefined) return pending;
      if (!released) return { outcome: "deferred", reason: "stopped" };
      if (sideWaits(found.existing)) return { outcome: "deferred", reason: "missing-grant" };
      const seen = await observe(checked, gate.recheck, found);
      if (seen.outcome === "found") {
        const outcome = seen.state === "accepted" ? "replayed" : "accepted";
        return { outcome, delivery: seen.delivery };
      }
      // Absent, contradictory or unverifiable evidence is not a final answer for an earlier owner's claim.
      return seen.outcome === "deferred" ? seen : pending;
    }

    const reserved = mutate((): FactoryDeliveryResult | Row => {
      const { existing, conflict } = find(input, fingerprint);
      if (conflict !== null) return conflict;
      // An earlier row may already be admitted under an identity T3 cannot record: it only waits.
      if (existing?.state === "accepted") {
        const delivery = deliveryOf(existing);
        return acknowledgeable(delivery) ? { outcome: "replayed", delivery } : pending;
      }
      if (!released) return { outcome: "deferred", reason: "stopped" };
      if (gate.workspace !== "ready") return { outcome: "deferred", reason: "workspace-missing" };
      if (existing !== undefined) {
        if (sideWaits(existing)) return { outcome: "deferred", reason: "missing-grant" };
        return acknowledgeable(deliveryOf(existing)) ? existing : pending;
      }

      if (![input.factoryId, input.revisionId].every(isText)) {
        return { outcome: "refused", reason: "invalid-receipt" };
      }
      const revision = db
        .prepare("SELECT * FROM factory_revision WHERE revision_id = ? AND factory_id = ?")
        .get(input.revisionId, input.factoryId);
      if (revision === undefined) return { outcome: "deferred", reason: "revision-pending" };
      if (!acknowledgeable(revisionOf(revision))) {
        return { outcome: "refused", reason: "invalid-target" };
      }
      const CONVERSATION =
        "SELECT conversation_id, storage_id, native_conversation_id FROM factory_conversation WHERE factory_id = ? AND role = ? AND reservation_id = ?";
      let conversation = db
        .prepare(CONVERSATION)
        .get(input.factoryId, target.role, target.reservationId);
      // A side's opener is its earliest delivery, so a receipt saved before it keeps the answer it had then.
      if (
        target.role === "side" &&
        conversation !== undefined &&
        db
          .prepare(
            "SELECT 1 FROM factory_delivery WHERE conversation_id = ? AND sequence < ? LIMIT 1",
          )
          .get(String(conversation.conversation_id), input.sequence) === undefined
      ) {
        return input.actor.kind === "schedule"
          ? { outcome: "deferred", reason: "missing-grant" }
          : { outcome: "refused", reason: "invalid-target" };
      }
      if (
        target.role === "side" &&
        (conversation === undefined || conversation.native_conversation_id === null)
      ) {
        // Only the reserving occurrence can finish binding this side after a deferral or lost reply.
        if (input.actor.kind === "schedule" && !allocatesSide)
          return { outcome: "deferred", reason: "missing-grant" };
        if (conversation !== undefined) return { outcome: "deferred", reason: "side-pending" };
        if (!allocatesSide) return { outcome: "refused", reason: "invalid-target" };
      }
      if (conversation === undefined) {
        conversation = db
          .prepare(
            "INSERT INTO factory_conversation VALUES (?, ?, ?, ?, ?, NULL) RETURNING conversation_id, storage_id",
          )
          .get(
            NodeCrypto.randomUUID(),
            input.factoryId,
            target.role,
            target.reservationId,
            writer.storageId,
          )!;
      }
      if (conversation.storage_id !== writer.storageId) {
        return { outcome: "refused", reason: "wrong-target" };
      }
      // Persist the reservation and IDs before any native work, so replay reuses them.
      const conversationId = String(conversation.conversation_id);
      const deliveryId = NodeCrypto.randomUUID();
      const nativeDigest = proofDigestOf(input, target, conversationId, deliveryId);
      db.prepare(
        `INSERT INTO factory_delivery VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, NULL)`,
      ).run(
        deliveryId,
        input.environmentId,
        input.sourceNamespace,
        input.requestId,
        input.receiptId,
        input.sequence,
        fingerprint,
        nativeDigest,
        input.revisionId,
        conversationId,
        nativeRequestKeyOf(deliveryId),
      );
      return db.prepare(`${DELIVERY} WHERE delivery_id = ?`).get(deliveryId)!;
    });
    if (reserved === null) return stale;
    if (typeof reserved.outcome === "string") return reserved as FactoryDeliveryResult;

    // Once reserved, this or an earlier attempt, or a duplicate caller, may have admitted the key. So only a request
    // the writer refuses as unsupported is a final refusal; an unconfirmed or contradicted admission waits.
    const deliveryId = String(reserved.delivery_id);
    if (writer.storageId !== reserved.storage_id) return pending;
    const turn = turnFor(reserved, input, gate.recheck);
    let placed: Placed;
    try {
      holdsLease();
      turn.checkLive();
      placed = turn.prove(await writer.deliver(turn.request, turn.check));
    } catch (cause) {
      const result = failure(cause, deliveryId);
      return result.outcome === "refused" && result.reason !== "unsupported" ? pending : result;
    }

    const committed = mutate((): FactoryDeliveryResult => {
      const row = db.prepare(`${DELIVERY} WHERE delivery_id = ?`).get(deliveryId)!;
      if (turn.contradicts(row, placed) !== null) return pending;
      if (row.state === "accepted") return { outcome: "replayed", delivery: deliveryOf(row) };
      accept(row, placed);
      return {
        outcome: "accepted",
        delivery: deliveryOf(db.prepare(`${DELIVERY} WHERE delivery_id = ?`).get(deliveryId)!),
      };
    });
    return committed ?? stale;
  }

  /**
   * Passive, also under a Stop: reads one saved receipt's delivery and native admission through the single writer for
   * a reader of exactly that instance, factory and receipt. It writes nothing to the catalog or the native store.
   */
  async function lookupReceipt(
    saved: FactorySavedInput,
    authority: () => FactoryLookupGrant | null,
  ): Promise<FactoryLookupResult> {
    const checked = validate(saved);
    if (checked.outcome !== undefined) return checked;
    const { input } = checked;
    const recheck = () => {
      const grant = authority();
      return grant?.operation === "lookupReceipt" &&
        grant.instanceId === instanceId &&
        grant.factoryId === input.factoryId &&
        grant.receiptId === input.receiptId
        ? null
        : ("missing-grant" as const);
    };
    if (recheck() !== null) return { outcome: "deferred", reason: "missing-grant" };
    return observe(checked, recheck);
  }

  /**
   * One receipt's delivery and native admission, read through the single writer with no lock held across the wait.
   * With an inherited claim, the same checks then record a proven reserved admission in the accept commit.
   */
  async function observe(
    { input, target, fingerprint }: Checked,
    recheck: FactoryDeliveryGate["recheck"],
    inherited?: ReturnType<typeof find>,
  ): Promise<FactoryLookupResult> {
    const found = inherited ?? view(() => find(input, fingerprint));
    if (found === null) return stale;
    const row = found.existing;
    const inScope = (value: Row | undefined) =>
      value?.factory_id === input.factoryId && value.receipt_id === input.receiptId;
    if (found.conflict !== null) return inScope(row) ? found.conflict : { outcome: "conflict" };
    if (row === undefined) return { outcome: "absent", deliveryId: null };
    const deliveryId = String(row.delivery_id);
    const matches = (value: Row) =>
      inScope(value) &&
      value.bound_factory_id === input.factoryId &&
      (value.state !== "accepted" ||
        value.bound_conversation_id === value.native_conversation_id) &&
      value.revision_id === input.revisionId &&
      value.role === target.role &&
      value.reservation_id === target.reservationId &&
      value.sequence === input.sequence &&
      value.environment_id === input.environmentId &&
      value.source_namespace === input.sourceNamespace &&
      value.request_id === input.requestId &&
      value.fingerprint === fingerprint &&
      value.native_request_id === nativeRequestKeyOf(deliveryId) &&
      value.native_digest ===
        proofDigestOf(input, target, String(value.conversation_id), deliveryId);
    if (!inScope(row)) return { outcome: "refused", reason: "ambiguous" };
    if (row.storage_id !== writer.storageId) {
      return { outcome: "refused", reason: "wrong-target", deliveryId };
    }
    if (!matches(row)) return { outcome: "refused", reason: "ambiguous", deliveryId };
    if (!acknowledgeable(deliveryOf(row))) return pending;
    const turn = turnFor(row, input, recheck);
    let placed: (Placed & { inputStatus: typeof NativeObservation.Type.inputStatus }) | undefined;
    try {
      const value = await writer.lookup(turn.request, turn.check);
      if (value !== undefined) {
        const observed = Option.getOrUndefined(decodeObservation(value));
        if (observed === undefined) throw new FactoryNativeRefusal({ reason: "ambiguous" });
        placed = { ...turn.prove(observed.record), inputStatus: observed.inputStatus };
      }
    } catch (cause) {
      return failure(cause, deliveryId);
    }
    const late = recheck();
    if (late !== null) return { outcome: "deferred", reason: late };
    const adopt = inherited !== undefined && row.state === "reserved" && placed !== undefined;
    const settled = (adopt ? mutate : view)((): FactoryLookupResult => {
      const live = db.prepare(`${DELIVERY} WHERE delivery_id = ?`).get(deliveryId);
      if (
        !live ||
        !matches(live) ||
        (row.state === "accepted" && live.state !== "accepted") ||
        live.storage_id !== row.storage_id ||
        live.conversation_id !== row.conversation_id
      )
        return { outcome: "refused", reason: "ambiguous" };
      if (placed === undefined) {
        return live.state === "accepted" ||
          (live.bound_conversation_id !== null && live.bound_conversation_id !== turn.boundId())
          ? { outcome: "refused", reason: "ambiguous", deliveryId }
          : { outcome: "absent", deliveryId };
      }
      const contradicted = turn.contradicts(live, placed);
      if (contradicted !== null) return contradicted;
      if (adopt && live.state !== "accepted") accept(live, placed);
      return {
        outcome: "found",
        inputStatus: placed.inputStatus,
        state: live.state === "accepted" ? "accepted" : "reserved",
        delivery: deliveryOf({
          ...live,
          native_conversation_id: placed.nativeConversationId,
          native_submission_id: placed.nativeSubmissionId,
        }),
      };
    });
    return settled ?? stale;
  }

  /**
   * Passive and inert: compares every surviving binding and admission of the writer's store with this catalog in both
   * directions, before any new reservation. The caller keeps both quiescent: the store opened paused with nothing woken,
   * and no delivery or lookup on this handle meanwhile. Reads at most `limit` rows of each table, before and after the
   * native read, and refuses if they changed. Writes, reserves, wakes and calls nothing.
   */
  async function compare(options: { readonly limit: number }): Promise<
    | Exclude<FactoryNativeComparison, FactoryNativeMatch>
    | {
        readonly comparison: FactoryNativeMatch;
        readonly deliveries: readonly Row[];
        readonly logical: ReadonlyMap<unknown, Row>;
        readonly admitted: ReadonlySet<unknown>;
      }
  > {
    const { limit } = options;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid Factory comparison");
    const refused = (reason: Extract<FactoryNativeComparison, { outcome: "refused" }>["reason"]) =>
      ({ outcome: "refused", reason }) as const;
    const snapshot = () =>
      view(
        () =>
          [
            db.prepare("SELECT * FROM factory_conversation ORDER BY rowid LIMIT ?").all(limit + 1),
            db
              .prepare(`SELECT d.*, r.factory_id AS revision_factory_id,
                          r.project_id AS revision_project_id, r.workspace_ref AS revision_workspace_ref
                        FROM factory_delivery d LEFT JOIN factory_revision r USING (revision_id)
                        ORDER BY d.rowid LIMIT ?`)
              .all(limit + 1),
          ] as const,
      );
    const before = snapshot();
    if (before === null) return stale;
    if (before.some((rows) => rows.length > limit)) return refused("exhausted");
    if (writer.survey === undefined) return refused("unsupported");
    let read;
    try {
      read = await writer.survey({ storageId: writer.storageId });
    } catch (cause) {
      if (!isNativeRefusal(cause)) throw cause;
      read = cause;
    }
    const after = snapshot();
    if (after === null) return stale;
    if (JSON.stringify(after) !== JSON.stringify(before)) return refused("changed");
    if (isNativeRefusal(read))
      return refused(read.reason === "ambiguous" ? "unproven" : read.reason);
    const survey = Option.getOrUndefined(decodeSurvey(read));
    if (survey === undefined) return refused("unproven");
    const [conversations, deliveries] = before;
    if (conversations.some((row) => row.storage_id !== writer.storageId)) {
      return refused("wrong-target");
    }
    const logical = new Map(conversations.map((row) => [row.conversation_id, row]));
    const sameTarget = (target: FactoryNativeTarget, row: Row | undefined) =>
      JSON.stringify(target) ===
      JSON.stringify({
        storageId: writer.storageId,
        instanceId,
        factoryId: row?.factory_id,
        role: row?.role,
        reservationId: row?.reservation_id,
        conversationId: row?.conversation_id,
      });
    const bound = new Map<unknown, number>();
    const nativeIds = new Set<number>();
    for (const { nativeConversationId, target } of survey.bindings) {
      const row = logical.get(target.conversationId);
      if (row === undefined) return refused("native-only");
      if (
        !sameTarget(target, row) ||
        bound.has(row.conversation_id) ||
        nativeIds.has(nativeConversationId) ||
        (row.native_conversation_id !== null && row.native_conversation_id !== nativeConversationId)
      ) {
        return refused("mismatch");
      }
      nativeIds.add(nativeConversationId);
      bound.set(row.conversation_id, nativeConversationId);
    }
    // A conversation is mapped only once an admission on it was acknowledged, so its binding must survive.
    if (
      conversations.some(
        (row) => row.native_conversation_id !== null && !bound.has(row.conversation_id),
      )
    ) {
      return refused("catalog-only");
    }
    for (const row of deliveries) {
      const conversation = logical.get(row.conversation_id);
      if (
        !conversation ||
        conversation.factory_id !== row.revision_factory_id ||
        typeof row.delivery_id !== "string" ||
        row.delivery_id.length === 0 ||
        row.native_request_id !== nativeRequestKeyOf(row.delivery_id) ||
        (row.state === "accepted"
          ? conversation.native_conversation_id === null
          : row.state !== "reserved" ||
            row.native_conversation_id !== null ||
            row.native_submission_id !== null)
      )
        return refused("mismatch");
    }
    const byId = new Map(deliveries.map((row) => [row.delivery_id, row]));
    const admitted = new Set<unknown>();
    const submissions = new Set<string>();
    let lostReplies = 0;
    for (const { nativeConversationId, nativeSubmissionId, claim } of survey.admissions) {
      const submission = `${nativeConversationId}:${nativeSubmissionId}`;
      const row = byId.get(claim.deliveryId);
      if (row === undefined) return refused("native-only");
      if (
        admitted.has(row.delivery_id) ||
        submissions.has(submission) ||
        !sameTarget(claim.target, logical.get(row.conversation_id)) ||
        bound.get(row.conversation_id) !== nativeConversationId ||
        row.receipt_id !== claim.receiptId ||
        row.revision_id !== claim.revisionId ||
        row.native_request_id !== claim.requestKey ||
        row.native_digest !== claim.digest ||
        (row.state === "accepted" &&
          (row.native_conversation_id !== nativeConversationId ||
            row.native_submission_id !== nativeSubmissionId))
      ) {
        return refused("mismatch");
      }
      admitted.add(row.delivery_id);
      submissions.add(submission);
      if (row.state === "reserved") lostReplies++;
    }
    const missing = deliveries.filter((row) => !admitted.has(row.delivery_id));
    if (missing.some((row) => row.state !== "reserved")) return refused("catalog-only");
    const waiting = missing.map((row) => String(row.delivery_id));
    const comparison: FactoryNativeMatch = {
      outcome: waiting.length === 0 ? "matched" : "wait",
      waiting,
      bindings: survey.bindings.length,
      admissions: survey.admissions.length,
      lostReplies,
      reads: survey.reads,
    };
    return { comparison, deliveries, logical, admitted };
  }

  async function compareNative(options: {
    readonly limit: number;
  }): Promise<FactoryNativeComparison> {
    const compared = await compare(options);
    return "comparison" in compared ? compared.comparison : compared;
  }

  /**
   * `compareNative` for a later custody reader, with no second read: on success, one detached fact per surviving
   * delivery of the same snapshot, by strictly increasing receipt sequence. `admitted` comes from this comparison's
   * verified native admissions alone. A row no reader could use refuses `mismatch`; every refusal carries no facts.
   */
  async function compareForCustody(options: {
    readonly limit: number;
  }): Promise<FactoryCustodyComparison> {
    const compared = await compare(options);
    if (!("comparison" in compared)) return compared;
    const { comparison, deliveries, logical, admitted } = compared;
    const mismatch = { outcome: "refused", reason: "mismatch" } as const;
    const facts: FactoryCatalogDeliveryFact[] = [];
    // `compare` already tied each row's state and native IDs to its conversation and admission.
    for (const row of deliveries.toSorted((a, b) => Number(a.sequence) - Number(b.sequence))) {
      const conversation = logical.get(row.conversation_id);
      const fact = Option.getOrUndefined(
        decodeDeliveryFact({
          sequence: row.sequence,
          receiptId: row.receipt_id,
          deliveryId: row.delivery_id,
          environmentId: row.environment_id,
          sourceNamespace: row.source_namespace,
          requestId: row.request_id,
          reservationDigest: row.fingerprint,
          nativeDigest: row.native_digest,
          state: row.state,
          admitted: admitted.has(row.delivery_id),
          delivery: {
            factoryId: row.revision_factory_id,
            revisionId: row.revision_id,
            projectId: row.revision_project_id,
            workspaceRef: row.revision_workspace_ref,
            role: conversation?.role,
            reservationId: conversation?.reservation_id,
            conversationId: row.conversation_id,
            storageId: conversation?.storage_id,
            nativeRequestId: row.native_request_id,
            nativeConversationId: row.native_conversation_id,
            nativeSubmissionId: row.native_submission_id,
          },
        }),
      );
      if (
        fact === undefined ||
        !acknowledgeable(fact.delivery) ||
        fact.sequence <= (facts.at(-1)?.sequence ?? 0)
      )
        return mismatch;
      facts.push(fact);
    }
    return { outcome: "compared", comparison, facts };
  }

  /**
   * Raises this owner's stored mark to a later `continuityOf` verdict from that exact mark, for an observed Stop,
   * Resume or new prefix; never on submit, delivery or a native commit. An equal mark writes nothing.
   */
  const advance = (observation: ControlContinuity) => {
    const seen = verdictOf(observation, instanceId, self.intakeIncarnation);
    holdsLease();
    return transaction(() => {
      if (!owns()) throw new FactoryCatalogError({ code: "stale-owner" });
      const stored = storedMark(readMeta(db)!);
      if (!continues(stored, seen)) throw catalogError("control-unproven");
      // T3 adopted a later owner after this mark.
      if (!names(seen.latest)) throw new FactoryCatalogError({ code: "stale-owner" });
      if (sameMark(stored, seen.latest)) return { outcome: "unchanged" as const, mark: stored };
      db.prepare("UPDATE factory_catalog_meta SET mark_sequence = ?, mark_digest = ?").run(
        seen.latest.sequence,
        seen.latest.digest,
      );
      return { outcome: "advanced" as const, mark: seen.latest };
    });
  };

  function inspect() {
    holdsLease();
    return transaction(() => {
      if (!owns()) throw new FactoryCatalogError({ code: "stale-owner" });
      const nullable = (value: NodeSqlite.SQLOutputValue | undefined) =>
        value === null || value === undefined ? null : Number(value);
      return {
        instanceId,
        ...self,
        revisions: db
          .prepare("SELECT * FROM factory_revision ORDER BY factory_id, number")
          .all()
          .map(revisionOf),
        conversations: db
          .prepare("SELECT * FROM factory_conversation ORDER BY rowid")
          .all()
          .map((row) => ({
            conversationId: String(row.conversation_id),
            factoryId: String(row.factory_id),
            role: row.role as FactoryRole,
            reservationId: String(row.reservation_id),
            storageId: String(row.storage_id),
            nativeConversationId: nullable(row.native_conversation_id),
          })),
        deliveries: db
          .prepare("SELECT * FROM factory_delivery ORDER BY rowid")
          .all()
          .map((row) => ({
            deliveryId: String(row.delivery_id),
            environmentId: String(row.environment_id),
            sourceNamespace: String(row.source_namespace),
            requestId: String(row.request_id),
            receiptId: String(row.receipt_id),
            sequence: Number(row.sequence),
            revisionId: String(row.revision_id),
            conversationId: String(row.conversation_id),
            nativeRequestId: String(row.native_request_id),
            state: String(row.state),
            nativeConversationId: nullable(row.native_conversation_id),
            nativeSubmissionId: nullable(row.native_submission_id),
          })),
      };
    }, "BEGIN");
  }

  const close = () => {
    if (db.isOpen) db.close();
  };
  return {
    define,
    deliver,
    lookupReceipt,
    compareNative,
    compareForCustody,
    advance,
    inspect,
    close,
    [Symbol.dispose]: close,
  };
}
