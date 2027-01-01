// @effect-diagnostics nodeBuiltinImport:off - Runs inside the intake store's synchronous resolveStop transaction on its own handle.
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";

import {
  type Control,
  holdOf,
  isCount,
  isText,
  type OpenedFile,
  type OwnerProof,
  type Row,
} from "@t3tools/provider-pi-durable/factory-control";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  checkRunEvidence,
  type FactoryCheckedRun,
  type FactoryRunEvidenceFailure,
} from "./FactoryRunEvidence.ts";
import {
  compareRunPass,
  decodeCore,
  encodeCore,
  type FactoryRecordedRun,
  type FactoryRunCore,
  type FactoryRunIdentities,
  type FactoryRunKey,
  keyOf,
} from "./FactoryRunIdentity.ts";

/** Private caps. A report or recorded history beyond them is refused whole, never truncated. */
const LIMITS = {
  stores: 16,
  runs: 64,
  identity: 512,
  recordedRuns: 1024,
  historyRows: 16384,
} as const;

/** One store's observation: every interrupted run the daemon recovered from it, none parked. */
export interface FactoryInterruptedStoreReport {
  readonly storageId: string;
  readonly coverage: "complete";
  /** Each run as a J1 report after JSON; J2a checks it against T3's rows. */
  readonly runs: ReadonlyArray<unknown>;
}
export type FactoryInterruptedReport = ReadonlyArray<FactoryInterruptedStoreReport>;

/** A closed refusal: it names no content, argument or error text, and nothing was written. */
export type FactoryInterruptedRefusal =
  | {
      readonly outcome: "unproven";
      readonly reason:
        | "report"
        | "limit"
        | "store-missing"
        | Extract<ReturnType<typeof compareRunPass>, { outcome: "invalid" }>["reason"];
    }
  | {
      readonly outcome: "unproven";
      readonly reason: "evidence";
      readonly evidence: "stale" | "file" | FactoryRunEvidenceFailure;
    }
  | {
      readonly outcome: "contradiction";
      readonly reason: "run-changed" | "receipt-moved" | "omitted";
      readonly key: FactoryRunKey;
    };

/** What a resolution records: its membership and coverage, and the rows it adds. */
export interface FactoryInterruptedPlan {
  readonly digest: string;
  readonly stores: ReadonlyArray<string>;
  readonly runs: ReadonlyArray<{ readonly key: FactoryRunKey; readonly core: FactoryRunCore }>;
  readonly sightings: ReadonlyArray<FactoryRunKey>;
}

export interface FactoryInterruptedHistory {
  readonly remainingRows: number;
  readonly identities: FactoryRunIdentities | null;
  /** Each known store and the sequence of the resolution that first covered it. */
  readonly stores: ReadonlyMap<string, number>;
}

const Group = Schema.Struct({
  storageId: Schema.String,
  coverage: Schema.Literal("complete"),
  runs: Schema.Unknown,
});
const decodeGroup = Schema.decodeUnknownOption(Group, { onExcessProperty: "error" });

const unproven = <R extends string>(reason: R) => ({ outcome: "unproven", reason }) as const;
const inconsistent = () => new Error("Inconsistent Factory interrupted runs");

const byKey = (left: FactoryRunKey, right: FactoryRunKey) =>
  left.storageId < right.storageId
    ? -1
    : left.storageId > right.storageId
      ? 1
      : left.conversationId - right.conversationId ||
        left.taskId - right.taskId ||
        left.first - right.first;

/**
 * The commitment a resolution stores: its covered stores and each run it saw with its core, in one
 * order whatever the enumeration. It leaves out queues, verdicts, reporters and controls.
 */
const runsDigestOf = (
  stores: ReadonlyArray<string>,
  runs: ReadonlyArray<{ readonly key: FactoryRunKey; readonly core: FactoryRunCore }>,
) => {
  const sorted = runs.toSorted((left, right) => byKey(left.key, right.key));
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        "t3-factory-interrupted-runs-v1",
        stores
          .toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))
          .map((storageId) => [
            storageId,
            sorted
              .filter(({ key }) => key.storageId === storageId)
              .map(({ key, core }) => [
                key.conversationId,
                key.taskId,
                key.first,
                encodeCore(core),
              ]),
          ]),
      ]),
    )
    .digest("hex");
};

/**
 * The report's shape, bounded before any run is decoded: one complete group per distinct store,
 * sorted by store. A missing, partial, parked or malformed report is never coverage.
 */
