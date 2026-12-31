// @effect-diagnostics nodeBuiltinImport:off - A private synchronous SQLite file shared with the Factory daemon; each transaction is a few statements.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  Actor,
  closedVersion,
  CONTROL_VERSION,
  createV2,
  decodeEnvelope,
  type FactoryActor,
  type FactoryIntakeEnvelope,
  FactoryIntakeFileRefusal,
  FactoryIntakeStoreError,
  fileIdentity,
  fileVersion,
  fingerprintOf,
  isCount,
  isFileRefusal,
  isNotDatabase,
  isText,
  type OpenedFile,
  requireIdentity,
  requireOpenedFile,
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

/** `resolved` is the held latest Stop with the current owner's proven resolution. */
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

// Writes and reads share these, so a stored row is authority only in the exact form a write made.
const actorOf = (input: unknown) => {
  const actor = decodeActor(input);
  requireIdentity(actor.id);
  return actor;
};
const authorityOf = (input: unknown) => {
  const authority = decodeAuthority(input);
  requireIdentity(authority.actorId, authority.sessionId);
  return authority;
};
// Settled tasks are a set; one canonical form makes a reordered retry the same evidence.
const canonicalEvidence = (input: unknown): FactoryStopEvidence => {
  const evidence = decodeEvidence(input);
  const { owner } = evidence;
  const tasks = evidence.kind === "settled" ? evidence.settledTaskIds : [];
  requireIdentity(evidence.stopId, owner.storeIncarnation, owner.instanceId, owner.epoch, ...tasks);
  return evidence.kind === "settled"
    ? { ...evidence, settledTaskIds: [...new Set(tasks)].toSorted() }
    : evidence;
};
const releaseKeyOf = (
  storeIncarnation: string,
  instanceId: string,
  stopId: string,
  generation: number,
) =>
  `factory-release:${NodeCrypto.createHash("sha256")
    .update(JSON.stringify([storeIncarnation, instanceId, stopId, generation]))
    .digest("hex")}`;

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

/** `release` is the original only for the identical request; another request reads `null`. */
export type FactoryResumeResult =
  | { readonly outcome: "released"; readonly release: FactoryRelease }
  | { readonly outcome: "replayed"; readonly release: FactoryRelease | null }
  | { readonly outcome: "stale"; readonly reason: "generation" | "not-held" }
  | { readonly outcome: "blocked"; readonly reason: "stop-pending" }
  | { readonly outcome: "conflict" };

/** The catalog's accepted delivery (F4b1 `FactoryDelivery`). Stored, never returned. */
const Delivery = Schema.Struct({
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
const REFUSALS = [
  "invalid-target",
  "wrong-instance",
  "invalid-receipt",
  "wrong-target",
  "ambiguous",
  "unsupported",
] as const;

const DeferredOrRefused = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    reason: Schema.Literals(REFUSALS),
    deliveryId: Schema.optionalKey(Text),
  }),
  Schema.Struct({
    outcome: Schema.Literal("deferred"),
    reason: Schema.Literals([
      "missing-grant",
      "stale-owner",
      "stopped",
      "workspace-missing",
      "revision-pending",
      "side-pending",
      "recovery-pending",
    ]),
  }),
]);

// The transport must bind the operation and receipt to the authenticated reply. Both methods
// can return the same conflict or refusal, but only a delivery can settle a claim.
const Reply = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("deliver"),
    receiptId: Text,
    result: Schema.Union([
      Schema.Struct({ outcome: Schema.Literals(["accepted", "replayed"]), delivery: Delivery }),
      Schema.Struct({ outcome: Schema.Literal("conflict"), deliveryId: Text }),
      DeferredOrRefused,
    ]),
  }),
  Schema.Struct({
    operation: Schema.Literal("lookupReceipt"),
    receiptId: Text,
    result: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("found"),
        state: Schema.Literals(["reserved", "accepted"]),
        inputStatus: Schema.Literals(["queued", "placed", "done", "unanswered"]),
        delivery: Delivery,
      }),
      Schema.Struct({ outcome: Schema.Literal("absent"), deliveryId: Schema.NullOr(Text) }),
      Schema.Struct({ outcome: Schema.Literal("conflict"), deliveryId: Schema.optionalKey(Text) }),
      DeferredOrRefused,
    ]),
  }),
]);
export type FactoryDeliveryReply = typeof Reply.Type;
const decodeReply = Schema.decodeUnknownSync(Reply);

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
const decodeOwner = Schema.decodeUnknownSync(OwnerProof);
export type FactoryDeliveryRefusal = Extract<
  typeof Outcome.Type,
  { readonly kind: "refused" }
