import * as Schema from "effect/Schema";

import {
  PiDurableAuthenticate,
  PiDurableRuntimePin,
  PiDurableVersionOffer,
} from "./piDurableHost.ts";

const Id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/));
const UUID = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
);
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Versions = Schema.Array(Positive).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(8),
  Schema.isUnique(),
);

const FactoryProtocolVersion = Schema.Struct({
  major: Positive,
  minor: Count,
  features: Schema.Array(Id).check(Schema.isMaxLength(24), Schema.isUnique()),
});

export const FactoryOffer = Schema.Struct({
  protocol: PiDurableVersionOffer,
  pin: PiDurableRuntimePin,
  nativeSchema: Positive,
  // Each side lists the catalog formats it reads and the one it writes, if it writes any.
  catalog: Schema.Struct({ read: Versions, write: Schema.optionalKey(Positive) }),
});
export type FactoryOffer = typeof FactoryOffer.Type;

export const FactoryAgreement = Schema.Union([
  Schema.Struct({ state: Schema.Literal("compatible"), version: FactoryProtocolVersion }),
  Schema.Struct({
    state: Schema.Literal("incompatible"),
    reason: Schema.Literals([
      "no-common-management",
      "no-common-major",
      "missing-required-feature",
      "pin-mismatch",
      "native-schema-mismatch",
      "catalog-mismatch",
    ]),
  }),
]);
export type FactoryAgreement = typeof FactoryAgreement.Type;

export const FactoryHello = Schema.Struct({
  kind: Schema.Literal("hello"),
  instanceId: Id,
  epoch: UUID,
  nonce: Digest,
  offer: FactoryOffer,
});

export const FactoryChallenge = Schema.Struct({
  kind: Schema.Literal("challenge"),
  nonce: Digest,
  offer: FactoryOffer,
  proof: Digest,
});

export const FactoryAuthenticate = PiDurableAuthenticate;

export const FactoryReady = Schema.Struct({
  kind: Schema.Literal("ready"),
  agreement: FactoryAgreement,
});

export const FactoryRequest = Schema.Struct({
  kind: Schema.Literal("request"),
  id: Id,
  method: Schema.Literal("capabilities"),
});
export type FactoryRequest = typeof FactoryRequest.Type;

export const FactoryResult = Schema.Struct({
  method: Schema.Literal("capabilities"),
  epoch: UUID,
  version: FactoryProtocolVersion,
});
export type FactoryResult = typeof FactoryResult.Type;

// Opaque printable native references, as the accounting ledger stores them.
const NativeRef = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,200}$/u));

/** One native model call slot, as the daemon's per-Harness recorder identifies it. */
export const FactoryNativeSlot = Schema.Struct({
  storeId: NativeRef,
  storageId: NativeRef,
  entry: Schema.Literals(["streamSimple", "completeSimple"]),
  conversationId: Positive,
  taskId: Positive,
  attempt: Positive,
});
export type FactoryNativeSlot = typeof FactoryNativeSlot.Type;

/** The exact dispatch target of one slot; the entry is part of it, so a summary never authorizes a stream. */
export const factoryTargetOf = (slot: FactoryNativeSlot) =>
  JSON.stringify([
    slot.storeId,
    slot.storageId,
    slot.entry,
    slot.conversationId,
    slot.taskId,
    slot.attempt,
  ]);

export const FactoryReply = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("reply"), id: Id, result: FactoryResult }),
  Schema.Struct({ kind: Schema.Literal("error"), id: Id, code: Schema.Literal("session-failed") }),
]);
export type FactoryReply = typeof FactoryReply.Type;
