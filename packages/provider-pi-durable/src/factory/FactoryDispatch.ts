import {
  CompactionTask,
  GenerationTask,
  type Harness,
  type HarnessOptions,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { isText } from "./FactoryControlProof.ts";
import {
  createPhaseRecorder,
  type NativeSlot,
  type PhaseEntry,
  type Resolved,
} from "./FactoryPhaseIdentity.ts";
import { isPlacementRefusal, type PlacementControl } from "./PlacementFence.ts";

type Models = Exclude<HarnessOptions["models"], () => unknown>;
type StreamArgs = Parameters<Models["streamSimple"]>;
type Stream = ReturnType<Models["streamSimple"]>;
type Execute = ToolRegistration["execute"];

const Reason = Schema.Literals([
  "consumed",
  "no-grant",
  "invalid-grant",
  "grant-revoked",
  "grant-expired",
  "invalid-clock",
  "invalid-attempt",
  "invalid-owner",
  "wrong-kind",
  "wrong-attempt",
  "wrong-target",
  "wrong-owner",
  "stale-epoch",
  "wrong-store",
  "wrong-instance",
  "generation-changed",
  "reentrant",
  "ungated",
  "unassigned",
  "wrong-slot",
  // The phase recorder's refusals of a model call it cannot bind to one live native slot.
  "absent",
  "foreign",
  "wrong-phase",
  "malformed",
  "ended",
  "reused",
  "no-conversation",
  "unbound",
  "mismatch",
]);
type DispatchRefusalReason = typeof Reason.Type;

export class DispatchRefusal extends Schema.TaggedError<DispatchRefusal>()("DispatchRefusal", {
  reason: Reason,
}) {
  override get message() {
    return `Factory dispatch refused: ${this.reason}`;
  }
}
export const isDispatchRefusal = Schema.is(DispatchRefusal);
const refuse = (reason: DispatchRefusalReason) => new DispatchRefusal({ reason });

/** The three places the pinned Harness starts external work, and the attempt kind each may consume. */
export type DispatchOperation = "stream" | "complete" | "tool";
const KIND: Record<DispatchOperation, DispatchAttempt["kind"]> = {
  stream: "model",
  complete: "model",
  tool: "tool",
};

/** One attempt T3 minted and bound to an exact native target before eligibility (F7b1 owns the binding). */
export interface DispatchAttempt {
  readonly attemptId: string;
  readonly receiptId: string;
  readonly kind: "model" | "tool";
  /** The exact native attempt key T3 bound, compared verbatim. */
  readonly target: string;
}

export interface DispatchOwner {
  /** A claim no T3 record authenticates yet; only the grant must repeat it. */
  readonly workerId: string;
  /** Must be the epoch the placement control was bound to. */
  readonly epoch: string;
  /** The native store incarnation this worker writes. */
  readonly storeId: string;
}

/** What the daemon records in its own store when it hands an attempt off; instance and generation are the control's. */
export interface Consumption extends DispatchAttempt, DispatchOwner {
  readonly instanceId: string;
  readonly generation: number;
}

/** T3's current reservation evidence for one attempt; its storage and issuance belong to F7b1. */
export interface DispatchGrant extends Consumption {
  readonly expiresAt: number;
  readonly revoked: boolean;
}

/** The daemon's own durable store, synchronous. `stage` opens its write transaction unless already consumed. */
export interface ConsumptionStore {
  stage(record: Consumption): "staged" | "consumed";
  commit(): void;
  rollback(): void;
  find(attemptId: string): Consumption | undefined;
}

/**
 * A task as `Harness.getTask` read it from storage `storageId` of store `storeId`, opened and not resumed, with no other
 * writer: no slot can be reached while it is classified. `attempt` is T3's binding of the attempt to its native slot.
 */
export interface PausedTask {
  readonly attempt: DispatchAttempt;
  readonly storeId: string;
  readonly storageId: string;
  readonly task: unknown;
}

export interface DispatchGateOptions {
  readonly control: PlacementControl;
  readonly store: ConsumptionStore;
  readonly owner: DispatchOwner;
  /** Reads T3's current grant, before staging and again under T3's lock: synchronous and bounded. */
  readonly grant: (attemptId: string) => DispatchGrant | undefined;
  /** Milliseconds as a safe integer, compared with `expiresAt`. */
  readonly now: () => number;
}

const named = (value: unknown) => typeof value === "string" && value !== "" && value.isWellFormed();

const mismatch = (
  grant: DispatchGrant | undefined,
  record: Consumption,
  now: number,
): DispatchRefusalReason | undefined => {
  if (grant === undefined) return "no-grant";
  if (
    typeof grant !== "object" ||
    grant === null ||
    typeof grant.revoked !== "boolean" ||
    (grant.kind !== "model" && grant.kind !== "tool") ||
    ![
      grant.attemptId,
      grant.receiptId,
      grant.target,
      grant.workerId,
      grant.epoch,
      grant.storeId,
      grant.instanceId,
    ].every(named) ||
    !Number.isSafeInteger(grant.generation) ||
    grant.generation < 0 ||
    !Number.isSafeInteger(grant.expiresAt)
  )
    return "invalid-grant";
  if (grant.revoked) return "grant-revoked";
  if (
    grant.attemptId !== record.attemptId ||
    grant.receiptId !== record.receiptId ||
    grant.kind !== record.kind
  )
    return "wrong-attempt";
  if (grant.target !== record.target) return "wrong-target";
  if (grant.workerId !== record.workerId) return "wrong-owner";
  if (grant.epoch !== record.epoch) return "stale-epoch";
  if (grant.storeId !== record.storeId) return "wrong-store";
  if (grant.instanceId !== record.instanceId) return "wrong-instance";
  if (grant.generation !== record.generation) return "generation-changed";
  if (!Number.isSafeInteger(now)) return "invalid-clock";
  if (!(now < grant.expiresAt)) return "grant-expired";
  return undefined;
};

export type DispatchGate = ReturnType<typeof openDispatchGate>;

export function openDispatchGate(options: DispatchGateOptions) {
  const { control, store, owner, grant, now } = options;
  const { workerId, epoch, storeId } = owner ?? {};
  if (![workerId, epoch, storeId].every(isText)) throw refuse("invalid-owner");
  if (epoch !== control.ownerEpoch) throw refuse("stale-epoch");
  let active = false;
  const check = (record: Consumption) => mismatch(grant(record.attemptId), record, now());

  const admitted = <A>(
    operation: DispatchOperation,
    attempt: DispatchAttempt,
    handoff: () => A,
  ) => {
    if (
      (attempt?.kind !== "model" && attempt?.kind !== "tool") ||
      ![attempt.attemptId, attempt.receiptId, attempt.target].every(named)
    )
      throw refuse("invalid-attempt");
    if (attempt.kind !== KIND[operation]) throw refuse("wrong-kind");
    const record: Consumption = {
      attemptId: attempt.attemptId,
      receiptId: attempt.receiptId,
      kind: attempt.kind,
      target: attempt.target,
      workerId,
      epoch,
      storeId,
      instanceId: control.instanceId,
      generation: control.generation,
    };
    const early = check(record);
    if (early !== undefined) throw refuse(early);
    if (store.stage(record) === "consumed") throw refuse("consumed");
    let consumed = false;
    let result: { value: A } | undefined;
    try {
      control.admit(() => {
        const reason = check(record);
        if (reason !== undefined) throw refuse(reason);
        store.commit();
        consumed = true;
        result = { value: handoff() };
      });
    } catch (error) {
      if (!consumed) {
        try {
          store.rollback();
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "Dispatch and consumption rollback failed",
            { cause: rollbackError },
          );
        }
      }
      throw error;
    }
    return result!.value;
  };

  return Object.freeze({
    /**
     * Runs `handoff` while T3's Stop writer is excluded, after this attempt's own grant passed and its consumption
     * committed. `handoff` must start the request synchronously: no await, user callback or SDK work. Consumption means
     * possibly sent, and an attempt is consumed once: every retry needs its own attempt and grant.
     */
    dispatch<A>(operation: DispatchOperation, attempt: DispatchAttempt, handoff: () => A): A {
      if (active) throw refuse("reentrant");
      active = true;
      try {
        return admitted(operation, attempt, handoff);
      } finally {
        active = false;
      }
    },
    /**
     * `uncertain` once consumed, until transport evidence settles it elsewhere; never `sent`. A missing row proves
     * nothing alone, since this file may have rolled back: `unused` also needs `paused` to show the slot unreached.
     */
    outcome: (attemptId: string, paused?: PausedTask) =>
      named(attemptId) &&
      store.find(attemptId) === undefined &&
      unreached(attemptId, storeId, paused)
        ? ("unused" as const)
        : ("uncertain" as const),
    storeId,
  });
}

