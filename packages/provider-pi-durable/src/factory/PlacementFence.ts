// @effect-diagnostics nodeBuiltinImport:off -- the Factory writer's lock window is synchronous SQLite around the native COMMIT.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import {
  Harness,
  type HarnessOptions,
  type HarnessSettings,
  type Storage,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import * as Schema from "effect/Schema";

import {
  claimProof,
  controlProof,
  decodeCore,
  fileIdentity,
  holdOf,
  isCount,
  isReleaseCore,
  isStorageId,
  isText,
  readinessOf,
  receiptOf,
  recordedReleaseCore,
  requireOpenedFile,
  reservationReader,
  type ControlContinuity,
  type ControlMark,
  type FactoryRunCore,
  type FactoryRunKey,
  type FactoryRunTarget,
  type OpenedFile,
} from "./FactoryControlProof.ts";
import { takeIssuedSurvey } from "./FactoryNativeReader.ts";
import {
  ADVANCE_KIND,
  INTERRUPTED,
  RELEASE_KIND,
  storageHold,
  storageReader,
  type StoreScope,
} from "./FactoryStorageHold.ts";
import {
  acknowledges,
  placedInputs,
  receiptMatches,
  type InputGate,
  type PlacedInputs,
  type ReceiptVerdict,
} from "./FactoryPlacedInputs.ts";

type Context = Parameters<Harness["inspect"]>[0];
type Batch = Parameters<Storage["commit"]>[0][number];
type Admit = (commit: () => void) => void;
/** T3's verdict on one reserved attempt, never its rows: `proven` carries the assignment's public facts and seal. */
export type ReservationProof = ReturnType<ReturnType<typeof reservationReader>["reservationProof"]>;
type Executor = Parameters<Parameters<NodeSqliteDatabase["transaction"]>[0]>[0];

const BUSY_TIMEOUT_MS = 5000;
export { RELEASE_KIND, type StoreScope };

const Reason = Schema.Literals([
  "held",
  "generation-changed",
  "owner-changed",
  "regressed",
  "forked",
  "history-unproven",
  "not-established",
  "invalid-control",
  "control-unavailable",
  "control-busy",
  "lease-lost",
  "release-unproven",
  // The current owner has no recorded comparison, or it covered another native storage.
  "unready",
  "wrong-store",
  "input-keyless",
  "input-unproven",
  "input-mismatch",
  "input-unclaimed",
  "input-refused",
  // A release's run has no record T3 made for this store, or its core differs from that record.
  "run-unrecorded",
  "run-mismatch",
  // A failed run's receipt has no person's Repeat or Leave yet.
  "decision-pending",
  // A summary or other context change covers the run, so nothing it kept may run after it.
  "unsafe-context",
  // Another conversation of this native storage is not accounted for, so no queue there starts.
  "storage-held",
]);
type PlacementRefusalReason = typeof Reason.Type;

export class PlacementRefusal extends Schema.TaggedError<PlacementRefusal>()("PlacementRefusal", {
  reason: Reason,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `Factory placement refused: ${this.reason}`;
  }
}
export const isPlacementRefusal = Schema.is(PlacementRefusal);
const refuse = (reason: PlacementRefusalReason, cause?: unknown) =>
  new PlacementRefusal(cause === undefined ? { reason } : { reason, cause });

/** Caller-owned proof that this process still owns the instance's native writer. F1 issues no lease. */
export interface PlacementLease {
  readonly check: () => "held" | "lost";
}

/** The highest counters one handle saw on its file. */
export interface PlacementFloor {
  readonly generation: number;
  readonly releasedGeneration: number;
  readonly ownerOrdinal: number;
  readonly lastSequence: number;
}

/** A proven observation: `latest` marks the whole current history, of which `checked` was a prefix. */
export type PlacementObservation = Readonly<Extract<ControlContinuity, { outcome: "continuous" }>>;

