// @effect-diagnostics nodeBuiltinImport:off - The private intake file format and its one-way, copy-only v1 upgrade.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const Actor = Schema.Struct({
  kind: Schema.Literals(["person", "schedule", "agent"]),
  id: Schema.String,
});
export type FactoryActor = typeof Actor.Type;
const isActor = Schema.is(Actor);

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

export class FactoryIntakeStoreError extends Schema.TaggedError<FactoryIntakeStoreError>()(
  "FactoryIntakeStoreError",
  { operation: Schema.String, cause: Schema.Defect() },
) {}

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
export const isFileRefusal = Schema.is(FactoryIntakeFileRefusal);

const APPLICATION_ID = 0x54334649; // T3FI
export const CONTROL_VERSION = 2;

// The F1 schema (1b4b258a0e), verbatim: an upgrade source must match it exactly.
const V1_SCHEMA = `
CREATE TABLE factory_intake_instance (
  instance_id TEXT PRIMARY KEY,
  last_sequence INTEGER NOT NULL,
  last_generation INTEGER NOT NULL
);
CREATE TABLE factory_intake_receipt (
  receipt_id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  source_namespace TEXT NOT NULL,
  request_id TEXT NOT NULL,
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  sequence INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  body TEXT NOT NULL,
  release_eligible INTEGER NOT NULL,
  held_by_generation INTEGER,
  UNIQUE (environment_id, source_namespace, request_id),
  UNIQUE (instance_id, sequence)
);
CREATE TABLE factory_intake_envelope (
  receipt_id TEXT PRIMARY KEY REFERENCES factory_intake_receipt(receipt_id),
  delivery_state TEXT NOT NULL
);
CREATE TABLE factory_intake_stop (
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  stop_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (instance_id, stop_id),
  UNIQUE (instance_id, generation),
  UNIQUE (instance_id, sequence)
);
`;

