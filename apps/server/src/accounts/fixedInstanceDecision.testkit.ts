import {
  decideFixedInstance,
  type FixedInstanceAuthority,
  type FixedInstanceContext,
  type FixedInstanceDecision,
  type FixedInstanceEligibility,
  type FixedInstanceFacts,
  type FixedInstanceGrant,
  type FixedInstanceMode,
  type FixedInstanceQuota,
  type FixedInstanceRecord,
  type FixedInstanceRequest,
} from "./fixedInstanceDecision.ts";

/**
 * Offline fixture for the fixed-instance decision: synthetic authorized evidence only, no
 * credentials, no ledger. Tests and the joint Factory probe mutate `state` between preview and
 * handoff to model what the destination's readers return at each point.
 */

export const FIXTURE_NOW = 1_800_000_000_000;
export const FIXED_INSTANCE_ID = "pi-api-fixed";
export const PAID_SENTINEL_ID = "pi-api-paid-sentinel";
export const OTHER_OWNER_SENTINEL_ID = "pi-api-other-owner";

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

const apiInstance = (providerInstanceId: string, payerRef: string): FixedInstanceFacts => ({
  providerInstanceId,
  driver: "piDurable",
  route: {
    kind: "direct-api",
    routeId: `route-${providerInstanceId}`,
    payerRef,
    qualifiedModes: ["interactive", "unattended"],
  },
  credential: "verified",
  models: [{ model: "synthetic-model-1", capabilities: ["tools"], media: ["image"] }],
});

const apiGrant = (
  ref: string,
  owner: string,
  providerInstanceId: string,
  payerRef: string,
): FixedInstanceGrant => ({
  ref,
  owner,
  destination: "destination-a",
  providerInstanceId,
  routeId: `route-${providerInstanceId}`,
  driver: "piDurable",
  payer: { kind: "directApi", ref: payerRef },
  models: ["synthetic-model-1"],
  capabilities: ["tools"],
  media: ["image"],
  modes: ["interactive", "unattended"],
  expiresAt: FIXTURE_NOW + 3_600_000,
  revoked: false,
  requiresQuota: true,
});

export interface FixedInstanceFixtureState {
  context: FixedInstanceContext | undefined;
  original: FixedInstanceRecord | undefined;
  current: FixedInstanceRecord | undefined;
  instances: Record<string, FixedInstanceFacts>;
  grants: Record<string, FixedInstanceGrant>;
  /** Readings by grant; each is measured only for the instance and model in `quotaScopes`. */
  quotas: Record<string, FixedInstanceQuota>;
  quotaScopes: Record<string, { providerInstanceId: string; model: string }>;
  failingReader: keyof FixedInstanceAuthority | null;
}

