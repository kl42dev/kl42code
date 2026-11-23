import type { TurnTokenUsage } from "@t3tools/contracts";

export function observedTurnTokenFields(usage: TurnTokenUsage | null | undefined) {
  return {
    input: usage?.inputTokens !== undefined,
    output: usage?.outputTokens !== undefined,
    cacheRead: usage?.cachedInputTokens !== undefined,
    cacheWrite: usage?.cacheCreationTokens !== undefined,
    reasoning: usage?.reasoningTokens !== undefined,
  };
}
