// @effect-diagnostics nodeBuiltinImport:off - The private v2 intake/control file proof, shared by T3 and the Factory daemon; synchronous inside the caller's transaction.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import { FactoryNativeSlot, factoryTargetOf } from "@t3tools/contracts/factoryProtocol";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const Actor = Schema.Struct({
  kind: Schema.Literals(["person", "schedule", "agent"]),
  id: Schema.String,
});

export type Row = Record<string, NodeSqlite.SQLOutputValue>;

// SQLite replaces lone surrogates with U+FFFD, which would alias distinct keys or change a saved body.
export function requireSqlText(...values: string[]) {
  if (values.some((value) => !value.isWellFormed()))
    throw new Error("Invalid Unicode in Factory input");
}

/** An identity that names something to hold, resolve or release: well-formed and not blank. */
export function requireIdentity(...values: string[]) {
  requireSqlText(...values);
  if (values.some((value) => value.trim() === "")) throw new Error("Blank Factory identity");
}

/** Closed copies are probed immutably. On a live open SQLite may recover a journal before refusal. */
export class FactoryIntakeFileRefusal extends Schema.TaggedError<FactoryIntakeFileRefusal>()(
  "FactoryIntakeFileRefusal",
  {
    reason: Schema.Literals([
      "foreign",
      "unknown-version",
      "upgrade-required",
      "incomplete",
      "inconsistent",
      "target-exists",
    ]),
  },
) {}
const refuse = (reason: FactoryIntakeFileRefusal["reason"]) =>
  new FactoryIntakeFileRefusal({ reason });

export const APPLICATION_ID = 0x54334649; // T3FI
export const CONTROL_VERSION = 2;

// Receipts, Stops, owner adoptions, resolutions, open observations and releases share one
// per-instance sequence. A Stop is immutable, with a later resolution or release.
// The instance holds while last_generation > released_generation. Claims, readiness, accounting
// and interruption decisions consume no sequence. Each interrupted run names its pass's sequence.
export const V2_SCHEMA = `
CREATE TABLE factory_intake_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  store_incarnation TEXT NOT NULL CHECK (length(store_incarnation) > 0)
) STRICT;
CREATE TABLE factory_intake_instance (
  instance_id TEXT PRIMARY KEY NOT NULL,
  last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0),
  last_generation INTEGER NOT NULL CHECK (last_generation >= 0),
  released_generation INTEGER NOT NULL
    CHECK (released_generation >= 0 AND released_generation <= last_generation),
  owner_ordinal INTEGER NOT NULL CHECK (owner_ordinal >= 0),
  owner_epoch TEXT,
  CHECK ((owner_ordinal = 0) = (owner_epoch IS NULL))
) STRICT;
CREATE TABLE factory_intake_receipt (
  receipt_id TEXT PRIMARY KEY NOT NULL,
  environment_id TEXT NOT NULL,
  source_namespace TEXT NOT NULL,
  request_id TEXT NOT NULL,
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  fingerprint TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  body TEXT NOT NULL,
  release_eligible INTEGER NOT NULL CHECK (release_eligible IN (0, 1)),
  held_by_generation INTEGER CHECK (held_by_generation > 0),
  UNIQUE (environment_id, source_namespace, request_id),
  UNIQUE (instance_id, sequence)
) STRICT;
CREATE TABLE factory_intake_envelope (
  receipt_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_intake_receipt(receipt_id),
  delivery_state TEXT NOT NULL
) STRICT;
CREATE TABLE factory_intake_stop (
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  stop_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('person', 'schedule', 'agent')),
  actor_id TEXT NOT NULL,
  PRIMARY KEY (instance_id, stop_id),
  UNIQUE (instance_id, generation),
  UNIQUE (instance_id, sequence)
) STRICT;
CREATE TABLE factory_intake_owner (
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  epoch TEXT NOT NULL CHECK (length(epoch) > 0),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  PRIMARY KEY (instance_id, ordinal),
  UNIQUE (instance_id, epoch),
  UNIQUE (instance_id, sequence)
) STRICT;
CREATE TABLE factory_intake_resolution (
  instance_id TEXT NOT NULL,
  stop_id TEXT NOT NULL,
  owner_ordinal INTEGER NOT NULL,
  evidence_json TEXT NOT NULL,
  runs_digest TEXT NOT NULL CHECK (length(runs_digest) = 64),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  PRIMARY KEY (instance_id, stop_id, owner_ordinal),
  UNIQUE (instance_id, sequence),
  FOREIGN KEY (instance_id, stop_id) REFERENCES factory_intake_stop(instance_id, stop_id),
  FOREIGN KEY (instance_id, owner_ordinal) REFERENCES factory_intake_owner(instance_id, ordinal)
) STRICT;
CREATE TABLE factory_intake_observation (
  instance_id TEXT NOT NULL,
  owner_ordinal INTEGER NOT NULL,
  observation_id TEXT NOT NULL CHECK (length(observation_id) > 0),
  runs_digest TEXT NOT NULL CHECK (length(runs_digest) = 64),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  PRIMARY KEY (instance_id, owner_ordinal, observation_id),
  UNIQUE (instance_id, sequence),
  FOREIGN KEY (instance_id, owner_ordinal) REFERENCES factory_intake_owner(instance_id, ordinal)
) STRICT;
CREATE TABLE factory_intake_release (
  instance_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  stop_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  owner_ordinal INTEGER NOT NULL,
  release_key TEXT NOT NULL UNIQUE,
  authority_json TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  PRIMARY KEY (instance_id, release_id),
  UNIQUE (instance_id, stop_id),
  UNIQUE (instance_id, generation),
  UNIQUE (instance_id, sequence),
  FOREIGN KEY (instance_id, stop_id, owner_ordinal)
    REFERENCES factory_intake_resolution(instance_id, stop_id, owner_ordinal)
) STRICT;
CREATE TABLE factory_intake_delivery (
  receipt_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_intake_receipt(receipt_id),
  state TEXT NOT NULL CHECK (state IN ('claimed', 'acknowledged', 'refused')),
  claim_owner_ordinal INTEGER NOT NULL CHECK (claim_owner_ordinal > 0),
  outcome_owner_ordinal INTEGER CHECK (outcome_owner_ordinal >= claim_owner_ordinal),
  outcome_json TEXT,
  CHECK ((state = 'claimed') = (outcome_owner_ordinal IS NULL)),
  CHECK ((outcome_owner_ordinal IS NULL) = (outcome_json IS NULL))
) STRICT;
CREATE TABLE factory_intake_readiness (
  instance_id TEXT NOT NULL,
  owner_ordinal INTEGER NOT NULL CHECK (owner_ordinal > 0),
  storage_id TEXT NOT NULL CHECK (length(trim(storage_id)) > 0),
  PRIMARY KEY (instance_id, owner_ordinal),
  FOREIGN KEY (instance_id, owner_ordinal) REFERENCES factory_intake_owner(instance_id, ordinal)
) STRICT;
CREATE TABLE factory_intake_run_store (
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  storage_id TEXT NOT NULL CHECK (length(storage_id) > 0),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  PRIMARY KEY (instance_id, storage_id)
) STRICT;
CREATE TABLE factory_intake_run (
  instance_id TEXT NOT NULL,
  storage_id TEXT NOT NULL,
  conversation_id INTEGER NOT NULL CHECK (conversation_id > 0),
  task_id INTEGER NOT NULL CHECK (task_id >= 0),
  first_entry INTEGER NOT NULL CHECK (first_entry >= 0),
  core_json TEXT NOT NULL,
  PRIMARY KEY (instance_id, storage_id, conversation_id, task_id, first_entry),
  FOREIGN KEY (instance_id, storage_id) REFERENCES factory_intake_run_store(instance_id, storage_id)
) STRICT;
CREATE TABLE factory_intake_run_receipt (
  receipt_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_intake_receipt(receipt_id),
  instance_id TEXT NOT NULL,
  storage_id TEXT NOT NULL,
  conversation_id INTEGER NOT NULL,
  task_id INTEGER NOT NULL,
  first_entry INTEGER NOT NULL,
  FOREIGN KEY (instance_id, storage_id, conversation_id, task_id, first_entry)
    REFERENCES factory_intake_run(instance_id, storage_id, conversation_id, task_id, first_entry)
) STRICT;
CREATE TABLE factory_intake_run_sighting (
  instance_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  storage_id TEXT NOT NULL,
  conversation_id INTEGER NOT NULL,
  task_id INTEGER NOT NULL,
  first_entry INTEGER NOT NULL,
  PRIMARY KEY (instance_id, sequence, storage_id, conversation_id, task_id, first_entry),
  FOREIGN KEY (instance_id, storage_id, conversation_id, task_id, first_entry)
    REFERENCES factory_intake_run(instance_id, storage_id, conversation_id, task_id, first_entry)
) STRICT;
CREATE TABLE factory_intake_interruption_decision (
  receipt_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_intake_run_receipt(receipt_id),
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  decision_id TEXT NOT NULL CHECK (length(decision_id) > 0),
  choice TEXT NOT NULL CHECK (choice IN ('repeat', 'leave')),
  authority_json TEXT NOT NULL,
  repeat_receipt_id TEXT UNIQUE REFERENCES factory_intake_receipt(receipt_id),
  CHECK ((choice = 'repeat') = (repeat_receipt_id IS NOT NULL)),
  UNIQUE (instance_id, decision_id)
) STRICT;
CREATE TABLE factory_intake_cancellation (
  receipt_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_intake_receipt(receipt_id),
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  cancel_id TEXT NOT NULL CHECK (length(cancel_id) > 0),
  authority_json TEXT NOT NULL,
  UNIQUE (instance_id, cancel_id)
) STRICT;
CREATE TABLE factory_accounting_attempt (
  attempt_id TEXT PRIMARY KEY,
  receipt_id TEXT NOT NULL REFERENCES factory_intake_receipt(receipt_id),
  receipt_fingerprint TEXT NOT NULL,
  native_key TEXT NOT NULL UNIQUE,
  store_id TEXT NOT NULL,
  binding_json TEXT NOT NULL,
  prior_attempt_id TEXT UNIQUE REFERENCES factory_accounting_attempt(attempt_id),
  link_json TEXT,
  identified_at INTEGER NOT NULL,
  identification_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('identified', 'reserved', 'closed', 'uncertain', 'settled', 'not-sent', 'withdrawn')),
  payer_key TEXT,
  grant_ref TEXT,
  reservation_json TEXT,
  close_id TEXT,
  close_reason TEXT,
  closed_at INTEGER,
  settlement_json TEXT,
  assignment_json TEXT,
  assigned_at INTEGER,
  assignment_digest TEXT,
  CHECK ((assignment_json IS NULL) = (assigned_at IS NULL) AND (assigned_at IS NULL) = (assignment_digest IS NULL)),
  CHECK (reservation_json IS NULL OR assignment_json IS NOT NULL),
  CHECK ((prior_attempt_id IS NULL) = (link_json IS NULL)),
  CHECK ((state IN ('identified', 'withdrawn')) = (reservation_json IS NULL)),
  CHECK ((reservation_json IS NULL) = (payer_key IS NULL)),
  CHECK ((state = 'settled') = (settlement_json IS NOT NULL)),
  CHECK ((close_id IS NULL) = (closed_at IS NULL)),
  CHECK (state NOT IN ('closed', 'uncertain', 'not-sent') OR close_id IS NOT NULL)
) STRICT;
CREATE INDEX factory_accounting_attempt_payer ON factory_accounting_attempt (payer_key);
CREATE INDEX factory_accounting_attempt_receipt ON factory_accounting_attempt (receipt_id);
CREATE UNIQUE INDEX factory_accounting_attempt_slot ON factory_accounting_attempt (json_remove(native_key, '$[2]'));
CREATE TABLE factory_accounting_conflict (
  attempt_id TEXT NOT NULL REFERENCES factory_accounting_attempt(attempt_id),
  evidence_json TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, evidence_json)
) STRICT;
CREATE TABLE factory_accounting_policy (
  policy_id TEXT PRIMARY KEY,
  payer_key TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  revision INTEGER NOT NULL UNIQUE
) STRICT;
CREATE INDEX factory_accounting_policy_payer ON factory_accounting_policy (payer_key, revision);
CREATE TABLE factory_accounting_revocation (grant_ref TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL) STRICT;
`;