/** What T3's v2 intake file must still say: its store, this exact owner, and the generation the writer bound. */
export interface PlacementBinding {
  readonly controlPath: string;
  readonly instanceId: string;
  /**
   * The one native storage this control places into: each placement requires the current owner's recorded comparison
   * of exactly this ID, and a store is opened fenced only under it.
   */
  readonly storageId: string;
  readonly storeIncarnation: string;
  readonly ownerEpoch: string;
  readonly ownerOrdinal: number;
  /** Admitted only while it is the latest Stop generation and released, or 0 before any Stop. */
  readonly generation: number;
  readonly lease: PlacementLease;
  /**
   * This process's newest verified observation: the last `observe()`, or the proof before a new adoption, which may
   * name an earlier owner or none. Never an older mark after `forked` or `regressed`, and never a fresh read.
   */
  readonly observed: ControlMark;
  /** The most history rows one proof may read; a longer history refuses `history-unproven`. */
  readonly historyLimit: number;
  /**
   * The previous handle's `highest()`. It catches only counters that went back after its last observation: a history
   * refilled to equal counters passes, so observe before closing a handle.
   */
  readonly floor?: PlacementFloor;
}

export type PlacementControl = ReturnType<typeof openPlacementControl>;
const controls = new WeakSet<PlacementControl>();
type HoldCheck = Awaited<ReturnType<typeof storageHold>> & {
  readonly ownRefusal?: "storage-held" | "unsafe-context" | undefined;
};
type Exclusive = (
  place: boolean,
  claims?: ReadonlyArray<unknown>,
  inputs?: InputGate,
  hold?: HoldCheck,
) => Admit;
// Each control's lock for the fenced storages opened on it; never part of the control a caller holds.
const exclusives = new WeakMap<PlacementControl, Exclusive>();

// Capture the caller's evidence before a lease callback can replace it or a getter can run under SQLite.
function snapshotBinding(binding: PlacementBinding) {
  try {
    const { observed, floor, ...options } = binding;
    return {
      ...options,
      observed:
        typeof observed === "object" && observed !== null && !Array.isArray(observed)
          ? { ...observed }
          : null,
      floor: floor === undefined ? undefined : Array.isArray(floor) ? null : { ...floor },
    };
  } catch (cause) {
    throw refuse("invalid-control", cause);
  }
}

/**
 * Opens T3's existing intake file for short exclusive reads; never creates, migrates or writes it. It returns only after
 * one read proves the whole history `observed` marks is still the file's prefix, then this owner; a hold refuses only
 * placement. A live in-place overwrite, a restore of every store at once, rows after the mark and claims stay unseen.
 */
