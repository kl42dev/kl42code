// @effect-diagnostics nodeBuiltinImport:off -- the daemon's private per-instance catalog is a local synchronous SQLite file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Schema from "effect/Schema";

const Text = Schema.String.check(Schema.isMinLength(1));
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/** A saved T3 intake receipt (F1 shape). The catalog keeps its identity and digests, never its body. */
const SavedInput = Schema.Struct({
  receiptId: Text,
  sequence: Schema.Int.check(Schema.isGreaterThan(0)),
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
  heldByGeneration: Schema.NullOr(Schema.Int),
});
export type FactorySavedInput = typeof SavedInput.Type;
const decodeSavedInput = Schema.decodeUnknownSync(SavedInput);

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

/** The adopted daemon epoch. Unwired: F5 supplies the real process lease behind `holdsLease`. */
export interface FactoryCatalogOwner {
  readonly epoch: string;
  readonly holdsLease: () => boolean;
}

/** Unwired: F8a supplies authenticated, expiring grants; this only checks their scope. */
export interface FactoryDeliveryGrant {
  readonly instanceId: string;
  readonly factoryId: string;
  readonly operation: "deliver";
}

export interface FactoryDeliveryGate {
  readonly grant: FactoryDeliveryGrant | null;
  /** The current hold generation read from T3's intake control. F1 has no release, so any hold stops. */
  readonly holdGeneration: number | null;
  readonly workspace: "ready" | "missing";
}

export type FactoryRole = "main" | "side";

export interface FactoryNativeTarget {
  readonly storageId: string;
  readonly conversationId: string;
  readonly instanceId: string;
  readonly factoryId: string;
  readonly role: FactoryRole;
  readonly reservationId: string;
}

export interface FactoryNativeIdentity {
  readonly instanceId: string;
  readonly factoryId: string;
  readonly deliveryId: string;
  readonly receiptId: string;
}

export interface FactoryNativeSubmission {
  readonly submissionId: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly digest: string;
  readonly identity: FactoryNativeIdentity;
}

/** One serialized native write. Request IDs are scoped per conversation and their index is not unique. */
export interface FactoryNativeWriteTx {
  readonly conversation: FactoryNativeTarget;
  byRequest(requestId: string): ReadonlyArray<FactoryNativeSubmission>;
  admit(input: {
    readonly requestId: string;
    readonly digest: string;
    readonly identity: FactoryNativeIdentity;
    readonly delivery: FactorySavedInput["delivery"];
    readonly body: string;
    readonly attachments: FactorySavedInput["attachments"];
  }): FactoryNativeSubmission;
}

/**
 * The single native writer of one storage. `write` opens the target conversation, creating it with exactly
 * this target when absent, and commits `body` as one native transaction placed queued, before inference.
 */
export interface FactoryNativeWriter {
  readonly storageId: string;
  write<A>(target: FactoryNativeTarget, body: (tx: FactoryNativeWriteTx) => A): Promise<A>;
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
  readonly nativeSubmissionId: string;
  readonly placement: "queued";
}

export type FactoryDeferReason =
  | "missing-grant"
  | "stale-owner"
  | "stopped"
  | "workspace-missing"
  | "revision-pending";

export type FactoryDeliveryResult =
  | { readonly outcome: "accepted" | "replayed"; readonly delivery: FactoryDelivery }
  | { readonly outcome: "conflict"; readonly deliveryId: string }
  | { readonly outcome: "deferred"; readonly reason: FactoryDeferReason }
  | { readonly outcome: "refused"; readonly reason: "invalid-target" | "wrong-instance" }
  | {
      readonly outcome: "refused";
      readonly reason: "wrong-target" | "ambiguous";
      readonly deliveryId: string;
    };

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
  | { readonly outcome: "deferred"; readonly reason: "stale-owner" };

export class FactoryCatalogError extends Schema.TaggedError<
  FactoryCatalogError,
  { readonly brand: unique symbol }