// The exact catalog a schema produces, taken from SQLite itself so its text normalization matches.
const shapes = new Map<string, string>();
const shapeQuery = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name";
const expectedShape = (ddl: string) => {
  let shape = shapes.get(ddl);
  if (shape === undefined) {
    const scratch = new NodeSqlite.DatabaseSync(":memory:");
    try {
      scratch.exec(ddl);
      shape = JSON.stringify(scratch.prepare(shapeQuery).all());
    } finally {
      scratch.close();
    }
    shapes.set(ddl, shape);
  }
  return shape;
};
export const requireShape = (db: NodeSqlite.DatabaseSync, ddl: string) => {
  if (JSON.stringify(db.prepare(shapeQuery).all()) !== expectedShape(ddl))
    throw refuse("incomplete");
};

const pragma = (db: NodeSqlite.DatabaseSync, name: string) =>
  (db.prepare(`PRAGMA ${name}`).get() as Row)[name];

/** Classifies an open file inside a transaction. A v2 file must match the schema exactly. */
export function fileVersion(db: NodeSqlite.DatabaseSync): "empty" | 1 | 2 {
  const applicationId = pragma(db, "application_id");
  const version = pragma(db, "user_version");
  if (applicationId === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema").get()) {
    // SQLite can report an empty catalog for a short, non-database file.
    const path = db.location();
    if (path === null || NodeFS.statSync(path).size !== 0) throw refuse("foreign");
    return "empty";
  }
  if (applicationId !== APPLICATION_ID) throw refuse("foreign");
  if (version === 1) return 1;
  if (version !== CONTROL_VERSION) throw refuse("unknown-version");
  requireShape(db, V2_SCHEMA);
  const meta = db.prepare("SELECT store_incarnation FROM factory_intake_meta").all();
  if (meta.length !== 1 || !isText(meta[0]?.store_incarnation)) throw refuse("inconsistent");
  return CONTROL_VERSION;
}

export interface OpenedFile {
  readonly identity: string;
  readonly storeIncarnation: string;
  /** The schema cookie at the last exact catalog check; unset until the first operation. */
  schemaVersion?: unknown;
}

/** Identifies the file now at `path`; a replaced or restored file is a different one. */
export function fileIdentity(path: string) {
  const stat = NodeFS.statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? "missing" : `${stat.dev}:${stat.ino}`;
}

/**
 * Re-proves, inside an operation's own transaction, that the handle still has the exact file it
 * opened. The full catalog is compared again only after its schema cookie moved.
 */
export function requireOpenedFile(db: NodeSqlite.DatabaseSync, path: string, file: OpenedFile) {
  if (file.identity === "missing" || fileIdentity(path) !== file.identity)
    throw refuse("inconsistent");
  if (pragma(db, "application_id") !== APPLICATION_ID) throw refuse("foreign");
  const version = pragma(db, "user_version");
  if (version !== CONTROL_VERSION)
    throw refuse(version === 1 ? "upgrade-required" : "unknown-version");
  const schemaVersion = pragma(db, "schema_version");
  if (schemaVersion !== file.schemaVersion) {
    requireShape(db, V2_SCHEMA);
    file.schemaVersion = schemaVersion;
  }
  const meta = db.prepare("SELECT store_incarnation FROM factory_intake_meta").all();
  if (meta.length !== 1 || meta[0]?.store_incarnation !== file.storeIncarnation)
    throw refuse("inconsistent");
}

/** A persisted identity: well-formed and not blank, as `requireIdentity` demands on write. */
export const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.isWellFormed();
export const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export type DispatchWaitCategory = "sign-in" | "grant" | "quota";
const WAITS: Readonly<Record<string, DispatchWaitCategory>> = {
  "sign-in-required": "sign-in",
  "account-changed": "sign-in",
  "grant-missing": "grant",
  "grant-revoked": "grant",
  "grant-expired": "grant",
  "grant-mismatch": "grant",
  "no-grant": "grant",
  "quota-exhausted": "quota",
  "quota-unknown": "quota",
};
/** Why an unclaimed receipt waits for its account; only an own key of the table matches. */
export const waitCategoryOf = (reason: unknown): DispatchWaitCategory | undefined =>
  typeof reason === "string" && Object.hasOwn(WAITS, reason) ? WAITS[reason] : undefined;

// SQLite length(trim(storage_id)) stops at the first NUL. Keep embedded NULs distinct.
export const isStorageId = (id: unknown): id is string =>
  isText(id) && !id.trimStart().startsWith("\0");

/**
 * The store the owner's recorded comparison covered, or `undefined` before it is recorded: one primary-key read inside
 * the caller's transaction. A malformed record throws.
 */
export function readinessOf(db: NodeSqlite.DatabaseSync, instanceId: string, ownerOrdinal: number) {
  const row = db
    .prepare(
      "SELECT storage_id FROM factory_intake_readiness WHERE instance_id = ? AND owner_ordinal = ?",
    )
    .get(instanceId, ownerOrdinal);
  if (row === undefined) return undefined;
  if (!isStorageId(row.storage_id)) throw new Error("Inconsistent Factory readiness");
  return row.storage_id;
}

export const Text = Schema.String.check(Schema.isMinLength(1));
export const Ordinal = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** The exact owner a native fact came from. Production proof of it arrives with the transport. */
export const OwnerProof = Schema.Struct({
  storeIncarnation: Text,
  instanceId: Schema.String,
  epoch: Text,
  ordinal: Ordinal,
});

/** Settled tasks, or verified absence of work, for one exact Stop. A disconnect is neither. */
export const StopEvidence = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("settled"),
    owner: OwnerProof,
    stopId: Schema.String,
    generation: Ordinal,
    settledTaskIds: Schema.Array(Text).check(Schema.isMinLength(1)),
  }),
  Schema.Struct({
    kind: Schema.Literal("absent"),
    owner: OwnerProof,
    stopId: Schema.String,
    generation: Ordinal,
  }),
]);
const decodeEvidence = Schema.decodeUnknownSync(StopEvidence);

/** A verified person's Resume. Schedules and agents cannot be expressed. */
export const ResumeAuthority = Schema.Struct({
  kind: Schema.Literal("person"),
  actorId: Text,
  sessionId: Text,
});
const decodeAuthority = Schema.decodeUnknownSync(ResumeAuthority);
const decodeActor = Schema.decodeUnknownSync(Actor);

// Writes and reads share these, so a stored row is authority only in the exact form a write made.
export const actorOf = (input: unknown) => {
  const actor = decodeActor(input);
  requireIdentity(actor.id);
  return actor;
};
export const authorityOf = (input: unknown) => {
  const authority = decodeAuthority(input);
  requireIdentity(authority.actorId, authority.sessionId);
  return authority;
};
// Settled tasks are a set; one canonical form makes a reordered retry the same evidence.
export const canonicalEvidence = (input: unknown): typeof StopEvidence.Type => {
  const evidence = decodeEvidence(input);
  const { owner } = evidence;
  const tasks = evidence.kind === "settled" ? evidence.settledTaskIds : [];
  requireIdentity(evidence.stopId, owner.storeIncarnation, owner.instanceId, owner.epoch, ...tasks);
  return evidence.kind === "settled"
    ? { ...evidence, settledTaskIds: [...new Set(tasks)].toSorted() }
    : evidence;
};
export const releaseKeyOf = (
  storeIncarnation: string,
  instanceId: string,
  stopId: string,
  generation: number,
) =>
  `factory-release:${NodeCrypto.createHash("sha256")
    .update(JSON.stringify([storeIncarnation, instanceId, stopId, generation]))
    .digest("hex")}`;

export interface Control {
  readonly lastSequence: number;
  readonly generation: number;
  readonly releasedGeneration: number;
  readonly ownerOrdinal: number;
  readonly ownerEpoch: string | null;
  /** The held latest Stop has the current owner's proven resolution. */
  readonly resolved: boolean;
}

// A history position: a positive safe integer no later than the summary's last sequence.
const positionOf = (row: Row | undefined, lastSequence: number) => {
  const value = row?.sequence;
  return isCount(value) && value > 0 && value <= lastSequence ? value : Number.NaN;
};

export const holdOf = (control: Control) =>
  control.generation > control.releasedGeneration ? control.generation : null;

/** One observation of an instance's sequenced history: a SHA-256 over its whole ordered prefix. */
export interface ControlMark {
  readonly storeIncarnation: string;
  readonly instanceId: string;
  readonly sequence: number;
  readonly ownerOrdinal: number;
  readonly ownerEpoch: string | null;
  readonly digest: string;
}

function snapshotMark(mark: ControlMark) {
  if (typeof mark !== "object" || mark === null || Array.isArray(mark))
    throw new Error("Invalid Factory continuity request");
  const { storeIncarnation, instanceId, sequence, ownerOrdinal, ownerEpoch, digest } = mark;
  return Object.freeze({
    storeIncarnation,
    instanceId,
    sequence,
    ownerOrdinal,
    ownerEpoch,
    digest,
  });
}

