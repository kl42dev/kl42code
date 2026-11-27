import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeTurnState, TurnTokenUsage } from "@t3tools/contracts";

function finiteNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

const BILLED_USAGE_FIELDS = [
  "input_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
] as const;

function addKnownCount(finalCount: unknown, earlierCounts: ReadonlyArray<unknown>): unknown {
  const counts = [finalCount, ...earlierCounts]
    .map(finiteNonNegativeInteger)
    .filter((count) => count !== undefined);
  return counts.length === 0 ? finalCount : counts.reduce((sum, count) => sum + count, 0);
}

// Steering aborts the current segment; each SDK result reports only that segment's usage.
function withEarlierSegmentUsage(
  usage: Record<string, unknown>,
  earlierSegmentUsage: ReadonlyArray<unknown>,
): Record<string, unknown> {
  if (earlierSegmentUsage.length === 0) return usage;
  const segments = earlierSegmentUsage.map((segment) => (segment ?? {}) as Record<string, unknown>);
  const total = { ...usage };
  for (const field of BILLED_USAGE_FIELDS) {
    total[field] = addKnownCount(
      usage[field],
      segments.map((segment) => segment[field]),
    );
  }
  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  total.output_tokens_details = {
    ...outputDetails,
    thinking_tokens: addKnownCount(
      outputDetails?.thinking_tokens,
      segments.map(
        (segment) =>
          (segment.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens,
      ),
    ),
  };
  return total;
}

/** Per-model totals from the SDK's `modelUsage`, which grows for the life of one CLI process. */
export type ClaudeModelLedger = ReadonlyMap<
  string,
  { readonly input: number; readonly output: number }
>;

export interface ClaudeLedgerUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Unknown when absent or empty: a process that did model work never reports an empty ledger. */
export function claudeModelLedger(modelUsage: unknown): ClaudeModelLedger | undefined {
  if (typeof modelUsage !== "object" || modelUsage === null) return undefined;
  if (Object.keys(modelUsage).length === 0) return undefined;
  const ledger = new Map<string, { readonly input: number; readonly output: number }>();
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const fields = (entry ?? {}) as Record<string, unknown>;
    const input = finiteNonNegativeInteger(fields.inputTokens);
    const output = finiteNonNegativeInteger(fields.outputTokens);
    if (input === undefined || output === undefined) return undefined;
    const cacheRead = finiteNonNegativeInteger(fields.cacheReadInputTokens) ?? 0;
    const cacheWrite = finiteNonNegativeInteger(fields.cacheCreationInputTokens) ?? 0;
    ledger.set(model, { input: input + cacheRead + cacheWrite, output });
  }
  return ledger;
}

/** The window each model in the SDK's `modelUsage` is measured against, as Claude Code resolved it. */
export function claudeReportedContextWindows(modelUsage: unknown): ReadonlyMap<string, number> {
  const windows = new Map<string, number>();
  if (typeof modelUsage !== "object" || modelUsage === null) return windows;
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const window = finiteNonNegativeInteger(
      (entry as Record<string, unknown> | null)?.contextWindow,
    );
    if (window !== undefined && window > 0) windows.set(model, window);
  }
  return windows;
}

/** Ledger growth since `previous`. Unknown without a baseline or when a counter goes backwards. */
export function claudeLedgerDelta(
  previous: ClaudeModelLedger | undefined,
  current: ClaudeModelLedger | undefined,
): ClaudeLedgerUsage | undefined {
  if (previous === undefined || current === undefined) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const [model, before] of previous) {
    const after = current.get(model);
    if (after === undefined || after.input < before.input || after.output < before.output) {
      return undefined;
    }
  }
  for (const [model, after] of current) {
    const before = previous.get(model);
    inputTokens += after.input - (before?.input ?? 0);
    outputTokens += after.output - (before?.output ?? 0);
  }
  return { inputTokens, outputTokens };
}

export function addClaudeLedgerUsage(
  left: ClaudeLedgerUsage | undefined,
  right: ClaudeLedgerUsage | undefined,
): ClaudeLedgerUsage | undefined {
  return left === undefined || right === undefined
    ? undefined
    : {
        inputTokens: left.inputTokens + right.inputTokens,
        outputTokens: left.outputTokens + right.outputTokens,
      };
}

export interface ClaudeTurnObservations {
  // Models on the turn's root assistant messages.
  readonly rootModels?: ReadonlySet<string>;
  // Ledger growth across every result this turn consumed, including steered segments.
  readonly ledger?: ClaudeLedgerUsage | undefined;
}

