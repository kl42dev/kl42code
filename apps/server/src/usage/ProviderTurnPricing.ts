import type {
  ModelSelection,
  OrchestrationV2ProviderTurn,
  ProviderDriverKind,
  TurnCost,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface ProviderTurnPricingInput {
  readonly driver: ProviderDriverKind;
  readonly turn: Pick<OrchestrationV2ProviderTurn, "cost" | "model" | "turnTokenUsage">;
  readonly selection: ModelSelection | undefined;
}

export const ProviderTurnPricing = Context.Reference<
  (input: ProviderTurnPricingInput) => Effect.Effect<TurnCost | undefined>
>("t3/usage/ProviderTurnPricing", { defaultValue: () => () => Effect.undefined });