// Receipts, Stops, owner adoptions, resolutions and releases share one per-instance sequence.
// A Stop is immutable intent; whether it is resolved or released is read from the later rows.
// The instance holds while last_generation > released_generation. A delivery row is the custody
// claim and its one terminal outcome; it never consumes a sequence or changes the control rows.
const V2_SCHEMA = `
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
const requireShape = (db: NodeSqlite.DatabaseSync, ddl: string) => {
  if (JSON.stringify(db.prepare(shapeQuery).all()) !== expectedShape(ddl))
    throw refuse("incomplete");
};

const pragma = (db: NodeSqlite.DatabaseSync, name: string) =>
  (db.prepare(`PRAGMA ${name}`).get() as Row)[name];

// SQLITE_NOTADB: a file SQLite cannot read as a database at all.
export const isNotDatabase = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "errcode" in cause &&
  typeof cause.errcode === "number" &&
  (cause.errcode & 0xff) === 26;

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
  if (fileIdentity(path) !== file.identity) throw refuse("inconsistent");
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

export function createV2(db: NodeSqlite.DatabaseSync) {
  const storeIncarnation = NodeCrypto.randomUUID();
  db.exec(
    `${V2_SCHEMA} PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${CONTROL_VERSION};`,
  );
  db.prepare("INSERT INTO factory_intake_meta VALUES (1, ?)").run(storeIncarnation);
  return storeIncarnation;
}

/** A persisted identity: well-formed and not blank, as `requireIdentity` demands on write. */
export const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.isWellFormed();
export const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

interface V1Snapshot {
  readonly instances: ReadonlyArray<Row>;
  readonly receipts: ReadonlyArray<Row>;
  readonly envelopes: ReadonlyArray<Row>;
  readonly stops: ReadonlyArray<Row>;
}

// Proves every invariant F1 maintains, so only files F1 could have written are carried forward.
function requireV1Invariants({ instances, receipts, envelopes, stops }: V1Snapshot) {
  const inconsistent = () => refuse("inconsistent");
  const delivered = new Map(envelopes.map((row) => [row.receipt_id, row.delivery_state]));
  if (delivered.size !== receipts.length) throw inconsistent();
  for (const instance of instances) {
    const instanceId = instance.instance_id;
    const lastSequence = instance.last_sequence;
    const lastGeneration = instance.last_generation;
    if (!isText(instanceId) || !isCount(lastSequence) || !isCount(lastGeneration))
      throw inconsistent();
    const own = stops
      .filter((stop) => stop.instance_id === instanceId)
      .toSorted((a, b) => Number(a.generation) - Number(b.generation));
    const used = new Set<unknown>();
    let entries = own.length;
    own.forEach((stop, index) => {
      if (
        stop.generation !== index + 1 ||
        (index > 0 && Number(stop.sequence) <= Number(own[index - 1]?.sequence)) ||
        stop.status !== "pending" ||
        !isText(stop.stop_id) ||
        !isActor({ kind: stop.actor_kind, id: stop.actor_id }) ||
        !isText(stop.actor_id)
      )
        throw inconsistent();
      used.add(stop.sequence);
    });
    if (own.length !== lastGeneration) throw inconsistent();
    for (const row of receipts.filter((receipt) => receipt.instance_id === instanceId)) {
      const envelope = decodeEnvelope({
        ...(JSON.parse(String(row.envelope_json)) as object),
        body: row.body,
      });
      const holding = own.filter((stop) => Number(stop.sequence) < Number(row.sequence)).at(-1);
      if (
        !isText(row.receipt_id) ||
        fingerprintOf(envelope) !== row.fingerprint ||
        envelope.environmentId !== row.environment_id ||
        envelope.sourceNamespace !== row.source_namespace ||
        envelope.requestId !== row.request_id ||
        envelope.instanceId !== instanceId ||
        row.release_eligible !== (envelope.actor.kind === "person" ? 1 : 0) ||
        row.held_by_generation !== (holding?.generation ?? null) ||
        delivered.get(row.receipt_id) !== "saved"
      )
        throw inconsistent();
      used.add(row.sequence);
      entries++;
    }
    // F1 consumes a sequence only for a committed receipt or Stop.
    if (
      used.size !== lastSequence ||
      entries !== lastSequence ||
      [...used].some((sequence) => !isCount(sequence) || sequence < 1 || sequence > lastSequence)
    )
      throw inconsistent();
  }
  const known = new Set(instances.map((instance) => instance.instance_id));
  if ([...receipts, ...stops].some((row) => !known.has(row.instance_id))) throw inconsistent();
}

const exists = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const companionsOf = (path: string) => [`${path}-journal`, `${path}-wal`, `${path}-shm`];

// A closed, complete file has no journal, WAL or shared memory beside it. Anything else may hold
// pages outside the file or belong to a live handle, so its own bytes are not the whole file.
function closedState(path: string) {
  if (companionsOf(path).some(exists)) return undefined;
  const stat = NodeFS.statSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

/**
 * Reads a closed file's own bytes with immutable=1, which takes no lock and creates no journal,
 * WAL or shared memory. `undefined` means the file was not closed, or changed while read, so the
 * read proves nothing: it would miss live WAL frames or a concurrent writer.
 */
function readClosed<A>(path: string, read: (db: NodeSqlite.DatabaseSync) => A) {
  const before = closedState(path);
  if (before === undefined) return undefined;
  const uri = NodeURL.pathToFileURL(path);
  uri.search = "immutable=1";
  const db = new NodeSqlite.DatabaseSync(uri.href, { readOnly: true });
  let value: A;
  try {
    db.exec("BEGIN");
    value = read(db);
  } catch (cause) {
    if (closedState(path) !== before) return undefined;
    throw isNotDatabase(cause) ? refuse("foreign") : cause;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
  return closedState(path) === before ? { value } : undefined;
}

/**
 * The version a closed file states in its own bytes, refusing a foreign, newer or damaged one.
 * Only a refusal is final: whatever else it reads is decided again under the writer lock.
 */
export const closedVersion = (path: string) =>
  exists(path) ? readClosed(path, fileVersion)?.value : undefined;

function readV1(sourcePath: string): V1Snapshot {
  const read = readClosed(sourcePath, readV1Snapshot);
  if (read === undefined) throw refuse("incomplete");
  return read.value;
}

function readV1Snapshot(db: NodeSqlite.DatabaseSync): V1Snapshot {
  if (pragma(db, "application_id") !== APPLICATION_ID) throw refuse("foreign");
  if (pragma(db, "user_version") !== 1) throw refuse("unknown-version");
  requireShape(db, V1_SCHEMA);
  if (pragma(db, "quick_check") !== "ok" || db.prepare("PRAGMA foreign_key_check").all().length > 0)
    throw refuse("inconsistent");
  const snapshot = {
    instances: db.prepare("SELECT * FROM factory_intake_instance").all(),
    receipts: db.prepare("SELECT * FROM factory_intake_receipt ORDER BY sequence").all(),
    envelopes: db.prepare("SELECT * FROM factory_intake_envelope").all(),
    stops: db.prepare("SELECT * FROM factory_intake_stop").all(),
  };
  try {
    requireV1Invariants(snapshot);
  } catch (cause) {
    throw isFileRefusal(cause) ? cause : refuse("inconsistent");
  }
  return snapshot;
}

function writeV2(path: string, { instances, receipts, envelopes, stops }: V1Snapshot) {
  const db = new NodeSqlite.DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    db.exec("PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
    const storeIncarnation = createV2(db);
    // Rows are copied verbatim; v1 Stops were all pending, so v2 records no resolution or owner.
    const copy = (sql: string, rows: ReadonlyArray<Row>, columns: ReadonlyArray<string>) => {
      const insert = db.prepare(sql);
      for (const row of rows)
        insert.run(...columns.map((column) => row[column] as NodeSqlite.SQLInputValue));
    };
    copy("INSERT INTO factory_intake_instance VALUES (?, ?, ?, 0, 0, NULL)", instances, [
      "instance_id",
      "last_sequence",
      "last_generation",
    ]);
    copy("INSERT INTO factory_intake_receipt VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", receipts, [
      "receipt_id",
      "environment_id",
      "source_namespace",
      "request_id",
      "instance_id",
      "sequence",
      "fingerprint",
      "envelope_json",
      "body",
      "release_eligible",
      "held_by_generation",
    ]);
    copy("INSERT INTO factory_intake_envelope VALUES (?, ?)", envelopes, [
      "receipt_id",
      "delivery_state",
    ]);
    copy("INSERT INTO factory_intake_stop VALUES (?, ?, ?, ?, ?, ?)", stops, [
      "instance_id",
      "stop_id",
      "generation",
      "sequence",
      "actor_kind",
      "actor_id",
    ]);
    if (db.prepare("PRAGMA foreign_key_check").all().length > 0)
      throw new Error("Upgraded Factory intake fails its foreign keys");
    db.exec("COMMIT");
    if (fileVersion(db) !== CONTROL_VERSION) throw new Error("Upgraded Factory intake is not v2");
    return storeIncarnation;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

function syncDirectory(directory: string) {
  const handle = NodeFS.openSync(directory, "r");
  try {
    NodeFS.fsyncSync(handle);
  } finally {
    NodeFS.closeSync(handle);
  }
}

/**
 * Upgrades a disposable, authentic v1 copy into a new v2 file at `targetPath`. The source is only
 * read, in one snapshot. The target appears whole by a no-overwrite link, or not at all.
 */
export const upgradeV1Copy = Effect.fn("FactoryIntakeStore.upgradeV1Copy")(function* (
  sourcePath: string,
  targetPath: string,
) {
  return yield* Effect.try({
    try: () => {
      // A stale journal or WAL at the target would be replayed into the new file on its first open.
      if ([targetPath, ...companionsOf(targetPath)].some(exists)) throw refuse("target-exists");
      const snapshot = readV1(sourcePath);
      const directory = NodePath.dirname(targetPath);
      const temp = NodePath.join(
        directory,
        `.${NodePath.basename(targetPath)}.${NodeCrypto.randomUUID()}.upgrade`,
      );
      try {
        const storeIncarnation = writeV2(temp, snapshot);
        try {
          NodeFS.linkSync(temp, targetPath);
        } catch (cause) {
          throw (cause as NodeJS.ErrnoException).code === "EEXIST"
            ? refuse("target-exists")
            : cause;
        }
        syncDirectory(directory);
        return {
          storeIncarnation,
          receipts: snapshot.receipts.length,
          stops: snapshot.stops.length,
        };
      } finally {
        NodeFS.rmSync(temp, { force: true });
        NodeFS.rmSync(`${temp}-journal`, { force: true });
      }
    },
    catch: (cause) =>
      isFileRefusal(cause)
        ? cause
        : new FactoryIntakeStoreError({ operation: "upgradeV1Copy", cause }),
  });
});
