import {
  decodeCore,
  encodeCore,
  type FactoryInterruptedInput,
  type FactoryRunCore,
  type FactoryRunKey,
  keyOf,
} from "@t3tools/provider-pi-durable/factory-control";

import type { FactoryCheckedRun, FactoryRunEvidenceItem } from "./FactoryRunEvidence.ts";

export { decodeCore, encodeCore, keyOf };
export type { FactoryInterruptedInput, FactoryRunCore, FactoryRunKey };

export interface FactoryRecordedRun {
  readonly key: FactoryRunKey;
  readonly core: FactoryRunCore;
  /** The Stop generation of the most recent sighting under a hold; `null` if never seen held. */
  readonly heldGeneration: number | null;
}

/** Every run recorded for one T3 file incarnation and instance, across its stores. */
export interface FactoryRunIdentities {
  readonly storeIncarnation: string;
  readonly instanceId: string;
  /** The latest pass, so a later one cannot come from an earlier control or owner. */
  readonly observed: {
    readonly generation: number;
    readonly releasedGeneration: number;
    readonly ordinal: number;
  };
  readonly runs: ReadonlyArray<FactoryRecordedRun>;
}

export type FactoryRunControl = FactoryCheckedRun["control"];

/**
 * One observation of one store by the current owner, every run checked in one T3 transaction
 * against this control. The caller vouches that it followed the last Stop, adoption or native
 * recovery and, when `complete`, that it lists every interrupted run of the store with none
 * parked; `partial` says nothing about a run it lacks. Nothing here can establish either.
 */
export interface FactoryRunPass {
  readonly scope: {
    readonly storeIncarnation: string;
    readonly instanceId: string;
    readonly storageId: string;
  };
  readonly reporter: FactoryCheckedRun["reporter"];
  readonly control: FactoryRunControl;
  readonly coverage: "complete" | "partial";
  readonly runs: ReadonlyArray<FactoryCheckedRun>;
}

/**
 * `not-re-observed`: a complete pass lacks a run that a release may have let go; `not-covered`:
 * a partial pass lacks it. Neither settles, releases or removes anything.
 */
export type FactoryRunStatus = "new" | "replayed" | "not-re-observed" | "not-covered";

/** Evidence only: no outcome authorizes a start, repeat, release or settlement. */
export type FactoryRunComparison =
  | {
      readonly outcome: "compared";
      readonly coverage: FactoryRunPass["coverage"];
      /** This pass's runs, then the store's recorded runs it lacks; other stores are not listed. */
      readonly runs: ReadonlyArray<{
        readonly key: FactoryRunKey;
        readonly status: FactoryRunStatus;
      }>;
      readonly identities: FactoryRunIdentities;
    }
  | {
      readonly outcome: "contradiction";
      readonly reason: "run-changed" | "receipt-moved" | "omitted";
      readonly key: FactoryRunKey;
    }
  | {
      readonly outcome: "invalid";
      readonly reason: "scope" | "control" | "observation" | "chronology" | "duplicate";
    };

const inputOf = (input: FactoryInterruptedInput): FactoryInterruptedInput =>
  input.kind === "receipt"
    ? {
        kind: input.kind,
        nativeSubmissionId: input.nativeSubmissionId,
        inputStatus: input.inputStatus,
        entryId: input.entryId,
        bodyChecked: input.bodyChecked,
        receiptId: input.receiptId,
        sequence: input.sequence,
        deliveryId: input.deliveryId,
        revisionId: input.revisionId,
        actor: { kind: input.actor.kind, id: input.actor.id },
        releaseEligible: input.releaseEligible,
        heldByGeneration: input.heldByGeneration,
      }
    : {
        kind: input.kind,
        nativeSubmissionId: input.nativeSubmissionId,
        type: input.type,
        status: input.status,
      };