export function openPlacementControl(binding: PlacementBinding) {
  const {
    controlPath,
    instanceId,
    storageId,
    storeIncarnation,
    ownerEpoch,
    ownerOrdinal,
    generation: bound,
    lease,
    observed,
    historyLimit,
    floor,
  } = snapshotBinding(binding);
  const requireLease = () => {
    let held;
    try {
      held = lease.check();
    } catch (cause) {
      throw refuse("lease-lost", cause);
    }
    if (held !== "held") throw refuse("lease-lost");
  };
  requireLease();
  if (
    observed === null ||
    floor === null ||
    ![instanceId, storeIncarnation, ownerEpoch].every(isText) ||
    !isStorageId(storageId) ||
    !isCount(ownerOrdinal) ||
    ownerOrdinal === 0 ||
    !isCount(bound) ||
    !isCount(historyLimit) ||
    historyLimit === 0
  )
    throw refuse("invalid-control");
  // The highest state this handle has seen; a lower one later means the file went back.
  const highest = { generation: bound, releasedGeneration: 0, ownerOrdinal, lastSequence: 0 };
  const marks = Object.keys(highest) as Array<keyof typeof highest>;
  if (floor !== undefined) {
    for (const mark of marks) {
      const value = floor[mark];
      if (!isCount(value)) throw refuse("invalid-control");
      highest[mark] = Math.max(highest[mark], value);
    }
    if (
      floor.releasedGeneration > floor.generation ||
      floor.ownerOrdinal > floor.lastSequence ||
      floor.generation > floor.lastSequence
    )
      throw refuse("invalid-control");
  }
  let file: OpenedFile;
  let db: NodeSqlite.DatabaseSync;
  try {
    // Opening and closing a raw descriptor here can drop this process's other SQLite locks.
    const stat = NodeFS.statSync(controlPath, { bigint: true });
    if (!stat.isFile() || (stat.mode & 0o222n) === 0n)
      throw new Error("Not a writable control file");
    NodeFS.accessSync(controlPath, NodeFS.constants.R_OK | NodeFS.constants.W_OK);
    file = { identity: `${stat.dev}:${stat.ino}`, storeIncarnation };
    const url = NodeURL.pathToFileURL(controlPath);
    url.searchParams.set("mode", "rw");
    db = new NodeSqlite.DatabaseSync(url, { timeout: BUSY_TIMEOUT_MS });
  } catch (cause) {
    throw refuse("control-unavailable", cause);
  }
  const { controlOf, continuityOf } = controlProof(db, storeIncarnation);
  // Bound once to this handle; it reads only inside this control's own transactions.
  const { reservationProof } = reservationReader(db, controlPath, file);
  const { verifiedReceiptOf, claimOfSaved } = claimProof(db, storeIncarnation);
  // Missing or replaced, busy, or anything else this file cannot prove, including a corrupt file.
  const unproven = (cause: unknown) =>
    refuse(
      fileIdentity(controlPath) !== file.identity
        ? "control-unavailable"
        : (Number((cause as { errcode?: unknown } | null)?.errcode) & 0xff) === 5
          ? "control-busy"
          : "invalid-control",
      cause,
    );
  // Set once the file went back or forked; nothing on this handle proceeds after it.
  let broken: "regressed" | "forked" | undefined;
  let opened: PlacementObservation | undefined;

  // A release claims this exact owner and bound generation: open before any Stop, else the bound Stop's release.
  const exact = (claim: unknown, released: unknown) => {
    const {
      instanceId: claimedInstance,
      storeIncarnation: claimedStore,
      epoch,
      authority,
      generation,
      stopId,
    } = (claim ?? {}) as Record<string, unknown>;
    return (
      claimedInstance === instanceId &&
      claimedStore === storeIncarnation &&
      epoch === ownerEpoch &&
      generation === bound &&
      (bound === 0
        ? authority === "open" && stopId === undefined
        : authority === "released" && isText(stopId) && stopId === released)
    );
  };

  // The fenced store's key of the run a claim names; never a store the caller supplies.
  const runKey = (claim: unknown): FactoryRunKey => {
    const { conversationId, taskId, first } = (claim ?? {}) as Record<string, unknown>;
    if (!isCount(conversationId) || !isCount(taskId) || !isCount(first))
      throw refuse("release-unproven");
    return { storageId, conversationId, taskId, first };
  };
  // The run T3 recorded under `key` and its release core, in the caller's open transaction.
  const recordedRun = (key: FactoryRunKey) => {
    let stored;
    try {
      stored = db
        .prepare(
          "SELECT core_json FROM factory_intake_run WHERE instance_id = ? AND storage_id = ? AND conversation_id = ? AND task_id = ? AND first_entry = ?",
        )
        .get(instanceId, key.storageId, key.conversationId, key.taskId, key.first);
    } catch (cause) {
      throw unproven(cause);
    }
    if (stored === undefined) throw refuse("run-unrecorded");
    const recorded = typeof stored.core_json === "string" ? decodeCore(stored.core_json) : null;
    const expected = recorded === null ? null : recordedReleaseCore(key, recorded);
    if (recorded === null || expected === null) throw refuse("invalid-control");
    return { recorded, expected };
  };

  // Every receipt a failed run left has a person's Repeat or Leave.
  const requireDecisions = (recorded: FactoryRunCore) => {
    for (const input of recorded.interrupted) {
      if (input.kind !== "receipt") continue;
      let decided;
      try {
        decided = db
          .prepare(
            "SELECT 1 FROM factory_intake_interruption_decision WHERE instance_id = ? AND receipt_id = ?",
          )
          .get(instanceId, input.receiptId);
      } catch (cause) {
        throw unproven(cause);
      }
      if (decided === undefined) throw refuse("decision-pending");
    }
  };

  // Each release claim names a run T3 recorded for the fenced store, and that record's release core.
  const recordedRuns = (claims: ReadonlyArray<unknown>) => {
    const keys = claims.map((claim) => ({
      key: runKey(claim),
      core: ((claim ?? {}) as Record<string, unknown>).core,
    }));
    for (const { key, core } of keys) {
      const { recorded, expected } = recordedRun(key);
      if (!isReleaseCore(core) || core !== expected) throw refuse("run-mismatch");
      if (recorded.unsafeContext === true) throw refuse("unsafe-context");
      if (!INTERRUPTED.has(recorded.reason)) requireDecisions(recorded);
    }
  };

  // Throws the refusal for the snapshot of the caller's open transaction. Only placement needs its generation open.
  // `checkRun` also proves each release claim against T3's recorded run; nothing else reads those records.
  const verdict = (place: boolean, claims: ReadonlyArray<unknown> = [], checkRun = false) => {
    let control;
    let released: unknown;
    let recorded: string | undefined;
    try {
      requireOpenedFile(db, controlPath, file);
      control = controlOf(instanceId);
      // controlOf proved the latest release in this snapshot; an open bound generation is that one.
      if (claims.length > 0 && bound > 0)
        released = db
          .prepare(
            "SELECT stop_id FROM factory_intake_release WHERE instance_id = ? AND generation = ?",
          )
          .get(instanceId, bound)?.stop_id;
      // Only placement reads the record, so settlement and recovery never wait for a comparison.
      if (place) recorded = readinessOf(db, instanceId, ownerOrdinal);
    } catch (cause) {
      throw unproven(cause);
    }
    if (!opened && control.ownerOrdinal === 0) throw refuse("not-established");
    if (marks.some((mark) => control[mark] < highest[mark])) throw refuse((broken = "regressed"));
    for (const mark of marks) highest[mark] = control[mark];
    if (control.ownerOrdinal !== ownerOrdinal || control.ownerEpoch !== ownerEpoch)
      throw refuse("owner-changed");
    if (!place) return;
    if (recorded === undefined) throw refuse("unready");
    if (recorded !== storageId) throw refuse("wrong-store");
    if (holdOf(control) !== null) throw refuse("held");
    if (control.generation !== bound) throw refuse("generation-changed");
    if (claims.some((claim) => !exact(claim, released))) throw refuse("release-unproven");
    if (checkRun && claims.length > 0) recordedRuns(claims);
  };

  const inside = <A>(begin: string, body: () => A): A => {
    if (broken !== undefined) throw refuse(broken);
    if (opened) requireLease();
    try {
      db.exec(begin);
    } catch (cause) {
      throw unproven(cause);
    }
    let result: A;
    try {
      result = body();
    } catch (error) {
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Placement and control rollback failed", {
          cause: rollbackError,
        });
      }
      throw error;
    }
    if (db.isTransaction) db.exec("ROLLBACK");
    return result;
  };

  // One snapshot: the whole prefix `anchor` marks, then the owner and counters, as settlement requires.
  let anchor = observed;
  const prove = (): PlacementObservation =>
    inside("BEGIN", () => {
      let seen;
      try {
        requireOpenedFile(db, controlPath, file);
        seen = continuityOf(instanceId, anchor, historyLimit);
      } catch (cause) {
        throw unproven(cause);
      }
      if (seen.outcome === "exhausted") throw refuse("history-unproven");
      if (seen.outcome !== "continuous") throw refuse((broken = seen.outcome));
      verdict(false);
      anchor = seen.latest;
      return Object.freeze(seen);
    });
  try {
    opened = prove();
  } catch (error) {
    db.close();
    throw error;
  }

  // One placed input's saved receipt and claim, read by key in this lock's snapshot.
  const receiptVerdict: ReceiptVerdict = (admission, storageId) => {
    let outcome;
    try {
      const verified = verifiedReceiptOf(admission.claim.receiptId);
      if (verified === undefined) return "input-unproven";
      if (!receiptMatches(receiptOf(verified.receipt), admission, instanceId, storageId))
        return "input-mismatch";
      outcome = claimOfSaved(verified.receipt, verified.control);
    } catch (cause) {
      // Only SQLite's own failures carry their cause; a decoded row's message may name what it holds.
      if ((cause as { errcode?: unknown } | null)?.errcode !== undefined) throw unproven(cause);
      return "input-unproven";
    }
    if (outcome === undefined) return "input-unclaimed";
    if (outcome === null) return undefined;
    if (outcome.kind === "refused") return "input-refused";
    return acknowledges(outcome.delivery, admission, storageId) ? undefined : "input-mismatch";
  };

  let writable = false;
  const exclusive: Exclusive = (place, claims, inputs, hold) => (commit) =>
    inside("BEGIN IMMEDIATE", () => {
      verdict(place, claims, true);
      // Only a commit that starts work carries a hold, read before this transaction.
      if (hold?.blocked) throw refuse("storage-held");
      for (const key of hold?.interruptedKeys ?? []) {
        try {
          recordedRun(key);
        } catch (error) {
          if (isPlacementRefusal(error) && error.reason === "run-unrecorded")
            throw refuse("storage-held");
          throw error;
        }
      }
      if (hold?.ownRefusal !== undefined) throw refuse(hold.ownRefusal);
      // A mode=rw open can fall back to read-only, where BEGIN IMMEDIATE need not exclude Stop.
      // Prove the actual handle once inside the rollback-only transaction without changing a row.
      if (!writable) {
        try {
          db.exec("UPDATE main.factory_intake_meta SET singleton = singleton WHERE 0");
        } catch (cause) {
          throw refuse("control-unavailable", cause);
        }
        writable = true;
      }
      const refused = place ? inputs?.check(receiptVerdict) : undefined;
      if (refused !== undefined) throw refuse(refused);
      commit();
    });
  const admit = exclusive(true);
  const advise = (claims: ReadonlyArray<unknown> | undefined, checkRun: boolean) => {
    try {
      inside("BEGIN", () => verdict(true, claims, checkRun));
      return undefined;
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      throw error;
    }
  };
  const control = Object.freeze({
    instanceId,
    /** The native storage this control places into, as bound. */
    storageId,
    /** The T3 file this handle proved, as bound; another file may name the same instance and owner. */
    storeIncarnation,
    ownerEpoch,
    /** The proof this handle opened with; `checked` is the caller's mark. */
    opened,
    /** Proves the history since the last observation and keeps the newer one; call before evidence, rebind or close. */
    observe: prove,
    /** The floor for this instance's next handle. */
    highest: (): PlacementFloor => Object.freeze({ ...highest }),
    /** The generation this control was bound at, the only one `admit` ever admits. */
    generation: bound,
    /** Runs `commit` only while T3's Stop writer is excluded and this exact owner's bound generation is open. */
    admit,
    /** `admit` for a commit that appends release entries, each of which must make an exact claim. */
    release: (claims: ReadonlyArray<unknown>) => exclusive(true, claims),
    /** Like `admit` for a commit that places no work, but under any Stop: settlement by this exact owner. */
    settle: exclusive(false),
    /** T3's proof of `attemptId`'s reservation from one short snapshot of this handle; advisory. */
    reservation: (attemptId: string, now: () => number) =>
      inside("BEGIN", () => reservationProof(attemptId, now())),
    /**
     * `admit`, passing `commit` T3's proof of `attemptId`'s reservation read under the same lock, after the verdict. A
     * proven reservation in another native storage than this control's refuses before `commit` runs.
     */
    admitReserved: (
      attemptId: string,
      now: () => number,
      commit: (proof: ReservationProof) => void,
    ) =>
      admit(() => {
        const proof = reservationProof(attemptId, now());
        if (proof.outcome === "proven" && proof.nativeKey.storageId !== storageId)
          throw refuse("wrong-store");
        commit(proof);
      }),
    /** The current refusal, if any, from one snapshot; advisory, for deciding how to reopen. */
    check: (claims?: ReadonlyArray<unknown>) => advise(claims, false),
    /** `check` for release claims, each also against T3's recorded run for this store; advisory. */
    checkRelease: (claims: ReadonlyArray<unknown>) => advise(claims, true),
    /**
     * The target of the releasable run T3 recorded for `key` in this store, from one short snapshot; advisory. A
     * release reads its keyed inputs' proofs through it; `release` still compares the whole core under the lock.
     */
    recordedTarget: (key: {
      readonly conversationId: number;
      readonly taskId: number;
      readonly first: number;
    }):
      | { readonly outcome: "found"; readonly target: FactoryRunTarget | null }
      | { readonly outcome: "refused"; readonly reason: PlacementRefusalReason } => {
      try {
        return inside("BEGIN", () => {
          try {
            requireOpenedFile(db, controlPath, file);
          } catch (cause) {
            throw unproven(cause);
          }
          const { recorded } = recordedRun(runKey(key));
          return { outcome: "found", target: recorded.target } as const;
        });
      } catch (error) {
        if (isPlacementRefusal(error)) return { outcome: "refused", reason: error.reason };
        throw error;
      }
    },
    close: () => db.close(),
  });
  controls.add(control);
  exclusives.set(control, exclusive);
  return control;
}

