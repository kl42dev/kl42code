import {
  CompactionTask,
  GenerationTask,
  type Harness,
  type HarnessOptions,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { factoryTargetOf } from "@t3tools/contracts/factoryProtocol";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { isText } from "./FactoryControlProof.ts";
import {
  createPhaseRecorder,
  type NativeSlot,
  type PhaseEntry,
  type Resolved,
} from "./FactoryPhaseIdentity.ts";
import {
  isPlacementRefusal,
  type PlacementControl,
  type ReservationProof,
} from "./PlacementFence.ts";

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
  // A model attempt T3 does not prove reserved, for this worker or for the assignment it was staged with.
  "unreserved",
  // Accounts no longer proves the reserved attempt eligible: a wait, unreadable evidence or other facts than T3's proof.
  "ineligible",
  "no-worker",
  "wrong-seal",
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
  /** T3's own refusal of the reservation, never its rows. */
  proof: Schema.optional(Schema.String),
}) {
  override get message() {
    return `Factory dispatch refused: ${this.reason}`;
  }
}
export const isDispatchRefusal = Schema.is(DispatchRefusal);
const refuse = (reason: DispatchRefusalReason, proof?: string) =>
  new DispatchRefusal(proof === undefined ? { reason } : { reason, proof });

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
  /** The seal of T3's assignment a reserved model attempt was proven and staged with. */
  readonly seal?: string;
}