const keyCopy = ({ storageId, conversationId, taskId, first }: FactoryRunKey): FactoryRunKey => ({
  storageId,
  conversationId,
  taskId,
  first,
});

/** A fresh copy, so no result shares an object with the caller's pass or earlier identities. */
const copyOf = ({ key, core, heldGeneration }: FactoryRecordedRun): FactoryRecordedRun => ({
  key: keyCopy(key),
  core: {
    reason: core.reason,
    last: core.last,
    target:
      core.target === null
        ? null
        : {
            storageId: core.target.storageId,
            instanceId: core.target.instanceId,
            factoryId: core.target.factoryId,
            role: core.target.role,
            reservationId: core.target.reservationId,
            conversationId: core.target.conversationId,
          },
    interrupted: core.interrupted.map(inputOf),
    toolCalls: core.toolCalls.map(({ entry, id, name }) => ({ entry, id, name })),
    effects: core.effects,
    ...(core.unsafeContext === true && { unsafeContext: true as const }),
  },
  heldGeneration,
});

const receiptsOf = (items: ReadonlyArray<FactoryRunEvidenceItem | FactoryInterruptedInput>) =>
  items.flatMap((input) => (input.kind === "receipt" ? [input.receiptId] : []));

const isIdentity = (value: string) =>
  typeof value === "string" && value.trim() !== "" && value.isWellFormed();
const isCount = (value: number) => Number.isSafeInteger(value) && value >= 0;

const freeze = <A>(value: A): A => {
  if (typeof value === "object" && value !== null) {
    for (const part of Object.values(value)) freeze(part);
    Object.freeze(value);
  }
  return value;
};

/**
 * Compares a checked pass with the identities recorded before it (`null` before the first). A run
 * keeps its key and core; an interrupted receipt belongs to one run of the instance. A complete pass
 * lists every run of its store last seen held after the latest release. A refusal changes nothing.
 */
