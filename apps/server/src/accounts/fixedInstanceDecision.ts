import * as Schema from "effect/Schema";

/**
 * Accounts decision for one explicitly selected direct API provider instance at a Factory handoff.
 * Every authoritative fact comes from the destination's synchronous readers; the candidate request
 * only names the attempt and states the binding it expects, so it can never supply its own
 * authorization or execution mode. Inactive: no production caller yet.
 */

// Mirrors Factory's `Ref`, `Instant`, native slot, `Payer`, `Binding`, `Assignment` and
// `Eligibility` (FactoryControlProof.ts and factoryProtocol.ts at 6676812341), without importing them.
const Ref = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,200}$/u));
const Refs = Schema.Array(Ref);
const Instant = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Mode = Schema.Literals(["interactive", "unattended"]);
const Modes = Schema.Array(Mode);
const Payer = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("account"), ref: Ref }),
  Schema.Struct({
    kind: Schema.Literal("pool"),
    ref: Ref,
    underlying: Schema.Literal("undisclosed"),
  }),
  Schema.Struct({ kind: Schema.Literal("directApi"), ref: Ref }),
]);

export const FixedInstanceEligibility = Schema.Struct({
  kind: Schema.Literal("eligible"),
  attemptId: Ref,
  destination: Ref,
  providerInstanceId: Ref,
  driver: Ref,
  model: Ref,
  routeId: Ref,
  capabilities: Refs,
  grant: Schema.Struct({ ref: Ref, expiresAt: Instant }),
  checkedAt: Instant,
  mode: Schema.Struct({
    value: Mode,
    coverage: Schema.Literals(["fixed-route", "every-upstream"]),
  }),
  quota: Schema.Struct({
    status: Schema.Literals(["available", "unknown"]),
    resetAt: Schema.NullOr(Instant),
  }),
  payer: Payer,
  generation: Instant,
  epoch: Ref,
  storeId: Ref,
});
export type FixedInstanceEligibility = typeof FixedInstanceEligibility.Type;
export type FixedInstanceMode = typeof Mode.Type;
export type FixedInstancePayer = typeof Payer.Type;

const Binding = Schema.Struct({
  driver: Ref,
  model: Ref,
  // Factory saves capabilities as a set, so a repeat is not a binding it saved.
  capabilities: Refs.check(Schema.isUnique()),
  mode: Mode,
  target: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("instance"),
      providerInstanceId: Ref,
      expectedAccount: Schema.NullOr(Ref),
    }),
    Schema.Struct({ kind: Schema.Literal("pool"), poolRef: Ref }),
    Schema.Struct({ kind: Schema.Literal("directApi"), providerInstanceId: Ref }),
  ]),
});
/** Factory's `FactoryAttemptBinding`. */
export type FixedInstanceBinding = typeof Binding.Type;

const Assignment = Schema.Struct({
  attemptId: Ref,
  receiptId: Ref,
  fingerprint: Ref,
  destination: Ref,
  sourceNamespace: Schema.NonEmptyString,
  requestId: Schema.NonEmptyString,
  instanceId: Ref,
  nativeKey: Schema.Struct({
    storeId: Ref,
    storageId: Ref,
    entry: Schema.Literals(["streamSimple", "completeSimple"]),
    conversationId: Positive,
    taskId: Positive,
    attempt: Positive,
  }),
  binding: Binding,
  mode: Mode,
  owner: Ref,
  providerInstanceId: Ref,
  routeId: Ref,
  payer: Payer,
  grantRef: Ref,
});
/** Factory's `FactoryAssignment`. */
export type FixedInstanceAssignment = typeof Assignment.Type;

const SavedWork = Schema.Struct({
  assignment: Assignment,
  payload: Schema.Struct({
    body: Schema.String,
    attachments: Schema.Array(Schema.Struct({ ref: Ref, digest: Ref, media: Ref })),
  }),
  // Factory's Stop generation starts at zero.
  generation: Instant,
  storeId: Ref,
  epoch: Ref,
}).check(
  Schema.makeFilter(
    ({ assignment, payload, storeId }) =>
      assignment.nativeKey.storeId === storeId &&
      new Set(payload.attachments.map(({ ref }) => ref)).size === payload.attachments.length,
  ),
);
/** Destination-owned saved work: recorded at identification (original) and read again at the boundary (current). */
export type FixedInstanceRecord = typeof SavedWork.Type;