export function normalizeClaudeTurnTokenUsage(
  result:
    | {
        readonly subtype: SDKResultMessage["subtype"];
        readonly usage?: unknown;
        readonly local_command?: unknown;
      }
    | undefined,
  hasSubagents: boolean,
  terminalStatus: RuntimeTurnState,
  earlierSegmentUsage: ReadonlyArray<unknown> = [],
  observed: ClaudeTurnObservations = {},
): TurnTokenUsage {
  const observedFields = {
    ...(observed.rootModels !== undefined && observed.rootModels.size > 0
      ? { models: [...observed.rootModels] }
      : {}),
    ...(typeof result?.local_command === "string" && result.local_command.length > 0
      ? { localCommand: true }
      : {}),
  };
  const finalUsage = result?.usage as Record<string, unknown> | undefined;
  const usage = withEarlierSegmentUsage(finalUsage ?? {}, earlierSegmentUsage);
  const uncachedInputTokens = finiteNonNegativeInteger(usage.input_tokens);
  const cachedInputTokens = finiteNonNegativeInteger(usage.cache_read_input_tokens);
  const cacheCreationTokens = finiteNonNegativeInteger(usage.cache_creation_input_tokens);
  const rawOutputTokens = finiteNonNegativeInteger(usage.output_tokens);
  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  const thinkingTokens = finiteNonNegativeInteger(outputDetails?.thinking_tokens);
  const cachedInputContribution = usage.cache_read_input_tokens == null ? 0 : cachedInputTokens;
  const cacheCreationContribution =
    usage.cache_creation_input_tokens == null ? 0 : cacheCreationTokens;
  const inputTokens =
    uncachedInputTokens !== undefined &&
    cachedInputContribution !== undefined &&
    cacheCreationContribution !== undefined
      ? uncachedInputTokens + cachedInputContribution + cacheCreationContribution
      : undefined;
  const hasKnownUsage =
    uncachedInputTokens !== undefined ||
    cachedInputTokens !== undefined ||
    cacheCreationTokens !== undefined ||
    rawOutputTokens !== undefined;
  const hasPositiveUsage =
    (uncachedInputTokens ?? 0) +
      (cachedInputTokens ?? 0) +
      (cacheCreationTokens ?? 0) +
      (rawOutputTokens ?? 0) >
    0;

  if (!hasKnownUsage || (result?.subtype !== "success" && !hasPositiveUsage)) {
    return {
      usageStatus: "unavailable",
      usageScope: "main_agent",
      hasSubagents,
      ...observedFields,
    };
  }

  // The result omits subagent and compaction work that the process-wide ledger records.
  const otherUsage =
    observed.ledger !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    observed.ledger.inputTokens >= inputTokens &&
    observed.ledger.outputTokens >= rawOutputTokens
      ? {
          inputTokens: observed.ledger.inputTokens - inputTokens,
          outputTokens: observed.ledger.outputTokens - rawOutputTokens,
        }
      : undefined;
  const commonUsage = {
    ...observedFields,
    ...(otherUsage === undefined ? {} : { otherUsage }),
    usageScope: "main_agent",
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(thinkingTokens !== undefined && rawOutputTokens !== undefined
      ? { reasoningTokens: Math.min(rawOutputTokens, thinkingTokens) }
      : {}),
    hasSubagents,
  } as const;
  if (
    terminalStatus === "completed" &&
    result?.subtype === "success" &&
    finiteNonNegativeInteger(finalUsage?.input_tokens) !== undefined &&
    finiteNonNegativeInteger(finalUsage?.output_tokens) !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    BILLED_USAGE_FIELDS.every(
      (field) =>
        finalUsage?.[field] == null || finiteNonNegativeInteger(finalUsage[field]) !== undefined,
    )
  ) {
    return {
      ...commonUsage,
      usageStatus: "complete",
      inputTokens,
      outputTokens: rawOutputTokens,
    };
  }
  return {
    ...commonUsage,
    usageStatus: "partial",
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(rawOutputTokens !== undefined ? { outputTokens: rawOutputTokens } : {}),
  };
}

export interface ClaudeUsageSegment {
  readonly usage: unknown;
  readonly num_turns: number;
  readonly subtype?: SDKResultMessage["subtype"];
  readonly local_command?: unknown;
  readonly responses?: ReadonlyArray<ClaudeGatewayResponseUsage>;
}

type ClaudeUsageField = (typeof BILLED_USAGE_FIELDS)[number];

interface ClaudeGatewayResponseUsage {
  readonly usage: Partial<Record<ClaudeUsageField, number>>;
  readonly completed: boolean;
}

export type ClaudeGatewayResponses = Map<string, ClaudeGatewayResponseUsage | null>;

