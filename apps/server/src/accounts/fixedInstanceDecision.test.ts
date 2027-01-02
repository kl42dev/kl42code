import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  decideFixedInstance,
  FixedInstanceEligibility,
  type FixedInstanceBinding,
  type FixedInstanceMode,
  type FixedInstanceRecord,
  type FixedInstanceWaitReason,
} from "./fixedInstanceDecision.ts";
import {
  FIXED_INSTANCE_ID,
  fixedInstanceFixture,
  FIXTURE_NOW,
  handOffFixedInstance,
  OTHER_OWNER_SENTINEL_ID,
  PAID_SENTINEL_ID,
  recordingTransport,
  type FixedInstanceFixture,
} from "./fixedInstanceDecision.testkit.ts";

const decodeStrict = Schema.decodeUnknownSync(FixedInstanceEligibility, {
  onExcessProperty: "error",
});
const MODES = ["interactive", "unattended"] as const;
const other = (mode: FixedInstanceMode): FixedInstanceMode =>
  mode === "interactive" ? "unattended" : "interactive";

// Factory's FactoryEligibility keys (FactoryControlProof.ts at f628d002e8).
const FACTORY_ELIGIBILITY_KEYS = [
  "attemptId",
  "capabilities",
  "checkedAt",
  "destination",
  "driver",
  "epoch",
  "generation",
  "grant",
  "kind",
  "mode",
  "model",
  "payer",
  "providerInstanceId",
  "quota",
  "routeId",
  "storeId",
];

const changeCurrent = (
  fx: FixedInstanceFixture,
  change: (record: FixedInstanceRecord) => FixedInstanceRecord,
) => {
  fx.state.current = change(structuredClone(fx.state.original!));
};

const changeAssignment = (
  fx: FixedInstanceFixture,
  change: Partial<FixedInstanceRecord["assignment"]>,
) =>
  changeCurrent(fx, (record) => ({ ...record, assignment: { ...record.assignment, ...change } }));

// The destination itself saved this binding, so original, current and request all agree on it.
const savedBinding = (fx: FixedInstanceFixture, change: Partial<FixedInstanceBinding>) => {
  const record = structuredClone(fx.state.original!);
  const binding = { ...record.assignment.binding, ...change };
  const saved = { ...record, assignment: { ...record.assignment, binding } };
  fx.state.original = saved;
  fx.state.current = structuredClone(saved);
  fx.request = { ...fx.request, binding };
};

const changeInstance = (
  fx: FixedInstanceFixture,
  change: (facts: FixedInstanceFixture["state"]["instances"][string]) => object,
) => {
  const facts = fx.state.instances[FIXED_INSTANCE_ID]!;
  fx.state.instances[FIXED_INSTANCE_ID] = { ...facts, ...change(facts) };
};

const changeGrant = (
  fx: FixedInstanceFixture,
  change: Partial<FixedInstanceFixture["state"]["grants"][string]>,
) => {
  fx.state.grants["grant-a"] = { ...fx.state.grants["grant-a"]!, ...change };
};

const changeRoute = (
  fx: FixedInstanceFixture,
  change: Partial<FixedInstanceFixture["state"]["instances"][string]["route"]>,
) => changeInstance(fx, (facts) => ({ route: { ...facts.route, ...change } }));

// Runtime data an owning layer could still return despite its types.
const ABSENT = Symbol("absent");
type Path = readonly (string | number)[];
const put = (target: unknown, path: Path, value: unknown) => {
  let node = target as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, unknown>;
  const key = path.at(-1)!;
  if (value === ABSENT) delete node[key];
  else node[key] = value;
};
// The destination saved it this way, so original and an independent current row agree.
const savedAt = (fx: FixedInstanceFixture, path: Path, value: unknown) => {
  const record = structuredClone(fx.state.original!);
  put(record, path, value);
  fx.state.original = record;
  fx.state.current = structuredClone(record);
};
const quotaAt = (fx: FixedInstanceFixture, path: Path, value: unknown) =>
  put(fx.state.quotas["grant-a"], path, value);
const grantAt = (fx: FixedInstanceFixture, path: Path, value: unknown) =>
  put(fx.state.grants["grant-a"], path, value);
const instanceAt = (fx: FixedInstanceFixture, path: Path, value: unknown) =>
  put(fx.state.instances[FIXED_INSTANCE_ID], path, value);
const malformed = <T>(value: unknown) => value as T;
const LABEL = "person@example.test (Synthetic Label)";

interface WaitRow {
  readonly name: string;
  readonly change: (fx: FixedInstanceFixture, mode: FixedInstanceMode) => void;
  readonly reason: FixedInstanceWaitReason;
  readonly recheckAt?: number;
  /** `null` when the candidate named no valid attempt, which is never echoed. */
  readonly attemptId?: null;
}