>()("FactoryCatalogError", {
  code: Schema.Literals(["unsafe-path", "not-a-catalog", "wrong-instance", "file-replaced"]),
}) {}

const APPLICATION_ID = 0x54334643; // T3FC
const SCHEMA_VERSION = 1;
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
  owner_epoch TEXT NOT NULL,
  adoption INTEGER NOT NULL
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
  UNIQUE (factory_id, role, reservation_id)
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
  state TEXT NOT NULL CHECK (state IN ('reserved', 'accepted')),
  native_submission_id TEXT,
  UNIQUE (environment_id, source_namespace, request_id)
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

function parseTarget(reservation: string): { role: FactoryRole; reservationId: string } | null {
  if (reservation === "main") return { role: "main", reservationId: "main" };
  const side = /^side:(.+)$/.exec(reservation)?.[1];
  return side === undefined ? null : { role: "side", reservationId: side };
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

function checkPath(path: string) {
  const parent = NodeFS.lstatSync(NodePath.dirname(path));
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) {
    throw new FactoryCatalogError({ code: "unsafe-path" });
  }
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(path);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  }
  if (!stat.isFile() || stat.uid !== process.getuid?.()) {
    throw new FactoryCatalogError({ code: "unsafe-path" });
  }
  return stat;
}

/**
 * Opens one instance's catalog. The daemon epoch is its sole mutator: a handle whose owner loses the lease,
 * or whose epoch a later owner adopted, defers every mutation. No SQLite transaction spans native I/O.
 */