export function interruptedReportOf(
  input: unknown,
): FactoryInterruptedReport | FactoryInterruptedRefusal {
  if (!Array.isArray(input)) return unproven("report");
  if (input.length > LIMITS.stores) return unproven("limit");
  let runs = 0;
  const groups: Array<FactoryInterruptedStoreReport> = [];
  for (const raw of input) {
    const group = Option.getOrUndefined(decodeGroup(raw));
    if (
      group === undefined ||
      !Array.isArray(group.runs) ||
      group.storageId.length > LIMITS.identity ||
      group.storageId.startsWith("\0") ||
      !isText(group.storageId) ||
      groups.some(({ storageId }) => storageId === group.storageId)
    )
      return unproven("report");
    const size = group.runs.length;
    runs += size;
    if (runs > LIMITS.runs) return unproven("limit");
    groups.push({ ...group, runs: group.runs.slice(0, size) });
  }
  return groups.toSorted((left, right) =>
    left.storageId < right.storageId ? -1 : left.storageId > right.storageId ? 1 : 0,
  );
}

/**
 * Rebuilds an instance's recorded runs from its rows, inside the caller's transaction. Every core
 * decodes to its exact stored text, every receipt it interrupted is owned by it alone, and every
 * resolution's digest equals its sightings and coverage; anything else throws. `limit` when the
 * history is larger than the private row budget.
 */
export function interruptedHistory(
  db: NodeSqlite.DatabaseSync,
  storeIncarnation: string,
  instanceId: string,
): FactoryInterruptedHistory | "limit" {
  let budget: number = LIMITS.historyRows;
  const bounded = (sql: string, limit = budget) => {
    const rows = db.prepare(`${sql} LIMIT ${limit + 1}`).all(instanceId) as Array<Row>;
    if (rows.length > limit) return null;
    budget -= rows.length;
    return rows;
  };
  const resolutions = bounded(
    `SELECT r.sequence, r.owner_ordinal, r.runs_digest, s.generation
       FROM factory_intake_resolution r
       JOIN factory_intake_stop s ON s.instance_id = r.instance_id AND s.stop_id = r.stop_id
      WHERE r.instance_id = ? ORDER BY r.sequence`,
  );
  const storeRows =
    resolutions &&
    bounded(
      "SELECT storage_id, sequence FROM factory_intake_run_store WHERE instance_id = ? ORDER BY sequence",
    );
  const runRows =
    storeRows &&
    bounded(
      "SELECT * FROM factory_intake_run WHERE instance_id = ?",
      Math.min(budget, LIMITS.recordedRuns),
    );
  const sightingRows =
    runRows &&
    bounded("SELECT * FROM factory_intake_run_sighting WHERE instance_id = ? ORDER BY sequence");
  if (!resolutions || !storeRows || !runRows || !sightingRows) return "limit";

  const resolutionAt = new Map<number, Row>();
  for (const row of resolutions) {
    const { sequence, owner_ordinal: ordinal, runs_digest: digest, generation } = row;
    if (
      !isCount(sequence) ||
      !isCount(ordinal) ||
      !isCount(generation) ||
      typeof digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(digest)
    )
      throw inconsistent();
    resolutionAt.set(sequence, row);
  }
  const stores = new Map<string, number>();
  for (const { storage_id: storageId, sequence } of storeRows) {
    if (!isText(storageId) || !isCount(sequence) || !resolutionAt.has(sequence))
      throw inconsistent();
    stores.set(storageId, sequence);
  }
  const runs = new Map<string, { key: FactoryRunKey; core: FactoryRunCore; seen: Array<number> }>();
  for (const row of runRows) {
    const { storage_id: storageId, conversation_id, task_id, first_entry, core_json } = row;
    if (
      !isText(storageId) ||
      !stores.has(storageId) ||
      !isCount(conversation_id) ||
      !isCount(task_id) ||
      !isCount(first_entry) ||
      typeof core_json !== "string"
    )
      throw inconsistent();
    const key = { storageId, conversationId: conversation_id, taskId: task_id, first: first_entry };
    const core = decodeCore(core_json);
    if (core === null) throw inconsistent();
    runs.set(keyOf(key), { key, core, seen: [] });
  }
  // Each interrupted receipt is owned by exactly its run, for a receipt of this instance.
  const owner = db.prepare(
    `SELECT o.instance_id, o.storage_id, o.conversation_id, o.task_id, o.first_entry,
            r.instance_id AS receipt_instance, r.sequence AS receipt_sequence
       FROM factory_intake_run_receipt o JOIN factory_intake_receipt r ON r.receipt_id = o.receipt_id
      WHERE o.receipt_id = ?`,
  );
  for (const { key, core } of runs.values())
    for (const input of core.interrupted) {
      if (input.kind !== "receipt") continue;
      if (--budget < 0) return "limit";
      const row = owner.get(input.receiptId);
      if (
        row?.instance_id !== instanceId ||
        row.receipt_instance !== instanceId ||
        row.receipt_sequence !== input.sequence ||
        row.storage_id !== key.storageId ||
        row.conversation_id !== key.conversationId ||
        row.task_id !== key.taskId ||
        row.first_entry !== key.first
      )
        throw inconsistent();
    }
  const members = new Map<number, Array<{ key: FactoryRunKey; core: FactoryRunCore }>>();
  for (const row of sightingRows) {
    const { sequence } = row;
    const run = runs.get(
      keyOf({
        storageId: String(row.storage_id),
        conversationId: Number(row.conversation_id),
        taskId: Number(row.task_id),
        first: Number(row.first_entry),
      }),
    );
    const covered = run === undefined ? undefined : stores.get(run.key.storageId);
    if (
      !isCount(sequence) ||
      !resolutionAt.has(sequence) ||
      run === undefined ||
      covered === undefined ||
      covered > sequence
    )
      throw inconsistent();
    run.seen.push(sequence);
    const member = members.get(sequence);
    if (member === undefined) members.set(sequence, [run]);
    else member.push(run);
  }
  for (const [sequence, row] of resolutionAt) {
    const coverage = [...stores].filter(([, first]) => first <= sequence).map(([id]) => id);
    if (runsDigestOf(coverage, members.get(sequence) ?? []) !== row.runs_digest)
      throw inconsistent();
  }
  const latest = resolutions.at(-1);
  if (latest === undefined) {
    if (stores.size > 0 || runs.size > 0) throw inconsistent();
    return { identities: null, stores, remainingRows: budget };
  }
  const recorded: Array<FactoryRecordedRun> = [];
  for (const { key, core, seen } of runs.values()) {
    const last = seen.at(-1);
    if (last === undefined) throw inconsistent();
    recorded.push({ key, core, heldGeneration: Number(resolutionAt.get(last)?.generation) });
  }
  const released = db
    .prepare(
      "SELECT generation FROM factory_intake_release WHERE instance_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT 1",
    )
    .get(instanceId, Number(latest.sequence));
  return {
    identities: {
      storeIncarnation,
      instanceId,
      observed: {
        generation: Number(latest.generation),
        releasedGeneration: released === undefined ? 0 : Number(released.generation),
        ordinal: Number(latest.owner_ordinal),
      },
      runs: recorded.toSorted((left, right) => byKey(left.key, right.key)),
    },
    stores,
    remainingRows: budget,
  };
}