const ungated = (): never => {
  throw refuse("ungated");
};

/** The exact native target of one model call; the entry is part of it, so a summary never authorizes a stream. */
const targetOf = (slot: NativeSlot) =>
  JSON.stringify([
    slot.storeId,
    slot.storageId,
    slot.entry,
    slot.conversationId,
    slot.taskId,
    slot.attempt,
  ]);

const PAUSED_PHASE = new Map<unknown, readonly [PhaseEntry, string]>([
  [GenerationTask.definition.name, ["streamSimple", "request"]],
  [CompactionTask.definition.name, ["completeSimple", "summarize"]],
]);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

/**
 * Whether `paused` holds the attempt's own task, conversation and phase at an earlier attempt. Native commits an
 * attempt before its request starts; any other, missing or malformed fact leaves the attempt possibly sent.
 */
function unreached(attemptId: string, storeId: string, paused: PausedTask | undefined) {
  try {
    if (!Predicate.isObject(paused)) return false;
    const { attempt, storageId, task } = paused;
    if (!Predicate.isObject(attempt) || !Predicate.isObject(task)) return false;
    const { id, conversationId, kind, abortRequested, state } = task;
    const expected = PAUSED_PHASE.get(kind);
    if (!expected || !Predicate.isObject(state)) return false;
    const { checkpoint, status } = state;
    if (!Predicate.isObject(checkpoint)) return false;
    const [entry, phase] = expected;
    const { target, receiptId } = attempt;
    if (![storageId, receiptId, target].every(named)) return false;
    const later: unknown = JSON.parse(target)[5];
    const committed = checkpoint.attempt;
    return (
      paused.storeId === storeId &&
      attempt.attemptId === attemptId &&
      attempt.kind === "model" &&
      abortRequested === false &&
      status === "pending" &&
      checkpoint.phase === phase &&
      isId(id) &&
      isId(conversationId) &&
      isId(committed) &&
      isId(later) &&
      committed < later &&
      target === targetOf({ storeId, storageId, entry, conversationId, taskId: id, attempt: later })
    );
  } catch {
    return false;
  }
}