const Context = Schema.Struct({ destination: Ref, owner: Ref, mode: Mode, grantRef: Ref });
/** Trusted destination service context of the attempt, never taken from the candidate. */
export type FixedInstanceContext = typeof Context.Type;

const Facts = Schema.Struct({
  providerInstanceId: Ref,
  driver: Ref,
  route: Schema.Struct({
    kind: Schema.Literals(["direct-api", "subscription", "hub", "pool"]),
    routeId: Ref,
    payerRef: Schema.NullOr(Ref),
    /** Positive qualification of this exact route and harness per execution mode. */
    qualifiedModes: Modes,
  }),
  credential: Schema.Literals(["verified", "unverified", "absent"]),
  models: Schema.Array(Schema.Struct({ model: Ref, capabilities: Refs, media: Refs })),
});
export type FixedInstanceFacts = typeof Facts.Type;

const Grant = Schema.Struct({
  ref: Ref,
  owner: Ref,
  destination: Ref,
  providerInstanceId: Ref,
  routeId: Ref,
  driver: Ref,
  payer: Payer,
  models: Refs,
  capabilities: Refs,
  media: Refs,
  modes: Modes,
  expiresAt: Instant,
  revoked: Schema.Boolean,
  /** The grant demands measured headroom before a start. */
  requiresQuota: Schema.Boolean,
});
export type FixedInstanceGrant = typeof Grant.Type;

const Quota = Schema.Struct({
  status: Schema.Literals(["available", "exhausted"]),
  resetAt: Schema.NullOr(Instant),
  /** Last instant at which the owning reader vouches for this measurement. */
  validUntil: Instant,
});
export type FixedInstanceQuota = typeof Quota.Type;

const Request = Schema.Struct({ attemptId: Ref, binding: Binding });
/** What the candidate (Factory) supplies: the attempt and the binding it expects. */
export type FixedInstanceRequest = typeof Request.Type;

const decodeEligibility = Schema.decodeUnknownSync(FixedInstanceEligibility, {
  onExcessProperty: "error",
});
const decodeSavedWork = Schema.decodeUnknownSync(SavedWork);
const decodeContext = Schema.decodeUnknownSync(Context);
const decodeFacts = Schema.decodeUnknownSync(Facts);
const decodeGrant = Schema.decodeUnknownSync(Grant);
const decodeQuota = Schema.decodeUnknownSync(Quota);
const decodeRequest = Schema.decodeUnknownSync(Request);
const isRef = Schema.is(Ref);

export type FixedInstanceWaitReason =
  | "binding-missing"
  | "binding-changed"
  | "mode-mismatch"
  | "owner-mismatch"
  | "stopped"
  | "unsupported-route"
  | "instance-missing"
  | "sign-in-required"
  | "account-changed"
  | "grant-missing"
  | "grant-revoked"
  | "grant-expired"
  | "grant-mismatch"
  | "unsupported-model"
  | "unsupported-capability"
  | "unsupported-media"
  | "quota-exhausted"
  | "quota-unknown"
  | "evidence-unavailable"
  | "invalid-evidence";

export interface FixedInstanceWait {
  readonly kind: "wait";
  /** `null` when the candidate named no valid attempt; invalid input is never echoed. */
  readonly attemptId: string | null;
  readonly reason: FixedInstanceWaitReason;
  /** A verified recheck time, only when known. */
  readonly recheckAt: number | null;
}

export type FixedInstanceDecision = FixedInstanceEligibility | FixedInstanceWait;

/** Synchronous readers owned by the destination, e.g. scoped to the placement transaction. */
export interface FixedInstanceAuthority {
  readonly context: (attemptId: string) => FixedInstanceContext | undefined;
  readonly original: (attemptId: string) => FixedInstanceRecord | undefined;
  readonly current: (attemptId: string) => FixedInstanceRecord | undefined;
  readonly instance: (providerInstanceId: string) => FixedInstanceFacts | undefined;
  readonly grant: (grantRef: string) => FixedInstanceGrant | undefined;
  readonly quota: (input: {
    readonly grantRef: string;
    readonly providerInstanceId: string;
    readonly model: string;
  }) => FixedInstanceQuota | undefined;
}

