// @effect-diagnostics nodeBuiltinImport:off - A private synchronous SQLite file shared with the Factory daemon; each transaction is a few statements.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  Actor,
  CONTROL_VERSION,
  createV2,
  decodeEnvelope,
  type FactoryActor,
  type FactoryIntakeEnvelope,
  FactoryIntakeFileRefusal,
  FactoryIntakeStoreError,
  fileVersion,
  fingerprintOf,
  isFileRefusal,
  requireSqlText,
  type Row,
} from "./FactoryIntakeSchema.ts";

export type {
  FactoryActor,
  FactoryIntakeEnvelope,
  FactoryStagedAttachmentRef,
} from "./FactoryIntakeSchema.ts";
export {
  FactoryIntakeFileRefusal,
  FactoryIntakeStoreError,
  upgradeV1Copy,
} from "./FactoryIntakeSchema.ts";

export interface FactoryIntakeReceipt extends FactoryIntakeEnvelope {
  readonly receiptId: string;
  readonly sequence: number;
  readonly fingerprint: string;
  readonly releaseEligible: boolean;
  readonly heldByGeneration: number | null;
}

/** `resolved` holds only while its resolution belongs to the current owner. */
export interface FactoryStop {
  readonly instanceId: string;
  readonly stopId: string;
  readonly generation: number;
  readonly sequence: number;
  readonly actor: FactoryActor;
  readonly status: "pending" | "resolved" | "released";
}

export type FactoryAcceptResult =
  | { readonly outcome: "saved" | "replayed"; readonly receipt: FactoryIntakeReceipt }
  | { readonly outcome: "conflict"; readonly receiptId: string };

const Text = Schema.String.check(Schema.isMinLength(1));
const Ordinal = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** The exact owner a native fact came from. Production proof of it arrives with the transport. */
const OwnerProof = Schema.Struct({
  storeIncarnation: Text,
  instanceId: Schema.String,
  epoch: Text,
  ordinal: Ordinal,
});
export type FactoryOwnerProof = typeof OwnerProof.Type;

