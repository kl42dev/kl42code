import type { TurnTokenUsage, UsageTokenTotals } from "@t3tools/contracts";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

type CodexCumulativeTokenUsage = {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens?: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
};

interface CodexTurnTokenUsageAccumulator {
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number | undefined;
  outputTokens: number;
  reasoningTokens: number;
  observed: boolean;
  usageSpeed?: UsageSpeed | null;
  requestTokenUsage: Array<UsageTokenTotals> | null;
  hasSubagents: boolean;
}

export interface CodexTurnTokenUsagePolicy {
  /** Responses wire drops cache_creation_input_tokens; ignore synthetic zeros from Codex. */
  readonly omitCacheCreation?: boolean;
  /** Codex infers 0 when Responses omits cached or reasoning details; omit zero turn totals. */
  readonly omitInferredZeroDetails?: boolean;
  /** Omit reasoning tokens when the route's upstream wire never reports them. */
  readonly omitReasoningForModel?: (model: string | undefined) => boolean;
  /** Gateway presets have no service tier; default pricing speed instead of null. */
  readonly defaultUsageSpeed?: UsageSpeed;
}

export interface CodexTurnTokenUsageState {
  baseline: CodexCumulativeTokenUsage | undefined;
  activeTurnId: string | undefined;
  pricing: { readonly speed: UsageSpeed | null } | undefined;
  readonly policy?: CodexTurnTokenUsagePolicy;
  readonly byTurnId: Map<string, CodexTurnTokenUsageAccumulator>;
}

function codexTokenUsageBreakdown(
  usage: EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification__TokenUsageBreakdown,
  omitCacheCreation = false,
): CodexCumulativeTokenUsage {
  return {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    ...(!omitCacheCreation && usage.cacheWriteInputTokens !== undefined
      ? { cacheCreationTokens: usage.cacheWriteInputTokens }
      : {}),
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningOutputTokens,
  };
}

export function makeCodexTurnTokenUsageState(
  policy?: CodexTurnTokenUsagePolicy,
): CodexTurnTokenUsageState {
  return {
    baseline: undefined,
    activeTurnId: undefined,
    pricing: undefined,
    ...(policy === undefined ? {} : { policy }),
    byTurnId: new Map(),
  };
}

export function getCodexTurnAccumulator(
  state: CodexTurnTokenUsageState,
  turnId: string,
): CodexTurnTokenUsageAccumulator {
  const existing = state.byTurnId.get(turnId);
  if (existing) return existing;
  const created: CodexTurnTokenUsageAccumulator = {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    observed: false,
    hasSubagents: false,
    requestTokenUsage: [],
  };
  state.byTurnId.set(turnId, created);
  return created;
}

/** total is thread-wide; last covers the newest model response. */
function codexTurnTokenUsageDelta(
  previous: CodexCumulativeTokenUsage | undefined,
  current: CodexCumulativeTokenUsage,
): CodexCumulativeTokenUsage | undefined {
  if (
    previous === undefined ||
    current.inputTokens < previous.inputTokens ||
    current.cachedInputTokens < previous.cachedInputTokens ||
    current.outputTokens < previous.outputTokens ||
    current.reasoningTokens < previous.reasoningTokens
  ) {
    return undefined;
  }
  return {
    inputTokens: current.inputTokens - previous.inputTokens,
    cachedInputTokens: current.cachedInputTokens - previous.cachedInputTokens,
    ...(current.cacheCreationTokens !== undefined &&
    previous.cacheCreationTokens !== undefined &&
    current.cacheCreationTokens >= previous.cacheCreationTokens
      ? { cacheCreationTokens: current.cacheCreationTokens - previous.cacheCreationTokens }
      : {}),
    outputTokens: current.outputTokens - previous.outputTokens,
    reasoningTokens: current.reasoningTokens - previous.reasoningTokens,
  };
}

function verifiedCodexRequestUsage(
  change: CodexCumulativeTokenUsage | undefined,
  last: CodexCumulativeTokenUsage,
): UsageTokenTotals | undefined {
  if (
    change === undefined ||
    change.inputTokens !== last.inputTokens ||
    change.cachedInputTokens !== last.cachedInputTokens ||
    change.cacheCreationTokens !== last.cacheCreationTokens ||
    change.outputTokens !== last.outputTokens ||
    change.reasoningTokens !== last.reasoningTokens
  ) {
    return undefined;
  }
  const cacheCreationTokens = last.cacheCreationTokens ?? 0;
  const uncachedInputTokens = last.inputTokens - last.cachedInputTokens - cacheCreationTokens;
  if (uncachedInputTokens < 0) return undefined;
  return {
    uncachedInputTokens,
    cachedInputTokens: last.cachedInputTokens,
    cacheCreationTokens,
    outputTokens: last.outputTokens,
    reasoningTokens: last.reasoningTokens,
  };
}

