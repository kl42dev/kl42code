import type {
  ModelSelection,
  OrchestrationV2ProviderTurn,
  ProviderDriverKind,
  TurnCost,
  UsageTokenTotals,
} from "@t3tools/contracts";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface ProviderTurnPricingInput {
  readonly driver: ProviderDriverKind;
  readonly turn: Pick<OrchestrationV2ProviderTurn, "cost" | "model" | "turnTokenUsage">;
  readonly selection: ModelSelection | undefined;
  readonly usageSpeed?: UsageSpeed | null;
  readonly requestTokenUsage?: ReadonlyArray<UsageTokenTotals>;
}

export const ProviderTurnPricing = Context.Reference<
  (input: ProviderTurnPricingInput) => Effect.Effect<TurnCost | undefined>
>("t3/usage/ProviderTurnPricing", { defaultValue: () => () => Effect.undefined });