export interface FactoryInterruptedRequest {
  readonly db: NodeSqlite.DatabaseSync;
  readonly path: string;
  readonly file: OpenedFile;
  readonly instanceId: string;
  /** The exact current owner, already proven in this transaction. */
  readonly owner: typeof OwnerProof.Type;
  /** The control read in this transaction, under the held Stop being resolved. */
  readonly control: Control;
  readonly groups: FactoryInterruptedReport;
}

/**
 * Checks every run of a shaped report with J2a on the caller's handle, then compares each store
 * with the identities rebuilt from T3's rows. Reads only; the plan is written by the caller.
 */
export function checkInterruptedReport(
  request: FactoryInterruptedRequest,
):
  | { readonly outcome: "checked"; readonly plan: FactoryInterruptedPlan }
  | FactoryInterruptedRefusal {
  const { db, path, file, instanceId, owner, control, groups } = request;
  const { storeIncarnation } = file;
  const history = interruptedHistory(db, storeIncarnation, instanceId);
  if (history === "limit") return unproven("limit");
  const reported = new Set(groups.map(({ storageId }) => storageId));
  if ([...history.stores.keys()].some((storageId) => !reported.has(storageId)))
    return unproven("store-missing");

  const checked: Array<{ storageId: string; runs: Array<FactoryCheckedRun> }> = [];
  for (const { storageId, runs } of groups) {
    const store = { storageId, runs: [] as Array<FactoryCheckedRun> };
    for (const report of runs) {
      const result = checkRunEvidence({
        db,
        path,
        file,
        instanceId,
        storageId,
        reporter: owner,
        report,
      });
      if (result.outcome !== "checked")
        return {
          outcome: "unproven",
          reason: "evidence",
          evidence: result.outcome === "stale" ? "stale" : result.reason,
        };
      store.runs.push(result);
    }
    store.runs.sort((left, right) => byKey(keyFor(left), keyFor(right)));
    checked.push(store);
  }
  // A receipt belongs to one run of the whole report; each store's comparison sees only its own.
  const holder = new Map<string, string>();
  for (const { key, core } of history.identities?.runs ?? [])
    for (const input of core.interrupted)
      if (input.kind === "receipt") holder.set(input.receiptId, keyOf(key));
  const allRuns = checked.flatMap(({ runs }) => runs);
  for (const part of ["interrupted", "queued"] as const)
    for (const run of allRuns) {
      const key = keyFor(run);
      for (const input of run[part]) {
        if (input.kind !== "receipt") continue;
        const held = holder.get(input.receiptId);
        if (held !== undefined && held !== keyOf(key))
          return { outcome: "contradiction", reason: "receipt-moved", key };
        holder.set(input.receiptId, keyOf(key));
      }
    }

  let identities = history.identities;
  const seen: Array<FactoryRunKey> = [];
  const fresh = new Set<string>();
  for (const { storageId, runs } of checked) {
    const result = compareRunPass(identities, {
      scope: { storeIncarnation, instanceId, storageId },
      reporter: owner,
      control: {
        generation: control.generation,
        releasedGeneration: control.releasedGeneration,
        hold: holdOf(control),
        resolved: control.resolved,
      },
      coverage: "complete",
      runs,
    });
    if (result.outcome === "invalid") return unproven(result.reason);
    if (result.outcome === "contradiction") return result;
    for (const { key, status } of result.runs) {
      if (status === "new") fresh.add(keyOf(key));
      if (status === "new" || status === "replayed") seen.push(key);
    }
    identities = result.identities;
  }
  const cores = new Map(identities?.runs.map((run) => [keyOf(run.key), run]));
  const members = seen.map((key) => cores.get(keyOf(key)) ?? assertNever());
  const stores = [...reported].filter((storageId) => !history.stores.has(storageId));
  const runs = members.filter(({ key }) => fresh.has(keyOf(key)));
  // A replay adds no rows. A new resolution and all its evidence must fit the next read.
  if (!control.resolved) {
    let rows = 1 + stores.length + runs.length + seen.length;
    for (const { core } of runs)
      for (const input of core.interrupted) if (input.kind === "receipt") rows++;
    if (cores.size > LIMITS.recordedRuns || rows > history.remainingRows) return unproven("limit");
  }
  return {
    outcome: "checked",
    plan: { digest: runsDigestOf([...reported], members), stores, runs, sightings: seen },
  };
}