/** Only `continuous` proves anything; `claimed`: some receipt of the instance has a claim. */
export type ControlContinuity =
  | {
      readonly outcome: "continuous";
      readonly checked: ControlMark | null;
      readonly latest: ControlMark;
      readonly generation: number;
      readonly releasedGeneration: number;
      readonly claimed: boolean;
    }
  | { readonly outcome: "regressed" | "forked"; readonly checked: ControlMark }
  | { readonly outcome: "exhausted"; readonly checked: ControlMark | null };

// Each table's sequenced facts, without receipt bodies or envelopes, padded to one width. The
// merge walks the six (instance_id, sequence) indexes in order; a claim is probed per receipt.
// A resolution or an open observation contributes its interrupted-run digest, never the run rows.
const HISTORY_SQL = `${Object.entries({
  receipt:
    "receipt_id environment_id source_namespace request_id fingerprint release_eligible held_by_generation",
  stop: "stop_id generation actor_kind actor_id",
  owner: "ordinal epoch",
  resolution: "stop_id owner_ordinal evidence_json runs_digest",
  observation: "observation_id owner_ordinal runs_digest",
  release: "release_id stop_id generation owner_ordinal release_key authority_json",
})
  .map(([kind, facts]) => {
    const columns = [...facts.split(" "), "NULL", "NULL", "NULL", "NULL", "NULL"].slice(0, 7);
    const claimed =
      kind === "receipt"
        ? "EXISTS (SELECT 1 FROM factory_intake_delivery d WHERE d.receipt_id = t.receipt_id)"
        : "0";
    return `SELECT sequence, '${kind}' AS kind, ${claimed} AS claimed, ${columns.map((column, n) => `${column} AS f${n}`).join(", ")}
      FROM factory_intake_${kind} t WHERE instance_id = ?1`;
  })
  .join(" UNION ALL ")} ORDER BY sequence`;

/**
 * The control proof over a caller's open v2 handle, for the store incarnation the caller trusts.
 * Every call runs inside the caller's transaction; it only reads and never begins, commits or waits.
 */
export function controlProof(db: NodeSqlite.DatabaseSync, storeIncarnation: string) {
  const get = (sql: string, ...params: ReadonlyArray<NodeSqlite.SQLInputValue>) =>
    db.prepare(sql).get(...params) as Row | undefined;

  const at = (instanceId: string, table: string, column: string, value: unknown) =>
    get(
      `SELECT * FROM factory_intake_${table} WHERE instance_id = ? AND ${column} = ?`,
      instanceId,
      value as NodeSqlite.SQLInputValue,
    );

  /**
   * The one proof that `resolution` settles its Stop for its owner and that `release` published it:
   * canonical evidence of this store, instance, owner, Stop and generation; positive sequences with
   * Stop and adoption first, then resolution, release, and only then the next Stop or adoption.
   */
  const proves = (instanceId: string, lastSequence: number, resolution: Row, release?: Row) => {
    const sequence = (row: Row | undefined) => positionOf(row, lastSequence);
    const ordinal = Number(resolution.owner_ordinal);
    const stop = at(instanceId, "stop", "stop_id", resolution.stop_id);
    const owner = at(instanceId, "owner", "ordinal", ordinal);
    const evidence = canonicalEvidence(JSON.parse(String(resolution.evidence_json)));
    const end = release === undefined ? lastSequence + 1 : sequence(release);
    // Both indexes must agree on the next change, even if an intermediate row went missing.
    const beforeNext = (table: "stop" | "owner", row: Row) => {
      const next = (column: "ordinal" | "generation" | "sequence") =>
        get(
          `SELECT sequence FROM factory_intake_${table} WHERE instance_id = ? AND ${column} > ? ORDER BY ${column} LIMIT 1`,
          instanceId,
          Number(row[column]),
        );
      const successor = next(table === "stop" ? "generation" : "ordinal");
      return (
        successor?.sequence === next("sequence")?.sequence &&
        (successor === undefined || end < sequence(successor))
      );
    };
    return (
      stop !== undefined &&
      owner !== undefined &&
      JSON.stringify(evidence) === resolution.evidence_json &&
      typeof resolution.runs_digest === "string" &&
      /^[0-9a-f]{64}$/.test(resolution.runs_digest) &&
      evidence.owner.storeIncarnation === storeIncarnation &&
      evidence.owner.instanceId === instanceId &&
      evidence.owner.epoch === owner.epoch &&
      evidence.owner.ordinal === ordinal &&
      evidence.stopId === stop.stop_id &&
      evidence.generation === stop.generation &&
      (release === undefined || release.generation === stop.generation) &&
      sequence(stop) < sequence(resolution) &&
      sequence(owner) < sequence(resolution) &&
      sequence(resolution) < end &&
      beforeNext("stop", stop) &&
      beforeNext("owner", owner)
    );
  };

  const resolutionAt = (instanceId: string, stopId: unknown, ownerOrdinal: unknown) =>
    get(
      "SELECT * FROM factory_intake_resolution WHERE instance_id = ? AND stop_id = ? AND owner_ordinal = ?",
      instanceId,
      stopId as NodeSqlite.SQLInputValue,
      ownerOrdinal as NodeSqlite.SQLInputValue,
    );

  /** Proves a release row whenever it is read: the latest one on every operation, any on replay. */
  const requireRelease = (control: Control, row: Row) => {
    const instanceId = String(row.instance_id);
    const resolution = resolutionAt(instanceId, row.stop_id, row.owner_ordinal);
    if (
      resolution === undefined ||
      !isText(row.release_id) ||
      row.release_key !==
        releaseKeyOf(storeIncarnation, instanceId, String(row.stop_id), Number(row.generation)) ||
      JSON.stringify(authorityOf(JSON.parse(String(row.authority_json)))) !== row.authority_json ||
      !proves(instanceId, control.lastSequence, resolution, row)
    )
      throw new Error("Unproven Factory release");
  };

  // Rows written outside this module, or under disabled checks, never become authority. Each
  // check is a fixed indexed lookup, so a submit never rereads history.
  const controlOf = (instanceId: string): Control => {
    requireSqlText(instanceId);
    const row = get("SELECT * FROM factory_intake_instance WHERE instance_id = ?", instanceId);
    if (row === undefined) {
      // A missing summary is a fresh instance only while nothing else names it.
      const named = get(
        `SELECT 1 WHERE ${[
          "receipt",
          "stop",
          "owner",
          "resolution",
          "observation",
          "release",
          "readiness",
          "interruption_decision",
          "cancellation",
        ]
          .map((table) => `EXISTS (SELECT 1 FROM factory_intake_${table} WHERE instance_id = ?1)`)
          .join(" OR ")}`,
        instanceId,
      );
      if (named !== undefined) throw new Error("Factory history without its control row");
      return {
        lastSequence: 0,
        generation: 0,
        releasedGeneration: 0,
        ownerOrdinal: 0,
        ownerEpoch: null,
        resolved: false,
      };
    }
    const inconsistent = () => new Error("Inconsistent Factory control row");
    const {
      last_sequence: lastSequence,
      last_generation: generation,
      released_generation: releasedGeneration,
      owner_ordinal: ownerOrdinal,
    } = row;
    if (
      !isCount(lastSequence) ||
      !isCount(generation) ||
      !isCount(releasedGeneration) ||
      !isCount(ownerOrdinal)
    )
      throw inconsistent();
    const ownerEpoch = row.owner_epoch === null ? null : String(row.owner_epoch);
    const within = (found: Row | undefined) => !Number.isNaN(positionOf(found, lastSequence));
    const beyond = (table: string, column: string, value: number) =>
      get(
        `SELECT 1 FROM factory_intake_${table} WHERE instance_id = ? AND ${column} > ?`,
        instanceId,
        value,
      ) !== undefined;
    if (
      !(releasedGeneration <= generation) ||
      (ownerOrdinal === 0) !== (ownerEpoch === null) ||
      beyond("owner", "ordinal", ownerOrdinal) ||
      beyond("readiness", "owner_ordinal", ownerOrdinal) ||
      beyond("stop", "generation", generation) ||
      beyond("release", "generation", releasedGeneration)
    )
      throw inconsistent();
    if (ownerOrdinal > 0) {
      const owner = at(instanceId, "owner", "ordinal", ownerOrdinal);
      if (!within(owner) || owner?.epoch !== ownerEpoch || !isText(ownerEpoch))
        throw inconsistent();
    }
    const latest = generation > 0 ? at(instanceId, "stop", "generation", generation) : undefined;
    if (generation > 0) {
      if (latest === undefined || !within(latest) || !isText(latest.stop_id)) throw inconsistent();
      actorOf({ kind: latest.actor_kind, id: latest.actor_id });
    }
    const control = {
      lastSequence,
      generation,
      releasedGeneration,
      ownerOrdinal,
      ownerEpoch,
      resolved: false,
    };
    if (releasedGeneration > 0) {
      const release = at(instanceId, "release", "generation", releasedGeneration);
      if (release === undefined) throw inconsistent();
      requireRelease(control, release);
    }
    if (generation === releasedGeneration || ownerOrdinal === 0) return control;
    // The held Stop's current resolution is proven before any Resume may rely on it.
    const resolution = resolutionAt(instanceId, latest?.stop_id, ownerOrdinal);
    if (resolution === undefined) return control;
    if (!proves(instanceId, lastSequence, resolution)) throw inconsistent();
    return { ...control, resolved: true };
  };

  /**
   * An offline startup check: compares a persisted observation with the caller's transaction and
   * observes anew, reading at most `rowLimit` rows. It is integrity evidence, not authority: it
   * cannot see a whole-set rewind, lost claims, or an identical replay.
   */
  const continuityOf = (
    instanceId: string,
    saved: ControlMark | null,
    rowLimit: number,
  ): ControlContinuity => {
    if (!db.isTransaction) throw new Error("Factory continuity needs the caller's transaction");
    const prior = saved === null ? null : snapshotMark(saved);
    if (
      !isText(storeIncarnation) ||
      !isText(instanceId) ||
      !Number.isSafeInteger(rowLimit) ||
      rowLimit < 1 ||
      (prior !== null &&
        (prior.storeIncarnation !== storeIncarnation ||
          prior.instanceId !== instanceId ||
          !isCount(prior.sequence) ||
          !isCount(prior.ownerOrdinal) ||
          prior.ownerOrdinal > prior.sequence ||
          !(prior.ownerOrdinal === 0 ? prior.ownerEpoch === null : isText(prior.ownerEpoch)) ||
          typeof prior.digest !== "string" ||
          !/^[0-9a-f]{64}$/.test(prior.digest)))
    )
      throw new Error("Invalid Factory continuity request");
    const control = controlOf(instanceId);
    if (control.lastSequence > rowLimit) return { outcome: "exhausted", checked: prior };
    const hash = NodeCrypto.createHash("sha256").update(
      JSON.stringify(["t3-factory-control-history-v1", storeIncarnation, instanceId]),
    );
    let [position, owners, stops, claimed] = [0, 0, 0, false];
    let epoch: string | null = null;
    const prefix = () => ({ digest: hash.copy().digest("hex"), owners, epoch });
    let at = prior?.sequence === 0 ? prefix() : null;
    for (const row of db.prepare(HISTORY_SQL).iterate(instanceId)) {
      const { sequence, kind, claimed: claim, f0, f1, f2, f3, f4, f5, f6 } = row;
      if (sequence !== ++position || position > control.lastSequence)
        throw new Error("Inconsistent Factory control row");
      if (kind === "owner") {
        if (f0 !== ++owners || !isText(f1)) throw new Error("Inconsistent Factory control row");
        epoch = f1;
      } else if (kind === "stop" && f1 !== ++stops) {
        throw new Error("Inconsistent Factory control row");
      }
      claimed ||= claim === 1;
      hash.update(JSON.stringify([sequence, kind, f0, f1, f2, f3, f4, f5, f6]));
      if (position === prior?.sequence) at = prefix();
    }
    if (position !== control.lastSequence || owners !== control.ownerOrdinal)
      throw new Error("Inconsistent Factory control row");
    if (prior !== null) {
      if (at === null) {
        const diverged =
          owners > prior.ownerOrdinal ||
          (owners === prior.ownerOrdinal && epoch !== prior.ownerEpoch);
        return { outcome: diverged ? "forked" : "regressed", checked: prior };
      }
      if (at.digest !== prior.digest) return { outcome: "forked", checked: prior };
      // The same prefix under other owner facts is a mark this history never produced.
      if (at.owners !== prior.ownerOrdinal || at.epoch !== prior.ownerEpoch)
        throw new Error("Invalid Factory continuity request");
    }
    return {
      outcome: "continuous",
      checked: prior,
      latest: Object.freeze({
        storeIncarnation,
        instanceId,
        sequence: position,
        ownerOrdinal: owners,
        ownerEpoch: control.ownerEpoch,
        digest: hash.digest("hex"),
      }),
      generation: control.generation,
      releasedGeneration: control.releasedGeneration,
      claimed,
    };
  };

  return { controlOf, requireRelease, continuityOf };
}

