// @effect-diagnostics nodeBuiltinImport:off - A private synchronous SQLite file shared with the Factory daemon; each transaction is a few statements.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Actor = Schema.Struct({
  kind: Schema.Literals(["person", "schedule", "agent"]),
  id: Schema.String,
});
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
const decodeEnvelope = Schema.decodeUnknownSync(Envelope);

export interface FactoryIntakeReceipt extends FactoryIntakeEnvelope {
  readonly receiptId: string;
  readonly sequence: number;
  readonly fingerprint: string;
  readonly releaseEligible: boolean;
  readonly heldByGeneration: number | null;
}

export interface FactoryStop {
  readonly instanceId: string;
  readonly stopId: string;
  readonly generation: number;
  readonly sequence: number;
  readonly actor: FactoryActor;
  readonly status: "pending";
}

export type FactoryAcceptResult =
  | { readonly outcome: "saved" | "replayed"; readonly receipt: FactoryIntakeReceipt }
  | { readonly outcome: "conflict"; readonly receiptId: string };

export interface FactoryInstanceControl {
  readonly instanceId: string;
  readonly holdGeneration: number | null;
  readonly stops: ReadonlyArray<FactoryStop>;
  readonly receipts: ReadonlyArray<FactoryIntakeReceipt>;
}

export class FactoryIntakeStoreError extends Schema.TaggedError<FactoryIntakeStoreError>()(
  "FactoryIntakeStoreError",
  { operation: Schema.String, cause: Schema.Defect() },
) {}

const SCHEMA_VERSION = 1;
const APPLICATION_ID = 0x54334649; // T3FI