const keyFor = ({ run }: FactoryCheckedRun): FactoryRunKey => ({
  storageId: run.storageId,
  conversationId: run.conversationId,
  taskId: run.taskId,
  first: run.first,
});

const assertNever = (): never => {
  throw new Error("A compared Factory run is missing from its identities");
};

/** Writes a checked plan under the resolution row at `sequence`; insert-only, in its transaction. */
export function insertInterruptedRuns(
  db: NodeSqlite.DatabaseSync,
  instanceId: string,
  sequence: number,
  plan: FactoryInterruptedPlan,
) {
  const keyed = (key: FactoryRunKey) =>
    [key.storageId, key.conversationId, key.taskId, key.first] as const;
  const store = db.prepare("INSERT INTO factory_intake_run_store VALUES (?, ?, ?)");
  for (const storageId of plan.stores) store.run(instanceId, storageId, sequence);
  const run = db.prepare("INSERT INTO factory_intake_run VALUES (?, ?, ?, ?, ?, ?)");
  const owned = db.prepare("INSERT INTO factory_intake_run_receipt VALUES (?, ?, ?, ?, ?, ?)");
  for (const { key, core } of plan.runs) {
    run.run(instanceId, ...keyed(key), encodeCore(core));
    for (const input of core.interrupted)
      if (input.kind === "receipt") owned.run(input.receiptId, instanceId, ...keyed(key));
  }
  const sighting = db.prepare("INSERT INTO factory_intake_run_sighting VALUES (?, ?, ?, ?, ?, ?)");
  for (const key of plan.sightings) sighting.run(instanceId, sequence, ...keyed(key));
}