export type FactoryActor = typeof Actor.Type;
const StagedAttachment = Schema.Struct({
  stagedId: Schema.String,
  sha256: Schema.String,
  byteSize: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type FactoryStagedAttachmentRef = typeof StagedAttachment.Type;

const Envelope = Schema.Struct({
  environmentId: Schema.String,
  sourceNamespace: Schema.String,
  requestId: Schema.String,
  instanceId: Schema.String,
  factoryId: Schema.String,
  revisionId: Schema.String,
  targetReservation: Schema.String,
  delivery: Schema.Literals(["followUp", "steer"]),
  body: Schema.String,
  attachments: Schema.Array(StagedAttachment),
  actor: Actor,
});
export type FactoryIntakeEnvelope = typeof Envelope.Type;
export const decodeEnvelope = Schema.decodeUnknownSync(Envelope);

export const fingerprintOf = (envelope: FactoryIntakeEnvelope) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        envelope.instanceId,
        envelope.factoryId,
        envelope.revisionId,
        envelope.targetReservation,
        envelope.delivery,
        envelope.actor.kind,
        envelope.actor.id,
        envelope.body,
        envelope.attachments.map((ref) => [ref.stagedId, ref.sha256, ref.byteSize]),
      ]),
    )
    .digest("hex");

/** The native delivery proof's version. Stored proofs are immutable: a new formula needs a new scope. */
export const DELIVERY_PROOF_SCOPE = "t3-factory-delivery-v2";
/** The native request key domain; the writer's own `t3f:bind:` and `t3f:proof:` keys share the prefix. */
export const NATIVE_REQUEST_PREFIX = "t3f:";
export const nativeRequestKeyOf = (deliveryId: string) => `${NATIVE_REQUEST_PREFIX}${deliveryId}`;

/** The delivered text's raw UTF-8 digest, as the native proof keeps it: no JSON, unlike `fingerprintOf`. */
export const bodyDigestOf = (body: string) =>
  NodeCrypto.createHash("sha256").update(body).digest("hex");

/**
 * The canonical `targetReservation` grammar: `main`, or `side:<id>` for one scheduled reservation. Any other
 * label, including F1's test fixture `conversation:main`, is refused rather than mapped to a role.
 */
export function parseTarget(
  reservation: string,
): { readonly role: "main" | "side"; readonly reservationId: string } | null {
  if (reservation === "main") return { role: "main", reservationId: "main" };
  const side = /^side:([a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127})$/.exec(reservation)?.[1];
  return side === undefined ? null : { role: "side", reservationId: side };
}

/** One delivery's native proof digest, as the catalog and the native ledger store it. The storage ID is not in it. */
export const nativeDigestOf = (proof: {
  readonly instanceId: string;
  readonly factoryId: string;
  readonly revisionId: string;
  readonly role: "main" | "side";
  readonly reservationId: string;
  readonly conversationId: string;
  readonly deliveryId: string;
  readonly receiptId: string;
  readonly sequence: number;
  readonly fingerprint: string;
  readonly delivery: FactoryIntakeEnvelope["delivery"];
}) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        DELIVERY_PROOF_SCOPE,
        proof.instanceId,
        proof.factoryId,
        proof.revisionId,
        proof.role,
        proof.reservationId,
        proof.conversationId,
        proof.deliveryId,
        proof.receiptId,
        proof.sequence,
        proof.fingerprint,
        proof.delivery,
      ]),
    )
    .digest("hex");

/**
 * The catalog's reservation fingerprint of a saved receipt, with a missing hold kept as `null`. It is
 * not F1's fingerprint, the body digest, the delivery proof or an assignment seal.
 */
export const reservationDigestOf = (receipt: {
  readonly receiptId: string;
  readonly sequence: number;
  readonly fingerprint: string;
  readonly releaseEligible: boolean;
  readonly heldByGeneration: number | null;
}) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        receipt.receiptId,
        receipt.sequence,
        receipt.fingerprint,
        receipt.releaseEligible,
        receipt.heldByGeneration,
      ]),
    )
    .digest("hex");

/** A native run within one T3 file incarnation and instance. */
export interface FactoryRunKey {
  readonly storageId: string;
  readonly conversationId: number;
  readonly taskId: number;
  readonly first: number;
}

/** The one logical target every interrupted receipt of a run shares. */
export interface FactoryRunTarget {
  readonly storageId: string;
  readonly instanceId: string;
  readonly factoryId: string;
  readonly role: "main" | "side";
  readonly reservationId: string;
  readonly conversationId: string;
}

/** One receipt input as T3 checked it, without its verdict, which later settlements change. */
export interface FactoryInterruptedReceipt {
  readonly kind: "receipt";
  readonly nativeSubmissionId: number;
  readonly inputStatus: "unanswered" | "queued";
  readonly entryId: number | null;
  readonly bodyChecked: boolean;
  readonly receiptId: string;
  readonly sequence: number;
  readonly deliveryId: string;
  readonly revisionId: string;
  readonly actor: FactoryActor;
  readonly releaseEligible: boolean;
  readonly heldByGeneration: number | null;
}

export interface FactoryUnattributedInput {
  readonly kind: "unattributed";
  readonly nativeSubmissionId: number;
  readonly type: "input" | "write" | "continue";
  readonly status: "unanswered" | "queued";
}

/** One interrupted input as checked, without its T3 verdict, which later settlements change. */
export type FactoryInterruptedInput = FactoryInterruptedReceipt | FactoryUnattributedInput;

export interface FactoryRunToolCall {
  readonly entry: number;
  readonly id: string;
  readonly name: string;
}

/**
 * What no honest later observation of the same run can change. The queue, its digest, the
 * reporter, the Stop and each T3 disposition are facts of one observation and stay out.
 */
export interface FactoryRunCore {
  readonly reason: string;
  readonly last: number;
  readonly target: FactoryRunTarget | null;
  readonly interrupted: ReadonlyArray<FactoryInterruptedInput>;
  readonly toolCalls: ReadonlyArray<FactoryRunToolCall>;
  readonly effects: "possible" | "none-recorded";
  /** A summary or other context change covers the run: nothing may repeat into or run after it. */
  readonly unsafeContext?: true;
}

// Fixed-position JSON arrays: injective for these strings and integers, independent of key order.
export const keyOf = (key: FactoryRunKey) =>
  JSON.stringify([key.storageId, key.conversationId, key.taskId, key.first]);

export const encodeCore = (core: FactoryRunCore) =>
  JSON.stringify([
    "run-core-v1",
    core.reason,
    core.last,
    core.target === null
      ? null
      : [
          core.target.storageId,
          core.target.instanceId,
          core.target.factoryId,
          core.target.role,
          core.target.reservationId,
          core.target.conversationId,
        ],
    core.interrupted.map((input) =>
      input.kind === "receipt"
        ? [
            input.kind,
            input.nativeSubmissionId,
            input.inputStatus,
            input.entryId,
            input.bodyChecked,
            input.receiptId,
            input.sequence,
            input.deliveryId,
            input.revisionId,
            input.actor.kind,
            input.actor.id,
            input.releaseEligible,
            input.heldByGeneration,
          ]
        : [input.kind, input.nativeSubmissionId, input.type, input.status],
    ),
    core.toolCalls.map((call) => [call.entry, call.id, call.name]),
    core.effects,
    // Appended only when set, so every safe core keeps its seven-element bytes.
    ...(core.unsafeContext === true ? ["unsafe-context"] : []),
  ]);

const freeze = <A>(value: A): A => {
  if (typeof value === "object" && value !== null) {
    for (const part of Object.values(value)) freeze(part);
    Object.freeze(value);
  }
  return value;
};

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Status = Schema.Literals(["unanswered", "queued"]);
const CoreElements = [
  Schema.Literal("run-core-v1"),
  Schema.String,
  Count,
  Schema.NullOr(
    Schema.Tuple([
      Schema.String,
      Schema.String,
      Schema.String,
      Schema.Literals(["main", "side"]),
      Schema.String,
      Schema.String,
    ]),
  ),
  Schema.Array(
    Schema.Union([
      Schema.Tuple([
        Schema.Literal("receipt"),
        Count,
        Status,
        Schema.NullOr(Count),
        Schema.Boolean,
        Schema.String,
        Count,
        Schema.String,
        Schema.String,
        Schema.Literals(["person", "schedule", "agent"]),
        Schema.String,
        Schema.Boolean,
        Schema.NullOr(Count),
      ]),
      Schema.Tuple([
        Schema.Literal("unattributed"),
        Count,
        Schema.Literals(["input", "write", "continue"]),
        Status,
      ]),
    ]),
  ),
  Schema.Array(Schema.Tuple([Count, Schema.String, Schema.String])),
  Schema.Literals(["possible", "none-recorded"]),
] as const;
const CoreArray = Schema.Union([
  Schema.Tuple(CoreElements),
  Schema.Tuple([...CoreElements, Schema.Literal("unsafe-context")]),
]);
const decodeCoreArray = Schema.decodeUnknownOption(Schema.fromJsonString(CoreArray), {
  onExcessProperty: "error",
});

