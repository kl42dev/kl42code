import type { HarnessOptions, ToolRegistration } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";

import type { PlacementControl } from "./PlacementFence.ts";

type Models = Exclude<HarnessOptions["models"], () => unknown>;
type StreamArgs = Parameters<Models["streamSimple"]>;
type Stream = ReturnType<Models["streamSimple"]>;
type Execute = ToolRegistration["execute"];

const Reason = Schema.Literals([
  "consumed",
  "no-grant",
  "grant-revoked",
  "grant-expired",
  "wrong-attempt",
  "wrong-target",
  "wrong-owner",
  "stale-epoch",
  "wrong-store",
  "generation-changed",
  "ungated",
]);
type DispatchRefusalReason = typeof Reason.Type;

export class DispatchRefusal extends Schema.TaggedError<DispatchRefusal>()("DispatchRefusal", {
  reason: Reason,
}) {}
export const isDispatchRefusal = Schema.is(DispatchRefusal);
const refuse = (reason: DispatchRefusalReason) => new DispatchRefusal({ reason });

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

/** What the daemon records in its own store when it hands an attempt off. */
export interface Consumption extends DispatchAttempt, DispatchOwner {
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
  /** The control generation this worker was bound at, as given to `openPlacementControl`. */
  readonly generation: number;
  /** Reads T3's current grant. Runs under T3's lock, so it must be synchronous and bounded. */
  readonly grant: (attemptId: string) => DispatchGrant | undefined;
  readonly now: () => number;
}

const mismatch = (grant: DispatchGrant | undefined, record: Consumption, now: number) => {
  if (grant === undefined) return "no-grant";
  if (grant.revoked !== false) return "grant-revoked";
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
  if (grant.generation !== record.generation) return "generation-changed";
  if (!(now < grant.expiresAt)) return "grant-expired";
  return undefined;
};

export type DispatchGate = ReturnType<typeof openDispatchGate>;

export function openDispatchGate(options: DispatchGateOptions) {
  const { control, store, owner, generation, grant, now } = options;
  return {
    /**
     * Runs `handoff` while T3's Stop writer is excluded, after this attempt's own grant passed and its consumption
     * committed. `handoff` must pass the request to its transport synchronously: no await, user callback or SDK work.
     * Consumption means possibly sent, and an attempt is consumed once: every retry needs its own attempt and grant.
     */
    dispatch<A>(attempt: DispatchAttempt, handoff: () => A): A {
      const record: Consumption = {
        attemptId: attempt.attemptId,
        receiptId: attempt.receiptId,
        kind: attempt.kind,
        target: attempt.target,
        ...owner,
        generation,
      };
      if (store.stage(record) === "consumed") throw refuse("consumed");
      let consumed = false;
      let result: { value: A } | undefined;
      try {
        control.admit(() => {
          const reason = mismatch(grant(record.attemptId), record, now());
          if (reason !== undefined) throw refuse(reason);
          store.commit();
          consumed = true;
          result = { value: handoff() };
        });
      } catch (error) {
        if (!consumed) store.rollback();
        throw error;
      }
      return result!.value;
    },
    /** `uncertain` once consumed until matched transport evidence settles it elsewhere; never `sent`. */
    outcome: (attemptId: string) =>
      store.find(attemptId) === undefined ? ("unused" as const) : ("uncertain" as const),
  };
}

const READS = new Set<PropertyKey>([
  "getProviders",
  "getProvider",
  "getModels",
  "getModel",
  "getModelsOfType",
  "getModelOfType",
  "getAllModels",
]);

/**
 * The pinned Harness requests models only through `streamSimple` (generation) and `completeSimple` (summaries). Both go
 * through the gate to `handoff`; every other request method, deferred polls included, is refused.
 */
export function gatedModels(
  base: Models,
  gate: DispatchGate,
  identify: (call: {
    entry: "stream" | "complete";
    sessionId: string | undefined;
  }) => DispatchAttempt,
  handoff: (...args: StreamArgs) => Stream,
): Models {
  const send = (entry: "stream" | "complete", [model, context, options]: StreamArgs) =>
    gate.dispatch(identify({ entry, sessionId: options?.sessionId }), () =>
      handoff(model, context, options),
    );
  return new Proxy(base, {
    get(target, key, receiver) {
      if (key === "streamSimple") return (...args: StreamArgs) => send("stream", args);
      if (key === "completeSimple")
        return async (...args: StreamArgs) => send("complete", args).result();
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      if (READS.has(key)) return value.bind(target);
      return () => {
        throw refuse("ungated");
      };
    },
  });
}

/** A tool whose every execution is one gated attempt handed to `handoff`; the tool's own `execute` never runs. */
export function gatedTool(
  tool: ToolRegistration,
  gate: DispatchGate,
  identify: (api: Parameters<Execute>[1]) => DispatchAttempt,
  handoff: Execute,
): ToolRegistration {
  return {
    ...tool,
    execute: (args, api, context) =>
      gate.dispatch(identify(api), () => handoff(args, api, context)),
  };
}