>["reason"];

/** The redacted state of one receipt: no native IDs, catalog paths, bodies or proofs. */
export interface FactoryDeliveryDisposition {
  readonly receiptId: string;
  readonly sequence: number;
  readonly state: "saved" | "claimed" | "acknowledged" | "refused";
  readonly refusal: FactoryDeliveryRefusal | null;
}

export type FactoryClaimResult =
  | { readonly outcome: "claimed" | "replayed"; readonly disposition: FactoryDeliveryDisposition }
  | { readonly outcome: "held"; readonly holdGeneration: number }
  | { readonly outcome: "stale"; readonly reason: "owner" };

/** `waiting` and `conflict` wrote nothing; `disposition` is the receipt's unchanged state. */
export type FactorySettleResult =
  | {
      readonly outcome: "settled" | "replayed" | "waiting" | "conflict";
      readonly disposition: FactoryDeliveryDisposition;
    }
  | { readonly outcome: "unclaimed" }
  | { readonly outcome: "stale"; readonly reason: "owner" };

export type FactoryLookupResult =
  | { readonly outcome: "found"; readonly disposition: FactoryDeliveryDisposition }
  | { readonly outcome: "absent" | "conflict" };

// Binds a terminal outcome to its receipt in the one canonical form it is stored and compared in.
const outcomeOf = (receipt: FactoryIntakeReceipt, input: unknown) => {
  const outcome = decodeOutcome(input);
  if (outcome.kind === "refused") {
    if (outcome.deliveryId !== null) requireIdentity(outcome.deliveryId);
    return outcome;
  }
  const delivery = outcome.delivery;
  requireIdentity(
    ...Object.values(delivery).filter((value): value is string => typeof value === "string"),
  );
  const target = delivery.role === "main" ? "main" : `side:${delivery.reservationId}`;
  if (
    delivery.receiptId !== receipt.receiptId ||
    delivery.sequence !== receipt.sequence ||
    delivery.factoryId !== receipt.factoryId ||
    delivery.revisionId !== receipt.revisionId ||
    (delivery.role === "main" && delivery.reservationId !== "main") ||
    (delivery.role === "side" &&
      !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(delivery.reservationId)) ||
    target !== receipt.targetReservation ||
    delivery.nativeRequestId !== `t3f:${delivery.deliveryId}`
  )
    throw new Error("Delivery evidence for another Factory receipt");
  return outcome;
};