/** A stored `run-core-v1` encoding, or `null` unless it decodes and re-encodes to the same text. */
export const decodeCore = (json: string): FactoryRunCore | null => {
  const decoded = Option.getOrUndefined(decodeCoreArray(json));
  if (decoded === undefined) return null;
  const [, reason, last, target, interrupted, toolCalls, effects] = decoded;
  const core: FactoryRunCore = {
    reason,
    last,
    target:
      target === null
        ? null
        : {
            storageId: target[0],
            instanceId: target[1],
            factoryId: target[2],
            role: target[3],
            reservationId: target[4],
            conversationId: target[5],
          },
    interrupted: interrupted.map((input) =>
      input[0] === "receipt"
        ? {
            kind: input[0],
            nativeSubmissionId: input[1],
            inputStatus: input[2],
            entryId: input[3],
            bodyChecked: input[4],
            receiptId: input[5],
            sequence: input[6],
            deliveryId: input[7],
            revisionId: input[8],
            actor: { kind: input[9], id: input[10] },
            releaseEligible: input[11],
            heldByGeneration: input[12],
          }
        : { kind: input[0], nativeSubmissionId: input[1], type: input[2], status: input[3] },
    ),
    toolCalls: toolCalls.map(([entry, id, name]) => ({ entry, id, name })),
    effects,
    ...(decoded.length === 8 && { unsafeContext: true as const }),
  };
  return encodeCore(core) === json ? freeze(core) : null;
};

/**
 * One interrupted input as a release projects it from its native row: a T3-keyed input by its request key, entry and
 * the receipt and revision its ledger proof names, any other by its type. Both sides hash this shape, so a release
 * binds exactly what T3 recorded.
 */
export type ReleaseInput =
  | {
      readonly kind: "keyed";
      readonly nativeSubmissionId: number;
      readonly status: string;
      readonly entryId: number | null;
      readonly requestKey: string;
      readonly receiptId: string;
      readonly revisionId: string;
    }
  | {
      readonly kind: "keyless";
      readonly nativeSubmissionId: number;
      readonly type: string;
      readonly status: string;
    };

export const isReleaseCore = (value: unknown): value is string =>
  typeof value === "string" && /^release-core-v2:[0-9a-f]{64}$/.test(value);

/**
 * The digest a release entry carries and the fence compares with T3's recorded run under the same key. `target` is
 * the keyed inputs' one target, `null` when every interrupted input is keyless.
 */
export const releaseCoreDigest = (
  key: FactoryRunKey,
  core: {
    readonly reason: string;
    readonly last: number;
    readonly target: FactoryRunTarget | null;
    readonly inputs: ReadonlyArray<ReleaseInput>;
    readonly toolCalls: ReadonlyArray<FactoryRunToolCall>;
    readonly effects: "possible" | "none-recorded";
  },
) =>
  `release-core-v2:${NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        "release-core-v2",
        [key.storageId, key.conversationId, key.taskId, key.first],
        core.reason,
        core.last,
        core.target === null
          ? null
          : [
              core.target.storageId,
              core.target.instanceId,
              core.target.factoryId,
              core.target.role,
              core.target.reservationId,
              core.target.conversationId,
            ],
        core.inputs.map((input) =>
          input.kind === "keyed"
            ? [
                input.kind,
                input.nativeSubmissionId,
                input.status,
                input.entryId,
                input.requestKey,
                input.receiptId,
                input.revisionId,
              ]
            : [input.kind, input.nativeSubmissionId, input.type, input.status],
        ),
        core.toolCalls.map((call) => [call.entry, call.id, call.name]),
        core.effects,
      ]),
    )
    .digest("hex")}`;

/**
 * The release digest of a run T3 recorded for `key`, or `null` when no release can claim it: no interrupted input,
 * effects that contradict its tool calls, a target in another store, a receipt without a target, or a body check that
 * does not match its entry.
 */
export function recordedReleaseCore(key: FactoryRunKey, core: FactoryRunCore): string | null {
  const hasReceipt = core.interrupted.some((input) => input.kind === "receipt");
  if (
    core.interrupted.length === 0 ||
    core.effects !== (core.toolCalls.length > 0 ? "possible" : "none-recorded") ||
    (core.target !== null && core.target.storageId !== key.storageId) ||
    (hasReceipt && core.target === null) ||
    core.interrupted.some(
      (input) => input.kind === "receipt" && input.bodyChecked !== (input.entryId !== null),
    )
  )
    return null;
  const inputs = core.interrupted.map((input): ReleaseInput =>
    input.kind === "receipt"
      ? {
          kind: "keyed",
          nativeSubmissionId: input.nativeSubmissionId,
          status: input.inputStatus,
          entryId: input.entryId,
          requestKey: nativeRequestKeyOf(input.deliveryId),
          receiptId: input.receiptId,
          revisionId: input.revisionId,
        }
      : {
          kind: "keyless",
          nativeSubmissionId: input.nativeSubmissionId,
          type: input.type,
          status: input.status,
        },
  );
  const { reason, last, toolCalls, effects } = core;
  // A queued receipt names a target too, but only keyed interrupted inputs bind one to the release.
  const target = hasReceipt ? core.target : null;
  return releaseCoreDigest(key, { reason, last, target, inputs, toolCalls, effects });
}

export interface FactoryIntakeReceipt extends FactoryIntakeEnvelope {
  readonly receiptId: string;
  readonly sequence: number;
  readonly fingerprint: string;
  readonly releaseEligible: boolean;
  readonly heldByGeneration: number | null;
}

/** A persisted queue release. `releaseKey` is the identity later delivery and recovery use. */
export interface FactoryRelease {
  readonly instanceId: string;
  readonly releaseId: string;
  readonly stopId: string;
  readonly generation: number;
  readonly ownerOrdinal: number;
  readonly releaseKey: string;
  readonly authority: typeof ResumeAuthority.Type;
  readonly sequence: number;
}

/** A verified person's cancellation of a receipt no claim ever reached. */
export interface FactoryReceiptCancellation {
  readonly instanceId: string;
  readonly cancelId: string;
  readonly receiptId: string;
  readonly sequence: number;
  readonly authority: typeof ResumeAuthority.Type;
}

/** The catalog's accepted delivery (F4b1 `FactoryDelivery`). Stored, never returned. */
export const Delivery = Schema.Struct({
  deliveryId: Text,
  receiptId: Text,
  sequence: Ordinal,
  factoryId: Text,
  revisionId: Text,
  projectId: Text,
  workspaceRef: Text,
  role: Schema.Literals(["main", "side"]),
  reservationId: Text,
  conversationId: Text,
  storageId: Text,
  nativeRequestId: Text,
  nativeConversationId: Ordinal,
  nativeSubmissionId: Ordinal,
});
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const DeliveryFact = Schema.Struct({
  sequence: Ordinal,
  receiptId: Text,
  deliveryId: Text,
  environmentId: Text,
  sourceNamespace: Text,
  requestId: Text,
  /** `factory_delivery.fingerprint`: the catalog's digest of the receipt it reserved. */
  reservationDigest: Sha256,
  /** `factory_delivery.native_digest`: the digest the native proof carries. */
  nativeDigest: Sha256,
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
    nativeConversationId: Schema.NullOr(Ordinal),
    nativeSubmissionId: Schema.NullOr(Ordinal),
  }),
});
/**
 * One catalog delivery, as the successful native comparison that returned it verified it: private input for a later
 * per-receipt comparison with T3's record. It authorizes no send, claim, retry, release or completion, and proves
 * nothing about T3. The caller must still verify the handle's adopted scope and that both stores stayed quiescent.
 */
export type FactoryCatalogDeliveryFact = typeof DeliveryFact.Type;
export const REFUSALS = [
  "invalid-target",
  "wrong-instance",
  "invalid-receipt",
  "wrong-target",
  "ambiguous",
  "unsupported",
] as const;

/** The one terminal outcome a claim may record: an acknowledged delivery or a permanent refusal. */
const Outcome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("acknowledged"), delivery: Delivery }),
  Schema.Struct({
    kind: Schema.Literal("refused"),
    reason: Schema.Literals([...REFUSALS, "conflict"]),
    deliveryId: Schema.NullOr(Text),
  }),
]);
const decodeOutcome = Schema.decodeUnknownSync(Outcome);
export type FactoryDeliveryRefusal = Extract<
  typeof Outcome.Type,
  { readonly kind: "refused" }
>["reason"];

/** The redacted state of one receipt: no native IDs, catalog paths, bodies or proofs. */
export interface FactoryDeliveryDisposition {
  readonly receiptId: string;
  readonly sequence: number;
  readonly state: "saved" | "claimed" | "acknowledged" | "refused" | "cancelled";
  readonly refusal: FactoryDeliveryRefusal | null;
}

// Binds a terminal outcome to its receipt in the one canonical form it is stored and compared in.
export const outcomeOf = (receipt: FactoryIntakeReceipt, input: unknown) => {
  const outcome = decodeOutcome(input);
  if (outcome.kind === "refused") {
    if (outcome.deliveryId !== null) requireIdentity(outcome.deliveryId);
    return outcome;
  }
  const delivery = outcome.delivery;
  requireIdentity(
    ...Object.values(delivery).filter((value): value is string => typeof value === "string"),
  );
  const target = parseTarget(receipt.targetReservation);
  if (
    delivery.receiptId !== receipt.receiptId ||
    delivery.sequence !== receipt.sequence ||
    delivery.factoryId !== receipt.factoryId ||
    delivery.revisionId !== receipt.revisionId ||
    target?.role !== delivery.role ||
    target.reservationId !== delivery.reservationId ||
    delivery.nativeRequestId !== nativeRequestKeyOf(delivery.deliveryId)
  )
    throw new Error("Delivery evidence for another Factory receipt");
  return outcome;
};

export const receiptOf = (row: Row): FactoryIntakeReceipt => {
  const stored = JSON.parse(String(row.envelope_json)) as Omit<FactoryIntakeEnvelope, "body">;
  return {
    ...stored,
    body: String(row.body),
    receiptId: String(row.receipt_id),
    sequence: Number(row.sequence),
    fingerprint: String(row.fingerprint),
    releaseEligible: row.release_eligible === 1,
    heldByGeneration: row.held_by_generation === null ? null : Number(row.held_by_generation),
  };
};