function gatewayCounter(usage: unknown, field: ClaudeUsageField) {
  const count = (usage as Record<string, unknown> | undefined)?.[field];
  // The SDK uses zero for missing observations, including the message_start placeholder.
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

export function recordClaudeGatewayResponse(
  responses: ClaudeGatewayResponses | undefined,
  messageId: string,
  usage: unknown,
  completed: boolean,
) {
  if (responses === undefined) return;
  const previous = responses.get(messageId);
  // Null marks a response already assigned to an earlier steering segment.
  if (previous === null) return;
  const counts = { ...previous?.usage };
  for (const field of BILLED_USAGE_FIELDS) {
    const count = gatewayCounter(usage, field);
    if (count !== undefined) counts[field] = count;
  }
  responses.set(messageId, { usage: counts, completed: completed || previous?.completed === true });
}

export function finishClaudeUsageSegment(
  responses: ClaudeGatewayResponses | undefined,
  result: SDKResultMessage | undefined,
): ClaudeUsageSegment {
  const observations: ClaudeGatewayResponseUsage[] = [];
  if (responses !== undefined) {
    for (const [id, response] of responses) {
      if (response === null) continue;
      observations.push(response);
      responses.set(id, null);
    }
  }
  return {
    usage: result?.usage,
    num_turns: result?.num_turns ?? 0,
    ...(result === undefined ? {} : { subtype: result.subtype }),
    ...(result?.subtype === "success" ? { local_command: result.local_command } : {}),
    ...(observations.length === 0 ? {} : { responses: observations }),
  };
}

function gatewaySegmentMeasurements(segment: ClaudeUsageSegment | undefined) {
  const completed = segment?.responses?.filter((response) => response.completed) ?? [];
  if (completed.length === 0) {
    return {
      samples: [segment?.usage],
      complete: segment?.responses === undefined && segment?.num_turns === 1,
    };
  }
  return {
    samples: completed.map((response) => response.usage),
    complete:
      completed.length === segment?.responses?.length && completed.length === segment.num_turns,
  };
}

function sumGatewayCounter(samples: ReadonlyArray<unknown>, field: ClaudeUsageField) {
  let value: number | undefined;
  let measured = 0;
  for (const sample of samples) {
    const count = gatewayCounter(sample, field);
    if (count === undefined) continue;
    value = (value ?? 0) + count;
    measured++;
  }
  return { value, complete: measured === samples.length };
}

export function normalizeClaudeGatewayTurnTokenUsage(input: {
  readonly result: ClaudeUsageSegment | undefined;
  readonly earlierSegments: ReadonlyArray<ClaudeUsageSegment>;
  readonly rootModels?: ReadonlySet<string>;
  readonly ledger?: ClaudeLedgerUsage | undefined;
  readonly omitCacheCreation?: boolean;
  readonly hasSubagents: boolean;
  readonly status: RuntimeTurnState;
}): TurnTokenUsage {
  const measurements = [...input.earlierSegments, input.result].map(gatewaySegmentMeasurements);
  const samples = measurements.flatMap((measurement) => measurement.samples);
  const uncached = sumGatewayCounter(samples, "input_tokens");
  const cached = sumGatewayCounter(samples, "cache_read_input_tokens");
  const written = input.omitCacheCreation
    ? undefined
    : sumGatewayCounter(samples, "cache_creation_input_tokens");
  const output = sumGatewayCounter(samples, "output_tokens");
  const inputTokens =
    uncached.value === undefined && cached.value === undefined && written?.value === undefined
      ? undefined
      : (uncached.value ?? 0) + (cached.value ?? 0) + (written?.value ?? 0);
  const common = {
    ...(input.rootModels?.size ? { models: [...input.rootModels] } : {}),
    ...(typeof input.result?.local_command === "string" && input.result.local_command.length > 0
      ? { localCommand: true }
      : {}),
    usageScope: "main_agent",
    hasSubagents: input.hasSubagents,
    ...(cached.value === undefined ? {} : { cachedInputTokens: cached.value }),
    ...(written?.value === undefined ? {} : { cacheCreationTokens: written.value }),
  } as const;
  if (inputTokens === undefined && output.value === undefined) {
    return { ...common, usageStatus: "unavailable" };
  }
  if (
    input.status === "completed" &&
    input.result?.subtype === "success" &&
    measurements.every((measurement) => measurement.complete) &&
    uncached.complete &&
    output.complete &&
    (cached.value === undefined || cached.complete) &&
    (written?.value === undefined || written.complete) &&
    inputTokens !== undefined &&
    output.value !== undefined
  ) {
    const otherUsage =
      input.ledger !== undefined &&
      input.ledger.inputTokens >= inputTokens &&
      input.ledger.outputTokens >= output.value
        ? {
            inputTokens: input.ledger.inputTokens - inputTokens,
            outputTokens: input.ledger.outputTokens - output.value,
          }
        : undefined;
    return {
      ...common,
      usageStatus: "complete",
      inputTokens,
      outputTokens: output.value,
      ...(otherUsage === undefined ? {} : { otherUsage }),
    };
  }
  return {
    ...common,
    usageStatus: "partial",
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(output.value === undefined ? {} : { outputTokens: output.value }),
  };
}
