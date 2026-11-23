import * as Schema from "effect/Schema";

export const RuntimeUnavailableReason = Schema.Literals([
  "unsupported-target",
  "missing-resource",
  "wrong-target",
  "invalid-manifest",
  "digest-mismatch",
  "unsafe-path",
  "file-closure-mismatch",
  "unsupported-executable",
  "incompatible-pin",
  "corrupt-stage",
  "staging-busy",
  "stage-failed",
]);

export class PiDurableRuntimeUnavailable extends Schema.TaggedError<
  PiDurableRuntimeUnavailable,
  { readonly brand: unique symbol }
>()("PiDurableRuntimeUnavailable", {
  reason: RuntimeUnavailableReason,
}) {
  override get message() {
    return `Pi Durable runtime: ${this.reason}.`;
  }
}

export const isPiDurableRuntimeUnavailable = Schema.is(PiDurableRuntimeUnavailable);