// Receipts and Stops share one per-instance sequence, so their order is explicit after reopen.
const SCHEMA = `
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

const fingerprintOf = (envelope: FactoryIntakeEnvelope) =>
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

type Row = Record<string, NodeSqlite.SQLOutputValue>;

// SQLite replaces lone surrogates with U+FFFD, which would alias distinct keys or change a saved body.
function requireSqlText(...values: string[]) {
  if (values.some((value) => !value.isWellFormed()))
    throw new Error("Invalid Unicode in Factory input");
}

const receiptOf = (row: Row): FactoryIntakeReceipt => {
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

const stopOf = (row: Row): FactoryStop => {
  if (row.status !== "pending") throw new Error("Unknown Factory Stop status");
  return {
    instanceId: String(row.instance_id),
    stopId: String(row.stop_id),
    generation: Number(row.generation),
    sequence: Number(row.sequence),
    actor: { kind: row.actor_kind as FactoryActor["kind"], id: String(row.actor_id) },
    status: row.status,
  };
};

/** Opens one connection to the private intake/control file; the caller owns its directory. */
export const open = Effect.fn("FactoryIntakeStore.open")(function* (dbPath: string) {
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        new NodeSqlite.DatabaseSync(dbPath, { enableForeignKeyConstraints: true, timeout: 5000 }),
      catch: (cause) => new FactoryIntakeStoreError({ operation: "open", cause }),
    }),
    (handle) => Effect.sync(() => handle.close()),
  );
  const transaction = <A>(operation: string, body: () => A, begin = "BEGIN IMMEDIATE") =>
    Effect.try({
      try: () => {
        db.exec(begin);
        try {
          const result = body();
          db.exec("COMMIT");
          return result;
        } catch (cause) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw cause;
        }
      },
      catch: (cause) => new FactoryIntakeStoreError({ operation, cause }),
    });

  yield* transaction("migrate", () => {
    const { user_version: version } = db.prepare("PRAGMA user_version").get() as Row;
    const applicationId = db.prepare("PRAGMA application_id").get()?.application_id;
    if (
      applicationId === 0 &&
      version === 0 &&
      !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()
    ) {
      db.exec(
        `${SCHEMA} PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`,
      );
      return;
    }
    if (applicationId !== APPLICATION_ID) throw new Error("Not a Factory intake file");
    if (version !== SCHEMA_VERSION) throw new Error(`Unknown intake schema ${version}`);
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (
        'factory_intake_instance', 'factory_intake_receipt', 'factory_intake_envelope', 'factory_intake_stop'
      )`,
      )
      .all();
    if (tables.length !== 4) throw new Error("Missing Factory intake tables");
  });
  yield* Effect.try({
    try: () => db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;"),
    catch: (cause) => new FactoryIntakeStoreError({ operation: "open", cause }),
  });

  const holdGenerationOf = (instanceId: string) => {
    requireSqlText(instanceId);
    const row = db
      .prepare(
        "SELECT * FROM factory_intake_stop WHERE instance_id = ? ORDER BY generation DESC LIMIT 1",
      )
      .get(instanceId);
    return row === undefined ? null : stopOf(row).generation;
  };

  const nextSequence = (instanceId: string) => {
    db.prepare(
      "INSERT INTO factory_intake_instance (instance_id, last_sequence, last_generation) VALUES (?, 0, 0) ON CONFLICT DO NOTHING",
    ).run(instanceId);
    return db
      .prepare(
        "UPDATE factory_intake_instance SET last_sequence = last_sequence + 1 WHERE instance_id = ? RETURNING last_sequence, last_generation",
      )
      .get(instanceId) as Row;
  };

  const prior = (input: FactoryIntakeEnvelope) => {
    const envelope = decodeEnvelope(input);
    requireSqlText(
      envelope.environmentId,
      envelope.sourceNamespace,
      envelope.requestId,
      envelope.instanceId,
      envelope.body,
    );
    const fingerprint = fingerprintOf(envelope);
    const existing = db
      .prepare(
        "SELECT * FROM factory_intake_receipt WHERE environment_id = ? AND source_namespace = ? AND request_id = ?",
      )
      .get(envelope.environmentId, envelope.sourceNamespace, envelope.requestId) as Row | undefined;
    const result: FactoryAcceptResult | null =
      existing === undefined
        ? null
        : existing.fingerprint === fingerprint
          ? { outcome: "replayed", receipt: receiptOf(existing) }
          : { outcome: "conflict", receiptId: String(existing.receipt_id) };
    return { envelope, fingerprint, result };
  };

  const accept = (input: FactoryIntakeEnvelope) =>
    transaction("accept", (): FactoryAcceptResult => {
      const { envelope, fingerprint, result } = prior(input);
      if (result !== null) return result;
      const sequence = Number(nextSequence(envelope.instanceId).last_sequence);
      const { body, ...rest } = envelope;
      const row = db
        .prepare(
          `INSERT INTO factory_intake_receipt (receipt_id, environment_id, source_namespace, request_id, instance_id,
             sequence, fingerprint, envelope_json, body, release_eligible, held_by_generation)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(
          NodeCrypto.randomUUID(),
          envelope.environmentId,
          envelope.sourceNamespace,
          envelope.requestId,
          envelope.instanceId,
          sequence,
          fingerprint,
          JSON.stringify(rest),
          body,
          envelope.actor.kind === "person" ? 1 : 0,
          holdGenerationOf(envelope.instanceId),
        ) as Row;
      db.prepare(
        "INSERT INTO factory_intake_envelope (receipt_id, delivery_state) VALUES (?, 'saved')",
      ).run(String(row.receipt_id));
      return { outcome: "saved", receipt: receiptOf(row) };
    });

  const stop = (instanceId: string, stopId: string, actor: FactoryActor) =>
    transaction("stop", () => {
      requireSqlText(instanceId, stopId, actor.id);
      const existing = db
        .prepare("SELECT * FROM factory_intake_stop WHERE instance_id = ? AND stop_id = ?")
        .get(instanceId, stopId) as Row | undefined;
      if (existing !== undefined) return { outcome: "replayed" as const, stop: stopOf(existing) };
      const next = nextSequence(instanceId);
      const sequence = Number(next.last_sequence);
      const generation = Number(next.last_generation) + 1;
      db.prepare(
        "UPDATE factory_intake_instance SET last_generation = ? WHERE instance_id = ?",
      ).run(generation, instanceId);
      const row = db
        .prepare("INSERT INTO factory_intake_stop VALUES (?, ?, ?, ?, ?, ?, 'pending') RETURNING *")
        .get(instanceId, stopId, generation, sequence, actor.kind, actor.id) as Row;
      return { outcome: "recorded" as const, stop: stopOf(row) };
    });

  const inspect = (instanceId: string) =>
    transaction(
      "inspect",
      (): FactoryInstanceControl => ({
        instanceId,
        holdGeneration: holdGenerationOf(instanceId),
        stops: db
          .prepare("SELECT * FROM factory_intake_stop WHERE instance_id = ? ORDER BY sequence")
          .all(instanceId)
          .map(stopOf),
        receipts: db
          .prepare("SELECT * FROM factory_intake_receipt WHERE instance_id = ? ORDER BY sequence")
          .all(instanceId)
          .map(receiptOf),
      }),
      "BEGIN",
    );

  /** Answers a retry from its committed receipt without ever admitting it. */
  const replay = (input: FactoryIntakeEnvelope) =>
    transaction("replay", () => prior(input).result, "BEGIN");

  /**
   * Every staged reference of every receipt. A receipt that is unreadable or no longer matches its
   * key and fingerprint fails the whole inventory, because a changed reference cannot be trusted.
   */
  const stagedReferences = () =>
    transaction(
      "stagedReferences",
      () => {
        const staged = new Set<string>();
        for (const row of db.prepare("SELECT * FROM factory_intake_receipt").all()) {
          const envelope = decodeEnvelope({
            ...(JSON.parse(String(row.envelope_json)) as object),
            body: row.body,
          });
          if (
            fingerprintOf(envelope) !== row.fingerprint ||
            envelope.environmentId !== row.environment_id ||
            envelope.sourceNamespace !== row.source_namespace ||
            envelope.requestId !== row.request_id ||
            envelope.instanceId !== row.instance_id
          ) {
            throw new Error("A Factory receipt no longer matches its fingerprint");
          }
          for (const ref of envelope.attachments) staged.add(ref.stagedId);
        }
        return staged;
      },
      "BEGIN",
    );

  return { accept, stop, inspect, replay, stagedReferences };
});