export const releaseOf = (row: Row): FactoryRelease => ({
  instanceId: String(row.instance_id),
  releaseId: String(row.release_id),
  stopId: String(row.stop_id),
  generation: Number(row.generation),
  ownerOrdinal: Number(row.owner_ordinal),
  releaseKey: String(row.release_key),
  authority: decodeAuthority(JSON.parse(String(row.authority_json))),
  sequence: Number(row.sequence),
});

/**
 * The read-only control and claim proof on a caller's open v2 handle, for the store incarnation it
 * proved. Every call runs inside the caller's transaction and never begins, commits or writes.
 */
export function claimProof(db: NodeSqlite.DatabaseSync, storeIncarnation: string) {
  const get = (sql: string, ...params: ReadonlyArray<NodeSqlite.SQLInputValue>) =>
    db.prepare(sql).get(...params) as Row | undefined;

  const ownerRow = (instanceId: string, ordinal: number) =>
    get(
      "SELECT * FROM factory_intake_owner WHERE instance_id = ? AND ordinal = ?",
      instanceId,
      ordinal,
    );

  const { controlOf, requireRelease } = controlProof(db, storeIncarnation);

  /** Proves a release row whenever it is read: the latest one on every operation, any on replay. */
  const provenRelease = (control: Control, row: Row): FactoryRelease => {
    requireRelease(control, row);
    return releaseOf(row);
  };

  const deliveryRow = (receiptId: string) =>
    get("SELECT * FROM factory_intake_delivery WHERE receipt_id = ?", receiptId);

  /** The proven cancellation of `receipt`, if any; a claim and a cancellation exclude each other. */
  const cancelledOf = (receipt: FactoryIntakeReceipt, claim: Row | undefined) => {
    const { instanceId, receiptId, sequence } = receipt;
    const row = get("SELECT * FROM factory_intake_cancellation WHERE receipt_id = ?", receiptId);
    if (row === undefined) return undefined;
    const authority = authorityOf(JSON.parse(String(row.authority_json)));
    if (
      claim !== undefined ||
      row.instance_id !== instanceId ||
      !isText(row.cancel_id) ||
      JSON.stringify(authority) !== row.authority_json
    )
      throw new Error("Inconsistent Factory cancellation");
    return { instanceId, cancelId: row.cancel_id, receiptId, sequence, authority };
  };

  // A delivery row is authority only in the form claim and settle write, for this exact receipt.
  const dispositionOf = (
    receipt: FactoryIntakeReceipt,
    control: Control,
    row: Row | undefined,
  ): FactoryDeliveryDisposition => {
    const { receiptId, sequence, heldByGeneration } = receipt;
    if (
      !isCount(sequence) ||
      sequence < 1 ||
      sequence > control.lastSequence ||
      (heldByGeneration !== null &&
        (!isCount(heldByGeneration) ||
          heldByGeneration < 1 ||
          heldByGeneration > control.generation))
    )
      throw new Error("Inconsistent Factory receipt position");
    if (cancelledOf(receipt, row) !== undefined)
      return { receiptId, sequence, state: "cancelled", refusal: null };
    if (row === undefined) return { receiptId, sequence, state: "saved", refusal: null };
    // controlOf already refuses any owner row beyond the current ordinal.
    const adopted = (ordinal: unknown) =>
      isCount(ordinal) && ordinal > 0 && ownerRow(receipt.instanceId, ordinal) !== undefined;
    const claimedBy = row.claim_owner_ordinal;
    const settledBy = row.outcome_owner_ordinal;
    const outcome =
      row.outcome_json === null ? null : outcomeOf(receipt, JSON.parse(String(row.outcome_json)));
    if (
      !adopted(claimedBy) ||
      (receipt.heldByGeneration ?? 0) > control.releasedGeneration ||
      (outcome === null
        ? row.state !== "claimed" || settledBy !== null
        : row.state !== outcome.kind ||
          JSON.stringify(outcome) !== row.outcome_json ||
          !adopted(settledBy) ||
          Number(settledBy) < Number(claimedBy))
    )
      throw new Error("Inconsistent Factory delivery record");
    return {
      receiptId,
      sequence,
      state: outcome?.kind ?? "claimed",
      refusal: outcome?.kind === "refused" ? outcome.reason : null,
    };
  };

  // Read only after dispositionOf proved the ordinal adopted; controlOf bounds it by the current one.
  const claimOf = (receipt: FactoryIntakeReceipt, control: Control, row: Row) => {
    const disposition = dispositionOf(receipt, control, row);
    const ordinal = Number(row.claim_owner_ordinal);
    const owner = ownerRow(receipt.instanceId, ordinal);
    const [epoch, position] = [owner?.epoch, owner?.sequence];
    if (
      !isText(epoch) ||
      !isCount(position) ||
      position < 1 ||
      position > control.lastSequence ||
      position === receipt.sequence
    )
      throw new Error("Inconsistent Factory claim owner");
    // A receipt may predate its claimant, but must have been available before the next adoption.
    const neighbor = (before: boolean) =>
      get(
        `SELECT ordinal, sequence FROM factory_intake_owner
       WHERE instance_id = ? AND sequence ${before ? "<" : ">"} ?
       ORDER BY sequence ${before ? "DESC" : "ASC"} LIMIT 1`,
        receipt.instanceId,
        position,
      );
    const next = neighbor(false);
    if (
      neighbor(true)?.ordinal !== (ordinal === 1 ? undefined : ordinal - 1) ||
      next?.ordinal !== (ordinal === control.ownerOrdinal ? undefined : ordinal + 1) ||
      (next !== undefined &&
        (!isCount(next.sequence) ||
          next.sequence > control.lastSequence ||
          next.sequence <= receipt.sequence))
    )
      throw new Error("Inconsistent Factory claim order");
    if (receipt.heldByGeneration !== null) {
      const first = get(
        "SELECT * FROM factory_intake_release WHERE instance_id = ? AND generation >= ? ORDER BY generation LIMIT 1",
        receipt.instanceId,
        receipt.heldByGeneration,
      );
      const release = first && provenRelease(control, first);
      if (!release || release.ownerOrdinal > ordinal || release.sequence <= receipt.sequence)
        throw new Error("Inconsistent Factory claim release");
    }
    const claimOwner = { storeIncarnation, instanceId: receipt.instanceId, epoch, ordinal };
    return { disposition, claimOwner };
  };

  /** A saved receipt row's proven claim by any adopted owner: `null` while claimed, or its outcome. */
  const claimOfSaved = (saved: Row, control: Control) => {
    const receipt = receiptOf(saved);
    const row = deliveryRow(receipt.receiptId);
    if (row === undefined) return undefined;
    claimOf(receipt, control, row);
    return row.outcome_json === null ? null : decodeOutcome(JSON.parse(String(row.outcome_json)));
  };

  const savedReceiptOf = savedReceiptProof(db, controlOf, provenRelease);
  /**
   * The saved receipt row and its control, proven as the ledger proves it before any attempt, or
   * `undefined`. Only for a trusted caller that proved file identity and incarnation and owns the
   * transaction; it still checks the receipt's instance and current owner.
   */
  const verifiedReceiptOf = (receiptId: string) => {
    if (!db.isTransaction) throw new Error("Factory receipt proof needs the caller's transaction");
    return savedReceiptOf(receiptId);
  };

  return {
    controlOf,
    provenRelease,
    deliveryRow,
    cancelledOf,
    dispositionOf,
    claimOf,
    claimOfSaved,
    verifiedReceiptOf,
  };
}

// Opaque printable references only: labels, emails, endpoints and credentials never belong here.
export const Ref = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,200}$/u));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
export const Instant = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u));
const Kind = Schema.Literal;
const Mode = Schema.Literals(["interactive", "unattended"]);

export const Payer = Schema.Union([
  Schema.Struct({ kind: Kind("account"), ref: Ref }),
  Schema.Struct({ kind: Kind("pool"), ref: Ref, underlying: Kind("undisclosed") }),
  Schema.Struct({ kind: Kind("directApi"), ref: Ref }),
]);
export type FactoryPayer = typeof Payer.Type;

export const Binding = Schema.Struct({
  driver: Ref,
  model: Ref,
  capabilities: Schema.Array(Ref),
  mode: Mode,
  target: Schema.Union([
    Schema.Struct({
      kind: Kind("instance"),
      providerInstanceId: Ref,
      expectedAccount: Schema.NullOr(Ref),
    }),
    Schema.Struct({ kind: Kind("pool"), poolRef: Ref }),
    Schema.Struct({ kind: Kind("directApi"), providerInstanceId: Ref }),
  ]),
});
export type FactoryAttemptBinding = typeof Binding.Type;

/**
 * The only ways a receipt gains another attempt: the next native round after a completed one, or a
 * replacement after correlated proof of absence. No message is a Repeat decision, so none links.
 */
export const Link = Schema.Union([
  Schema.Struct({ kind: Kind("next-round"), attemptId: Ref, predecessor: FactoryNativeSlot }),
  Schema.Struct({ kind: Kind("replacement"), attemptId: Ref, closeId: Ref }),
]);
export type FactoryAttemptLink = typeof Link.Type;

/**
 * The destination's own resolution of one identified attempt from its trusted service context,
 * persisted before any eligibility request. No candidate, policy or payer supplies or changes it,
 * and its identity facts come from the destination's own intake and selection, never the ledger.
 */
const Assignment = Schema.Struct({
  attemptId: Ref,
  receiptId: Ref,
  fingerprint: Ref,
  destination: Ref,
  sourceNamespace: Schema.NonEmptyString,
  requestId: Schema.NonEmptyString,
  instanceId: Ref,
  nativeKey: FactoryNativeSlot,
  binding: Binding,
  mode: Mode,
  owner: Ref,
  providerInstanceId: Ref,
  routeId: Ref,
  payer: Payer,
  grantRef: Ref,
});
export type FactoryAssignment = typeof Assignment.Type;

const Policy = Schema.Struct({
  policyId: Ref,
  payer: Payer,
  maxAttempts: Positive,
  maxConcurrent: Positive,
  tokens: Schema.Union([
    Schema.Struct({ kind: Kind("cap"), max: Positive }),
    Schema.Struct({ kind: Kind("unlimited") }),
  ]),
  cash: Schema.Union([
    Schema.Struct({ kind: Kind("cap"), currency: Currency, maxMinor: Positive }),
    Schema.Struct({ kind: Kind("unlimited") }),
  ]),
});
export type FactoryBudgetPolicy = typeof Policy.Type;

