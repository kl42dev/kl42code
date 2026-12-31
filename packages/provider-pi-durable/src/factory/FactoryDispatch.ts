import type { HarnessOptions, ToolPark, ToolRegistration } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";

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
  readonly workerId: string;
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
  if (![owner.workerId, owner.epoch, owner.storeId].every(named)) throw refuse("invalid-owner");
  const { workerId, epoch, storeId } = owner;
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

  return {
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
    /** `uncertain` once consumed until matched transport evidence settles it elsewhere; never `sent`. */
    outcome: (attemptId: string) =>
      store.find(attemptId) === undefined ? ("unused" as const) : ("uncertain" as const),
  };
}

const ungated = (): never => {
  throw refuse("ungated");
};

/**
 * The only `Models` the Harness gets: generation (`streamSimple`) and summaries (`completeSimple`) go through the gate to
 * `transport`, `getModel` reads the catalog, and every other member refuses. `transport` must start its request before
 * it returns. pi-ai's `Models.streamSimple` starts only after it returns, and no real provider is proven to qualify.
 */
export function gatedModels(options: {
  readonly gate: DispatchGate;
  readonly getModel: Models["getModel"];
  readonly transport: (...args: StreamArgs) => Stream;
  readonly identify: (call: {
    readonly operation: "stream" | "complete";
    readonly sessionId: string | undefined;
  }) => DispatchAttempt;
}): Models {
  const { gate, getModel, transport, identify } = options;
  const send = (operation: "stream" | "complete", [model, context, request]: StreamArgs) =>
    gate.dispatch(operation, identify({ operation, sessionId: request?.sessionId }), () =>
      transport(model, context, request),
    );
  return {
    getModel,
    streamSimple: (...args) => send("stream", args),
    completeSimple: async (...args) => send("complete", args).result(),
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