/** Harnesses that accept an explicitly configured direct API credential for Factory work. */
const FIXED_INSTANCE_DRIVERS: ReadonlySet<string> = new Set(["piDurable"]);

class Wait {
  readonly reason: FixedInstanceWaitReason;
  readonly recheckAt: number | null;
  constructor(reason: FixedInstanceWaitReason, recheckAt: number | null = null) {
    this.reason = reason;
    this.recheckAt = recheckAt;
  }
}

function check(condition: boolean, reason: FixedInstanceWaitReason): asserts condition {
  if (!condition) throw new Wait(reason);
}

const covers = (granted: readonly string[], required: Iterable<string>) => {
  for (const value of required) if (!granted.includes(value)) return false;
  return true;
};

// Values decoded by one schema are plain data in that schema's key order.
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/**
 * Copies a value once into fresh plain data, so getters, proxies and later mutation cannot change
 * what was checked. Cycles, holes and non-plain objects fail; `visited` collects the source objects.
 */
function plain(value: unknown, visited: Set<object>, ancestors = new Set<object>()): unknown {
  if (typeof value !== "object" || value === null) return value;
  const array = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  check(
    !ancestors.has(value) &&
      (prototype === null || prototype === (array ? Array.prototype : Object.prototype)),
    "invalid-evidence",
  );
  visited.add(value);
  ancestors.add(value);
  const source = value as Record<string, unknown>;
  const copy = array
    ? Array.from({ length: (value as unknown[]).length }, (_, index) => {
        check(Object.hasOwn(value, index), "invalid-evidence");
        return plain(source[index], visited, ancestors);
      })
    : Object.fromEntries(
        Object.keys(value).map((key) => [key, plain(source[key], visited, ancestors)]),
      );
  ancestors.delete(value);
  return copy;
}

/** One synchronous read: a throwing reader is unavailable evidence, a malformed value invalid. */
function read<A>(
  reader: () => unknown,
  decode: (input: unknown) => A,
  visited = new Set<object>(),
): A | undefined {
  let value: unknown;
  try {
    value = reader();
  } catch {
    throw new Wait("evidence-unavailable");
  }
  if (value === undefined) return undefined;
  try {
    return decode(plain(value, visited));
  } catch {
    throw new Wait("invalid-evidence");
  }
}

/**
 * Decides one attempt from fresh destination reads. Call it at the final synchronous handoff;
 * a preview's result grants nothing. Returns only safe, Factory-shaped fields and never throws.
 */
export function decideFixedInstance(
  request: FixedInstanceRequest,
  authority: FixedInstanceAuthority,
  now: number,
): FixedInstanceDecision {
  let attemptId: string | null = null;
  try {
    const copy = plain(request, new Set());
    const stated = typeof copy === "object" && copy !== null && "attemptId" in copy;
    if (stated && isRef(copy.attemptId)) attemptId = copy.attemptId;
    const candidate = read(() => copy, decodeRequest);
    check(candidate !== undefined, "invalid-evidence");
    return decide(candidate, authority, now);
  } catch (error) {
    // Anything but a Wait is a defect in evidence this layer did not model; it still never starts.
    const { reason, recheckAt } = error instanceof Wait ? error : new Wait("invalid-evidence");
    return { kind: "wait", attemptId, reason, recheckAt };
  }
}