/** Accounts evidence about one identified attempt. Authenticating its channel is a later gate. */
const Eligibility = Schema.Struct({
  kind: Kind("eligible"),
  attemptId: Ref,
  destination: Ref,
  providerInstanceId: Ref,
  driver: Ref,
  model: Ref,
  routeId: Ref,
  capabilities: Schema.Array(Ref),
  grant: Schema.Struct({ ref: Ref, expiresAt: Instant }),
  checkedAt: Instant,
  /** Mode the destination verified for this attempt; behind a pool it must cover every upstream. */
  mode: Schema.Struct({
    value: Mode,
    coverage: Schema.Literals(["fixed-route", "every-upstream"]),
  }),
  quota: Schema.Struct({
    status: Schema.Literals(["available", "unknown"]),
    resetAt: Schema.NullOr(Instant),
  }),
  payer: Payer,
  generation: Instant,
  epoch: Ref,
  storeId: Ref,
});
export type FactoryEligibility = typeof Eligibility.Type;

const ReserveInput = Schema.Struct({
  attemptId: Ref,
  policyId: Ref,
  session: Schema.Struct({ epoch: Ref, storeId: Ref }),
  eligibility: Eligibility,
  validUntil: Instant,
  bound: Schema.Struct({
    tokens: Schema.NullOr(Positive),
    cash: Schema.NullOr(Schema.Struct({ currency: Currency, maxMinor: Positive })),
  }),
});
export type FactoryReserveInput = typeof ReserveInput.Type;

export const Settlement = Schema.Struct({
  attemptId: Ref,
  storeId: Ref,
  outcome: Schema.Literals(["completed", "failed", "aborted"]),
  usage: Schema.Union([
    Schema.Struct({ kind: Kind("reported"), totalTokens: Positive }),
    Schema.Struct({ kind: Kind("unreported") }),
  ]),
  // A zero bill is not evidence of free use; an estimate never lowers the bound anyway.
  cost: Schema.Union([
    Schema.Struct({ kind: Kind("billed"), currency: Currency, minor: Positive }),
    Schema.Struct({ kind: Kind("estimate"), currency: Currency, minor: Instant }),
    Schema.Struct({ kind: Kind("none") }),
  ]),
});
export type FactorySettlement = typeof Settlement.Type;

const isInstant = Schema.is(Instant);
const isRef = Schema.is(Ref);
const strict = { onExcessProperty: "error" } as const;
const decode = {
  link: Schema.decodeUnknownSync(Link, strict),
  assignment: Schema.decodeUnknownSync(Assignment, strict),
  policy: Schema.decodeUnknownSync(Policy),
  reserve: Schema.decodeUnknownSync(ReserveInput),
  settlement: Schema.decodeUnknownSync(Settlement),
  binding: Schema.decodeUnknownSync(Binding),
  instant: Schema.decodeUnknownSync(Instant),
};
export { decode as accountingDecode };

export const corrupt = () => new Error("Corrupt Factory accounting row");
export const parsed = <A>(
  decoder: (value: unknown) => A,
  value: NodeSqlite.SQLOutputValue | undefined,
) => {
  if (value === null || value === undefined) return null;
  try {
    return decoder(JSON.parse(String(value)));
  } catch {
    // Never echo stored rows into errors.
    throw corrupt();
  }
};
export const payerKey = (payer: FactoryPayer) => JSON.stringify([payer.kind, payer.ref]);
// The entry sits between storage and conversation in a target, so it is skipped here.
export const conversationOf = (target: unknown) => {
  const [storeId, storageId, , conversationId] = JSON.parse(String(target)) as Array<unknown>;
  return JSON.stringify([storeId, storageId, conversationId]);
};
const sha256 = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Identification seals the verified saved request (its body through the F1 fingerprint) with the
// attempt's identity and link; an assignment chains onto that seal, so no body is hashed twice.
const SAVED = (
  "receipt_id environment_id source_namespace request_id instance_id sequence " +
  "fingerprint envelope_json release_eligible held_by_generation"
).split(" ");
export const IDENTIFIED = (
  "attempt_id receipt_id receipt_fingerprint native_key store_id binding_json " +
  "prior_attempt_id link_json identified_at"
).split(" ");
// A receipt's immutable hold stamp is the latest Stop before it unless a release before it covers
// that Stop, and no other control event of its instance shares the receipt's position.
const latestBefore = (table: string) =>
  `(SELECT generation FROM factory_intake_${table} WHERE instance_id = ?1 AND sequence < ?2
    ORDER BY sequence DESC LIMIT 1)`;
const alone = (table: string) =>
  `NOT EXISTS (SELECT 1 FROM factory_intake_${table} WHERE instance_id = ?1 AND sequence = ?2)`;
const SAVED_POSITION = `SELECT last_sequence, ${latestBefore("stop")} AS stop, ${latestBefore("release")} AS released
  FROM factory_intake_instance WHERE instance_id = ?1
    AND ${alone("stop")} AND ${alone("owner")} AND ${alone("resolution")} AND ${alone("observation")}
    AND ${alone("release")}`;
export const identityOf = (row: Row, saved: string) =>
  sha256([saved, ...IDENTIFIED.map((c) => row[c])]);
export const sealOf = (row: Row) =>
  sha256([
    row.identification_digest,
    row.assignment_json,
    row.assigned_at,
    row.payer_key,
    row.grant_ref,
    row.reservation_json,
  ]);
export const assignedSince = (row: Row) =>
  Math.max(decode.instant(row.identified_at), decode.instant(row.assigned_at));
export const expiresAtOf = (reservation: FactoryReserveInput) =>
  Math.min(reservation.validUntil, reservation.eligibility.grant.expiresAt);

const payerMatches = (target: FactoryAttemptBinding["target"], payer: FactoryPayer) => {
  switch (target.kind) {
    case "instance":
      return payer.kind === "account" && (target.expectedAccount ?? payer.ref) === payer.ref;
    case "pool":
      return payer.kind === "pool" && payer.ref === target.poolRef;
    case "directApi":
      return payer.kind === "directApi";
  }
};

/**
 * A saved receipt row only while it is still exactly what F1 accepted: canonical envelope, key
 * columns, release eligibility, a position of its own and its hold stamp, with any earlier release
 * that cleared the stamp proven. One primary-key read and indexed control reads, never attempts.
 */
function savedReceiptProof(
  db: NodeSqlite.DatabaseSync,
  controlOf: (instanceId: string) => Control,
  provenRelease: (control: Control, row: Row) => FactoryRelease,
) {
  return (receiptId: string) => {
    const receipt = db
      .prepare("SELECT * FROM factory_intake_receipt WHERE receipt_id = ?")
      .get(receiptId);
    if (!receipt) return undefined;
    // F1's fingerprint omits environment, source and request, so the key columns are compared too.
    const envelope = (() => {
      try {
        return decodeEnvelope({ ...JSON.parse(String(receipt.envelope_json)), body: receipt.body });
      } catch {
        throw corrupt();
      }
    })();
    const { body: _body, ...stored } = envelope;
    const instance = db.prepare(SAVED_POSITION).get(envelope.instanceId, Number(receipt.sequence));
    const stop = instance?.stop ?? null;
    const hold = stop !== null && Number(stop) > Number(instance?.released ?? 0) ? stop : null;
    if (
      !isText(receipt.receipt_id) ||
      JSON.stringify(stored) !== receipt.envelope_json ||
      fingerprintOf(envelope) !== receipt.fingerprint ||
      envelope.environmentId !== receipt.environment_id ||
      envelope.sourceNamespace !== receipt.source_namespace ||
      envelope.requestId !== receipt.request_id ||
      envelope.instanceId !== receipt.instance_id ||
      receipt.release_eligible !== (envelope.actor.kind === "person" ? 1 : 0) ||
      !Number.isSafeInteger(receipt.sequence) ||
      !Number.isSafeInteger(instance?.last_sequence) ||
      !(
        Number(receipt.sequence) >= 1 && Number(receipt.sequence) <= Number(instance?.last_sequence)
      ) ||
      hold !== receipt.held_by_generation
    ) {
      throw corrupt();
    }
    const control = controlOf(envelope.instanceId);
    // The latest release need not be the one that made this receipt unstamped.
    if (stop !== null && hold === null && stop !== control.releasedGeneration) {
      const release = db
        .prepare("SELECT * FROM factory_intake_release WHERE instance_id = ? AND generation = ?")
        .get(envelope.instanceId, stop);
      if (!release || instance?.released !== stop) throw corrupt();
      provenRelease(control, release);
    }
    return { receipt, control };
  };
}

/**
 * T3's reservation read side on a caller's open v2 handle, for the file the caller bound and opened.
 * Every call reads inside the caller's transaction and never begins, ends, writes or reads a clock.
 */