// node:sqlite runs COMMIT synchronously, so the control lock spans exactly the native COMMIT.
class GatedConnection extends NodeSqlite.DatabaseSync {
  #gate: Admit | undefined;
  #commits = 0;
  arm(gate: Admit) {
    this.#gate = gate;
  }
  override exec(sql: string) {
    const gate = this.#gate;
    this.#gate = undefined;
    if (sql !== "COMMIT") {
      if (gate !== undefined) throw new Error("A fenced transaction must end with its COMMIT");
      // Checkpoint before a later transaction, outside both the Stop lock and the prior commit's outcome.
      if (sql === "BEGIN IMMEDIATE" && this.#commits >= 128) {
        super.exec("PRAGMA wal_checkpoint(PASSIVE)");
        this.#commits = 0;
      }
      return super.exec(sql);
    }
    if (gate === undefined) super.exec(sql);
    else gate(() => super.exec(sql));
    this.#commits++;
  }
}

// Binds a gate to one transaction at the call that opens it, never to a read queued ahead of it.
class FencedDatabase extends NodeSqliteDatabase {
  readonly #connection: GatedConnection;
  #next: Admit | undefined;
  constructor(connection: GatedConnection) {
    super(connection);
    this.#connection = connection;
  }
  bindNext(gate: Admit | undefined) {
    this.#next = gate;
  }
  override transaction<T>(callback: (transaction: Executor) => Promise<T>) {
    const gate = this.#next;
    this.#next = undefined;
    if (gate === undefined) return super.transaction(callback);
    return super.transaction(async (transaction) => {
      const result = await callback(transaction);
      this.#connection.arm(gate);
      return result;
    });
  }
}