/** Synthetic reservation evidence for one attempt, with no T3 source. */
export interface DispatchGrant extends Omit<Consumption, "seal"> {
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

export const syntheticModelGrants = Symbol("synthetic model grants");

export type ProvenReservation = Extract<ReservationProof, { readonly outcome: "proven" }>;
/** Structurally Accounts' fixed-instance decision, read without importing the server. */
export type DispatchEligibilityVerdict =
  | {
      readonly kind: "eligible";
      readonly attemptId: string;
      readonly destination: string;
      readonly providerInstanceId: string;
      readonly driver: string;
      readonly model: string;
      readonly routeId: string;
      readonly mode: { readonly value: string };
      readonly payer: { readonly kind: string; readonly ref: string };
      readonly grant: { readonly ref: string; readonly expiresAt: number };
      readonly generation: number;
      readonly epoch: string;
      readonly storeId: string;
    }
  | { readonly kind: "wait"; readonly reason: string };

export interface DispatchGateOptions {
  readonly control: PlacementControl;
  readonly store: ConsumptionStore;
  readonly owner: DispatchOwner;
  /** Only tools and explicitly synthetic models may read this grant. */
  readonly grant: (attemptId: string) => DispatchGrant | undefined;
  /** Synchronous, bounded evidence checked before staging and under the control lock. T3 does not authenticate it yet. */
  readonly worker:
    | typeof syntheticModelGrants
    | ((attemptId: string) => { attemptId: string; workerId: string } | undefined);
  /** Milliseconds as a safe integer, compared with `expiresAt`. */
  readonly now: () => number;
  /**
   * Accounts' synchronous decision on a proven model reservation, asked before staging and again under T3's lock at the
   * instant that lock's proof was read. Only an eligible verdict naming every fact of that proof admits the attempt.
   */
  readonly eligibility?: (proof: ProvenReservation, at: number) => DispatchEligibilityVerdict;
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
  const { control, store, owner, grant, now, worker, eligibility } = options;
  const { workerId, epoch, storeId } = owner ?? {};
  if (![workerId, epoch, storeId].every(isText)) throw refuse("invalid-owner");
  if (epoch !== control.ownerEpoch) throw refuse("stale-epoch");
  if (worker !== syntheticModelGrants && typeof worker !== "function") throw refuse("no-worker");
  if (eligibility !== undefined && typeof eligibility !== "function")
    throw refuse("ineligible", "invalid-eligibility");
  let active = false;
  const check = (record: Consumption) => {
    const reason = mismatch(grant(record.attemptId), record, now());
    return reason === undefined ? undefined : refuse(reason);
  };
  // Every fact the staged record claims, against what T3's proof returned; before staging the seal is taken from it.
  const proven = (
    operation: DispatchOperation,
    record: Consumption,
    proof: ReservationProof,
    at: number,
  ) => {
    if (proof.outcome !== "proven") return refuse("unreserved", proof.reason);
    if (proof.attemptId !== record.attemptId || proof.receiptId !== record.receiptId)
      return refuse("wrong-attempt");
    if (
      proof.target !== record.target ||
      proof.nativeKey.entry !== (operation === "stream" ? "streamSimple" : "completeSimple")
    )
      return refuse("wrong-target");
    if (proof.epoch !== record.epoch) return refuse("stale-epoch");
    if (proof.storeId !== record.storeId) return refuse("wrong-store");
    if (proof.instanceId !== record.instanceId) return refuse("wrong-instance");
    if (proof.generation !== record.generation) return refuse("generation-changed");
    if (!isText(proof.seal) || record.seal !== proof.seal) return refuse("wrong-seal");
    if (worker === syntheticModelGrants) return refuse("no-worker");
    const evidence = worker(record.attemptId);
    if (evidence === undefined) return refuse("no-worker");
    if (!Predicate.isObject(evidence) || evidence.attemptId !== record.attemptId)
      return refuse("wrong-attempt");
    if (evidence.workerId !== workerId) return refuse("wrong-owner");
    return eligibility === undefined ? undefined : eligible(proof, at);
  };
  // Accounts read once, on a frozen copy of T3's proof; a throw is unavailable evidence, never a start.
  const eligible = (proof: ProvenReservation, at: number) => {
    let verdict: unknown;
    try {
      verdict = eligibility!(Object.freeze({ ...proof }), at);
    } catch {
      return refuse("ineligible", "evidence-unavailable");
    }
    if (!Predicate.isObject(verdict)) return refuse("ineligible", "invalid-evidence");
    if (verdict.kind === "wait")
      return refuse("ineligible", isText(verdict.reason) ? verdict.reason : "invalid-evidence");
    if (verdict.kind !== "eligible") return refuse("ineligible", "invalid-evidence");
    const { mode, payer, grant: granted } = verdict;
    const bound =
      verdict.attemptId === proof.attemptId &&
      verdict.destination === proof.destination &&
      verdict.providerInstanceId === proof.providerInstanceId &&
      verdict.driver === proof.binding.driver &&
      verdict.model === proof.binding.model &&
      verdict.routeId === proof.routeId &&
      Predicate.isObject(mode) &&
      mode.value === proof.mode &&
      Predicate.isObject(payer) &&
      payer.kind === proof.payer.kind &&
      payer.ref === proof.payer.ref &&
      Predicate.isObject(granted) &&
      granted.ref === proof.grantRef &&
      Number.isSafeInteger(granted.expiresAt) &&
      at < Number(granted.expiresAt) &&
      verdict.generation === proof.generation &&
      verdict.epoch === proof.epoch &&
      verdict.storeId === proof.storeId;
    return bound ? undefined : refuse("ineligible", "eligibility-mismatch");
  };

