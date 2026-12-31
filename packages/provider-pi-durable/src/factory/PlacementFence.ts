// @effect-diagnostics nodeBuiltinImport:off -- the Factory writer's lock window is synchronous SQLite around the native COMMIT.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import type { Harness, Storage } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import * as Schema from "effect/Schema";

type Context = Parameters<Harness["inspect"]>[0];
type Batch = Parameters<Storage["commit"]>[0][number];
type Admit = (commit: () => void) => void;
type Executor = Parameters<Parameters<NodeSqliteDatabase["transaction"]>[0]>[0];

// The F1 intake file T3 owns (apps/server/src/factory/FactoryIntakeStore.ts); read here, never written.
const INTAKE_APPLICATION_ID = 0x54334649;
const INTAKE_VERSION = 1;
const BUSY_TIMEOUT_MS = 5000;

const Reason = Schema.Literals([
  "held",
  "regressed",
  "not-established",
  "invalid-control",
  "control-unavailable",
  "control-busy",
  "lease-lost",
]);
type PlacementRefusalReason = typeof Reason.Type;

export class PlacementRefusal extends Schema.TaggedError<PlacementRefusal>()("PlacementRefusal", {
  reason: Reason,
  cause: Schema.optional(Schema.Defect()),
}) {}
export const isPlacementRefusal = Schema.is(PlacementRefusal);
const refuse = (reason: PlacementRefusalReason, cause?: unknown) =>
  new PlacementRefusal(cause === undefined ? { reason } : { reason, cause });

/** Caller-owned proof that this process still owns the instance's native writer. F1 issues no lease. */
export interface PlacementLease {
  readonly check: () => "held" | "lost";
}

export interface PlacementBinding {
  readonly controlPath: string;
  readonly instanceId: string;
  /** The `last_generation` this writer was bound at; a lower value later means the control file went back. */
  readonly generation: number;
  readonly lease: PlacementLease;
}

export type PlacementControl = ReturnType<typeof openPlacementControl>;

/** Opens T3's existing intake file for short exclusive reads. Never creates, migrates or writes it. */
export function openPlacementControl(binding: PlacementBinding) {
  const opened = NodeFS.statSync(binding.controlPath);
  const url = NodeURL.pathToFileURL(binding.controlPath);
  url.searchParams.set("mode", "rw");
  const db = new NodeSqlite.DatabaseSync(url, { timeout: BUSY_TIMEOUT_MS });
  let highest = binding.generation;

  const verdict = (): PlacementRefusalReason | undefined => {
    const current = NodeFS.statSync(binding.controlPath, { throwIfNoEntry: false });
    if (current?.ino !== opened.ino || current.dev !== opened.dev) return "control-unavailable";
    if (
      db.prepare("PRAGMA application_id").get()?.application_id !== INTAKE_APPLICATION_ID ||
      db.prepare("PRAGMA user_version").get()?.user_version !== INTAKE_VERSION
    )
      return "invalid-control";
    const instance = db
      .prepare("SELECT last_generation FROM factory_intake_instance WHERE instance_id = ?")
      .get(binding.instanceId);
    if (instance === undefined) return "not-established";
    const generation = Number(instance.last_generation);
    const stops = db
      .prepare(
        "SELECT generation, status FROM factory_intake_stop WHERE instance_id = ? ORDER BY generation",
      )
      .all(binding.instanceId);
    if (
      stops.length !== generation ||
      stops.some((stop, index) => stop.generation !== index + 1 || stop.status !== "pending")
    )
      return "invalid-control";
    if (generation < highest) return "regressed";
    highest = generation;
    // F1 records no release, so any Stop at all still holds the instance.
    return generation === 0 ? undefined : "held";
  };

  const inside = <A>(begin: string, body: () => A): A => {
    try {
      db.exec(begin);
    } catch (cause) {
      const busy = (cause as { errcode?: number }).errcode === 5;
      throw refuse(busy ? "control-busy" : "control-unavailable", cause);
    }
    try {
      return body();
    } finally {
      db.exec("ROLLBACK");
    }
  };

  const refusal = (reason: PlacementRefusalReason | undefined) => {
    if (reason !== undefined) throw refuse(reason);
  };
  const checked = () => {
    try {
      return verdict();
    } catch (cause) {
      throw refuse("control-unavailable", cause);
    }
  };

  return {
    /** Runs `commit` only while T3's Stop writer is excluded and the bound generation is open. */
    admit: ((commit) => {
      let lease: "held" | "lost";
      try {
        lease = binding.lease.check();
      } catch (cause) {
        throw refuse("lease-lost", cause);
      }
      refusal(lease === "held" ? undefined : "lease-lost");
      inside("BEGIN IMMEDIATE", () => {
        refusal(checked());
        commit();
      });
    }) satisfies Admit,
    /** The current refusal, if any, from one snapshot; for deciding how to reopen. */
    check: () => {
      try {
        inside("BEGIN", () => refusal(checked()));
        return undefined;
      } catch (error) {
        if (isPlacementRefusal(error)) return error.reason;
        throw error;
      }
    },
    close: () => db.close(),
  };
}

// node:sqlite runs COMMIT synchronously, so the control lock spans exactly the native COMMIT.
class GatedConnection extends NodeSqlite.DatabaseSync {
  #gate: Admit | undefined;
  arm(gate: Admit) {
    this.#gate = gate;
  }
  override exec(sql: string) {
    const gate = this.#gate;
    this.#gate = undefined;
    if (gate === undefined) return super.exec(sql);
    if (sql !== "COMMIT") throw new Error("A fenced transaction must end with its COMMIT");
    gate(() => super.exec(sql));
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

/** A batch that places or queues input, or reserves or advances a task that is not being aborted. */
const advancesWork = (writes: Batch) =>
  writes.some(
    (write) =>
      (write.type === "submission" &&
        (write.value.status === "placed" || write.value.status === "queued")) ||
      (write.type === "task" &&
        !write.value.abortRequested &&
        write.value.state.status === "running"),
  );

/**
 * Opens native storage whose work-advancing commits are admitted by `control` at the native COMMIT. A refusal rolls
 * the whole commit back and is returned as a Storage refusal, which fails the Session.
 */
export async function openFencedSqliteStorage(path: string, control: PlacementControl) {
  const connection = new GatedConnection(path, { timeout: BUSY_TIMEOUT_MS });
  const database = new FencedDatabase(connection);
  try {
    connection.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
  } catch (error) {
    connection.close();
    throw error;
  }
  const storage = await SqliteStorage.open(database);
  const commit = storage.commit.bind(storage);
  storage.commit = async (batches, receive, context) => {
    if (!batches.some(advancesWork)) return commit(batches, receive, context);
    database.bindNext(control.admit);
    const result = commit(batches, receive, context);
    database.bindNext(undefined);
    try {
      return await result;
    } catch (error) {
      if (isPlacementRefusal(error)) return { stored: 0, refused: error };
      throw error;
    }
  };
  return storage;
}

/**
 * Marks every live task while scheduling is still paused, then wakes only their abort handlers. A failed mark leaves
 * scheduling paused, so no sibling's task can be reserved by the wake.
 */
export async function settleHeldHarness(harness: Harness, context: Context) {
  const { scheduling, tasks } = await harness.inspect(context);
  if (scheduling !== "paused") throw new Error("Settle a held Harness before scheduling wakes");
  for (const { record } of tasks) await harness.abortTask(record.id, context);
  for (const { record } of tasks) await harness.waitForTask(record.id, context);
}