/**
 * The only `Models` for one trusted Harness: pass `telemetry` to its `Harness.open`, install `extension` last, `attach` it
 * once. Reusing the facade or installing later hooks can expose a live slot to another caller.
 * `transport` must start its request before it returns; no real provider (pi-ai's `Models.streamSimple`) qualifies.
 */
export function gatedModels(options: {
  readonly gate: DispatchGate;
  readonly storageId: string;
  /** For a summary's read of its committed task, before the gate. */
  readonly context: Parameters<Harness["getTask"]>[1];
  readonly getModel: Models["getModel"];
  readonly transport: (...args: StreamArgs) => Stream;
  /** T3's independent assignment of an attempt to one exact native slot, never derived from the call or its grant. */
  readonly assigned: (slot: NativeSlot) => DispatchAttempt | undefined;
}) {
  const { gate, context, getModel, transport, assigned } = options;
  const recorder = createPhaseRecorder({ storeId: gate.storeId, storageId: options.storageId });
  const send = (
    operation: "stream" | "complete",
    resolved: Resolved,
    [model, transcript, request]: StreamArgs,
  ) => {
    if ("refused" in resolved) throw refuse(resolved.refused);
    const expected = targetOf(resolved.slot);
    const found = assigned(Object.freeze(resolved.slot));
    if (found === undefined) throw refuse("unassigned");
    if (found === null || typeof found !== "object") throw refuse("invalid-attempt");
    // Each fact read once, so the attempt the gate checks is the one compared here.
    const { attemptId, receiptId, kind, target } = found;
    if (target !== expected) throw refuse("wrong-slot");
    return gate.dispatch(operation, { attemptId, receiptId, kind, target }, () =>
      transport(model, transcript, request),
    );
  };
  const models: Models = {
    getModel,
    streamSimple: (...args) => {
      const found = recorder.identify("streamSimple", args[2]);
      return send("stream", "confirm" in found ? { refused: "wrong-phase" } : found, args);
    },
    completeSimple: async (...args) => {
      const found = recorder.identify("completeSimple", args[2]);
      const resolved = "confirm" in found ? await found.confirm(context) : found;
      return send("complete", resolved, args).result();
    },
    getProviders: ungated,
    getProvider: ungated,
    getModels: ungated,
    getModelsOfType: ungated,
    getModelOfType: ungated,
    getAllModels: ungated,
    refresh: ungated,
    checkAuth: ungated,
    getAvailable: ungated,
    getAvailableOfType: ungated,
    getAllAvailable: ungated,
    getAuth: ungated,
    login: ungated,
    logout: ungated,
    stream: ungated,
    complete: ungated,
    streamDeferred: ungated,
    fetchDeferred: ungated,
    cancelDeferred: ungated,
    generateImages: ungated,
    classify: ungated,
  };
  const { telemetry, extension, attach } = recorder;
  return Object.freeze({ models: Object.freeze(models), telemetry, extension, attach });
}