const Adoption = Schema.Struct({
  epoch: Text,
  expectedOrdinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

/** Settled tasks, or verified absence of work, for one exact Stop. A disconnect is neither. */
const StopEvidence = Schema.Union([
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
export type FactoryStopEvidence = typeof StopEvidence.Type;
const decodeEvidence = Schema.decodeUnknownSync(StopEvidence);

/** A verified person's Resume. Schedules and agents cannot be expressed. */
const ResumeAuthority = Schema.Struct({
  kind: Schema.Literal("person"),
  actorId: Text,
  sessionId: Text,
});
export type FactoryResumeAuthority = typeof ResumeAuthority.Type;
const ResumeRequest = Schema.Struct({
  instanceId: Schema.String,
  stopId: Schema.String,
  generation: Ordinal,
  releaseId: Text,
  authority: ResumeAuthority,
});
export type FactoryResumeRequest = typeof ResumeRequest.Type;
const decodeResume = Schema.decodeUnknownSync(ResumeRequest);
const decodeAuthority = Schema.decodeUnknownSync(ResumeAuthority);
const decodeAdoption = Schema.decodeUnknownSync(Adoption);
const decodeActor = Schema.decodeUnknownSync(Actor);

export interface FactoryResolution {
  readonly instanceId: string;
  readonly stopId: string;
  readonly generation: number;
  readonly ownerOrdinal: number;
  readonly evidence: FactoryStopEvidence;
  readonly sequence: number;
}

/** A persisted queue release. `releaseKey` is the identity later delivery and recovery use. */
export interface FactoryRelease {
  readonly instanceId: string;
  readonly releaseId: string;
  readonly stopId: string;
  readonly generation: number;
  readonly ownerOrdinal: number;
  readonly releaseKey: string;
  readonly authority: FactoryResumeAuthority;
  readonly sequence: number;
}

export type FactoryAdoptResult =
  | { readonly outcome: "adopted" | "replayed"; readonly owner: FactoryOwnerProof }
  | { readonly outcome: "stale"; readonly owner: FactoryOwnerProof | null }
  | { readonly outcome: "retired" };

export type FactoryResolveResult =
  | { readonly outcome: "resolved" | "replayed"; readonly resolution: FactoryResolution }
  | { readonly outcome: "stale"; readonly reason: "generation" | "not-held" | "owner" }
  | { readonly outcome: "conflict" };

export type FactoryResumeResult =
  | { readonly outcome: "released" | "replayed"; readonly release: FactoryRelease }
  | { readonly outcome: "stale"; readonly reason: "generation" | "not-held" }
  | { readonly outcome: "blocked"; readonly reason: "stop-pending" }
  | { readonly outcome: "conflict" };

export interface FactoryInstanceControl {
  readonly instanceId: string;
  readonly storeIncarnation: string;
  readonly generation: number;
  readonly releasedGeneration: number;
  readonly holdGeneration: number | null;
  readonly owner: FactoryOwnerProof | null;
  readonly stops: ReadonlyArray<FactoryStop>;
  readonly releases: ReadonlyArray<FactoryRelease>;
  readonly receipts: ReadonlyArray<FactoryIntakeReceipt>;
}

interface Control {
  readonly generation: number;
  readonly releasedGeneration: number;
  readonly ownerOrdinal: number;
  readonly ownerEpoch: string | null;
}

const holdOf = (control: Control) =>
  control.generation > control.releasedGeneration ? control.generation : null;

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

const releaseOf = (row: Row): FactoryRelease => ({
  instanceId: String(row.instance_id),
  releaseId: String(row.release_id),
  stopId: String(row.stop_id),
  generation: Number(row.generation),
  ownerOrdinal: Number(row.owner_ordinal),
  releaseKey: String(row.release_key),
  authority: decodeAuthority(JSON.parse(String(row.authority_json))),
  sequence: Number(row.sequence),
});

const resolutionOf = (row: Row, generation: number): FactoryResolution => ({
  instanceId: String(row.instance_id),
  stopId: String(row.stop_id),
  generation,
  ownerOrdinal: Number(row.owner_ordinal),
  evidence: decodeEvidence(JSON.parse(String(row.evidence_json))),
  sequence: Number(row.sequence),
});

/** Opens one connection to the private v2 intake/control file; the caller owns its directory. */
export const open = Effect.fn("FactoryIntakeStore.open")(function* (dbPath: string) {
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        new NodeSqlite.DatabaseSync(dbPath, { enableForeignKeyConstraints: true, timeout: 5000 }),
      catch: (cause) => new FactoryIntakeStoreError({ operation: "open", cause }),
    }),
    (handle) => Effect.sync(() => handle.close()),
  );
  const run = <A>(body: () => A, begin: string) => {
    db.exec(begin);
    try {
      const result = body();
      db.exec("COMMIT");
      return result;
    } catch (cause) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw cause;
    }
  };
  const transaction = <A>(operation: string, body: () => A, begin = "BEGIN IMMEDIATE") =>
    Effect.try({
      try: () => run(body, begin),
      catch: (cause) => new FactoryIntakeStoreError({ operation, cause }),
    });

  // Nothing below this check runs, not even WAL, unless the file is a fresh or exact v2 file.
  const storeIncarnation = yield* Effect.try({
    try: () =>
      run(() => {
        const version = fileVersion(db);
        if (version === "empty") return createV2(db);
        if (version !== CONTROL_VERSION)
          throw new FactoryIntakeFileRefusal({ reason: "upgrade-required" });
        return String(
          db.prepare("SELECT store_incarnation FROM factory_intake_meta").get()?.store_incarnation,
        );
      }, "BEGIN IMMEDIATE"),
    catch: (cause) =>
      isFileRefusal(cause) ? cause : new FactoryIntakeStoreError({ operation: "open", cause }),
  });
  yield* Effect.try({
    try: () => db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;"),
    catch: (cause) => new FactoryIntakeStoreError({ operation: "open", cause }),
  });

  // Rows written outside this module, or under disabled checks, never become authority.
  const controlOf = (instanceId: string): Control => {
    requireSqlText(instanceId);
    const row = db
      .prepare("SELECT * FROM factory_intake_instance WHERE instance_id = ?")
      .get(instanceId);
    if (row === undefined)
      return { generation: 0, releasedGeneration: 0, ownerOrdinal: 0, ownerEpoch: null };
    const control = {
      generation: Number(row.last_generation),
      releasedGeneration: Number(row.released_generation),
      ownerOrdinal: Number(row.owner_ordinal),
      ownerEpoch: row.owner_epoch === null ? null : String(row.owner_epoch),
    };
    const latest = db
      .prepare(
        "SELECT ordinal, epoch FROM factory_intake_owner WHERE instance_id = ? ORDER BY ordinal DESC LIMIT 1",
      )
      .get(instanceId);
    if (
      !(control.releasedGeneration >= 0 && control.releasedGeneration <= control.generation) ||
      (control.ownerOrdinal === 0) !== (control.ownerEpoch === null) ||
      (latest === undefined
        ? control.ownerOrdinal !== 0
        : latest.ordinal !== control.ownerOrdinal || latest.epoch !== control.ownerEpoch)
    )
      throw new Error("Inconsistent Factory control row");
    return control;
  };

  const ownerOf = (instanceId: string, control: Control): FactoryOwnerProof | null =>
    control.ownerEpoch === null
      ? null
      : { storeIncarnation, instanceId, epoch: control.ownerEpoch, ordinal: control.ownerOrdinal };

  const stopOf = (row: Row, control: Control): FactoryStop => {
    const instanceId = String(row.instance_id);
    const stopId = String(row.stop_id);
    const released = db
      .prepare("SELECT 1 FROM factory_intake_release WHERE instance_id = ? AND stop_id = ?")
      .get(instanceId, stopId);
    const resolved = db
      .prepare(
        "SELECT 1 FROM factory_intake_resolution WHERE instance_id = ? AND stop_id = ? AND owner_ordinal = ?",
      )
      .get(instanceId, stopId, control.ownerOrdinal);
    return {
      instanceId,
      stopId,
      generation: Number(row.generation),
      sequence: Number(row.sequence),
      actor: decodeActor({ kind: row.actor_kind, id: row.actor_id }),
      status: released !== undefined ? "released" : resolved !== undefined ? "resolved" : "pending",
    };
  };

  const stopRow = (instanceId: string, stopId: string) =>
    db
      .prepare("SELECT * FROM factory_intake_stop WHERE instance_id = ? AND stop_id = ?")
      .get(instanceId, stopId);

  const nextSequence = (instanceId: string) => {
    db.prepare(
      "INSERT INTO factory_intake_instance VALUES (?, 0, 0, 0, 0, NULL) ON CONFLICT DO NOTHING",
    ).run(instanceId);
    return Number(
      db
        .prepare(
          "UPDATE factory_intake_instance SET last_sequence = last_sequence + 1 WHERE instance_id = ? RETURNING last_sequence",
        )
        .get(instanceId)?.last_sequence,
    );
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
      const held = holdOf(controlOf(envelope.instanceId));
      const sequence = nextSequence(envelope.instanceId);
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
          held,
        ) as Row;
      db.prepare(
        "INSERT INTO factory_intake_envelope (receipt_id, delivery_state) VALUES (?, 'saved')",
      ).run(String(row.receipt_id));
      return { outcome: "saved", receipt: receiptOf(row) };
    });

  /** Commits the hold at once; a repeated Stop ID returns its original generation and actor. */
  const stop = (instanceId: string, stopId: string, input: FactoryActor) =>
    transaction("stop", () => {
      const actor = decodeActor(input);
      requireSqlText(instanceId, stopId, actor.id);
      const control = controlOf(instanceId);
      const existing = stopRow(instanceId, stopId);
      if (existing !== undefined)
        return { outcome: "replayed" as const, stop: stopOf(existing, control) };
      const sequence = nextSequence(instanceId);
      const generation = control.generation + 1;
      db.prepare(
        "UPDATE factory_intake_instance SET last_generation = ? WHERE instance_id = ?",
      ).run(generation, instanceId);
      const row = db
        .prepare("INSERT INTO factory_intake_stop VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
        .get(instanceId, stopId, generation, sequence, actor.kind, actor.id) as Row;
      return { outcome: "recorded" as const, stop: stopOf(row, { ...control, generation }) };
    });

  /**
   * Admits a new native owner by compare-and-set on the ordinal the caller observed. Each epoch
   * is adopted once; a replaced epoch is retired for good.
   */
  const adoptOwner = (instanceId: string, input: typeof Adoption.Type) =>
    transaction("adoptOwner", (): FactoryAdoptResult => {
      const { epoch, expectedOrdinal } = decodeAdoption(input);
      requireSqlText(instanceId, epoch);
      const control = controlOf(instanceId);
      const current = ownerOf(instanceId, control);
      const known = db
        .prepare("SELECT ordinal FROM factory_intake_owner WHERE instance_id = ? AND epoch = ?")
        .get(instanceId, epoch);
      if (known !== undefined) {
        if (known.ordinal !== control.ownerOrdinal) return { outcome: "retired" };
        return current !== null && expectedOrdinal === control.ownerOrdinal - 1
          ? { outcome: "replayed", owner: current }
          : { outcome: "stale", owner: current };
      }
      if (expectedOrdinal !== control.ownerOrdinal) return { outcome: "stale", owner: current };
      const sequence = nextSequence(instanceId);
      const ordinal = control.ownerOrdinal + 1;
      db.prepare("INSERT INTO factory_intake_owner VALUES (?, ?, ?, ?)").run(
        instanceId,
        ordinal,
        epoch,
        sequence,
      );
      db.prepare(
        "UPDATE factory_intake_instance SET owner_ordinal = ?, owner_epoch = ? WHERE instance_id = ?",
      ).run(ordinal, epoch, instanceId);
      return { outcome: "adopted", owner: { storeIncarnation, instanceId, epoch, ordinal } };
    });

  /** Records that the latest Stop has settled, on evidence from the exact current owner. */
  const resolveStop = (instanceId: string, input: FactoryStopEvidence) =>
    transaction("resolveStop", (): FactoryResolveResult => {
      const evidence = decodeEvidence(input);
      const { owner } = evidence;
      requireSqlText(
        instanceId,
        evidence.stopId,
        owner.storeIncarnation,
        owner.instanceId,
        owner.epoch,
        ...(evidence.kind === "settled" ? evidence.settledTaskIds : []),
      );
      const control = controlOf(instanceId);
      const stopped = stopRow(instanceId, evidence.stopId);
      if (stopped === undefined || stopped.generation !== evidence.generation)
        return { outcome: "stale", reason: "generation" };
      const evidenceJson = JSON.stringify(evidence);
      const recorded = db
        .prepare(
          "SELECT * FROM factory_intake_resolution WHERE instance_id = ? AND stop_id = ? AND owner_ordinal = ?",
        )
        .get(instanceId, evidence.stopId, owner.ordinal);
      if (recorded !== undefined)
        return recorded.evidence_json === evidenceJson
          ? { outcome: "replayed", resolution: resolutionOf(recorded, evidence.generation) }
          : { outcome: "conflict" };
      if (control.releasedGeneration >= evidence.generation)
        return { outcome: "stale", reason: "not-held" };
      if (evidence.generation !== control.generation)
        return { outcome: "stale", reason: "generation" };
      if (
        owner.storeIncarnation !== storeIncarnation ||
        owner.instanceId !== instanceId ||
        owner.epoch !== control.ownerEpoch ||
        owner.ordinal !== control.ownerOrdinal
      )
        return { outcome: "stale", reason: "owner" };
      const sequence = nextSequence(instanceId);
      const row = db
        .prepare("INSERT INTO factory_intake_resolution VALUES (?, ?, ?, ?, ?) RETURNING *")
        .get(instanceId, evidence.stopId, owner.ordinal, evidenceJson, sequence) as Row;
      return { outcome: "resolved", resolution: resolutionOf(row, evidence.generation) };
    });

  /**
   * A verified person's Resume of the exact latest Stop, once the current owner resolved it.
   * It releases queued work only; it authorizes no native operation by itself.
   */
  const resume = (input: FactoryResumeRequest) =>
    transaction("resume", (): FactoryResumeResult => {
      const request = decodeResume(input);
      const { instanceId, stopId, generation, releaseId, authority } = request;
      requireSqlText(instanceId, stopId, releaseId, authority.actorId, authority.sessionId);
      const control = controlOf(instanceId);
      const authorityJson = JSON.stringify(authority);
      const byId = db
        .prepare("SELECT * FROM factory_intake_release WHERE instance_id = ? AND release_id = ?")
        .get(instanceId, releaseId);
      if (byId !== undefined)
        return byId.stop_id === stopId &&
          byId.generation === generation &&
          byId.authority_json === authorityJson
          ? { outcome: "replayed", release: releaseOf(byId) }
          : { outcome: "conflict" };
      const byStop = db
        .prepare("SELECT * FROM factory_intake_release WHERE instance_id = ? AND stop_id = ?")
        .get(instanceId, stopId);
      if (byStop !== undefined)
        return byStop.generation === generation
          ? { outcome: "replayed", release: releaseOf(byStop) }
          : { outcome: "stale", reason: "generation" };
      if (holdOf(control) === null) return { outcome: "stale", reason: "not-held" };
      const stopped = stopRow(instanceId, stopId);
      if (stopped?.generation !== generation || generation !== control.generation)
        return { outcome: "stale", reason: "generation" };
      const resolved = db
        .prepare(
          "SELECT 1 FROM factory_intake_resolution WHERE instance_id = ? AND stop_id = ? AND owner_ordinal = ?",
        )
        .get(instanceId, stopId, control.ownerOrdinal);
      if (control.ownerOrdinal === 0 || resolved === undefined)
        return { outcome: "blocked", reason: "stop-pending" };
      const sequence = nextSequence(instanceId);
      const releaseKey = `factory-release:${NodeCrypto.createHash("sha256")
        .update(JSON.stringify([storeIncarnation, instanceId, stopId, generation]))
        .digest("hex")}`;
      const row = db
        .prepare("INSERT INTO factory_intake_release VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
        .get(
          instanceId,
          releaseId,
          stopId,
          generation,
          control.ownerOrdinal,
          releaseKey,
          authorityJson,
          sequence,
        ) as Row;
      db.prepare(
        "UPDATE factory_intake_instance SET released_generation = ? WHERE instance_id = ?",
      ).run(generation, instanceId);
      return { outcome: "released", release: releaseOf(row) };
    });

  const inspect = (instanceId: string) =>
    transaction(
      "inspect",
      (): FactoryInstanceControl => {
        const control = controlOf(instanceId);
        return {
          instanceId,
          storeIncarnation,
          generation: control.generation,
          releasedGeneration: control.releasedGeneration,
          holdGeneration: holdOf(control),
          owner: ownerOf(instanceId, control),
          stops: db
            .prepare("SELECT * FROM factory_intake_stop WHERE instance_id = ? ORDER BY sequence")
            .all(instanceId)
            .map((row) => stopOf(row, control)),
          releases: db
            .prepare("SELECT * FROM factory_intake_release WHERE instance_id = ? ORDER BY sequence")
            .all(instanceId)
            .map(releaseOf),
          receipts: db
            .prepare("SELECT * FROM factory_intake_receipt WHERE instance_id = ? ORDER BY sequence")
            .all(instanceId)
            .map(receiptOf),
        };
      },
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

  return { accept, stop, adoptOwner, resolveStop, resume, inspect, replay, stagedReferences };
});