// An idle summary or reset is a completed write. An onYield continuation starts a task without a submission.
const advancesWork = (writes: Batch) =>
  writes.some(
    (write) =>
      (write.type === "submission" &&
        (write.value.status === "placed" ||
          write.value.status === "queued" ||
          (write.value.type === "write" && write.value.status === "done"))) ||
      (write.type === "task" &&
        !write.value.abortRequested &&
        (write.value.state.status === "running" ||
          (write.value.state.status === "pending" &&
            write.value.startedAt === undefined &&
            write.value.restarts === undefined))),
  );
// A queue starts only by placing a submission. Running work, summaries and enqueued input go on under a storage hold.
const places = (write: Batch[number]) =>
  write.type === "submission" && write.value.status === "placed";
// Placing into a held conversation needs that failure's matching release or advance entry in the same batch;
// an unsafe-context conversation never accepts placement here.
const ownHoldRefusal = (
  batches: ReadonlyArray<Batch>,
  conversations: Awaited<ReturnType<typeof storageHold>>["conversations"],
): "storage-held" | "unsafe-context" | undefined => {
  for (const batch of batches) {
    const placedIds = new Set(
      batch.flatMap((write) =>
        write.type === "submission" && write.value.status === "placed"
          ? [write.value.conversationId]
          : [],
      ),
    );
    for (const conversationId of placedIds) {
      const held = conversations.get(conversationId);
      if (held === undefined) continue;
      if (held.reason === "unsafe-context") return "unsafe-context";
      const kind = held.reason === "after-failure" ? ADVANCE_KIND : RELEASE_KIND;
      const authorized = batch.some(
        (write) =>
          write.type === "entry" &&
          write.value.conversationId === conversationId &&
          write.value.kind === kind &&
          (write.value.data as { taskId?: unknown } | undefined)?.taskId === held.taskId,
      );
      if (!authorized) return "storage-held";
    }
  }
  return undefined;
};