function decide(
  request: FixedInstanceRequest,
  authority: FixedInstanceAuthority,
  now: number,
): FixedInstanceEligibility {
  check(Number.isSafeInteger(now) && now >= 0, "invalid-evidence");

  // Destination-derived original association and trusted context.
  const originalObjects = new Set<object>();
  const original = read(
    () => authority.original(request.attemptId),
    decodeSavedWork,
    originalObjects,
  );
  const context = read(() => authority.context(request.attemptId), decodeContext);
  check(original !== undefined && context !== undefined, "binding-missing");
  const saved = original.assignment;
  check(saved.attemptId === request.attemptId, "binding-missing");
  check(request.binding.mode === context.mode, "mode-mismatch");
  check(saved.mode === context.mode && saved.binding.mode === context.mode, "mode-mismatch");
  check(saved.destination === context.destination, "binding-changed");
  check(saved.owner === context.owner, "owner-mismatch");
  check(saved.grantRef === context.grantRef, "grant-mismatch");
  check(same(request.binding, saved.binding), "binding-changed");

  // The saved work, read again independently at this boundary, must equal what was identified.
  const currentObjects = new Set<object>();
  const current = read(() => authority.current(request.attemptId), decodeSavedWork, currentObjects);
  check(current !== undefined, "binding-missing");
  check(currentObjects.isDisjointFrom(originalObjects), "invalid-evidence");
  check(current.generation === original.generation, "stopped");
  check(same(current, original), "binding-changed");

  // Only an explicitly selected direct API instance with its own payer is in reach.
  const binding = saved.binding;
  check(
    binding.target.kind === "directApi" &&
      binding.target.providerInstanceId === saved.providerInstanceId &&
      saved.payer.kind === "directApi" &&
      FIXED_INSTANCE_DRIVERS.has(binding.driver),
    "unsupported-route",
  );

  const instance = read(() => authority.instance(saved.providerInstanceId), decodeFacts);
  check(instance?.providerInstanceId === saved.providerInstanceId, "instance-missing");
  const { route, models } = instance;
  check(instance.driver === binding.driver, "unsupported-route");
  check(
    route.kind === "direct-api" && route.qualifiedModes.includes(context.mode),
    "unsupported-route",
  );
  check(route.routeId === saved.routeId, "binding-changed");
  check(instance.credential === "verified", "sign-in-required");
  check(route.payerRef === saved.payer.ref, "account-changed");

  const grant = read(() => authority.grant(saved.grantRef), decodeGrant);
  check(grant?.ref === saved.grantRef, "grant-missing");
  check(!grant.revoked, "grant-revoked");
  check(grant.expiresAt > now, "grant-expired");
  check(
    grant.owner === context.owner &&
      grant.destination === context.destination &&
      grant.providerInstanceId === saved.providerInstanceId &&
      grant.routeId === saved.routeId &&
      grant.driver === binding.driver &&
      same(grant.payer, saved.payer) &&
      grant.modes.includes(context.mode),
    "grant-mismatch",
  );

  const offered = models.filter((entry) => entry.model === binding.model);
  check(offered.length <= 1, "invalid-evidence");
  const model = offered[0];
  check(model !== undefined && grant.models.includes(binding.model), "unsupported-model");
  check(
    covers(model.capabilities, binding.capabilities) &&
      covers(grant.capabilities, binding.capabilities),
    "unsupported-capability",
  );
  const media = new Set(original.payload.attachments.map((attachment) => attachment.media));
  check(covers(model.media, media) && covers(grant.media, media), "unsupported-media");

  const quota = quotaOf(
    read(
      () =>
        authority.quota({
          grantRef: saved.grantRef,
          providerInstanceId: saved.providerInstanceId,
          model: binding.model,
        }),
      decodeQuota,
    ),
    now,
  );
  check(quota.status === "available" || !grant.requiresQuota, "quota-unknown");

  return decodeEligibility({
    kind: "eligible",
    attemptId: saved.attemptId,
    destination: context.destination,
    providerInstanceId: saved.providerInstanceId,
    driver: binding.driver,
    model: binding.model,
    routeId: saved.routeId,
    capabilities: [...binding.capabilities],
    grant: { ref: saved.grantRef, expiresAt: grant.expiresAt },
    checkedAt: now,
    mode: { value: context.mode, coverage: "fixed-route" },
    quota,
    payer: { kind: "directApi", ref: saved.payer.ref },
    generation: current.generation,
    epoch: current.epoch,
    storeId: current.storeId,
  });
}

// Exhaustion waits even on an old reading, and a reached reset only makes it unknown; only a
// fresh "available" reading proves headroom, and the reset it reports must still lie ahead.
function quotaOf(reading: FixedInstanceQuota | undefined, now: number) {
  const unknown = { status: "unknown", resetAt: null } as const;
  if (reading === undefined) return unknown;
  if (reading.status === "exhausted") {
    if (reading.resetAt === null) throw new Wait("quota-exhausted");
    if (reading.resetAt > now) throw new Wait("quota-exhausted", reading.resetAt);
    return unknown;
  }
  if (reading.validUntil < now) return unknown;
  check(reading.resetAt === null || reading.resetAt > now, "invalid-evidence");
  return { status: "available", resetAt: reading.resetAt } as const;
}