const WAIT_ROWS: readonly WaitRow[] = [
  // Trusted correlation
  {
    name: "trusted destination context reports the other mode",
    change: (fx, mode) => {
      fx.state.context = { ...fx.state.context!, mode: other(mode) };
    },
    reason: "mode-mismatch",
  },
  {
    name: "candidate declares the other mode",
    change: (fx, mode) => {
      fx.request = { ...fx.request, binding: { ...fx.request.binding, mode: other(mode) } };
    },
    reason: "mode-mismatch",
  },
  {
    name: "saved work was identified in the other mode",
    change: (fx, mode) => {
      const binding = fx.request.binding;
      savedBinding(fx, { mode: other(mode) });
      const record = {
        ...fx.state.original!,
        assignment: { ...fx.state.original!.assignment, mode: other(mode) },
      };
      fx.state.original = record;
      fx.state.current = structuredClone(record);
      fx.request = { ...fx.request, binding };
    },
    reason: "mode-mismatch",
  },
  {
    name: "saved work lost its mode association",
    change: (fx, mode) => changeAssignment(fx, { mode: other(mode) }),
    reason: "binding-changed",
  },
  {
    name: "no original association",
    change: (fx) => {
      fx.state.original = undefined;
    },
    reason: "binding-missing",
  },
  {
    name: "no trusted context",
    change: (fx) => {
      fx.state.context = undefined;
    },
    reason: "binding-missing",
  },
  {
    name: "no current saved row",
    change: (fx) => {
      fx.state.current = undefined;
    },
    reason: "binding-missing",
  },
  {
    name: "candidate names an unknown attempt",
    change: (fx) => {
      fx.request = { ...fx.request, attemptId: "attempt-unknown" };
    },
    reason: "binding-missing",
  },
  {
    name: "trusted owner changed",
    change: (fx) => {
      fx.state.context = { ...fx.state.context!, owner: "owner-b" };
    },
    reason: "owner-mismatch",
  },
  {
    name: "trusted destination changed",
    change: (fx) => {
      fx.state.context = { ...fx.state.context!, destination: "destination-b" };
    },
    reason: "binding-changed",
  },
  {
    name: "trusted active grant changed",
    change: (fx) => {
      fx.state.context = { ...fx.state.context!, grantRef: "grant-paid" };
    },
    reason: "grant-mismatch",
  },
  // Saved identities at the boundary
  {
    name: "message body changed",
    change: (fx) =>
      changeCurrent(fx, (record) => ({
        ...record,
        payload: { ...record.payload, body: "body-x" },
      })),
    reason: "binding-changed",
  },
  {
    name: "one attachment reference changed",
    change: (fx) =>
      changeCurrent(fx, (record) => ({
        ...record,
        payload: {
          ...record.payload,
          attachments: [{ ...record.payload.attachments[0]!, ref: "attachment-x" }],
        },
      })),
    reason: "binding-changed",
  },
  {
    name: "only the stored fingerprint changed",
    change: (fx) => changeAssignment(fx, { fingerprint: "fingerprint-x" }),
    reason: "binding-changed",
  },
  {
    name: "altered body and its new fingerprint agree",
    change: (fx) =>
      changeCurrent(fx, (record) => ({
        ...record,
        assignment: { ...record.assignment, fingerprint: "fingerprint-x" },
        payload: { ...record.payload, body: "body-x" },
      })),
    reason: "binding-changed",
  },
  {
    name: "actor changed while the payer stays",
    change: (fx) => changeAssignment(fx, { owner: "owner-b" }),
    reason: "binding-changed",
  },
  {
    name: "native task key changed",
    change: (fx) =>
      changeCurrent(fx, (record) => ({
        ...record,
        assignment: {
          ...record.assignment,
          nativeKey: { ...record.assignment.nativeKey, taskId: 2 },
        },
      })),
    reason: "binding-changed",
  },
  {
    name: "receipt changed",
    change: (fx) => changeAssignment(fx, { receiptId: "receipt-x" }),
    reason: "binding-changed",
  },
  {
    name: "saved payer changed",
    change: (fx) => changeAssignment(fx, { payer: { kind: "directApi", ref: "payer-paid" } }),
    reason: "binding-changed",
  },
  {
    name: "saved provider instance changed to the paid sentinel",
    change: (fx) => changeAssignment(fx, { providerInstanceId: PAID_SENTINEL_ID }),
    reason: "binding-changed",
  },
  {
    name: "store changed",
    change: (fx) =>
      changeCurrent(fx, (record) => ({
        ...record,
        storeId: "store-b",
        assignment: {
          ...record.assignment,
          nativeKey: { ...record.assignment.nativeKey, storeId: "store-b" },
        },
      })),
    reason: "binding-changed",
  },
  {
    name: "writer epoch changed",
    change: (fx) => changeCurrent(fx, (record) => ({ ...record, epoch: "epoch-2" })),
    reason: "binding-changed",
  },
  {
    name: "Stop generation changed",
    change: (fx) => changeCurrent(fx, (record) => ({ ...record, generation: 2 })),
    reason: "stopped",
  },
  {
    name: "Stop on the original instance while only the duplicate instance changed",
    change: (fx) =>
      changeCurrent(fx, (record) => ({
        ...record,
        generation: 2,
        assignment: { ...record.assignment, instanceId: "factory-instance-b" },
      })),
    reason: "stopped",
  },
  {
    name: "candidate expects a different model",
    change: (fx) => {
      fx.request = {
        ...fx.request,
        binding: { ...fx.request.binding, model: "synthetic-model-2" },
      };
    },
    reason: "binding-changed",
  },
  // Route and provider
  {
    name: "saved target is a pool",
    change: (fx) => savedBinding(fx, { target: { kind: "pool", poolRef: "pool-a" } }),
    reason: "unsupported-route",
  },
  {
    name: "saved target is a signed-in account instance",
    change: (fx) =>
      savedBinding(fx, {
        target: { kind: "instance", providerInstanceId: FIXED_INSTANCE_ID, expectedAccount: null },
      }),
    reason: "unsupported-route",
  },
  {
    name: "unsupported harness on a direct API route",
    change: (fx) => {
      savedBinding(fx, { driver: "codex" });
      changeInstance(fx, () => ({ driver: "codex" }));
      changeGrant(fx, { driver: "codex" });
    },
    reason: "unsupported-route",
  },
  {
    name: "instance driver differs from the saved binding",
    change: (fx) => changeInstance(fx, () => ({ driver: "codex" })),
    reason: "unsupported-route",
  },
  {
    name: "managed subscription route",
    change: (fx) => changeRoute(fx, { kind: "subscription" }),
    reason: "unsupported-route",
  },
  {
    name: "usage hub route",
    change: (fx) => changeRoute(fx, { kind: "hub" }),
    reason: "unsupported-route",
  },
  {
    name: "route with no positive qualification (GLM-like plan key)",
    change: (fx) => changeRoute(fx, { qualifiedModes: [] }),
    reason: "unsupported-route",
  },
  {
    name: "route qualified only for the other mode",
    change: (fx, mode) => changeRoute(fx, { qualifiedModes: [other(mode)] }),
    reason: "unsupported-route",
  },
  {
    name: "route changed on the instance",
    change: (fx) => changeRoute(fx, { routeId: "route-x" }),
    reason: "binding-changed",
  },
  {
    name: "instance missing",
    change: (fx) => {
      delete fx.state.instances[FIXED_INSTANCE_ID];
    },
    reason: "instance-missing",
  },
  // Credential, payer and grant
  {
    name: "credential unverified",
    change: (fx) => changeInstance(fx, () => ({ credential: "unverified" })),
    reason: "sign-in-required",
  },
  {
    name: "credential absent",
    change: (fx) => changeInstance(fx, () => ({ credential: "absent" })),
    reason: "sign-in-required",
  },
  {
    name: "another payer with its own valid grant on the same instance",
    change: (fx) => {
      changeRoute(fx, { payerRef: "payer-paid" });
      changeGrant(fx, { payer: { kind: "directApi", ref: "payer-paid" } });
    },
    reason: "account-changed",
  },
  {
    name: "route payer unknown",
    change: (fx) => changeRoute(fx, { payerRef: null }),
    reason: "account-changed",
  },
  {
    name: "grant missing",
    change: (fx) => {
      delete fx.state.grants["grant-a"];
    },
    reason: "grant-missing",
  },
  {
    name: "grant revoked",
    change: (fx) => changeGrant(fx, { revoked: true }),
    reason: "grant-revoked",
  },
  {
    name: "grant expired",
    change: (fx) => changeGrant(fx, { expiresAt: FIXTURE_NOW }),
    reason: "grant-expired",
  },
  {
    name: "grant for another owner",
    change: (fx) => changeGrant(fx, { owner: "owner-b" }),
    reason: "grant-mismatch",
  },
  {
    name: "grant for another destination",
    change: (fx) => changeGrant(fx, { destination: "destination-b" }),
    reason: "grant-mismatch",
  },
  {
    name: "grant for another instance",
    change: (fx) => changeGrant(fx, { providerInstanceId: PAID_SENTINEL_ID }),
    reason: "grant-mismatch",
  },
  {
    name: "grant for another route",
    change: (fx) => changeGrant(fx, { routeId: "route-x" }),
    reason: "grant-mismatch",
  },
  {
    name: "grant for another harness",
    change: (fx) => changeGrant(fx, { driver: "codex" }),
    reason: "grant-mismatch",
  },
  {
    name: "grant for another payer",
    change: (fx) => changeGrant(fx, { payer: { kind: "directApi", ref: "payer-paid" } }),
    reason: "grant-mismatch",
  },
  {
    name: "grant for the other mode only",
    change: (fx, mode) => changeGrant(fx, { modes: [other(mode)] }),
    reason: "grant-mismatch",
  },
  // Model, capabilities and media
  {
    name: "grant lacks the exact model",
    change: (fx) => changeGrant(fx, { models: ["synthetic-model-2"] }),
    reason: "unsupported-model",
  },
  {
    name: "instance does not offer the exact model",
    change: (fx) =>
      changeInstance(fx, () => ({
        models: [{ model: "synthetic-model-2", capabilities: ["tools"], media: ["image"] }],
      })),
    reason: "unsupported-model",
  },
  {
    name: "instance reports the model ambiguously",
    change: (fx) =>
      changeInstance(fx, (facts) => ({
        models: [...facts.models, { model: "synthetic-model-1", capabilities: [], media: [] }],
      })),
    reason: "invalid-evidence",
  },
  {
    name: "grant lacks a requested capability",
    change: (fx) => changeGrant(fx, { capabilities: [] }),
    reason: "unsupported-capability",
  },
  {
    name: "model lacks a requested capability",
    change: (fx) =>
      changeInstance(fx, () => ({
        models: [{ model: "synthetic-model-1", capabilities: [], media: ["image"] }],
      })),
    reason: "unsupported-capability",
  },
  {
    name: "model cannot read a required image",
    change: (fx) =>
      changeInstance(fx, () => ({
        models: [{ model: "synthetic-model-1", capabilities: ["tools"], media: [] }],
      })),
    reason: "unsupported-media",
  },
  {
    name: "grant does not cover a required image",
    change: (fx) => changeGrant(fx, { media: [] }),
    reason: "unsupported-media",
  },
  // Quota
  {
    name: "quota exhausted with a known reset",
    change: (fx) => {
      fx.state.quotas["grant-a"] = {
        status: "exhausted",
        resetAt: FIXTURE_NOW + 600_000,
        validUntil: FIXTURE_NOW + 60_000,
      };
    },
    reason: "quota-exhausted",
    recheckAt: FIXTURE_NOW + 600_000,
  },
  {
    name: "quota exhausted without a reset",
    change: (fx) => {
      fx.state.quotas["grant-a"] = {
        status: "exhausted",
        resetAt: null,
        validUntil: FIXTURE_NOW + 60_000,
      };
    },
    reason: "quota-exhausted",
  },
  {
    name: "quota exhausted by a stale reading without a reset",
    change: (fx) => {
      fx.state.quotas["grant-a"] = { status: "exhausted", resetAt: null, validUntil: 0 };
    },
    reason: "quota-exhausted",
  },
  {
    name: "required quota absent",
    change: (fx) => {
      delete fx.state.quotas["grant-a"];
    },
    reason: "quota-unknown",
  },
  {
    name: "required quota only from an obsolete reading",
    change: (fx) => {
      fx.state.quotas["grant-a"] = { status: "available", resetAt: null, validUntil: 0 };
    },
    reason: "quota-unknown",
  },
  {
    name: "required quota exhausted with a reset already passed",
    change: (fx) => {
      fx.state.quotas["grant-a"] = {
        status: "exhausted",
        resetAt: FIXTURE_NOW - 1,
        validUntil: FIXTURE_NOW + 60_000,
      };
    },
    reason: "quota-unknown",
  },
  // Unreadable or invalid evidence
  ...(["context", "original", "current", "instance", "grant", "quota"] as const).map(
    (reader): WaitRow => ({
      name: `${reader} reader fails`,
      change: (fx) => {
        fx.state.failingReader = reader;
      },
      reason: "evidence-unavailable",
    }),
  ),
  {
    name: "grant expiry is not an instant",
    change: (fx) => changeGrant(fx, { expiresAt: FIXTURE_NOW + 0.5 }),
    reason: "invalid-evidence",
  },
  {
    name: "route identifier is not an opaque reference",
    change: (fx) => {
      changeRoute(fx, { routeId: "route with spaces" });
      changeGrant(fx, { routeId: "route with spaces" });
      const record = structuredClone(fx.state.original!);
      const saved = {
        ...record,
        assignment: { ...record.assignment, routeId: "route with spaces" },
      };
      fx.state.original = saved;
      fx.state.current = structuredClone(saved);
    },
    reason: "invalid-evidence",
  },
  // Malformed quota evidence never proves headroom and never leaks an invalid instant.
  ...(
    [
      ["quota status is not a known state", ["status"], "unknown"],
      ["quota status differs only in case", ["status"], "EXHAUSTED"],
      ["available quota has no validity", ["validUntil"], ABSENT],
      ["available quota is valid until infinity", ["validUntil"], Number.POSITIVE_INFINITY],
      ["available quota is valid until a fraction", ["validUntil"], FIXTURE_NOW + 0.5],
      ["fresh available quota names a reset already passed", ["resetAt"], 1],
      ["available quota reset is not an instant", ["resetAt"], "soon"],
    ] as const
  ).map(([name, path, value]): WaitRow => ({
    name,
    change: (fx) => quotaAt(fx, path, value),
    reason: "invalid-evidence",
  })),
  ...[Number.NaN, -1, Number.POSITIVE_INFINITY, FIXTURE_NOW + 0.5, 1e90, ABSENT].flatMap(
    (resetAt): WaitRow[] =>
      [true, false].map((requiresQuota) => ({
        name: `exhausted quota with reset ${resetAt === ABSENT ? "absent" : String(resetAt)}, quota ${requiresQuota ? "required" : "optional"}`,
        change: (fx) => {
          fx.state.quotas["grant-a"] = malformed({
            status: "exhausted",
            validUntil: FIXTURE_NOW + 60_000,
            ...(resetAt === ABSENT ? {} : { resetAt }),
          });
          changeGrant(fx, { requiresQuota });
        },
        reason: "invalid-evidence",
      })),
  ),
  {
    name: "quota reader returns null",
    change: (fx) => {
      fx.state.quotas["grant-a"] = malformed(null);
    },
    reason: "invalid-evidence",
  },
  {
    name: "required quota measured only for another model",
    change: (fx) => {
      fx.state.quotaScopes["grant-a"] = {
        providerInstanceId: FIXED_INSTANCE_ID,
        model: "synthetic-model-2",
      };
    },
    reason: "quota-unknown",
  },
  {
    name: "required quota measured only for another instance",
    change: (fx) => {
      fx.state.quotaScopes["grant-a"] = {
        providerInstanceId: PAID_SENTINEL_ID,
        model: "synthetic-model-1",
      };
    },
    reason: "quota-unknown",
  },
  // Malformed grant evidence: revocation and the quota requirement must be stated.
  ...(
    [
      ["grant revocation state absent", ["revoked"], ABSENT],
      ["grant revocation state is not a boolean", ["revoked"], "false"],
      ["grant revocation state is zero", ["revoked"], 0],
      ["grant quota requirement absent", ["requiresQuota"], ABSENT],
      ["grant modes absent", ["modes"], null],
      ["grant models are one string", ["models"], "synthetic-model-10"],
      ["grant capabilities are one string", ["capabilities"], "no-tools"],
      ["grant media are one string", ["media"], "no-image"],
      ["grant expiry absent", ["expiresAt"], ABSENT],
      ["grant payer has no reference", ["payer", "ref"], ABSENT],
    ] as const
  ).map(([name, path, value]): WaitRow => ({
    name,
    change: (fx) => grantAt(fx, path, value),
    reason: "invalid-evidence",
  })),
  {
    name: "grant quota requirement absent and no reading",
    change: (fx) => {
      grantAt(fx, ["requiresQuota"], ABSENT);
      delete fx.state.quotas["grant-a"];
    },
    reason: "invalid-evidence",
  },
  // Malformed instance facts and trusted context
  ...(
    [
      ["route qualification absent", ["route", "qualifiedModes"], ABSENT],
      ["route qualification is null", ["route", "qualifiedModes"], null],
      ["route payer absent rather than unknown", ["route", "payerRef"], ABSENT],
      ["credential state absent", ["credential"], ABSENT],
      ["offered models absent", ["models"], null],
      ["offered model media are one string", ["models", 0, "media"], "image"],
    ] as const
  ).map(([name, path, value]): WaitRow => ({
    name,
    change: (fx) => instanceAt(fx, path, value),
    reason: "invalid-evidence",
  })),
  {
    name: "route qualification is one string naming the mode",
    change: (fx, mode) => instanceAt(fx, ["route", "qualifiedModes"], `not-${mode}`),
    reason: "invalid-evidence",
  },
  {
    name: "instance reader returns null",
    change: (fx) => {
      fx.state.instances[FIXED_INSTANCE_ID] = malformed(null);
    },
    reason: "invalid-evidence",
  },
  {
    name: "context reader returns null",
    change: (fx) => {
      fx.state.context = malformed(null);
    },
    reason: "invalid-evidence",
  },
  {
    name: "trusted context names no known mode",
    change: (fx) => put(fx.state.context, ["mode"], "both"),
    reason: "invalid-evidence",
  },
  // Malformed or contradictory saved work, identical in the original and current rows
  ...(
    [
      [
        "native slot names another store than the row",
        ["assignment", "nativeKey", "storeId"],
        "other",
      ],
      ["native task is zero", ["assignment", "nativeKey", "taskId"], 0],
      ["native conversation is negative", ["assignment", "nativeKey", "conversationId"], -1],
      ["native attempt is a fraction", ["assignment", "nativeKey", "attempt"], 1.5],
      ["native task is not a number", ["assignment", "nativeKey", "taskId"], Number.NaN],
      ["native storage is empty", ["assignment", "nativeKey", "storageId"], ""],
      ["native entry is unknown", ["assignment", "nativeKey", "entry"], "other"],
      ["fingerprint is empty", ["assignment", "fingerprint"], ""],
      ["fingerprint absent", ["assignment", "fingerprint"], ABSENT],
      ["receipt is empty", ["assignment", "receiptId"], ""],
      ["source namespace is empty", ["assignment", "sourceNamespace"], ""],
      ["request is empty", ["assignment", "requestId"], ""],
      ["intake instance is empty", ["assignment", "instanceId"], ""],
      ["intake instance absent", ["assignment", "instanceId"], ABSENT],
      ["payload absent", ["payload"], ABSENT],
      ["body absent", ["payload", "body"], ABSENT],
      ["attachment reference is empty", ["payload", "attachments", 0, "ref"], ""],
      ["attachment digest is empty", ["payload", "attachments", 0, "digest"], ""],
      ["attachment media absent", ["payload", "attachments", 0, "media"], ABSENT],
      ["generation is a fraction", ["generation"], 1.5],
      ["generation is negative", ["generation"], -1],
      ["epoch is empty", ["epoch"], ""],
    ] as const
  ).map(([name, path, value]): WaitRow => ({
    name,
    change: (fx) => savedAt(fx, path, value),
    reason: "invalid-evidence",
  })),
  {
    name: "two attachments share a reference with different digests",
    change: (fx) =>
      savedAt(
        fx,
        ["payload", "attachments"],
        [
          { ref: "attachment-1", digest: "attachment-digest-1", media: "image" },
          { ref: "attachment-1", digest: "attachment-digest-2", media: "image" },
        ],
      ),
    reason: "invalid-evidence",
  },
  {
    name: "attachments are sparse",
    change: (fx) => {
      const attachments = [];
      attachments[1] = { ref: "attachment-1", digest: "attachment-digest-1", media: "image" };
      savedAt(fx, ["payload", "attachments"], attachments);
    },
    reason: "invalid-evidence",
  },
  {
    name: "saved work is cyclic",
    change: (fx) => {
      const record = structuredClone(fx.state.original!);
      put(record, ["assignment", "loop"], record);
      fx.state.original = record;
      fx.state.current = structuredClone(record);
    },
    reason: "invalid-evidence",
  },
  {
    name: "original and current rows are one shared object",
    change: (fx) => {
      fx.state.original = structuredClone(fx.state.original!);
      fx.state.current = fx.state.original;
    },
    reason: "invalid-evidence",
  },
  {
    name: "original and current rows share their assignment object",
    change: (fx) => {
      const original = structuredClone(fx.state.original!);
      fx.state.original = original;
      fx.state.current = { ...structuredClone(original), assignment: original.assignment };
    },
    reason: "invalid-evidence",
  },
  {
    name: "owner is a label across context, saved work and grant",
    change: (fx) => {
      savedAt(fx, ["assignment", "owner"], LABEL);
      put(fx.state.context, ["owner"], LABEL);
      grantAt(fx, ["owner"], LABEL);
    },
    reason: "invalid-evidence",
  },
  ...[ABSENT, ""].map((owner): WaitRow => ({
    name: `owner ${owner === ABSENT ? "absent" : "empty"} across context, saved work and grant`,
    change: (fx) => {
      savedAt(fx, ["assignment", "owner"], owner);
      put(fx.state.context, ["owner"], owner);
      grantAt(fx, ["owner"], owner);
    },
    reason: "invalid-evidence",
  })),
  {
    name: "saved and candidate bindings repeat a capability",
    change: (fx) => savedBinding(fx, { capabilities: ["tools", "tools"] }),
    reason: "invalid-evidence",
  },
  // The candidate
  {
    name: "candidate binding absent",
    change: (fx) => {
      fx.request = { ...fx.request, binding: malformed(null) };
    },
    reason: "invalid-evidence",
  },
  {
    name: "candidate binding capabilities are one string",
    change: (fx) => put(fx.request, ["binding", "capabilities"], "tools"),
    reason: "invalid-evidence",
  },
  {
    name: "candidate names no valid attempt",
    change: (fx) => {
      fx.request = { ...fx.request, attemptId: LABEL };
    },
    reason: "invalid-evidence",
    attemptId: null,
  },
  {
    name: "candidate request absent",
    change: (fx) => {
      fx.request = malformed(null);
    },
    reason: "invalid-evidence",
    attemptId: null,
  },
  {
    name: "current row alone names a store its native slot does not",
    change: (fx) => changeCurrent(fx, (record) => ({ ...record, storeId: "store-b" })),
    reason: "invalid-evidence",
  },
  // Well-formed changes stay ordinary binding changes
  {
    name: "one attachment digest changed",
    change: (fx) => {
      const record = structuredClone(fx.state.original!);
      put(record, ["payload", "attachments", 0, "digest"], "attachment-digest-x");
      fx.state.current = record;
    },
    reason: "binding-changed",
  },
  {
    name: "native entry changed",
    change: (fx) => {
      const record = structuredClone(fx.state.original!);
      put(record, ["assignment", "nativeKey", "entry"], "completeSimple");
      fx.state.current = record;
    },
    reason: "binding-changed",
  },
];