const fences = new WeakMap<Storage, { control: PlacementControl; scope: StoreScope }>();
const receiptModes = new WeakMap<Storage, PlacedInputs>();
/** The control that admits every commit of `storage`, when it was opened fenced. */
export const fenceOf = (storage: Storage) => fences.get(storage)?.control;
/** The identity fixed when `storage` was opened fenced; it never changes for that object. */
export const scopeOf = (storage: Storage) => fences.get(storage)?.scope;
const foreignRelease: Admit = () => {
  throw refuse("release-unproven");
};

/**
 * Opens native storage whose every commit `control` admits at the native COMMIT: placement if a batch advances work, else
 * settlement; a release only for its exact claim; in `receipts` mode each placed input only as this storage's admission
 * of a T3 receipt still claimed or exactly acknowledged. A refusal rolls back and fails the Session. `storageId` must be
 * the control's; the caller vouches that it names this file alone.
 */
export async function openFencedSqliteStorage(
  path: string,
  control: PlacementControl,
  storageId: string,
  inputs: "any" | "receipts" = "any",
) {
  const exclusive = exclusives.get(control);
  if (
    exclusive === undefined ||
    !controls.has(control) ||
    !isText(control.instanceId) ||
    !isStorageId(storageId) ||
    (inputs !== "any" && inputs !== "receipts")
  )
    throw refuse("invalid-control");
  if (storageId !== control.storageId) throw refuse("wrong-store");
  const { storeIncarnation, instanceId } = control;
  const scope = Object.freeze({ storeIncarnation, instanceId, storageId });
  const connection = new GatedConnection(path, { timeout: BUSY_TIMEOUT_MS });
  const database = new FencedDatabase(connection);
  try {
    connection.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0",
    );
  } catch (error) {
    connection.close();
    throw error;
  }
  const native = await SqliteStorage.open(database);
  // Scoped to this one opened storage, even when its control is shared.
  const placed = inputs === "receipts" ? placedInputs({ instanceId, storageId }) : undefined;
  const commit = native.commit.bind(native);
  const fenced: Storage["commit"] = async (batches, receive, context) => {
    const claims = batches
      .flat()
      .flatMap((write) =>
        write.type === "entry" && write.value.kind === RELEASE_KIND
          ? [structuredClone(write.value.data)]
          : [],
      );
    const gate = placed?.gate(batches);
    const scanned =
      claims.length > 0 || batches.flat().some(places)
        ? await storageHold({ storage: native }, storageReader(native, context), scope, context)
        : undefined;
    const ownRefusal =
      scanned === undefined ? undefined : ownHoldRefusal(batches, scanned.conversations);
    const hold = scanned === undefined ? undefined : { ...scanned, ownRefusal };
    database.bindNext(
      claims.length > 0
        ? claims.every(
            (claim) => (claim as { storageId?: unknown } | null)?.storageId === storageId,
          )
          ? exclusive(true, claims, gate, hold)
          : foreignRelease
        : exclusive(batches.some(advancesWork), undefined, gate, hold),
    );
    // Pi may commit only a prefix. It acknowledges each stored batch in order before the next commit.
    const result = commit(
      batches,
      gate === undefined
        ? receive
        : (index, seq) => {
            gate.committed(index);
            receive(index, seq);
          },
      context,
    );
    database.bindNext(undefined);
    try {
      return await result;
    } catch (error) {
      if (isPlacementRefusal(error)) return { stored: 0, refused: error };
      throw error;
    }
  };
  // A plain object over the native storage: no database, counter or unfenced `SqliteStorage` method reaches a caller.
  const storage: Storage = {
    commit: fenced,
    mintId: native.mintId.bind(native),
    conversation: native.conversation.bind(native),
    scanConversations: native.scanConversations.bind(native),
    entry: native.entry.bind(native),
    findLatestHeadMarker: native.findLatestHeadMarker.bind(native),
    scanEntries: native.scanEntries.bind(native),
    task: native.task.bind(native),
    scanTasks: native.scanTasks.bind(native),
    submission: native.submission.bind(native),
    scanSubmissions: native.scanSubmissions.bind(native),
    submissionByRequest: native.submissionByRequest.bind(native),
    findDocument: native.findDocument.bind(native),
    document: native.document.bind(native),
    scanDocuments: native.scanDocuments.bind(native),
    close: native.close.bind(native),
  };
  fences.set(storage, { control, scope });
  if (placed !== undefined) receiptModes.set(storage, placed);
  return storage;
}

