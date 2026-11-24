import { describe, expect, it } from "vite-plus/test";
import {
  claudeLedgerDelta,
  claudeModelLedger,
  normalizeClaudeGatewayTurnTokenUsage,
  normalizeClaudeTurnTokenUsage,
} from "./ClaudeTurnTokenUsage.ts";
import {
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  getCodexTurnAccumulator,
  makeCodexTurnTokenUsageState,
} from "./CodexTurnTokenUsage.ts";

const breakdown = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
const update = (total: ReturnType<typeof breakdown>, last = total) => ({
  total,
  last,
  modelContextWindow: 200_000,
});

describe("billable native turn usage", () => {
  it("adds each Codex response once and excludes the prior resumed history", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    const first = update(breakdown(1010, 505, 102), breakdown(10, 5, 2));
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(
      state,
      "turn",
      update(breakdown(1030, 515, 108), breakdown(20, 10, 6)),
    );
    expect(completeCodexTurnTokenUsage(state, "turn", true)).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 30,
      cachedInputTokens: 15,
      outputTokens: 8,
      reasoningTokens: 0,
    });
  });

  it("keeps previous responses when compaction resets Codex cumulative counters", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 40, 20)));
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(20, 5, 3)));
    getCodexTurnAccumulator(state, "turn").hasSubagents = true;
    expect(completeCodexTurnTokenUsage(state, "turn", false)).toMatchObject({
      usageStatus: "partial",
      hasSubagents: true,
      inputTokens: 120,
      cachedInputTokens: 45,
      outputTokens: 23,
    });
  });

  it("does not bill late Codex updates against the next active turn", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "next";
    accumulateCodexTurnTokenUsage(state, "previous", update(breakdown(100, 10, 20)));
    accumulateCodexTurnTokenUsage(
      state,
      "next",
      update(breakdown(104, 12, 21), breakdown(4, 2, 1)),
    );
    expect(completeCodexTurnTokenUsage(state, "next", true)).toMatchObject({
      inputTokens: 4,
      outputTokens: 1,
    });
    expect(completeCodexTurnTokenUsage(state, "missing", false).usageStatus).toBe("unavailable");
  });

  it("counts Claude cached input inside total input and bounds thinking output", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 10,
            output_tokens: 20,
            output_tokens_details: { thinking_tokens: 25 },
          },
        },
        true,
        "completed",
      ),
    ).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: true,
      inputTokens: 150,
      cachedInputTokens: 40,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 20,
    });
  });

  it("does not turn a zeroed Claude crash result into a measured zero-cost turn", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "error_during_execution",
          usage: {
            input_tokens: 0,
            output_tokens: 0,
          },
        },
        false,
        "failed",
      ).usageStatus,
    ).toBe("unavailable");
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 4,
            output_tokens: 2,
          },
        },
        false,
        "interrupted",
      ),
    ).toMatchObject({ usageStatus: "partial", inputTokens: 4, outputTokens: 2 });
  });

  it.each(["failed", "interrupted", "completed"] as const)(
    "retains measured Claude steering usage as partial after %s without final usage",
    (status) => {
      expect(
        normalizeClaudeTurnTokenUsage(
          status === "completed" ? { subtype: "success" } : undefined,
          true,
          status,
          [
            { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20 },
            { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 3 },
          ],
        ),
      ).toEqual({
        usageStatus: "partial",
        usageScope: "main_agent",
        hasSubagents: true,
        inputTokens: 147,
        cachedInputTokens: 42,
        outputTokens: 23,
      });
    },
  );

  it.each([undefined, null, {}])(
    "keeps unavailable Claude usage unavailable without measured segments (%s)",
    (usage) => {
      expect(
        normalizeClaudeTurnTokenUsage({ subtype: "success", usage }, false, "completed")
          .usageStatus,
      ).toBe("unavailable");
    },
  );

  it("retains measured thinking tokens without a final result", () => {
    expect(
      normalizeClaudeTurnTokenUsage(undefined, false, "failed", [
        { input_tokens: 4, output_tokens: 3, output_tokens_details: { thinking_tokens: 2 } },
      ]),
    ).toMatchObject({
      usageStatus: "partial",
      inputTokens: 4,
      outputTokens: 3,
      reasoningTokens: 2,
    });
  });

  it.each([undefined, null])(
    "retains earlier cache counts when a steering segment reports %s",
    (cache) => {
      expect(
        normalizeClaudeTurnTokenUsage(undefined, false, "failed", [
          { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20 },
          { input_tokens: 5, cache_read_input_tokens: cache, output_tokens: 3 },
        ]),
      ).toMatchObject({
        usageStatus: "partial",
        inputTokens: 145,
        cachedInputTokens: 40,
        outputTokens: 23,
      });
    },
  );

  it.each(["cache_read_input_tokens", "cache_creation_input_tokens"])(
    "keeps Claude usage partial when the final %s is invalid",
    (field) => {
      expect(
        normalizeClaudeTurnTokenUsage(
          { subtype: "success", usage: { input_tokens: 5, output_tokens: 3, [field]: -1 } },
          false,
          "completed",
          [{ input_tokens: 100, output_tokens: 20, [field]: 40 }],
        ),
      ).toMatchObject({ usageStatus: "partial", inputTokens: 145, outputTokens: 23 });
    },
  );

  it("measures Claude ledger growth only from a known, nondecreasing baseline", () => {
    const ledger = (output: number) =>
      claudeModelLedger({ "claude-sonnet-4-6": { inputTokens: 100, outputTokens: output } });
    expect(claudeLedgerDelta(ledger(10), ledger(25))).toEqual({ inputTokens: 0, outputTokens: 15 });
    expect(claudeLedgerDelta(ledger(25), ledger(10))).toBeUndefined();
    expect(claudeLedgerDelta(undefined, ledger(10))).toBeUndefined();
    expect(claudeModelLedger({})).toBeUndefined();
  });

  it("adds Claude steering segments to the final measured result once", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 5, output_tokens: 3 } },
        false,
        "completed",
        [{ input_tokens: 4, output_tokens: 2 }],
      ),
    ).toMatchObject({ usageStatus: "complete", inputTokens: 9, outputTokens: 5 });
  });

  it.each([
    {
      name: "the next response sends no usage notification",
      next: undefined,
      input: 13,
      output: 5,
    },
    {
      name: "the next response omits measured cache and reasoning counters",
      next: update({ ...breakdown(30, 2, 9), reasoningOutputTokens: 1 }, breakdown(17, 0, 4)),
      input: 30,
      output: 9,
    },
  ])("keeps Codex gateway token coverage partial when $name", ({ next, input, output }) => {
    const state = makeCodexTurnTokenUsageState({});
    state.activeTurnId = "tool-loop";
    accumulateCodexTurnTokenUsage(
      state,
      "tool-loop",
      update({ ...breakdown(13, 2, 5), reasoningOutputTokens: 1 }),
    );
    if (next !== undefined) accumulateCodexTurnTokenUsage(state, "tool-loop", next);
    expect(completeCodexTurnTokenUsage(state, "tool-loop", true, "glm-5.3-flash")).toMatchObject({
      usageStatus: "partial",
      inputTokens: input,
      outputTokens: output,
      cachedInputTokens: 2,
      reasoningTokens: 1,
    });
  });

  it("leaves a placeholder Codex gateway input unknown when only output was observed", () => {
    const state = makeCodexTurnTokenUsageState({});
    state.activeTurnId = "output-only";
    accumulateCodexTurnTokenUsage(state, "output-only", update(breakdown(0, 0, 4)));
    expect(completeCodexTurnTokenUsage(state, "output-only", true)).toEqual({
      usageStatus: "partial",
      usageScope: "main_agent",
      hasSubagents: false,
      outputTokens: 4,
    });
  });

  it.each([
    {
      name: "an unmeasured steering segment",
      earlier: [{ input_tokens: 0, output_tokens: 0 }],
      final: { input_tokens: 14, cache_read_input_tokens: 2, output_tokens: 4 },
      requests: 1,
      expected: { inputTokens: 16, cachedInputTokens: 2, outputTokens: 4 },
    },
    {
      name: "a steering segment without a cache measurement",
      earlier: [{ input_tokens: 7, cache_read_input_tokens: 0, output_tokens: 3 }],
      final: { input_tokens: 14, cache_read_input_tokens: 2, output_tokens: 4 },
      requests: 1,
      expected: { inputTokens: 23, cachedInputTokens: 2, outputTokens: 7 },
    },
    {
      name: "an aggregate SDK result without response-level measurements",
      earlier: [],
      final: { input_tokens: 14, cache_read_input_tokens: 2, output_tokens: 4 },
      requests: 2,
      expected: { inputTokens: 16, cachedInputTokens: 2, outputTokens: 4 },
    },
  ])("keeps Claude gateway sums partial with $name", ({ earlier, final, requests, expected }) => {
    const result = { subtype: "success", num_turns: requests, usage: final } as const;
    expect(
      normalizeClaudeGatewayTurnTokenUsage({
        result,
        hasSubagents: false,
        status: "completed",
        earlierSegments: earlier.map((usage) => ({ usage, num_turns: 1 })),
      }),
    ).toMatchObject({ usageStatus: "partial", ...expected });
  });

  it("leaves a placeholder Claude gateway input unknown when only output was observed", () => {
    expect(
      normalizeClaudeGatewayTurnTokenUsage({
        result: {
          subtype: "success",
          num_turns: 1,
          usage: {
            input_tokens: 0,
            output_tokens: 4,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
        hasSubagents: false,
        status: "completed",
        earlierSegments: [],
      }),
    ).toEqual({
      usageStatus: "partial",
      usageScope: "main_agent",
      hasSubagents: false,
      outputTokens: 4,
    });
  });

  it("omits dropped cache writes and Codex-inferred zeros on gateway presets while keeping observed counts", () => {
    const policy = {
      omitReasoningForModel: (model: string | undefined) => model === "glm-5.3",
    };

    // Missing optional fields: Codex fills cached/cacheWrite/reasoning with 0; none may be invented.
    const omittedState = makeCodexTurnTokenUsageState(policy);
    omittedState.activeTurnId = "turn-omitted";
    accumulateCodexTurnTokenUsage(omittedState, "turn-omitted", {
      total: {
        totalTokens: 15,
        inputTokens: 12,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 3,
        reasoningOutputTokens: 0,
      },
      last: {
        totalTokens: 15,
        inputTokens: 12,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 3,
        reasoningOutputTokens: 0,
      },
      modelContextWindow: 1_000_000,
    });
    expect(completeCodexTurnTokenUsage(omittedState, "turn-omitted", true, "glm-5.3")).toEqual({
      usageStatus: "partial",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 12,
      outputTokens: 3,
      models: ["glm-5.3"],
    });

    // Two-request tool loop on glm-5.3-flash with observed cache read + reasoning, plus duplicate replay.
    const flashState = makeCodexTurnTokenUsageState(policy);
    flashState.activeTurnId = "turn-flash";
    const round1 = {
      total: {
        totalTokens: 18,
        inputTokens: 13,
        cachedInputTokens: 2,
        cacheWriteInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      },
      last: {
        totalTokens: 18,
        inputTokens: 13,
        cachedInputTokens: 2,
        cacheWriteInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      },
      modelContextWindow: 1_000_000,
    };
    const round2 = {
      total: {
        totalTokens: 39,
        inputTokens: 30,
        cachedInputTokens: 4,
        cacheWriteInputTokens: 0,
        outputTokens: 9,
        reasoningOutputTokens: 2,
      },
      last: {
        totalTokens: 21,
        inputTokens: 17,
        cachedInputTokens: 2,
        cacheWriteInputTokens: 0,
        outputTokens: 4,
        reasoningOutputTokens: 1,
      },
      modelContextWindow: 1_000_000,
    };
    accumulateCodexTurnTokenUsage(flashState, "turn-flash", round1);
    accumulateCodexTurnTokenUsage(flashState, "turn-flash", round1);
    accumulateCodexTurnTokenUsage(flashState, "turn-flash", round2);
    expect(completeCodexTurnTokenUsage(flashState, "turn-flash", true, "glm-5.3-flash")).toEqual({
      usageStatus: "partial",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 30,
      cachedInputTokens: 4,
      outputTokens: 9,
      reasoningTokens: 2,
      models: ["glm-5.3-flash"],
    });
  });

  it("treats placeholder-zero Claude gateway turns as unavailable and omits unsupported wire counters", () => {
    expect(
      normalizeClaudeGatewayTurnTokenUsage({
        result: {
          subtype: "success",
          num_turns: 1,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
        hasSubagents: false,
        status: "completed",
        earlierSegments: [],
      }),
    ).toEqual({
      usageStatus: "unavailable",
      usageScope: "main_agent",
      hasSubagents: false,
    });

    expect(
      normalizeClaudeGatewayTurnTokenUsage({
        result: {
          subtype: "success",
          num_turns: 1,
          usage: {
            input_tokens: 26,
            cache_read_input_tokens: 4,
            cache_creation_input_tokens: 0,
            output_tokens: 9,
            output_tokens_details: { thinking_tokens: 2 },
          },
        },
        hasSubagents: false,
        status: "completed",
        earlierSegments: [],
        rootModels: new Set(["glm-5.3-flash"]),
        omitCacheCreation: true,
      }),
    ).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      models: ["glm-5.3-flash"],
      inputTokens: 30,
      cachedInputTokens: 4,
      outputTokens: 9,
    });
  });
});