const terminalOf = (receipt: FactoryIntakeReceipt, reply: FactoryDeliveryReply) => {
  if (reply.receiptId !== receipt.receiptId) throw new Error("Unrelated Factory reply");
  if (reply.operation === "lookupReceipt") return null;
  const { result } = reply;
  switch (result.outcome) {
    case "deferred":
      return null;
    case "accepted":
    case "replayed":
      return { kind: "acknowledged", delivery: result.delivery };
    case "conflict":
      return { kind: "refused", reason: "conflict", deliveryId: result.deliveryId };
    case "refused":
      return { kind: "refused", reason: result.reason, deliveryId: result.deliveryId ?? null };
  }
};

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
  const path = NodePath.resolve(dbPath);
  // A closed file that is not v2 is refused from its own bytes, so the refusal leaves no sidecar.
  yield* Effect.try({
    try: () => {
      if (closedVersion(path) === 1)
        throw new FactoryIntakeFileRefusal({ reason: "upgrade-required" });
    },
    catch: (cause) =>
      isFileRefusal(cause) ? cause : new FactoryIntakeStoreError({ operation: "open", cause }),
  });
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        new NodeSqlite.DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 }),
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
  // Nothing below this check runs, not even WAL, unless the file is a fresh or exact v2 file.
  const file: OpenedFile = yield* Effect.try({
    try: () =>
      run(() => {
        const version = fileVersion(db);
        if (version !== "empty" && version !== CONTROL_VERSION)
          throw new FactoryIntakeFileRefusal({ reason: "upgrade-required" });
        const storeIncarnation =
          version === "empty"
            ? createV2(db)
            : String(
                db.prepare("SELECT store_incarnation FROM factory_intake_meta").get()
                  ?.store_incarnation,
              );
        return { identity: fileIdentity(path), storeIncarnation };
      }, "BEGIN IMMEDIATE"),
    catch: (cause) =>
      isFileRefusal(cause)
        ? cause
        : isNotDatabase(cause)
          ? new FactoryIntakeFileRefusal({ reason: "foreign" })
          : new FactoryIntakeStoreError({ operation: "open", cause }),
  });
  const { storeIncarnation } = file;

  // Every operation first proves, under its own lock, that this is still the file it opened.
  const transaction = <A>(operation: string, body: () => A, begin = "BEGIN IMMEDIATE") =>
    Effect.try({
      try: () =>
        run(() => {
          requireOpenedFile(db, path, file);
          return body();
        }, begin),
      // A refusal here keeps the operation's error type; the typed reason is its cause.
      catch: (cause) => new FactoryIntakeStoreError({ operation, cause }),
    });
  yield* Effect.try({
    try: () => db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;"),
    catch: (cause) => new FactoryIntakeStoreError({ operation: "open", cause }),
  });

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
  const provenRelease = (control: Control, row: Row): FactoryRelease => {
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
    return releaseOf(row);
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
      provenRelease(control, release);
    }
    if (generation === releasedGeneration || ownerOrdinal === 0) return control;
    // The held Stop's current resolution is proven before any Resume may rely on it.
    const resolution = resolutionAt(instanceId, latest?.stop_id, ownerOrdinal);
    if (resolution === undefined) return control;
    if (!proves(instanceId, lastSequence, resolution)) throw inconsistent();
    return { ...control, resolved: true };
  };

  const ownerOf = (instanceId: string, control: Control): FactoryOwnerProof | null =>
    control.ownerEpoch === null
      ? null
      : { storeIncarnation, instanceId, epoch: control.ownerEpoch, ordinal: control.ownerOrdinal };

  /** The complete proof: store, instance, epoch and ordinal of the adopted owner, never one alone. */
  const isOwner = (owner: FactoryOwnerProof, instanceId: string, control: Control) =>
    owner.storeIncarnation === storeIncarnation &&
    owner.instanceId === instanceId &&
    owner.epoch === control.ownerEpoch &&
    owner.ordinal === control.ownerOrdinal;

  const stopOf = (row: Row, control: Control): FactoryStop => {
    const instanceId = String(row.instance_id);
    const stopId = String(row.stop_id);
    const released = at(instanceId, "release", "stop_id", stopId);
    if (released !== undefined) provenRelease(control, released);
    const resolved = control.resolved && row.generation === control.generation;
    return {
      instanceId,
      stopId,
      generation: Number(row.generation),
      sequence: Number(row.sequence),
      actor: actorOf({ kind: row.actor_kind, id: row.actor_id }),
      status: released !== undefined ? "released" : resolved ? "resolved" : "pending",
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
      envelope.factoryId,
      envelope.revisionId,
      envelope.targetReservation,
      envelope.body,
      envelope.actor.id,
      ...envelope.attachments.flatMap((ref) => [ref.stagedId, ref.sha256]),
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
    return { envelope, fingerprint, result, existing };
  };

  // A stored receipt is authority only while its own envelope still proves its key and fingerprint.
  const envelopeOf = (row: Row) => {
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
    )
      throw new Error("A Factory receipt no longer matches its fingerprint");
    return envelope;
  };

  /** The saved receipt `input` names, equal in key, bytes, fingerprint, sequence and hold stamp. */
  const savedReceipt = (input: FactoryIntakeReceipt) => {
    const { result, existing } = prior(input);
    if (
      result?.outcome !== "replayed" ||
      existing === undefined ||
      result.receipt.receiptId !== input.receiptId ||
      result.receipt.sequence !== input.sequence ||
      result.receipt.fingerprint !== input.fingerprint ||
      result.receipt.releaseEligible !== input.releaseEligible ||
      result.receipt.heldByGeneration !== input.heldByGeneration
    )
      throw new Error("Not a saved Factory receipt");
    envelopeOf(existing);
    return result.receipt;
  };

  const deliveryRow = (receiptId: string) =>
    get("SELECT * FROM factory_intake_delivery WHERE receipt_id = ?", receiptId);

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
    if (row === undefined) return { receiptId, sequence, state: "saved", refusal: null };
    // controlOf already refuses any owner row beyond the current ordinal.
    const adopted = (ordinal: unknown) =>
      isCount(ordinal) &&
      ordinal > 0 &&
      at(receipt.instanceId, "owner", "ordinal", ordinal) !== undefined;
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

  /** The exact saved receipt, its proven control and claim, and whether `proof` is its owner now. */
  const custody = (input: FactoryIntakeReceipt, proof: FactoryOwnerProof) => {
    const owner = decodeOwner(proof);
    requireIdentity(owner.storeIncarnation, owner.instanceId, owner.epoch);
    const receipt = savedReceipt(input);
    const control = controlOf(receipt.instanceId);
    return {
      receipt,
      control,
      row: deliveryRow(receipt.receiptId),
      current: isOwner(owner, receipt.instanceId, control),
    };
  };

  const accept = (input: FactoryIntakeEnvelope) =>
    transaction("accept", (): FactoryAcceptResult => {
      const { envelope, fingerprint, result } = prior(input);
      if (result !== null) return result;
      requireIdentity(envelope.instanceId);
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
      const actor = actorOf(input);
      requireIdentity(instanceId, stopId);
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
      return {
        outcome: "recorded" as const,
        stop: stopOf(row, { ...control, generation, resolved: false }),
      };
    });

  /**
   * Admits a new native owner by compare-and-set on the ordinal the caller observed. Each epoch
   * is adopted once; a replaced epoch is retired for good.
   */
  const adoptOwner = (instanceId: string, input: typeof Adoption.Type) =>
    transaction("adoptOwner", (): FactoryAdoptResult => {
      const { epoch, expectedOrdinal } = decodeAdoption(input);
      requireIdentity(instanceId, epoch);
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

  /**
   * Records that the latest held Stop has settled, on evidence from the exact current owner. A
   * retired or forged owner learns nothing; an earlier resolution is never answered as current.
   */
  const resolveStop = (instanceId: string, input: FactoryStopEvidence) =>
    transaction("resolveStop", (): FactoryResolveResult => {
      const evidence = canonicalEvidence(input);
      const { owner } = evidence;
      requireIdentity(instanceId);
      const control = controlOf(instanceId);
      if (!isOwner(owner, instanceId, control)) return { outcome: "stale", reason: "owner" };
      const stopped = stopRow(instanceId, evidence.stopId);
      if (stopped === undefined || stopped.generation !== evidence.generation)
        return { outcome: "stale", reason: "generation" };
      if (holdOf(control) === null) return { outcome: "stale", reason: "not-held" };
      if (evidence.generation !== control.generation)
        return { outcome: "stale", reason: "generation" };
      const evidenceJson = JSON.stringify(evidence);
      const recorded = get(
        "SELECT * FROM factory_intake_resolution WHERE instance_id = ? AND stop_id = ? AND owner_ordinal = ?",
        instanceId,
        evidence.stopId,
        owner.ordinal,
      );
      if (recorded !== undefined)
        return recorded.evidence_json === evidenceJson
          ? { outcome: "replayed", resolution: resolutionOf(recorded, evidence.generation) }
          : { outcome: "conflict" };
      const sequence = nextSequence(instanceId);
      const row = db
        .prepare("INSERT INTO factory_intake_resolution VALUES (?, ?, ?, ?, ?) RETURNING *")
        .get(instanceId, evidence.stopId, owner.ordinal, evidenceJson, sequence) as Row;
      return { outcome: "resolved", resolution: resolutionOf(row, evidence.generation) };
    });

  /**
   * A verified person's Resume of the exact latest Stop, once the current owner resolved it.
   * It releases queued work only; it authorizes no native operation by itself. Only the identical
   * request reads the original release back.
   */
  const resume = (input: FactoryResumeRequest) =>
    transaction("resume", (): FactoryResumeResult => {
      const request = decodeResume(input);
      const { instanceId, stopId, generation, releaseId } = request;
      requireIdentity(instanceId, stopId, releaseId);
      const authorityJson = JSON.stringify(authorityOf(request.authority));
      const control = controlOf(instanceId);
      const byId = at(instanceId, "release", "release_id", releaseId);
      if (byId !== undefined) {
        const release = provenRelease(control, byId);
        return release.stopId === stopId &&
          release.generation === generation &&
          byId.authority_json === authorityJson
          ? { outcome: "replayed", release }
          : { outcome: "conflict" };
      }
      const byStop = at(instanceId, "release", "stop_id", stopId);
      if (byStop !== undefined && provenRelease(control, byStop).generation === generation)
        return { outcome: "replayed", release: null };
      if (holdOf(control) === null) return { outcome: "stale", reason: "not-held" };
      const stopped = stopRow(instanceId, stopId);
      if (stopped?.generation !== generation || generation !== control.generation)
        return { outcome: "stale", reason: "generation" };
      if (!control.resolved) return { outcome: "blocked", reason: "stop-pending" };
      const sequence = nextSequence(instanceId);
      const row = db
        .prepare("INSERT INTO factory_intake_release VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
        .get(
          instanceId,
          releaseId,
          stopId,
          generation,
          control.ownerOrdinal,
          releaseKeyOf(storeIncarnation, instanceId, stopId, generation),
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
            .map((row) => provenRelease(control, row)),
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
        for (const row of db.prepare("SELECT * FROM factory_intake_receipt").all())
          for (const ref of envelopeOf(row).attachments) staged.add(ref.stagedId);
        return staged;
      },
      "BEGIN",
    );

  /**
   * Freezes a released saved receipt for delivery before anything is sent: the current owner
   * claims it once, and a repeat from any later owner reads the same claim back. Writes no
   * sequence or control row, and never reopens a settled receipt.
   */
  const claim = (input: FactoryIntakeReceipt, proof: FactoryOwnerProof) =>
    transaction("claim", (): FactoryClaimResult => {
      const { receipt, control, row, current } = custody(input, proof);
      if (!current) return { outcome: "stale", reason: "owner" };
      if (row !== undefined)
        return { outcome: "replayed", disposition: dispositionOf(receipt, control, row) };
      const hold = holdOf(control);
      if (hold !== null) return { outcome: "held", holdGeneration: hold };
      const claimed = db
        .prepare(
          "INSERT INTO factory_intake_delivery VALUES (?, 'claimed', ?, NULL, NULL) RETURNING *",
        )
        .get(receipt.receiptId, control.ownerOrdinal) as Row;
      return { outcome: "claimed", disposition: dispositionOf(receipt, control, claimed) };
    });

  /**
   * Records the current owner's exact delivery or permanent refusal of a claimed receipt, once.
   * Waits and observations write nothing. A claim settles even under a later hold, because the
   * admission it reports already happened; that permits nothing else to start.
   */
  const settle = (input: FactoryIntakeReceipt, proof: FactoryOwnerProof, reply: unknown) =>
    transaction("settle", (): FactorySettleResult => {
      const { receipt, control, row, current } = custody(input, proof);
      const terminal = terminalOf(receipt, decodeReply(reply));
      if (!current) return { outcome: "stale", reason: "owner" };
      if (row === undefined) return { outcome: "unclaimed" };
      const disposition = dispositionOf(receipt, control, row);
      if (terminal === null) return { outcome: "waiting", disposition };
      const outcome = outcomeOf(receipt, terminal);
      const outcomeJson = JSON.stringify(outcome);
      if (row.state !== "claimed")
        return { outcome: row.outcome_json === outcomeJson ? "replayed" : "conflict", disposition };
      const settled = db
        .prepare(
          "UPDATE factory_intake_delivery SET state = ?, outcome_owner_ordinal = ?, outcome_json = ? WHERE receipt_id = ? RETURNING *",
        )
        .get(outcome.kind, control.ownerOrdinal, outcomeJson, receipt.receiptId) as Row;
      return { outcome: "settled", disposition: dispositionOf(receipt, control, settled) };
    });

  /** A read-only answer for the exact original envelope; another body learns no receipt ID. */
  const lookup = (input: FactoryIntakeEnvelope) =>
    transaction(
      "lookup",
      (): FactoryLookupResult => {
        const control = controlOf(decodeEnvelope(input).instanceId);
        const { result, existing } = prior(input);
        if (result === null) return { outcome: "absent" };
        if (result.outcome === "conflict" || existing === undefined) return { outcome: "conflict" };
        envelopeOf(existing);
        const { receipt } = result;
        return {
          outcome: "found",
          disposition: dispositionOf(receipt, control, deliveryRow(receipt.receiptId)),
        };
      },
      "BEGIN",
    );

  return {
    accept,
    stop,
    adoptOwner,
    resolveStop,
    resume,
    inspect,
    replay,
    stagedReferences,
    claim,
    settle,
    lookup,
  };
});