export function openFactoryCatalog(options: {
  readonly path: string;
  readonly instanceId: string;
  readonly owner: FactoryCatalogOwner;
  readonly writer: FactoryNativeWriter;
}) {
  const { path, instanceId, owner, writer } = options;
  requireSqlText([instanceId, owner.epoch]);
  checkPath(path);
  const db = new NodeSqlite.DatabaseSync(path, {
    enableForeignKeyConstraints: true,
    timeout: 1000,
  });
  let identity: NodeFS.Stats;
  const transaction = <A>(body: () => A, begin = "BEGIN IMMEDIATE") => {
    db.exec(begin);
    try {
      const result = body();
      db.exec("COMMIT");
      return result;
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  };
  try {
    identity = checkPath(path)!;
    transaction(() => {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      const applicationId = db.prepare("PRAGMA application_id").get()?.application_id;
      if (
        applicationId === 0 &&
        version === 0 &&
        db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() === undefined
      ) {
        db.exec(
          `${SCHEMA} PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`,
        );
        db.prepare("INSERT INTO factory_catalog_meta VALUES (1, ?, ?, 1)").run(
          instanceId,
          owner.epoch,
        );
        return;
      }
      const tables = db
        .prepare(
          `SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name IN (${TABLES.map(() => "?").join()})`,
        )
        .get(...TABLES)?.n;
      if (applicationId !== APPLICATION_ID || version !== SCHEMA_VERSION || tables !== 5) {
        throw new FactoryCatalogError({ code: "not-a-catalog" });
      }
      const meta = db.prepare("SELECT * FROM factory_catalog_meta").get();
      if (meta?.instance_id !== instanceId) {
        throw new FactoryCatalogError({ code: "wrong-instance" });
      }
      if (meta.owner_epoch !== owner.epoch && owner.holdsLease()) {
        db.prepare("UPDATE factory_catalog_meta SET owner_epoch = ?, adoption = adoption + 1").run(
          owner.epoch,
        );
      }
    });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  } catch (cause) {
    db.close();
    throw cause;
  }

  /** Runs a mutation only for the adopted owner of this exact file, or returns null when stale. */
  const mutate = <A>(body: () => A): A | null => {
    if (!owner.holdsLease()) return null;
    return transaction(() => {
      const current = checkPath(path);
      if (current?.dev !== identity.dev || current.ino !== identity.ino) {
        throw new FactoryCatalogError({ code: "file-replaced" });
      }
      const epoch = db.prepare("SELECT owner_epoch FROM factory_catalog_meta").get()?.owner_epoch;
      return epoch === owner.epoch ? body() : null;
    });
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
      const outcome: FactoryDefineResult =
        currentRevisionId !== command.previousRevisionId
          ? { outcome: "stale-revision", currentRevisionId }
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
    nativeSubmissionId: String(row.native_submission_id),
    placement: "queued",
  });

  const DELIVERY = `SELECT d.*, r.factory_id, r.project_id, r.workspace_ref, c.role, c.reservation_id, c.storage_id
    FROM factory_delivery d JOIN factory_revision r USING (revision_id) JOIN factory_conversation c USING (conversation_id)`;

  async function deliver(
    saved: FactorySavedInput,
    gate: FactoryDeliveryGate,
  ): Promise<FactoryDeliveryResult> {
    const input = decodeSavedInput(saved);
    requireSqlText([
      ...Object.values(input).filter((value) => typeof value === "string"),
      input.actor.id,
      ...input.attachments.map((ref) => ref.stagedId),
    ]);
    if (input.instanceId !== instanceId) return { outcome: "refused", reason: "wrong-instance" };
    const target = parseTarget(input.targetReservation);
    if (target === null) return { outcome: "refused", reason: "invalid-target" };
    const { grant } = gate;
    if (
      grant?.operation !== "deliver" ||
      grant.instanceId !== instanceId ||
      grant.factoryId !== input.factoryId
    ) {
      return { outcome: "deferred", reason: "missing-grant" };
    }
    const contentDigest = digestOf([input.body, input.attachments]);
    const fingerprint = digestOf([
      input.receiptId,
      input.sequence,
      input.fingerprint,
      input.factoryId,
      input.revisionId,
      input.targetReservation,
      input.delivery,
      input.actor,
      contentDigest,
    ]);
    const stale = { outcome: "deferred", reason: "stale-owner" } as const;

    const reserved = mutate((): FactoryDeliveryResult | Row => {
      const existing = db
        .prepare(`${DELIVERY} WHERE environment_id = ? AND source_namespace = ? AND request_id = ?`)
        .get(input.environmentId, input.sourceNamespace, input.requestId);
      if (existing !== undefined && existing.fingerprint !== fingerprint) {
        return { outcome: "conflict", deliveryId: String(existing.delivery_id) };
      }
      if (existing?.state === "accepted") {
        return { outcome: "replayed", delivery: deliveryOf(existing) };
      }
      if (gate.holdGeneration !== null) return { outcome: "deferred", reason: "stopped" };
      if (gate.workspace !== "ready") return { outcome: "deferred", reason: "workspace-missing" };
      if (existing !== undefined) return existing;

      const reused = db
        .prepare("SELECT delivery_id FROM factory_delivery WHERE receipt_id = ? OR sequence = ?")
        .get(input.receiptId, input.sequence);
      if (reused !== undefined)
        return { outcome: "conflict", deliveryId: String(reused.delivery_id) };
      const revision = db
        .prepare("SELECT 1 FROM factory_revision WHERE revision_id = ? AND factory_id = ?")
        .get(input.revisionId, input.factoryId);
      if (revision === undefined) return { outcome: "deferred", reason: "revision-pending" };

      // Persist the reservation and IDs before any native work, so replay reuses them.
      db.prepare(
        "INSERT INTO factory_conversation VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      ).run(
        NodeCrypto.randomUUID(),
        input.factoryId,
        target.role,
        target.reservationId,
        writer.storageId,
      );
      const conversation = db
        .prepare(
          "SELECT conversation_id FROM factory_conversation WHERE factory_id = ? AND role = ? AND reservation_id = ?",
        )
        .get(input.factoryId, target.role, target.reservationId)!;
      const conversationId = String(conversation.conversation_id);
      const deliveryId = NodeCrypto.randomUUID();
      const nativeDigest = digestOf([
        "t3-factory-native-delivery-v1",
        instanceId,
        input.factoryId,
        input.revisionId,
        target.role,
        target.reservationId,
        conversationId,
        deliveryId,
        input.receiptId,
        input.fingerprint,
        input.delivery,
        contentDigest,
      ]);
      db.prepare(
        `INSERT INTO factory_delivery VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL)`,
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
        `t3f:${deliveryId}`,
      );
      return db.prepare(`${DELIVERY} WHERE delivery_id = ?`).get(deliveryId)!;
    });
    if (reserved === null) return stale;
    if (typeof reserved.outcome === "string") return reserved as FactoryDeliveryResult;

    const deliveryId = String(reserved.delivery_id);
    const nativeTarget: FactoryNativeTarget = {
      storageId: String(reserved.storage_id),
      conversationId: String(reserved.conversation_id),
      instanceId,
      factoryId: String(reserved.factory_id),
      role: reserved.role as FactoryRole,
      reservationId: String(reserved.reservation_id),
    };
    if (writer.storageId !== nativeTarget.storageId) {
      return { outcome: "refused", reason: "wrong-target", deliveryId };
    }
    const requestId = String(reserved.native_request_id);
    const digest = String(reserved.native_digest);
    const nativeIdentity: FactoryNativeIdentity = {
      instanceId,
      factoryId: nativeTarget.factoryId,
      deliveryId,
      receiptId: input.receiptId,
    };
    const placed = await writer.write(nativeTarget, (tx) => {
      const conversation = tx.conversation;
      if (
        (Object.keys(nativeTarget) as Array<keyof FactoryNativeTarget>).some(
          (key) => conversation[key] !== nativeTarget[key],
        )
      ) {
        return "wrong-target" as const;
      }
      const records = tx.byRequest(requestId);
      const mine = records.filter(
        (record) =>
          record.conversationId === nativeTarget.conversationId &&
          record.requestId === requestId &&
          record.digest === digest &&
          (Object.keys(nativeIdentity) as Array<keyof FactoryNativeIdentity>).every(
            (key) => record.identity[key] === nativeIdentity[key],
          ),
      );
      if (mine.length !== records.length || mine.length > 1) return "ambiguous" as const;
      return (
        mine[0] ??
        tx.admit({
          requestId,
          digest,
          identity: nativeIdentity,
          delivery: input.delivery,
          body: input.body,
          attachments: input.attachments,
        })
      );
    });
    if (typeof placed === "string") return { outcome: "refused", reason: placed, deliveryId };

    const committed = mutate((): FactoryDeliveryResult => {
      const row = db.prepare(`${DELIVERY} WHERE delivery_id = ?`).get(deliveryId)!;
      if (row.state === "accepted") {
        if (row.native_submission_id !== placed.submissionId) {
          throw new Error("Factory delivery accepted with another native submission");
        }
        return { outcome: "replayed", delivery: deliveryOf(row) };
      }
      const accepted = { ...row, state: "accepted", native_submission_id: placed.submissionId };
      db.prepare(
        "UPDATE factory_delivery SET state = 'accepted', native_submission_id = ? WHERE delivery_id = ? AND state = 'reserved'",
      ).run(placed.submissionId, deliveryId);
      return { outcome: "accepted", delivery: deliveryOf(accepted) };
    });
    return committed ?? stale;
  }

  function inspect() {
    return transaction(() => {
      const meta = db.prepare("SELECT * FROM factory_catalog_meta").get()!;
      return {
        instanceId: String(meta.instance_id),
        epoch: String(meta.owner_epoch),
        adoption: Number(meta.adoption),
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
            nativeSubmissionId:
              row.native_submission_id === null ? null : String(row.native_submission_id),
          })),
      };
    }, "BEGIN");
  }

  const close = () => {
    if (db.isOpen) db.close();
  };
  return { define, deliver, inspect, close, [Symbol.dispose]: close };
}