const PARKED = "factory.dispatch-refused";

/**
 * Parks the call instead of throwing: the pinned ToolTask turns a throw into a tool result and lets the run ask the model
 * again. Parked, the run waits; only an explicit signal under this key wakes it, and aborting the run ends it.
 */
function parked(
  checkpoint: unknown,
  error: unknown,
  attemptId: string | undefined,
  handedOff: boolean,
): ToolPark {
  const refused = isDispatchRefusal(error) || isPlacementRefusal(error) ? error.reason : "error";
  const prior = (checkpoint as { refusals?: unknown } | undefined)?.refusals;
  const refusals = (Number.isSafeInteger(prior) ? (prior as number) : 0) + 1;
  return {
    sleep: {
      checkpoint: {
        refused,
        refusals,
        ...(attemptId === undefined ? {} : { attemptId }),
        ...(handedOff || refused === "consumed" ? { outcome: "uncertain" } : {}),
      },
      signals: [{ signal: PARKED, key: String(refusals) }],
    },
  };
}

/**
 * A tool whose every execution is one gated attempt handed to `transport`; nothing else of the original tool runs: no
 * `execute`, `cancel` or `prepareArguments`, and never an automatic replay. A refusal or a throw before `transport`
 * returned parks the call.
 */
export function gatedTool(options: {
  readonly tool: Pick<ToolRegistration, "name" | "description" | "parameters">;
  readonly gate: DispatchGate;
  readonly identify: (
    call: Pick<Parameters<Execute>[1], "taskId" | "conversationId" | "callId">,
  ) => DispatchAttempt;
  readonly transport: Execute;
}): ToolRegistration {
  const { tool, gate, identify, transport } = options;
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    replay: "unsafe",
    execute: (args, api, context) => {
      let attemptId: string | undefined;
      let handedOff = false;
      try {
        const sent = identify({
          taskId: api.taskId,
          conversationId: api.conversationId,
          callId: api.callId,
        });
        attemptId = typeof sent?.attemptId === "string" ? sent.attemptId : undefined;
        return gate.dispatch("tool", sent, () => {
          handedOff = true;
          return transport(args, api, context);
        });
      } catch (error) {
        return Promise.resolve(parked(api.checkpoint, error, attemptId, handedOff));
      }
    },
  };
}