  const admitted = <A>(
    operation: DispatchOperation,
    attempt: DispatchAttempt,
    handoff: () => A,
  ) => {
    const { kind, attemptId, receiptId, target } = attempt ?? {};
    if ((kind !== "model" && kind !== "tool") || ![attemptId, receiptId, target].every(named))
      throw refuse("invalid-attempt");
    if (kind !== KIND[operation]) throw refuse("wrong-kind");
    let record: Consumption = {
      attemptId,
      receiptId,
      kind,
      target,
      workerId,
      epoch,
      storeId,
      instanceId: control.instanceId,
      generation: control.generation,
    };
    const reserved = worker !== syntheticModelGrants && kind === "model";
    // The instant each reservation proof was read at, under T3's lock for the late one, is the one Accounts decides at.
    let checkedAt = Number.NaN;
    const clock = () => (checkedAt = now());
    if (reserved) {
      const early = control.reservation(attemptId, clock);
      if (early.outcome === "proven") record = { ...record, seal: early.seal };
      const refusal = proven(operation, record, early, checkedAt);
      if (refusal !== undefined) throw refusal;
    } else {
      const refusal = check(record);
      if (refusal !== undefined) throw refusal;
    }
    if (store.stage(Object.freeze(record)) === "consumed") throw refuse("consumed");
    let consumed = false;
    let result: { value: A } | undefined;
    const commit = (refusal: DispatchRefusal | undefined) => {
      if (refusal !== undefined) throw refusal;
      store.commit();
      consumed = true;
      result = { value: handoff() };
    };
    try {
      if (reserved)
        control.admitReserved(attemptId, clock, (late) =>
          commit(proven(operation, record, late, checkedAt)),
        );
      else control.admit(() => commit(check(record)));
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
      target ===
        factoryTargetOf({ storeId, storageId, entry, conversationId, taskId: id, attempt: later })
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
    const expected = factoryTargetOf(resolved.slot);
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

/** The call's own reads and output channels; no commit, task, conversation, model or document access. */
export type FactoryToolApi = Pick<
  ToolExecutionApi,
  | "taskId"
  | "conversationId"
  | "callId"
  | "wake"
  | "checkpoint"
  | "env"
  | "outputWindow"
  | "now"
  | "output"
  | "retainedOutput"
  | "diagnostic"
  | "details"
>;

const toolApiOf = (api: ToolExecutionApi): FactoryToolApi => {
  const { taskId, conversationId, callId, wake, checkpoint, env, outputWindow } = api;
  const bound = <K extends "now" | "output" | "retainedOutput" | "diagnostic" | "details">(
    key: K,
  ) => (typeof api[key] === "function" ? api[key].bind(api) : api[key]) as ToolExecutionApi[K];
  return Object.freeze({
    taskId,
    conversationId,
    callId,
    wake,
    checkpoint,
    env,
    outputWindow,
    now: bound("now"),
    output: bound("output"),
    retainedOutput: bound("retainedOutput"),
    diagnostic: bound("diagnostic"),
    details: bound("details"),
  });
};

/** Copies a transport's result, read once; a park or tool control of its own would steer the run past the gate. */
const sanitizeToolResult = (result: unknown): ToolExecutionResult => {
  if (typeof result !== "object" || result === null || Array.isArray(result))
    throw new Error("Factory tool transport must return a result record");
  const { sleep, wait, control, output, structuredOutput, isError, details, diagnostics, usage } =
    result as ToolExecutionResult & Record<string, unknown>;
  if (sleep !== undefined || wait !== undefined || control !== undefined)
    throw new Error("Factory tool transport cannot park or issue tool control");
  return {
    ...(output === undefined ? {} : { output }),
    ...(structuredOutput === undefined ? {} : { structuredOutput }),
    ...(isError === undefined ? {} : { isError }),
    ...(details === undefined ? {} : { details }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(usage === undefined ? {} : { usage }),
  };
};

/**
 * A tool whose every execution is one gated attempt handed to `transport` with only `FactoryToolApi`; nothing else of
 * the original tool runs: no `execute`, `cancel` or `prepareArguments`, and never an automatic replay. A refusal or a
 * throw before `transport` returned parks the call; a result that parks or carries tool control rejects it.
 */
export function gatedTool(options: {
  readonly tool: Pick<ToolRegistration, "name" | "description" | "parameters">;
  readonly gate: DispatchGate;
  readonly identify: (
    call: Pick<Parameters<Execute>[1], "taskId" | "conversationId" | "callId">,
  ) => DispatchAttempt;
  readonly transport: (
    args: Parameters<Execute>[0],
    api: FactoryToolApi,
    context: Parameters<Execute>[2],
  ) => ReturnType<Execute>;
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
        const pending = gate.dispatch("tool", sent, () => {
          handedOff = true;
          return transport(args, toolApiOf(api), context);
        });
        return (async () => sanitizeToolResult(await pending))();
      } catch (error) {
        return Promise.resolve(parked(api.checkpoint, error, attemptId, handedOff));
      }
    },
  };
}
