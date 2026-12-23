import * as Effect from "effect/Effect";
import type { ProviderSessionManagerV2Shape } from "../ProviderSessionManager.ts";

export const noExactWork = {
  captureExactWork: () => ({ prospective: false, eligible: [] }),
  prepareExactStop: () =>
    Effect.succeed({
      kind: "zero_send",
      outcome: { state: "unsupported", reason: "provider_unsupported" },
    }),
  openExactWorkInterest: () => undefined,
} satisfies Pick<
  ProviderSessionManagerV2Shape,
  "captureExactWork" | "prepareExactStop" | "openExactWorkInterest"
>;