/** Marks where a survey of a receipts-mode storage begins, else nothing; it carries no facts. */
export const surveyWindow = (storage: Storage) => receiptModes.get(storage)?.window();

/**
 * Restores the queued Factory admissions of a paused, reopened receipts-mode storage from the survey its paired writer
 * returned, before any input moved or was restored and with no commit since that survey began. Only the evidence that
 * survey's own reads issued counts: a copy, another storage's survey, a reused survey or a late one refuses. Without a
 * seed every queued Factory input refuses.
 */
export function seedPlacedInputs(storage: Storage, survey: object) {
  const placed = receiptModes.get(storage);
  if (placed === undefined) throw refuse("invalid-control");
  const harness = harnesses.get(storage);
  const issued = harness === undefined ? undefined : takeIssuedSurvey(survey, storage, harness);
  if (issued === undefined || !placed.seed(issued.window, issued.queued))
    throw refuse("input-unproven");
}

const pairs = new WeakMap<Harness, Storage>();
const harnesses = new WeakMap<Storage, Harness>();
const claimed = new WeakSet<Storage>();
/** The fenced storage `harness` was opened on by `openFencedHarness`; no other Harness has one. */
export const pairedStorage = (harness: Harness) => pairs.get(harness);

const PINNED_SETTINGS: HarnessSettings = Object.freeze({ afterFailedRun: "keep" });
const isRecord = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads `afterFailedRun` once per resolution: anything but `keep` refuses, so a failed run never moves its queue. */
function pinSettings(value: unknown): HarnessSettings {
  if (value === undefined) return PINNED_SETTINGS;
  if (!isRecord(value)) throw refuse("invalid-control");
  const { afterFailedRun, ...rest } = value as HarnessSettings;
  if (afterFailedRun !== undefined && afterFailedRun !== "keep") throw refuse("invalid-control");
  return { ...rest, afterFailedRun: "keep" };
}