export function compareRunPass(
  previous: FactoryRunIdentities | null,
  pass: FactoryRunPass,
): FactoryRunComparison {
  const { scope, reporter, control } = pass;
  if (
    !isCount(control.generation) ||
    !isCount(control.releasedGeneration) ||
    control.releasedGeneration > control.generation ||
    control.hold !==
      (control.generation > control.releasedGeneration ? control.generation : null) ||
    typeof control.resolved !== "boolean" ||
    (control.resolved && control.hold === null) ||
    !isIdentity(reporter.epoch) ||
    !Number.isSafeInteger(reporter.ordinal) ||
    reporter.ordinal < 1
  )
    return freeze({ outcome: "invalid", reason: "control" });
  if (
    !isIdentity(scope.storeIncarnation) ||
    !isIdentity(scope.instanceId) ||
    !isIdentity(scope.storageId) ||
    reporter.storeIncarnation !== scope.storeIncarnation ||
    reporter.instanceId !== scope.instanceId ||
    (previous !== null &&
      (previous.storeIncarnation !== scope.storeIncarnation ||
        previous.instanceId !== scope.instanceId)) ||
    pass.runs.some(
      ({ run }) =>
        run.storeIncarnation !== scope.storeIncarnation ||
        run.instanceId !== scope.instanceId ||
        run.storageId !== scope.storageId,
    )
  )
    return freeze({ outcome: "invalid", reason: "scope" });
  if (
    pass.runs.some(
      (checked) =>
        checked.reporter.storeIncarnation !== reporter.storeIncarnation ||
        checked.reporter.instanceId !== reporter.instanceId ||
        checked.reporter.epoch !== reporter.epoch ||
        checked.reporter.ordinal !== reporter.ordinal ||
        checked.control.generation !== control.generation ||
        checked.control.releasedGeneration !== control.releasedGeneration ||
        checked.control.hold !== control.hold ||
        checked.control.resolved !== control.resolved,
    )
  )
    return freeze({ outcome: "invalid", reason: "observation" });
  if (
    previous !== null &&
    (control.generation < previous.observed.generation ||
      control.releasedGeneration < previous.observed.releasedGeneration ||
      reporter.ordinal < previous.observed.ordinal)
  )
    return freeze({ outcome: "invalid", reason: "chronology" });

  const seen = pass.runs.map(({ run, target, interrupted, queued, effects, unsafeContext }) => ({
    queued,
    ...copyOf({
      key: run,
      core: {
        reason: run.reason,
        last: run.last,
        target: interrupted.some((input) => input.kind === "receipt") ? target : null,
        interrupted,
        toolCalls: run.toolCalls,
        effects,
        ...(unsafeContext === true && { unsafeContext }),
      },
      heldGeneration: control.hold,
    }),
  }));
  const seenKeys = new Set(seen.map(({ key }) => keyOf(key)));
  if (seenKeys.size !== seen.length) return freeze({ outcome: "invalid", reason: "duplicate" });

  const recorded = previous?.runs ?? [];
  const byKey = new Map(recorded.map((run) => [keyOf(run.key), run]));
  // Receipt → key of the one run that interrupted it, recorded or seen in this pass.
  const owners = new Map<string, string>();
  for (const run of recorded)
    for (const receiptId of receiptsOf(run.core.interrupted)) owners.set(receiptId, keyOf(run.key));
  for (const { key, core } of seen) {
    const stored = byKey.get(keyOf(key));
    if (stored !== undefined && encodeCore(stored.core) !== encodeCore(core))
      return freeze({ outcome: "contradiction", reason: "run-changed", key });
  }
  for (const { key, core } of seen)
    for (const receiptId of receiptsOf(core.interrupted)) {
      const owner = owners.get(receiptId);
      if (owner !== undefined && owner !== keyOf(key))
        return freeze({ outcome: "contradiction", reason: "receipt-moved", key });
      owners.set(receiptId, keyOf(key));
    }
  // A queued receipt can appear in only one run now, but may be interrupted in a later pass.
  for (const { key, queued } of seen) {
    const runKey = keyOf(key);
    for (const receiptId of receiptsOf(queued)) {
      if (owners.has(receiptId))
        return freeze({ outcome: "contradiction", reason: "receipt-moved", key });
      owners.set(receiptId, runKey);
    }
  }

  const unseen = recorded.filter(
    (run) => run.key.storageId === scope.storageId && !seenKeys.has(keyOf(run.key)),
  );
  if (pass.coverage === "complete") {
    const held = unseen.find(
      (run) => run.heldGeneration !== null && run.heldGeneration > control.releasedGeneration,
    );
    if (held !== undefined)
      return freeze({ outcome: "contradiction", reason: "omitted", key: keyCopy(held.key) });
  }

  const sighting = (run: FactoryRecordedRun): FactoryRecordedRun => ({
    ...copyOf(run),
    heldGeneration:
      seenKeys.has(keyOf(run.key)) && control.hold !== null ? control.hold : run.heldGeneration,
  });
  return freeze({
    outcome: "compared",
    coverage: pass.coverage,
    runs: [
      ...seen.map(({ key }) => ({
        key,
        status: byKey.has(keyOf(key)) ? ("replayed" as const) : ("new" as const),
      })),
      ...unseen.map(({ key }) => ({
        key: keyCopy(key),
        status:
          pass.coverage === "complete" ? ("not-re-observed" as const) : ("not-covered" as const),
      })),
    ],
    identities: {
      storeIncarnation: scope.storeIncarnation,
      instanceId: scope.instanceId,
      observed: {
        generation: control.generation,
        releasedGeneration: control.releasedGeneration,
        ordinal: reporter.ordinal,
      },
      runs: [
        ...recorded.map(sighting),
        ...seen
          .filter(({ key }) => !byKey.has(keyOf(key)))
          .map(({ key, core, heldGeneration }) => ({ key, core, heldGeneration })),
      ],
    },
  });
}