describe.each(MODES)("fixed-instance decision, %s", (mode) => {
  it("admits the qualified direct API instance with the exact Factory eligibility shape", () => {
    const fx = fixedInstanceFixture(mode);
    const decision = decideFixedInstance(fx.request, fx.authority, fx.now);

    expect(decision).toEqual({
      kind: "eligible",
      attemptId: `attempt-${mode}`,
      destination: "destination-a",
      providerInstanceId: FIXED_INSTANCE_ID,
      driver: "piDurable",
      model: "synthetic-model-1",
      routeId: `route-${FIXED_INSTANCE_ID}`,
      capabilities: ["tools"],
      grant: { ref: "grant-a", expiresAt: FIXTURE_NOW + 3_600_000 },
      checkedAt: FIXTURE_NOW,
      mode: { value: mode, coverage: "fixed-route" },
      quota: { status: "available", resetAt: null },
      payer: { kind: "directApi", ref: "payer-a" },
      generation: 1,
      epoch: "epoch-1",
      storeId: "store-a",
    });
    expect(Object.keys(decision).toSorted()).toEqual(FACTORY_ELIGIBILITY_KEYS);
    expect(decodeStrict(decision)).toEqual(decision);
  });

  it("keeps optional missing quota unknown instead of waiting", () => {
    const fx = fixedInstanceFixture(mode);
    changeGrant(fx, { requiresQuota: false });
    delete fx.state.quotas["grant-a"];

    expect(decideFixedInstance(fx.request, fx.authority, fx.now)).toMatchObject({
      kind: "eligible",
      quota: { status: "unknown", resetAt: null },
    });
  });

  it("starts the fixed instance once through the recording handoff and never a sentinel", () => {
    const fx = fixedInstanceFixture(mode);
    const transport = recordingTransport();

    expect(handOffFixedInstance(fx, transport, fx.now).kind).toBe("eligible");
    expect(transport.starts).toEqual([
      {
        attemptId: fx.attemptId,
        providerInstanceId: FIXED_INSTANCE_ID,
        routeId: `route-${FIXED_INSTANCE_ID}`,
      },
    ]);
    expect(
      transport.starts.filter(({ providerInstanceId }) =>
        [PAID_SENTINEL_ID, OTHER_OWNER_SENTINEL_ID].includes(providerInstanceId),
      ),
    ).toEqual([]);
  });

  it("decides the same from replayed and reopened input facts", () => {
    const fx = fixedInstanceFixture(mode);
    const first = decideFixedInstance(fx.request, fx.authority, fx.now);
    expect(first.kind).toBe("eligible");
    const reopened = fixedInstanceFixture(mode);
    Object.assign(reopened.state, JSON.parse(JSON.stringify(fx.state)));
    reopened.request = JSON.parse(JSON.stringify(fx.request));

    expect(decideFixedInstance(fx.request, fx.authority, fx.now)).toEqual(first);
    expect(decideFixedInstance(reopened.request, reopened.authority, reopened.now)).toEqual(first);
  });

  it.each(WAIT_ROWS)("waits with work intact: $name", (row) => {
    const fx = fixedInstanceFixture(mode);
    row.change(fx, mode);
    const saved = structuredClone({ original: fx.state.original, current: fx.state.current });
    const transport = recordingTransport();

    expect(handOffFixedInstance(fx, transport, fx.now)).toEqual({
      kind: "wait",
      attemptId: row.attemptId === null ? null : fx.request.attemptId,
      reason: row.reason,
      recheckAt: row.recheckAt ?? null,
    });
    expect(transport.starts).toEqual([]);
    expect({ original: fx.state.original, current: fx.state.current }).toEqual(saved);
  });

  it.each([
    [
      "Stop",
      (fx: FixedInstanceFixture) => changeCurrent(fx, (r) => ({ ...r, generation: 2 })),
      "stopped",
    ],
    [
      "revocation",
      (fx: FixedInstanceFixture) => changeGrant(fx, { revoked: true }),
      "grant-revoked",
    ],
    [
      "owner change",
      (fx: FixedInstanceFixture) => {
        fx.state.context = { ...fx.state.context!, owner: "owner-b" };
      },
      "owner-mismatch",
    ],
    [
      "payer change",
      (fx: FixedInstanceFixture) => changeRoute(fx, { payerRef: "payer-paid" }),
      "account-changed",
    ],
    [
      "mode swap",
      (fx: FixedInstanceFixture) => {
        fx.state.context = { ...fx.state.context!, mode: other(mode) };
      },
      "mode-mismatch",
    ],
    [
      "quota status turned malformed",
      (fx: FixedInstanceFixture) => quotaAt(fx, ["status"], "unknown"),
      "invalid-evidence",
    ],
    [
      "revocation state disappeared",
      (fx: FixedInstanceFixture) => grantAt(fx, ["revoked"], ABSENT),
      "invalid-evidence",
    ],
  ] as const)(
    "a preview approval cannot start after %s before handoff",
    (_name, change, reason) => {
      const fx = fixedInstanceFixture(mode);
      const transport = recordingTransport();
      expect(decideFixedInstance(fx.request, fx.authority, fx.now).kind).toBe("eligible");
      const saved = structuredClone(fx.state.original);

      change(fx);

      expect(handOffFixedInstance(fx, transport, fx.now + 1)).toMatchObject({
        kind: "wait",
        attemptId: fx.attemptId,
        reason,
      });
      expect(transport.starts).toEqual([]);
      expect(fx.state.original).toEqual(saved);
    },
  );

  it("exposes no label, email, path or credential from the owning layer's objects", () => {
    const planted = {
      label: "Synthetic Label",
      email: "person@example.test",
      authPath: "/synthetic/home/.pi/auth.json",
      apiKey: "sk-synthetic-secret",
    };
    const fx = fixedInstanceFixture(mode);
    fx.state.instances[FIXED_INSTANCE_ID] = {
      ...fx.state.instances[FIXED_INSTANCE_ID]!,
      ...planted,
    };
    fx.state.grants["grant-a"] = { ...fx.state.grants["grant-a"]!, ...planted };
    const eligible = decideFixedInstance(fx.request, fx.authority, fx.now);
    changeGrant(fx, { revoked: true });
    const wait = decideFixedInstance(fx.request, fx.authority, fx.now);
    changeGrant(fx, { revoked: false, owner: planted.email });
    const invalid = decideFixedInstance({ ...fx.request, attemptId: LABEL }, fx.authority, fx.now);

    expect(eligible.kind).toBe("eligible");
    expect(wait).toMatchObject({ kind: "wait", reason: "grant-revoked" });
    expect(invalid).toEqual({
      kind: "wait",
      attemptId: null,
      reason: "invalid-evidence",
      recheckAt: null,
    });
    for (const value of [...Object.values(planted), LABEL]) {
      for (const decision of [eligible, wait, invalid])
        expect(JSON.stringify(decision)).not.toContain(value);
    }
  });

  it.each([
    [
      "a fresh store at generation zero",
      (fx: FixedInstanceFixture) => savedAt(fx, ["generation"], 0),
    ],
    [
      "an independently re-read current row in another key order",
      (fx: FixedInstanceFixture) => {
        const { assignment, payload, generation, storeId, epoch } = structuredClone(
          fx.state.original!,
        );
        fx.state.current = {
          epoch,
          storeId,
          generation,
          payload,
          assignment: malformed(Object.fromEntries(Object.entries(assignment).toReversed())),
        };
      },
    ],
    [
      "a grant that lists its scopes twice",
      (fx: FixedInstanceFixture) =>
        changeGrant(fx, {
          modes: [mode, mode],
          models: ["synthetic-model-1", "synthetic-model-1"],
          capabilities: ["tools", "tools"],
          media: ["image", "image"],
        }),
    ],
    [
      "optional quota once its exhaustion reset is reached",
      (fx: FixedInstanceFixture) => {
        changeGrant(fx, { requiresQuota: false });
        fx.state.quotas["grant-a"] = {
          status: "exhausted",
          resetAt: FIXTURE_NOW,
          validUntil: FIXTURE_NOW + 60_000,
        };
      },
    ],
  ] as const)("still admits %s", (_name, change) => {
    const fx = fixedInstanceFixture(mode);
    change(fx);
    const transport = recordingTransport();

    const decision = handOffFixedInstance(fx, transport, fx.now);

    expect(decision.kind).toBe("eligible");
    expect(decodeStrict(decision)).toEqual(decision);
    expect(decision).toMatchObject({ generation: fx.state.current!.generation });
    expect(transport.starts).toHaveLength(1);
  });

  it("waits instead of throwing when reading the saved work throws", () => {
    const fx = fixedInstanceFixture(mode);
    const record = structuredClone(fx.state.original!);
    Object.defineProperty(record, "assignment", {
      enumerable: true,
      get: () => {
        throw new Error("synthetic getter failure");
      },
    });
    fx.state.original = record;
    const transport = recordingTransport();

    expect(handOffFixedInstance(fx, transport, fx.now)).toEqual({
      kind: "wait",
      attemptId: fx.attemptId,
      reason: "invalid-evidence",
      recheckAt: null,
    });
    expect(transport.starts).toEqual([]);
  });

  it("waits instead of throwing on a candidate or authority that cannot be read", () => {
    const fx = fixedInstanceFixture(mode);
    const request = { binding: fx.request.binding };
    Object.defineProperty(request, "attemptId", {
      enumerable: true,
      get: () => {
        throw new Error("synthetic getter failure");
      },
    });

    expect(decideFixedInstance(malformed(request), fx.authority, fx.now)).toEqual({
      kind: "wait",
      attemptId: null,
      reason: "invalid-evidence",
      recheckAt: null,
    });
    expect(
      decideFixedInstance(fx.request, { ...fx.authority, grant: malformed(undefined) }, fx.now),
    ).toMatchObject({ kind: "wait", reason: "evidence-unavailable" });
    expect(decideFixedInstance(fx.request, malformed(null), fx.now)).toMatchObject({
      kind: "wait",
      reason: "evidence-unavailable",
    });
  });

  it("does not miss a change when the current read rewrites the original record", () => {
    const fx = fixedInstanceFixture(mode);
    const original = structuredClone(fx.state.original!);
    fx.state.original = original;
    const authority = {
      ...fx.authority,
      current: (attemptId: string) => {
        const changed = structuredClone(fx.state.current!);
        put(changed, ["payload", "body"], "body-x");
        put(original, ["payload", "body"], "body-x");
        return attemptId === fx.attemptId ? changed : undefined;
      },
    };
    const transport = recordingTransport();

    expect(handOffFixedInstance({ request: fx.request, authority }, transport, fx.now)).toEqual({
      kind: "wait",
      attemptId: fx.attemptId,
      reason: "binding-changed",
      recheckAt: null,
    });
    expect(transport.starts).toEqual([]);
  });

  it("decides from the values it compared when a row changes while it is read", () => {
    const fx = fixedInstanceFixture(mode);
    const epochs = ["epoch-1", "epoch-2"];
    const record = structuredClone(fx.state.original!);
    Object.defineProperty(record, "epoch", { enumerable: true, get: () => epochs.shift() });
    fx.state.current = record;

    expect(decideFixedInstance(fx.request, fx.authority, fx.now)).toMatchObject({
      kind: "eligible",
      epoch: "epoch-1",
    });
  });

  it("fails closed on an unreadable clock", () => {
    const fx = fixedInstanceFixture(mode);
    expect(decideFixedInstance(fx.request, fx.authority, Number.NaN)).toMatchObject({
      kind: "wait",
      reason: "invalid-evidence",
    });
  });
});