export function accumulateCodexTurnTokenUsage(
  state: CodexTurnTokenUsageState,
  turnId: string,
  usage: EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
): void {
  const omitCacheCreation = state.policy?.omitCacheCreation === true;
  const current = codexTokenUsageBreakdown(usage.total, omitCacheCreation);
  if (state.activeTurnId !== turnId) {
    // Every thread-wide total updates the baseline; late finished-turn updates do not count toward the live turn.
    state.baseline = current;
    return;
  }

  const accumulator = getCodexTurnAccumulator(state, turnId);
  const previous = state.baseline;
  const last = codexTokenUsageBreakdown(usage.last, omitCacheCreation);
  const cumulativeDelta = codexTurnTokenUsageDelta(previous, current);
  const delta = cumulativeDelta ?? last;
  state.baseline = current;

  if (
    delta.inputTokens > 0 ||
    delta.cachedInputTokens > 0 ||
    delta.outputTokens > 0 ||
    delta.reasoningTokens > 0
  ) {
    accumulator.observed = true;
    const speed = state.pricing?.speed ?? state.policy?.defaultUsageSpeed ?? null;
    accumulator.usageSpeed =
      accumulator.usageSpeed === undefined || accumulator.usageSpeed === speed ? speed : null;
    if (accumulator.requestTokenUsage !== null) {
      // The last response cannot explain a jump spanning multiple requests.
      const request = verifiedCodexRequestUsage(
        previous === undefined ? current : cumulativeDelta,
        last,
      );
      if (request === undefined) accumulator.requestTokenUsage = null;
      else accumulator.requestTokenUsage.push(request);
    }
  }
  accumulator.inputTokens += delta.inputTokens;
  accumulator.cachedInputTokens += delta.cachedInputTokens;
  accumulator.outputTokens += delta.outputTokens;
  accumulator.reasoningTokens += delta.reasoningTokens;
  if (delta.cacheCreationTokens === undefined) {
    accumulator.cacheCreationTokens = undefined;
  } else if (accumulator.cacheCreationTokens !== undefined) {
    accumulator.cacheCreationTokens += delta.cacheCreationTokens;
  }
}

/** `model` is the thread model Codex last reported, which a reroute replaces. */
export function completeCodexTurnTokenUsage(
  state: CodexTurnTokenUsageState,
  turnId: string,
  completed: boolean,
  model?: string,
  policyModel?: string,
): TurnTokenUsage {
  const usage = state.byTurnId.get(turnId);
  state.byTurnId.delete(turnId);
  if (state.activeTurnId === turnId) state.activeTurnId = undefined;
  const models = model === undefined ? {} : { models: [model] };
  if (!usage?.observed) {
    return {
      usageStatus: "unavailable",
      usageScope: "main_agent",
      hasSubagents: usage?.hasSubagents ?? false,
      ...models,
    };
  }

  const policy = state.policy;
  const omitZeroDetails = policy?.omitInferredZeroDetails === true;
  const cachedInputTokens = Math.min(usage.inputTokens, usage.cachedInputTokens);
  const reasoningTokens = Math.min(usage.outputTokens, usage.reasoningTokens);
  const includeCached = !omitZeroDetails || cachedInputTokens > 0;
  const includeCacheCreation =
    policy?.omitCacheCreation !== true && usage.cacheCreationTokens !== undefined;
  const includeReasoning =
    policy?.omitReasoningForModel?.(policyModel ?? model) !== true &&
    (!omitZeroDetails || reasoningTokens > 0);

  // Codex counts cache reads and writes inside inputTokens.
  return {
    usageStatus: completed ? "complete" : "partial",
    usageScope: "main_agent",
    inputTokens: usage.inputTokens,
    ...(includeCached ? { cachedInputTokens } : {}),
    ...(includeCacheCreation
      ? { cacheCreationTokens: Math.min(usage.inputTokens, usage.cacheCreationTokens!) }
      : {}),
    outputTokens: usage.outputTokens,
    ...(includeReasoning ? { reasoningTokens } : {}),
    hasSubagents: usage.hasSubagents,
    ...models,
  };
}