/**
 * Opens a writable Harness on fenced `storage` that keeps a failed run's queue, and remembers that pair, so no Harness
 * can be vouched for after the fact. Settings stay live; each later read is pinned again.
 */
export async function openFencedHarness(
  storage: Storage,
  options: Parameters<typeof Harness.open>[1],
  context: Context,
) {
  if (!fences.has(storage)) throw new Error("Open a Factory Harness only on fenced storage");
  if (claimed.has(storage)) throw new Error("Factory storage already claimed");
  // Claim before running caller getters or settings() so re-entrant opens cannot share one storage.
  claimed.add(storage);
  let pinnedOptions: Parameters<typeof Harness.open>[1];
  try {
    if (!isRecord(options)) throw refuse("invalid-control");
    const { readOnly, settings, conversationCreated, env, ...rest } = options;
    if (readOnly !== undefined && readOnly !== false) throw refuse("invalid-control");
    // Both would hand the caller a live transaction or Session; `env` reads documents only.
    if (conversationCreated !== undefined) throw refuse("invalid-control");
    if (env !== undefined && typeof env !== "function") throw refuse("invalid-control");
    const pinnedEnv: HarnessOptions["env"] =
      env === undefined
        ? undefined
        : ({ read, ...target }, callContext) =>
            env(
              {
                ...target,
                read: Object.freeze({
                  snapshot: read.snapshot.bind(read),
                  snapshotAsOf: read.snapshotAsOf.bind(read),
                }),
              },
              callContext,
            );
    let pinned: HarnessOptions["settings"];
    if (settings === undefined) pinned = PINNED_SETTINGS;
    else if (typeof settings === "function") {
      pinSettings(settings());
      pinned = () => pinSettings(settings());
    } else if (isRecord(settings)) {
      pinSettings(settings);
      pinned = () => pinSettings(settings);
    } else throw refuse("invalid-control");
    pinnedOptions = {
      ...rest,
      readOnly: false,
      settings: pinned,
      ...(pinnedEnv === undefined ? {} : { env: pinnedEnv }),
    };
  } catch (error) {
    claimed.delete(storage);
    throw error;
  }
  try {
    const harness = await Harness.open(storage, pinnedOptions, context);
    pairs.set(harness, storage);
    harnesses.set(storage, harness);
    return harness;
  } catch (error) {
    // Pi can reject before it owns storage. Its SQLite close is idempotent and ignores cancellation.
    await storage.close(context).catch(() => {});
    throw error;
  }
}

/**
 * Marks every live task while scheduling is still paused, then wakes only their abort handlers. A failed mark leaves
 * scheduling paused. Waiting for any task leaves scheduling running. Close and reopen paused before reuse.
 */
export async function settleHeldHarness(harness: Harness, context: Context) {
  const { scheduling, tasks } = await harness.inspect(context);
  if (scheduling !== "paused") throw new Error("Settle a held Harness before scheduling wakes");
  for (const { record } of tasks) await harness.abortTask(record.id, context);
  const marked = await harness.inspect(context);
  const known = new Set(tasks.map(({ record }) => record.id));
  if (
    marked.scheduling !== "paused" ||
    marked.tasks.some(({ record }) => !record.abortRequested || !known.has(record.id))
  )
    throw new Error("A live task was not marked before scheduling wakes");
  for (const { record } of tasks) await harness.waitForTask(record.id, context);
  return tasks.map(({ record }) => record);
}