/** One qualified direct API attempt in `mode`, with an alternate paid and an other-owner route as unused sentinels. */
export function fixedInstanceFixture(mode: FixedInstanceMode) {
  const attemptId = `attempt-${mode}`;
  const original: FixedInstanceRecord = deepFreeze({
    assignment: {
      attemptId,
      receiptId: `receipt-${mode}`,
      fingerprint: `fingerprint-${mode}`,
      destination: "destination-a",
      sourceNamespace: "factory",
      requestId: `request-${mode}`,
      instanceId: "factory-instance-a",
      nativeKey: {
        storeId: "store-a",
        storageId: "storage-a",
        entry: "streamSimple",
        conversationId: 1,
        taskId: 1,
        attempt: 1,
      },
      binding: {
        driver: "piDurable",
        model: "synthetic-model-1",
        capabilities: ["tools"],
        mode,
        target: { kind: "directApi", providerInstanceId: FIXED_INSTANCE_ID },
      },
      mode,
      owner: "owner-a",
      providerInstanceId: FIXED_INSTANCE_ID,
      routeId: `route-${FIXED_INSTANCE_ID}`,
      payer: { kind: "directApi", ref: "payer-a" },
      grantRef: "grant-a",
    },
    payload: {
      body: `body-${mode}`,
      attachments: [{ ref: "attachment-1", digest: "attachment-digest-1", media: "image" }],
    },
    generation: 1,
    storeId: "store-a",
    epoch: "epoch-1",
  });
  const state: FixedInstanceFixtureState = {
    context: { destination: "destination-a", owner: "owner-a", mode, grantRef: "grant-a" },
    original,
    current: structuredClone(original),
    instances: {
      [FIXED_INSTANCE_ID]: apiInstance(FIXED_INSTANCE_ID, "payer-a"),
      [PAID_SENTINEL_ID]: apiInstance(PAID_SENTINEL_ID, "payer-paid"),
      [OTHER_OWNER_SENTINEL_ID]: apiInstance(OTHER_OWNER_SENTINEL_ID, "payer-other-owner"),
    },
    grants: {
      "grant-a": apiGrant("grant-a", "owner-a", FIXED_INSTANCE_ID, "payer-a"),
      "grant-paid": apiGrant("grant-paid", "owner-a", PAID_SENTINEL_ID, "payer-paid"),
      "grant-other-owner": apiGrant(
        "grant-other-owner",
        "owner-b",
        OTHER_OWNER_SENTINEL_ID,
        "payer-other-owner",
      ),
    },
    quotas: {
      "grant-a": { status: "available", resetAt: null, validUntil: FIXTURE_NOW + 60_000 },
    },
    quotaScopes: {
      "grant-a": { providerInstanceId: FIXED_INSTANCE_ID, model: "synthetic-model-1" },
    },
    failingReader: null,
  };
  const read =
    <A extends unknown[], R>(name: keyof FixedInstanceAuthority, reader: (...args: A) => R) =>
    (...args: A): R => {
      if (state.failingReader === name) throw new Error(`synthetic ${name} reader failure`);
      return reader(...args);
    };
  const authority: FixedInstanceAuthority = {
    context: read("context", (id: string) => (id === attemptId ? state.context : undefined)),
    original: read("original", (id: string) => (id === attemptId ? state.original : undefined)),
    current: read("current", (id: string) => (id === attemptId ? state.current : undefined)),
    instance: read("instance", (id: string) => state.instances[id]),
    grant: read("grant", (ref: string) => state.grants[ref]),
    quota: read("quota", (input: Parameters<FixedInstanceAuthority["quota"]>[0]) => {
      const scope = state.quotaScopes[input.grantRef];
      return scope?.providerInstanceId === input.providerInstanceId && scope.model === input.model
        ? state.quotas[input.grantRef]
        : undefined;
    }),
  };
  // The candidate states its own copy of the binding; it never shares the destination's objects.
  const request: FixedInstanceRequest = {
    attemptId,
    binding: structuredClone(original.assignment.binding),
  };
  return { attemptId, request, state, authority, now: FIXTURE_NOW };
}

export type FixedInstanceFixture = ReturnType<typeof fixedInstanceFixture>;

/** Recording offline transport: it only records starts and never decides anything. */
export function recordingTransport() {
  const starts: Array<{
    readonly attemptId: string;
    readonly providerInstanceId: string;
    readonly routeId: string;
  }> = [];
  return {
    starts,
    start: (eligibility: FixedInstanceEligibility) =>
      starts.push({
        attemptId: eligibility.attemptId,
        providerInstanceId: eligibility.providerInstanceId,
        routeId: eligibility.routeId,
      }),
  };
}

export type RecordingTransport = ReturnType<typeof recordingTransport>;

/**
 * Usage example for the Factory adapter: decide from fresh reads at the final handoff and start
 * only an eligible binding. A preview's result is never passed in.
 */
export function handOffFixedInstance(
  fixture: Pick<FixedInstanceFixture, "request" | "authority">,
  transport: RecordingTransport,
  now: number,
): FixedInstanceDecision {
  const decision = decideFixedInstance(fixture.request, fixture.authority, now);
  if (decision.kind === "eligible") transport.start(decision);
  return decision;
}
