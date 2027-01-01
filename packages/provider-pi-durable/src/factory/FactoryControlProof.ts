// @effect-diagnostics nodeBuiltinImport:off - The private v2 intake/control file proof, shared by T3 and the Factory daemon; synchronous inside the caller's transaction.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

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

// Receipts, Stops, owner adoptions, resolutions and releases share one per-instance sequence.
// A Stop is immutable intent; whether it is resolved or released is read from the later rows.
// The instance holds while last_generation > released_generation. Delivery claims (one outcome
// each) and T3's accounting ledger never consume a sequence or change the control rows.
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
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  PRIMARY KEY (instance_id, stop_id, owner_ordinal),
  UNIQUE (instance_id, sequence),
  FOREIGN KEY (instance_id, stop_id) REFERENCES factory_intake_stop(instance_id, stop_id),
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
        `SELECT 1 WHERE ${["receipt", "stop", "owner", "resolution", "release"]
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

  return { controlOf, requireRelease };
}