export function accountingReader(db: NodeSqlite.DatabaseSync, path: string, file: OpenedFile) {
  const { controlOf, provenRelease, claimOfSaved } = claimProof(db, file.storeIncarnation);
  const savedReceiptOf = savedReceiptProof(db, controlOf, provenRelease);

  const refused = (reason: string) => ({ outcome: "refused", reason }) as const;
  const attemptRow = (attemptId: string) =>
    db.prepare("SELECT * FROM factory_accounting_attempt WHERE attempt_id = ?").get(attemptId);
  const conflictsOf = (attemptId: string) =>
    db.prepare("SELECT * FROM factory_accounting_conflict WHERE attempt_id = ?").all(attemptId);
  /**
   * A saved receipt only while it is still exactly what F1 accepted, with every attempt of it still
   * sealed as identified and assigned. Every operation that relies on an attempt reads it here first.
   */
  const receiptOf = (receiptId: string, proveLineage = false) => {
    const verified = savedReceiptOf(receiptId);
    if (!verified) return undefined;
    const { receipt, control } = verified;
    const saved = sha256(SAVED.map((column) => receipt[column]));
    // A replay or a later round cannot legitimize an older Repeat link, a changed receipt, or a
    // changed identity or assignment of any attempt of the receipt, its ancestors included.
    let lineageReady = true;
    const priorFacts = proveLineage
      ? `, p.state AS prior_state, p.close_id AS prior_close, p.settlement_json AS prior_settlement,
         p.native_key AS prior_key, p.store_id AS prior_store, p.assignment_json AS prior_assignment`
      : "";
    const history = db.prepare(
      `SELECT a.*, p.receipt_id AS prior_receipt${priorFacts} FROM factory_accounting_attempt a
       LEFT JOIN factory_accounting_attempt p ON p.attempt_id = a.prior_attempt_id
       WHERE a.receipt_id = ?`,
    );
    for (const row of history.iterate(receiptId)) {
      if (
        row.receipt_fingerprint !== receipt.fingerprint ||
        row.identification_digest !== identityOf(row, saved) ||
        (row.assignment_json !== null && row.assignment_digest !== sealOf(row))
      ) {
        throw corrupt();
      }
      const link = parsed(decode.link, row.link_json);
      if (
        link !== null &&
        (link.attemptId !== row.prior_attempt_id || row.prior_receipt !== receiptId)
      ) {
        throw corrupt();
      }
      if (proveLineage && link !== null) {
        const prior = parsed(decode.assignment, row.prior_assignment);
        if (
          prior === null ||
          assignmentOf(row)?.owner !== prior.owner ||
          prior.nativeKey.storeId !== row.prior_store ||
          factoryTargetOf(prior.nativeKey) !== row.prior_key ||
          conversationOf(row.prior_key) !== conversationOf(row.native_key) ||
          !predecessorReady(link.kind, row.prior_state, row.prior_settlement) ||
          (link.kind === "next-round"
            ? factoryTargetOf(link.predecessor) !== row.prior_key
            : link.closeId !== row.prior_close)
        )
          lineageReady = false;
      }
    }
    return { receipt, saved, lineageReady, control };
  };
  const assignmentOf = (row: Row) => parsed(decode.assignment, row.assignment_json);
  const revoked = (grantRef: string) =>
    db.prepare("SELECT 1 FROM factory_accounting_revocation WHERE grant_ref = ?").get(grantRef) !==
    undefined;
  const policyOf = (key: string) => {
    const row = db
      .prepare(
        "SELECT policy_id, policy_json FROM factory_accounting_policy WHERE payer_key = ? ORDER BY revision DESC LIMIT 1",
      )
      .get(key);
    const policy = parsed(decode.policy, row?.policy_json);
    if (policy !== null && (policy.policyId !== row?.policy_id || payerKey(policy.payer) !== key)) {
      throw corrupt();
    }
    return policy;
  };
  const contradicted = (receiptId: unknown) =>
    db
      .prepare(
        `SELECT 1 FROM factory_accounting_attempt JOIN factory_accounting_conflict USING (attempt_id)
         WHERE receipt_id = ? LIMIT 1`,
      )
      .get(String(receiptId)) !== undefined;
  /**
   * A link stays usable only while its predecessor is completed or proven unsent and no attempt of
   * the receipt's single line is contradicted. Every contradiction is a recorded conflict.
   */
  const predecessorReady = (
    kind: FactoryAttemptLink["kind"],
    state: unknown,
    settlement: Row[string] | undefined,
  ) =>
    kind === "next-round"
      ? state === "settled" && parsed(decode.settlement, settlement)?.outcome === "completed"
      : state === "not-sent";
  const linkReady = (kind: FactoryAttemptLink["kind"], prior: Row) =>
    predecessorReady(kind, prior.state, prior.settlement_json) && !contradicted(prior.receipt_id);
  /** Whether an assignment names exactly this attempt, its saved request and its selected target. */
  const assignedTo = (row: Row, receipt: Row, assignment: FactoryAssignment) => {
    const { target, mode } = assignment.binding;
    return (
      assignment.attemptId === row.attempt_id &&
      assignment.receiptId === row.receipt_id &&
      assignment.fingerprint === row.receipt_fingerprint &&
      assignment.destination === receipt.environment_id &&
      assignment.sourceNamespace === receipt.source_namespace &&
      assignment.requestId === receipt.request_id &&
      assignment.instanceId === receipt.instance_id &&
      assignment.nativeKey.storeId === row.store_id &&
      factoryTargetOf(assignment.nativeKey) === row.native_key &&
      JSON.stringify(assignment.binding) === row.binding_json &&
      assignment.mode === mode &&
      (mode !== "interactive" || receipt.release_eligible === 1) &&
      (target.kind === "pool" || assignment.providerInstanceId === target.providerInstanceId) &&
      payerMatches(target, assignment.payer)
    );
  };
  /**
   * Where the current v2 control departs from a request: it needs an adopted owner, no hold, the
   * current open generation and that owner's exact epoch. An adopted epoch outside the printable
   * `Ref` alphabet can never match a session, so it never reserves.
   */
  const controlGap = (control: Control, request?: FactoryReserveInput) => {
    if (control.ownerOrdinal === 0) return "not-established";
    if (holdOf(control) !== null) return "held";
    if (request === undefined) return null;
    const { session, eligibility } = request;
    if (eligibility.generation !== control.generation) return "stale-generation";
    if (session.epoch !== control.ownerEpoch || eligibility.epoch !== session.epoch)
      return "stale-epoch";
    return null;
  };
  /**
   * The receipt's real delivery claim, by the current or an earlier adopted owner. A claim, even an
   * acknowledged one on this native storage and conversation, never proves assignment or dispatch.
   */
  const claimGap = (receipt: Row, row: Row, control: Control) => {
    const outcome = claimOfSaved(receipt, control);
    if (outcome === undefined) return "unclaimed";
    if (outcome?.kind === "refused") return "delivery-refused";
    const [, storageId, , conversationId] = JSON.parse(String(row.native_key)) as Array<unknown>;
    if (
      outcome?.kind === "acknowledged" &&
      (outcome.delivery.storageId !== storageId ||
        outcome.delivery.nativeConversationId !== conversationId)
    )
      return "delivery-mismatch";
    return null;
  };
  /** Where evidence departs from the attempt's binding, link, assignment and session. */
  const evidenceGap = (row: Row, receipt: Row, request: FactoryReserveInput) => {
    const { eligibility: evidence, session } = request;
    const binding = parsed(decode.binding, row.binding_json)!;
    const link = parsed(decode.link, row.link_json);
    const assignment = assignmentOf(row);
    if (assignment === null) return "assignment-missing";
    const { target } = binding;
    if (
      evidence.attemptId !== row.attempt_id ||
      evidence.destination !== receipt.environment_id ||
      evidence.driver !== binding.driver ||
      evidence.model !== binding.model ||
      evidence.mode.value !== binding.mode ||
      (target.kind === "pool" && evidence.mode.coverage !== "every-upstream") ||
      !binding.capabilities.every((capability) => evidence.capabilities.includes(capability)) ||
      (target.kind !== "pool" && evidence.providerInstanceId !== target.providerInstanceId)
    ) {
      return "evidence-mismatch";
    }
    if (!payerMatches(target, evidence.payer)) return "payer-substitution";
    if (link !== null) {
      const prior = attemptRow(link.attemptId);
      if (prior === undefined || assignmentOf(prior) === null) throw corrupt();
      if (!linkReady(link.kind, prior)) return "predecessor-changed";
      const previous = parsed(decode.reserve, prior.reservation_json)!.eligibility;
      if (
        previous.routeId !== evidence.routeId ||
        previous.providerInstanceId !== evidence.providerInstanceId ||
        payerKey(previous.payer) !== payerKey(evidence.payer) ||
        (link.kind === "next-round" && previous.grant.ref !== evidence.grant.ref)
      ) {
        return "route-changed";
      }
    }
    if (
      payerKey(evidence.payer) !== payerKey(assignment.payer) ||
      evidence.routeId !== assignment.routeId ||
      evidence.providerInstanceId !== assignment.providerInstanceId ||
      evidence.grant.ref !== assignment.grantRef
    ) {
      return "assignment-mismatch";
    }
    if (evidence.storeId !== row.store_id || session.storeId !== row.store_id) {
      return "store-mismatch";
    }
    return null;
  };

  /**
   * Proves one open reservation inside the caller's transaction, which must hold `BEGIN IMMEDIATE`
   * across its own Stop verdict, this read and the handoff. It never begins, ends or writes, reads
   * no clock, grants nothing alone, and leaves every reservation counted. A replay or a claim is no
   * permit to send.
   */
  const reservationProof = (attemptId: string, at: number) => {
    const unavailable = (reason: string) => ({ outcome: "unavailable", reason }) as const;
    if (!db.isTransaction) return unavailable("no-transaction");
    if (!isInstant(at)) return unavailable("invalid-instant");
    try {
      requireOpenedFile(db, path, file);
    } catch {
      return unavailable("unknown-intake");
    }
    const row = isRef(attemptId) ? attemptRow(attemptId) : undefined;
    if (row === undefined) return unavailable("unknown-attempt");
    try {
      const verified = receiptOf(String(row.receipt_id), true);
      if (verified === undefined) throw corrupt();
      const { receipt, lineageReady, control } = verified;
      const established = controlGap(control);
      if (established !== null) return refused(established);
      if (row.state !== "reserved") return refused(`attempt-${String(row.state)}`);
      if (row.close_id !== null) return refused("attempt-closed");
      if (row.close_reason !== null || row.closed_at !== null) return refused("invalid-evidence");
      const reservation = parsed(decode.reserve, row.reservation_json)!;
      const assignment = assignmentOf(row)!;
      const evidence = reservation.eligibility;
      if (
        reservation.attemptId !== attemptId ||
        row.payer_key !== payerKey(evidence.payer) ||
        row.grant_ref !== evidence.grant.ref ||
        !assignedTo(row, receipt, assignment)
      ) {
        return refused("ledger-mismatch");
      }
      if (revoked(evidence.grant.ref)) return refused("grant-revoked");
      if (contradicted(row.receipt_id)) return refused("contradicted");
      if (!lineageReady) return refused("predecessor-changed");
      const gap =
        evidenceGap(row, receipt, reservation) ??
        controlGap(control, reservation) ??
        claimGap(receipt, row, control);
      if (gap !== null) return refused(gap);
      const policy = policyOf(String(row.payer_key));
      if (policy === null) return refused("budget-policy-missing");
      if (policy.policyId !== reservation.policyId) return refused("policy-changed");
      if (evidence.checkedAt < assignedSince(row)) return refused("evidence-stale");
      const notBefore = evidence.checkedAt;
      const expiresAt = expiresAtOf(reservation);
      if (at < notBefore) return refused("clock-behind");
      if (at >= expiresAt) return refused("expired");
      // The prompt, its fingerprint and the client's request key stay behind the seal.
      const { fingerprint: _f, sourceNamespace: _s, requestId: _r, ...assigned } = assignment;
      return {
        outcome: "proven",
        ...assigned,
        policyId: reservation.policyId,
        storeId: String(row.store_id),
        target: String(row.native_key),
        generation: control.generation,
        epoch: reservation.session.epoch,
        notBefore,
        expiresAt,
        seal: String(row.assignment_digest),
      } as const;
    } catch {
      return refused("invalid-evidence");
    }
  };

  return {
    reservationProof,
    attemptRow,
    conflictsOf,
    receiptOf,
    assignmentOf,
    revoked,
    policyOf,
    linkReady,
    assignedTo,
    controlGap,
    claimGap,
    evidenceGap,
  };
}

export function reservationReader(db: NodeSqlite.DatabaseSync, path: string, file: OpenedFile) {
  const { reservationProof } = accountingReader(db, path, file);
  return Object.freeze({ reservationProof });
}
