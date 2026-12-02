import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  TurnItemId,
  ContextPolicyBinding,
  type ContextPolicyCapability,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ServerProviderCapabilities,
  type ThreadUsageTotals,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  agentPanelCompactionBlocked,
  classifyContextPolicyCommandError,
  contextPolicyBoundsForScale,
  convertContextPointUnit,
  formatContextPointForInput,
  formatProjectCheckoutLabels,
  parseContextPointInput,
  projectContextPolicyFitPreviews,
  readStoredProjectContextPolicy,
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
  selectAgentPanelCompaction,
  selectAgentPanelThreadCosts,
  selectContextMeterMarkers,
  validateProjectContextPolicyDraft,
  validateThreadContextPolicyDraft,
  type AgentPanelConfig,
} from "./agentPanel.ts";
import {
  CUSTOM_THRESHOLD_SWITCH_HELP,
  describeContextPointParseError,
  describeContextPolicyValidationError,
  formatAgentPanelCosts,
  formatContextPoint,
  formatSavedContextPolicy,
  presentAgentPanel,
  presentContextPolicy,
} from "./agentPanelCopy.ts";
import { v2Now, v2Projection } from "./orchestrationV2TestFixtures.ts";
import {
  initialThreadTasksState,
  reduceThreadTasks,
  selectThreadTasks,
  type ThreadTasksState,
} from "./threadTasks.ts";
import { threadTasksFixtures } from "./threadTasks.test-fixtures.ts";

const encodeContextPolicyBinding = Schema.encodeSync(ContextPolicyBinding);
const decodeLegacyContextPolicyBinding = Schema.decodeSync(
  ContextPolicyBinding.mapFields(({ claudeLaunch: _launch, ...fields }) => fields),
);

const activeInstance = ProviderInstanceId.make("codex-work");
const previousInstance = v2Projection.thread.providerInstanceId;
const activeThreadId = ProviderThreadId.make("active");
const retiredThreadId = ProviderThreadId.make("retired");
const startedAt = DateTime.makeUnsafe("2026-06-20T00:01:00Z");
const completedAt = DateTime.makeUnsafe("2026-06-20T00:01:04Z");
const selection = { instanceId: activeInstance, model: "gpt-5.4" };
const providerThread: OrchestrationV2ProviderThread = {
  id: activeThreadId,
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: activeInstance,
  providerSessionId: null,
  appThreadId: v2Projection.thread.id,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("codex"),
    nativeId: "native-work",
    strength: "strong",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 2,
  lastRunOrdinal: 2,
  handoffIds: [],
  forkedFrom: null,
  createdAt: v2Now,
  updatedAt: startedAt,
  nativeMetadata: { modelSelection: { ...selection, options: [{ id: "effort", value: "high" }] } },
};
const retiredThread: OrchestrationV2ProviderThread = {
  ...providerThread,
  id: retiredThreadId,
  providerInstanceId: previousInstance,
  nativeThreadRef: null,
};
const config: AgentPanelConfig = {
  environment: { capabilities: { threadUsageTotals: true } },
  providers: [
    {
      instanceId: activeInstance,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Work Codex",
      models: [],
      auth: { status: "authenticated", label: "Work account" },
      capabilities: {
        context: { usageReporting: "live", manualCompaction: true },
        usage: { tokens: { input: true, output: true, cacheWrite: false } },
      },
    },
    {
      instanceId: previousInstance,
      driver: ProviderDriverKind.make("codex"),
      models: [],
      auth: { status: "authenticated", label: "Personal account" },
      capabilities: { context: { usageReporting: "none", manualCompaction: false } },
    },
  ],
};

const projection: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  thread: { ...v2Projection.thread, activeProviderThreadId: activeThreadId },
  providerThreads: [retiredThread, providerThread],
};

const finishedTurn: OrchestrationV2ProviderTurn = {
  id: ProviderTurnId.make("finished"),
  providerThreadId: activeThreadId,
  nodeId: NodeId.make("root"),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status: "failed",
  startedAt,
  completedAt,
  turnTokenUsage: {
    usageScope: "main_agent",
    usageStatus: "partial",
    hasSubagents: false,
    inputTokens: 0,
  },
  cost: { amount: 0, currency: "USD", source: "providerReported" },
};

function select(
  detail: OrchestrationV2ThreadProjection | null,
  serverConfig: AgentPanelConfig | null = config,
) {
  return selectAgentPanel({
    projection: detail,
    shell: null,
    config: serverConfig,
    projectPath: "/work/project",
    environmentLabel: "Remote Studio",
  });
}

describe("selectAgentPanelCompaction", () => {
  const panel = selectAgentPanel({
    config,
    projection,
    shell: null,
    projectPath: null,
    environmentLabel: "Work",
  });
  const ready = {
    sendUnavailable: false,
    runActive: false,
    awaitingInput: false,
    freshSessionPending: false,
    queueHeld: false,
    hasQueuedRuns: false,
  };

  it("enables compaction for a writable, idle session with the current model selected", () => {
    expect(selectAgentPanelCompaction(panel, selection, agentPanelCompactionBlocked(ready))).toBe(
      "enabled",
    );
    expect(selectAgentPanelCompaction(panel, { ...selection, model: "other" }, false)).toBe(
      "disabled",
    );
  });

  it.each([
    "sendUnavailable",
    "runActive",
    "awaitingInput",
    "freshSessionPending",
    "queueHeld",
    "hasQueuedRuns",
    "recoveryBlocked",
  ] as const)("disables compaction when %s", (blocker) => {
    const blocked = agentPanelCompactionBlocked({ ...ready, [blocker]: true });
    expect(selectAgentPanelCompaction(panel, selection, blocked)).toBe("disabled");
  });
});

describe("selectAgentPanel", () => {
  it("keeps the session and observed measurements when the thread is read through a link", () => {
    const panel = selectAgentPanel({
      connection: "linked",
      environmentLabel: "Linked Studio",
      projection: {
        ...projection,
        providerTurns: [
          {
            ...finishedTurn,
            tokenUsage: {
              usedTokens: 50,
              maxTokens: 100,
              updatedAt: DateTime.formatIso(completedAt),
            },
          },
        ],
        usageTotals: { inputTokens: 210, costs: [finishedTurn.cost!] },
      },
    });
    expect(panel?.session).toMatchObject({
      environment: "Linked Studio",
      model: { kind: "known", value: selection.model },
      nativeSessionId: { kind: "known", value: "native-work" },
      account: { kind: "unknown" },
      limits: undefined,
    });
    expect(panel?.context).toMatchObject({
      window: { kind: "known", value: { usedTokens: 50, maxTokens: 100 } },
      manualCompaction: false,
    });
    expect(panel?.stats).toMatchObject({
      totals: {
        tokens: expect.arrayContaining([
          { key: "input", measurement: { kind: "known", value: 210 } },
        ]),
        cost: { kind: "known", value: [finishedTurn.cost] },
      },
      lastTurn: {
        tokens: expect.arrayContaining([
          { key: "input", measurement: { kind: "known", value: 0 } },
        ]),
        cost: { kind: "known", value: [finishedTurn.cost] },
      },
    });
  });

  it("uses the active native session and its provider account during a provider switch", () => {
    expect(select(projection, config)?.session).toMatchObject({
      title: "Thread",
      projectPath: "/work/project",
      environment: "Remote Studio",
      providerName: "Work Codex",
      instanceId: activeInstance,
      account: { kind: "known", value: "Work account" },
      status: { kind: "known", value: "idle" },
      nativeSessionId: { kind: "known", value: "native-work" },
      model: { kind: "known", value: "gpt-5.4" },
      options: [{ id: "effort", label: "effort", value: "high" }],
    });
    expect(select(projection)?.context.manualCompaction).toBe(true);
  });

  it("keeps context scoped to the active conversation, including completed compaction", () => {
    const compaction = {
      id: TurnItemId.make("compact-current"),
      type: "compaction",
      status: "completed",
      driver: ProviderDriverKind.make("codex"),
      threadId: projection.thread.id,
      runId: null,
      nodeId: null,
      providerThreadId: activeThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      title: null,
      startedAt,
      completedAt,
      updatedAt: completedAt,
      beforeTokenCount: 88,
      afterTokenCount: 0,
    } satisfies OrchestrationV2TurnItem;
    const panel = select({
      ...projection,
      providerTurns: [
        {
          ...finishedTurn,
          tokenUsage: {
            usedTokens: 88,
            maxTokens: 100,
            autoCompactThreshold: 90,
            updatedAt: DateTime.formatIso(startedAt),
          },
        },
        {
          ...finishedTurn,
          id: ProviderTurnId.make("earlier"),
          providerThreadId: retiredThreadId,
          tokenUsage: {
            usedTokens: 999,
            maxTokens: 1000,
            updatedAt: DateTime.formatIso(completedAt),
          },
        },
      ],
      visibleTurnItems: [
        {
          item: compaction,
          position: 0,
          visibility: "local",
          sourceThreadId: projection.thread.id,
          sourceItemId: compaction.id,
        },
        {
          item: { ...compaction, providerThreadId: retiredThreadId, afterTokenCount: 50 },
          position: 1,
          visibility: "local",
          sourceThreadId: projection.thread.id,
          sourceItemId: TurnItemId.make("compact-retired"),
        },
      ],
    });
    expect(panel?.context).toMatchObject({
      window: { kind: "known", value: { usedTokens: 0, maxTokens: 100, usedPercentage: 0 } },
      autoCompactThreshold: 90,
      lastCompaction: {
        kind: "known",
        value: { at: DateTime.formatIso(completedAt), before: 88, after: 0 },
      },
    });
  });

  it("keeps the last settled turn distinct from in-flight work and threads' recorded totals", () => {
    const panel = select({
      ...projection,
      providerTurns: [
        {
          ...finishedTurn,
          id: ProviderTurnId.make("retired-higher-ordinal"),
          providerThreadId: retiredThreadId,
          ordinal: 8,
          completedAt: startedAt,
        },
        finishedTurn,
        {
          ...finishedTurn,
          id: ProviderTurnId.make("running"),
          ordinal: 2,
          status: "running",
          startedAt: completedAt,
          completedAt: null,
        },
      ],
      usageTotals: {
        inputTokens: 210,
        costs: [
          { amount: 0.001, currency: "USD", source: "mixed" },
          { amount: 0.1, currency: "EUR", source: "providerReported" },
        ],
      },
    });
    expect(panel?.stats).toMatchObject({
      lastTurn: {
        tokens: expect.arrayContaining([
          { key: "input", measurement: { kind: "known", value: 0 } },
          { key: "output", measurement: { kind: "unknown" } },
          { key: "cacheWrite", measurement: { kind: "unsupported" } },
        ]),
        usageStatus: "partial",
        cost: { kind: "known", value: [finishedTurn.cost] },
        duration: { kind: "known", value: 4000 },
      },
      totals: {
        tokens: expect.arrayContaining([
          { key: "input", measurement: { kind: "known", value: 210 } },
          { key: "cacheWrite", measurement: { kind: "unknown" } },
        ]),
        cost: {
          kind: "known",
          value: [
            { amount: 0.001, currency: "USD", source: "mixed" },
            { amount: 0.1, currency: "EUR", source: "providerReported" },
          ],
        },
      },
    });
  });

  it("keeps a limit window readable when its optional reset time is invalid", () => {
    const [provider] = config.providers;
    const panel = select(projection, {
      ...config,
      providers: [
        {
          ...provider!,
          usageLimits: {
            checkedAt: DateTime.formatIso(v2Now),
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 30,
                resetsAt: "invalid",
              },
            ],
          },
        },
      ],
    })!;
    expect(presentAgentPanel(panel, "en", mFallback).sessionRows).toContainEqual({
      id: "limit:weekly",
      label: "Weekly",
      value: "70% left",
    });
  });

  const recordedCosts = {
    costs: [
      { amount: 0.1256789, currency: "EUR", source: "modelPriced" },
      { amount: 0, currency: "USD", source: "providerReported" },
    ],
  } satisfies ThreadUsageTotals;
  it.each([
    {
      name: "some finished turns have unknown cost",
      totals: { ...recordedCosts, hasUnpricedTurns: true },
      value: "At least 0.125678 EUR · Estimated by T3\nAt least 0 USD · Reported by the provider",
      note: "Cost is unknown for some finished turns.",
    },
    {
      name: "every included turn has a cost",
      totals: { ...recordedCosts, hasUnpricedTurns: false },
      value: "0.125679 EUR · Estimated by T3\n0 USD · Reported by the provider",
      note: "Cost is available for every included turn.",
    },
    {
      name: "the server does not state coverage",
      totals: recordedCosts,
      value: "0.125679 EUR · Estimated by T3\n0 USD · Reported by the provider",
      note: null,
    },
    {
      name: "all costs are unknown",
      totals: { hasUnpricedTurns: true },
      value: "Unknown",
      note: "Cost is unknown for some finished turns.",
    },
    {
      name: "the totals were cleared",
      totals: {},
      value: "Unknown",
      note: null,
    },
    {
      name: "coverage is declared without a recorded cost",
      totals: { hasUnpricedTurns: false },
      value: "Unknown",
      note: null,
    },
  ])("describes recorded costs when $name", ({ totals, value, note }) => {
    const panel = select({ ...projection, usageTotals: totals })!;
    const { statsRows, statsNotes } = presentAgentPanel(panel, "en", mFallback);
    expect(statsRows.find(({ id }) => id === "cost")?.total).toBe(value);
    expect(statsNotes).toEqual([
      "Totals cover recorded measurements. Input includes cache tokens and output includes reasoning tokens.",
      ...(note === null ? [] : [note]),
    ]);
  });

  it.each([
    { name: "no capabilities record", capabilities: undefined },
    { name: "omitted capabilities groups", capabilities: {} },
    {
      name: "a cost declaration with no token group",
      capabilities: { usage: { costSource: "provider-reported" } },
    },
    {
      name: "legacy unknown skill markers",
      capabilities: { skills: { projectRoots: "unknown", nativeDisable: "unknown" } },
    },
  ] satisfies Array<{
    name: string;
    capabilities: ServerProviderCapabilities | undefined;
  }>)("treats missing ACP context and tokens as unknown with $name", ({ capabilities }) => {
    const [provider] = config.providers;
    const { capabilities: _previous, ...configuredProvider } = provider!;
    const driver = ProviderDriverKind.make("acpRegistry");
    const panel = select(
      { ...projection, providerThreads: [{ ...providerThread, driver, nativeThreadRef: null }] },
      {
        ...config,
        providers: [
          {
            ...configuredProvider,
            driver,
            ...(capabilities === undefined ? {} : { capabilities }),
          },
        ],
      },
    );
    expect(panel?.context.window).toEqual({ kind: "unknown" });
    expect(panel?.context.manualCompaction).toBe(false);
    expect(panel?.stats.totals.tokens.find(({ key }) => key === "input")?.measurement).toEqual({
      kind: "unknown",
    });
  });

  it.each([
    { name: "older environment", serverConfig: null, context: "unknown" },
    { name: "explicit lack of context reporting", serverConfig: config, context: "unsupported" },
  ])("preserves unavailable measurements for $name", ({ serverConfig, context }) => {
    const panel = select(
      {
        ...v2Projection,
        providerTurns: [finishedTurn],
        usageTotals: { inputTokens: 42 },
      },
      serverConfig,
    );
    expect(panel?.context.window.kind).toBe(context);
    expect(panel?.context.manualCompaction).toBe(false);
    expect(panel?.stats.totals.tokens.find(({ key }) => key === "input")?.measurement.kind).toBe(
      serverConfig === null ? "unknown" : "known",
    );
    expect(panel?.stats.lastTurn.tokens.find(({ key }) => key === "input")?.measurement.kind).toBe(
      serverConfig === null ? "unknown" : "known",
    );
  });

  it("presents gateway preset capabilities, tokens and a subscription note", () => {
    const gatewayInstance = ProviderInstanceId.make("model-gateway-codex-kimi");
    const gatewaySelection = { instanceId: gatewayInstance, model: "kimi-k3.1-pro" };
    const gatewayProviderThread: OrchestrationV2ProviderThread = {
      ...providerThread,
      providerInstanceId: gatewayInstance,
    };
    const gatewayProvider = {
      ...config.providers[0]!,
      instanceId: gatewayInstance,
      displayName: "Codex · Kimi",
      gatewayStatus: {
        preset: "kimi" as const,
        keyConfigured: true,
        readiness: "ready" as const,
      },
      models: [
        {
          slug: "kimi-k3.1-pro",
          name: "Kimi K3.1 Pro",
          isCustom: false,
          isDefault: true,
          capabilities: { optionDescriptors: [] },
        },
      ],
      capabilities: {
        context: {
          usageReporting: "live" as const,
          manualCompaction: false,
          autoCompaction: { mode: "native" as const },
        },
        usage: {
          tokens: {
            input: true,
            output: true,
            cacheRead: true,
            cacheWrite: false,
            reasoning: false,
          },
          costSource: "none" as const,
        },
      },
    };
    const gatewayConfig: AgentPanelConfig = {
      ...config,
      providers: [gatewayProvider],
    };
    const { cost: _fixtureCost, ...finishedWithoutCost } = finishedTurn;
    const gatewayTurn: OrchestrationV2ProviderTurn = {
      ...finishedWithoutCost,
      model: "kimi-k3.1-pro",
      turnTokenUsage: {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 1200,
        cachedInputTokens: 400,
        outputTokens: 300,
      },
    };
    const baseGatewayProjection: OrchestrationV2ThreadProjection = {
      ...projection,
      thread: {
        ...projection.thread,
        providerInstanceId: gatewayInstance,
        modelSelection: gatewaySelection,
      },
      providerThreads: [gatewayProviderThread],
      providerTurns: [gatewayTurn],
      usageTotals: {
        inputTokens: 1200,
        cachedInputTokens: 400,
        outputTokens: 300,
        hasUnpricedTurns: false,
      },
    };

    const unpricedPanel = selectAgentPanel({
      shell: {
        title: "Gateway thread",
        modelSelection: gatewaySelection,
        activeProviderThreadId: activeThreadId,
        pendingBackgroundTasks: [],
        providerInstanceHistory: [gatewayInstance],
      },
      projection: baseGatewayProjection,
      config: gatewayConfig,
      projectPath: "/repo",
      environmentLabel: "This machine",
    })!;
    expect(unpricedPanel.context.manualCompaction).toBe(false);
    const unpricedPresented = presentAgentPanel(unpricedPanel, "en", mFallback);
    expect(unpricedPresented.statsRows.find(({ id }) => id === "cacheWrite")).toMatchObject({
      total: "Not supported by this provider",
      last: "Not supported by this provider",
    });
    expect(unpricedPresented.statsRows.find(({ id }) => id === "reasoning")).toMatchObject({
      total: "Not supported by this provider",
      last: "Not supported by this provider",
    });
    expect(unpricedPresented.statsRows.find(({ id }) => id === "input")).toMatchObject({
      total: "1,200",
      last: "1,200",
    });
    expect(unpricedPresented.statsRows.find(({ id }) => id === "cost")).toBeUndefined();
    expect(unpricedPresented.statsNotes).toEqual([
      "Totals cover recorded measurements. Input includes cache tokens and output includes reasoning tokens.",
      "Coding plans are subscriptions. T3 shows token usage.",
    ]);

    const linkedPanel = selectAgentPanel({
      connection: "linked",
      projection: {
        ...baseGatewayProjection,
        providerTurns: [
          { ...gatewayTurn, cost: { amount: 0.015, currency: "USD", source: "modelPriced" } },
        ],
        usageTotals: {
          ...baseGatewayProjection.usageTotals,
          costs: [{ amount: 0.015, currency: "USD", source: "modelPriced" }],
          hasUnpricedTurns: true,
        },
      },
      environmentLabel: "Remote box",
    })!;
    const linkedPresented = presentAgentPanel(linkedPanel, "en", mFallback);
    expect(linkedPresented.statsRows.find(({ id }) => id === "cost")).toBeUndefined();
    expect(linkedPresented.statsNotes).toEqual(unpricedPresented.statsNotes);

    const mixedPanelProjection: OrchestrationV2ThreadProjection = {
      ...baseGatewayProjection,
      providerThreads: [
        { ...providerThread, id: ProviderThreadId.make("provider-thread:direct") },
        gatewayProviderThread,
      ],
      usageTotals: {
        costs: [{ amount: 0.25, currency: "USD", source: "providerReported" }],
        hasUnpricedTurns: false,
      },
    };
    const mixedPanel = select(mixedPanelProjection)!;
    const mixedPresented = presentAgentPanel(mixedPanel, "en", mFallback);
    expect(mixedPresented.statsRows.find(({ id }) => id === "cost")).toMatchObject({
      total: "0.25 USD · Reported by the provider",
      last: "Not supported by this provider",
    });
    expect(mixedPresented.statsNotes).toEqual(unpricedPresented.statsNotes);

    const gatewayShell = { modelSelection: gatewaySelection, providerInstanceHistory: [] };
    const threadCosts = (projection: OrchestrationV2ThreadProjection) =>
      formatAgentPanelCosts(
        selectAgentPanelThreadCosts(gatewayConfig, projection, gatewayShell),
        "en",
        mFallback,
      );
    expect(threadCosts(mixedPanelProjection)).toEqual({
      value: "0.25 USD · Reported by the provider",
      coverageNote: null,
    });
    expect(
      threadCosts({
        ...mixedPanelProjection,
        usageTotals: { ...mixedPanelProjection.usageTotals, hasUnpricedTurns: true },
      }),
    ).toEqual({
      value: "At least 0.25 USD · Reported by the provider",
      coverageNote: "Cost is unknown for some finished turns.",
    });
    expect(
      threadCosts({
        ...baseGatewayProjection,
        usageTotals: {
          costs: [{ amount: 0.015, currency: "USD", source: "modelPriced" }],
          hasUnpricedTurns: true,
        },
      }),
    ).toEqual({ value: "Not supported by this provider", coverageNote: null });
  });

  describe("context policy", () => {
    const sessionId = ProviderSessionId.make("sess-policy-1");
    const policyAttachment = {
      providerSessionId: sessionId,
      providerThreadId: activeThreadId,
      nativeThreadId: "native-work",
      generation: "gen-1",
    };
    const nativeOneThreshold: ContextPolicyCapability = {
      mode: "native",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "session",
      applies: "nextSession",
      limits: { minTokens: 10_000, windowReserveTokens: 5_000 },
    };
    const nativeTwoThresholdsWithOff: ContextPolicyCapability = {
      mode: "native",
      thresholds: 2,
      canDisableRoutine: true,
      scope: "request",
      applies: "nextRequest",
      limits: { minTokens: 10_000, windowReserveTokens: 5_000 },
    };
    const acpNegotiatedCap: ContextPolicyCapability = {
      mode: "t3",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "thread",
      applies: "turnBoundary",
      requiresSessionCheck: true,
      nativeMayCompactEarlier: true,
    };
    const unsupportedCap: ContextPolicyCapability = {
      mode: "none",
      thresholds: 0,
      canDisableRoutine: false,
    };

    const targetSelection = { ...selection, options: [{ id: "effort", value: "high" }] };

    function policyConfig(
      threadPolicy: ContextPolicyCapability | undefined,
      overrides?: {
        readonly capabilityEnabled?: boolean;
        readonly driver?: string;
        readonly settings?: AgentPanelConfig["settings"];
      },
    ): AgentPanelConfig {
      const driver = ProviderDriverKind.make(overrides?.driver ?? "codex");
      return {
        environment: {
          capabilities: {
            threadUsageTotals: true,
            ...(overrides?.capabilityEnabled === false ? {} : { threadContextPolicy: true }),
          },
        },
        providers: [
          {
            ...config.providers[0]!,
            driver,
            capabilities: {
              context: {
                usageReporting: "live",
                manualCompaction: true,
                ...(threadPolicy === undefined
                  ? {}
                  : { autoCompaction: { mode: threadPolicy.mode, threadPolicy } }),
              },
            },
          },
          config.providers[1]!,
        ],
        ...(overrides?.settings === undefined ? {} : { settings: overrides.settings }),
      };
    }

    function policyProjection(overrides?: {
      readonly thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
      readonly providerThread?: Partial<OrchestrationV2ProviderThread>;
      readonly effectiveContextPolicy?: OrchestrationV2ThreadProjection["effectiveContextPolicy"];
      readonly usedTokens?: number;
      readonly maxTokens?: number;
      readonly observedThreshold?: number;
    }): OrchestrationV2ThreadProjection {
      const pt: OrchestrationV2ProviderThread = {
        ...providerThread,
        providerSessionId: sessionId,
        contextUsage:
          overrides?.maxTokens === undefined
            ? null
            : {
                usedTokens: overrides.usedTokens ?? 50_000,
                maxTokens: overrides.maxTokens,
                ...(overrides.observedThreshold === undefined
                  ? {}
                  : { autoCompactThreshold: overrides.observedThreshold }),
              },
        ...overrides?.providerThread,
      };
      return {
        ...projection,
        thread: {
          ...projection.thread,
          providerInstanceId: activeInstance,
          modelSelection: targetSelection,
          activeProviderThreadId: activeThreadId,
          ...overrides?.thread,
        },
        providerThreads: [retiredThread, pt],
        ...(overrides?.effectiveContextPolicy === undefined
          ? {}
          : { effectiveContextPolicy: overrides.effectiveContextPolicy }),
      };
    }

    const runningClaudeSelection = { ...targetSelection, model: "running-claude" };
    const knownClaudeLaunch = {
      state: "retained",
      modelSelection: runningClaudeSelection,
      thresholdTokens: 100_000,
    } as const;
    const unknownClaudeLaunch = {
      state: "retained",
      modelSelection: null,
      thresholdTokens: null,
    } as const;

    function resetWithClaudeLaunch(
      claudeLaunch: NonNullable<ContextPolicyBinding["claudeLaunch"]>,
    ) {
      const revision = CommandId.make("previous-launch-policy");
      return policyProjection({
        effectiveContextPolicy: { key: { source: "baseline" } },
        maxTokens: 200_000,
        observedThreshold: 167_000,
        providerThread: {
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeMetadata: { modelSelection: runningClaudeSelection },
          contextPolicyBinding: {
            key: { source: "thread", revision },
            threadRevision: revision,
            attachment: policyAttachment,
            basis: { modelSelection: runningClaudeSelection, windowTokens: 200_000 },
            result: { status: "failed", reason: "bindingFailed" },
            claudeLaunch,
          },
        },
      });
    }

    it.each([
      ["known", knownClaudeLaunch],
      ["unknown", unknownClaudeLaunch],
    ] as const)("renders a %s Claude launch threshold after a reset", (_, launch) => {
      const panel = select(
        resetWithClaudeLaunch(launch),
        policyConfig(nativeOneThreshold, { driver: "claudeAgent" }),
      )!;
      const { thresholdTokens } = launch;
      expect(panel.session.selection).toEqual(launch.modelSelection);
      expect(panel.context.autoCompactThreshold).toBe(thresholdTokens);
      expect(panel.context.meterMarkers.map((marker) => marker.tokens)).toEqual(
        thresholdTokens === null ? [] : [thresholdTokens],
      );
      const copy = presentAgentPanel(panel, "en", mFallback);
      expect(copy.contextRows.some((row) => row.id === "threshold")).toBe(thresholdTokens !== null);
      expect(copy.contextPolicy?.badgeLabel).toBe("Saved, not applied");
      expect(copy.contextPolicy?.badgeTone).toBe("warning");
      expect(copy.contextPolicy?.activeAppliedNote).toContain(
        "An earlier T3 launch window remains configured until Claude reopens",
      );
      if (thresholdTokens === null) {
        expect(copy.contextPolicy?.activeAppliedNote).toContain(
          "Effective compaction threshold unknown",
        );
        expect(panel.session.model).toEqual({ kind: "unknown" });
      }
    });

    it.each(["matching", "different"] as const)(
      "uses an unknown threshold for linked Claude evidence with a %s thread instance",
      (instance) => {
        const projection = resetWithClaudeLaunch(knownClaudeLaunch);
        const panel = selectAgentPanel({
          projection: {
            ...projection,
            thread: {
              ...projection.thread,
              modelSelection:
                instance === "matching"
                  ? targetSelection
                  : {
                      instanceId: ProviderInstanceId.make("claude-other"),
                      model: "other-instance-model",
                    },
            },
          },
          environmentLabel: "Claude",
          connection: "linked",
        })!;
        expect(panel.session.selection).toEqual(instance === "matching" ? targetSelection : null);
        expect(panel.context.autoCompactThreshold).toBeNull();
        expect(panel.context.meterMarkers).toEqual([]);
        const copy = presentAgentPanel(panel, "en", mFallback);
        expect(copy.contextRows.some((row) => row.id === "threshold")).toBe(false);
        expect(copy.contextPolicy?.badgeLabel).toContain("Status unknown");
        expect(copy.contextPolicy?.activeAppliedNote).toBeNull();
      },
    );

    it("renders provider defaults after a legacy decoder drops the Claude launch marker", () => {
      const projection = resetWithClaudeLaunch(unknownClaudeLaunch);
      const row = projection.providerThreads[1]!;
      const legacyBinding = decodeLegacyContextPolicyBinding(
        encodeContextPolicyBinding(row.contextPolicyBinding!),
      );
      const panel = select(
        {
          ...projection,
          providerThreads: [
            projection.providerThreads[0]!,
            { ...row, contextPolicyBinding: legacyBinding },
          ],
        },
        policyConfig(nativeOneThreshold, { driver: "claudeAgent" }),
      )!;
      expect(presentAgentPanel(panel, "en", mFallback).contextPolicy?.badgeLabel).toBe(
        "Provider defaults",
      );
    });

    it("returns null on older servers and older linked peers so the panel stays unchanged", () => {
      const olderDirect = select(
        policyProjection(),
        policyConfig(nativeOneThreshold, { capabilityEnabled: false }),
      )!;
      expect(olderDirect.context.policy).toBeNull();
      expect(presentAgentPanel(olderDirect, "en", mFallback).contextPolicy).toBeNull();

      const olderLinked = selectAgentPanel({
        connection: "linked",
        environmentLabel: "Older peer",
        projection: policyProjection(),
      })!;
      expect(olderLinked.context.policy).toBeNull();
    });

    it("honestly reports parked/unsupported on native harnesses with empty qualification tables and puts no fake marker on the meter", () => {
      const proj = policyProjection({
        maxTokens: 200_000,
        observedThreshold: 170_000,
        effectiveContextPolicy: {
          key: { source: "project", projectId: projection.thread.projectId, revision: "rev-1" },
          policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 7_500 } },
        },
      });
      const panel = select(proj, policyConfig(unsupportedCap))!;
      expect(panel.context.policy?.status).toEqual({
        kind: "parked",
        reason: "unsupportedThreshold",
      });
      expect(panel.context.policy?.source).toBe("project");
      expect(panel.context.policy?.editable.canSaveThreshold).toBe(false);
      expect(panel.context.policy?.editable.canSaveOff).toBe(false);
      expect(panel.context.policy?.canBypassToProviderDefaults).toBe(true);
      expect(panel.context.policy?.editable.canWriteAnyAction).toBe(true);
      expect(panel.context.meterMarkers).toEqual([
        { percent: 85, tokens: 170_000, kind: "observed" },
      ]);
      const presented = presentAgentPanel(panel, "en", mFallback);
      expect(presented.contextPolicy?.badgeLabel).toBe("Saved, not applied");
      expect(presented.contextPolicy?.badgeTone).toBe("warning");
      expect(presented.contextPolicy?.statusDetail).toContain("does not support custom");
    });

    it("never promises T3 turn-boundary compaction on ACP while G3b is absent", () => {
      const baseProj = policyProjection({
        maxTokens: 200_000,
        thread: {
          contextPolicy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
          contextPolicyRevision: CommandId.make("cmd-acp"),
        },
        effectiveContextPolicy: {
          key: { source: "thread", revision: CommandId.make("cmd-acp") },
          policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
        },
      });

      const beforeCheck = select(baseProj, policyConfig(acpNegotiatedCap))!;
      expect(beforeCheck.context.policy?.status).toEqual({
        kind: "pending",
        reason: "sessionCheck",
      });
      expect(beforeCheck.context.policy?.editable.canSaveThreshold).toBe(false);
      expect(beforeCheck.context.policy?.editable.cannotEditReason).toBe("sessionCheck");

      const afterCheck = select(
        policyProjection({
          maxTokens: 200_000,
          thread: {
            contextPolicy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
            contextPolicyRevision: CommandId.make("cmd-acp"),
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: CommandId.make("cmd-acp") },
            policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
          },
          providerThread: {
            contextPolicyNegotiation: {
              attachment: policyAttachment,
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              canCompact: true,
            },
          },
        }),
        policyConfig(acpNegotiatedCap),
      )!;
      expect(afterCheck.context.policy?.status).toEqual({
        kind: "pending",
        reason: "turnBoundaryUnavailable",
        resolvedTarget: { mode: "threshold", atTokens: 160_000 },
      });
      expect(afterCheck.context.policy?.editable.canSaveThreshold).toBe(true);
      expect(afterCheck.context.policy?.editable.showCustomThresholdSwitch).toBe(true);
      expect(afterCheck.context.meterMarkers).toEqual([]);
      const presented = presentContextPolicy(afterCheck.context.policy!, "en", mFallback);
      expect(presented.badgeLabel).toBe("Saved, not applied");
      expect(presented.statusDetail).toBe(
        "Automatic turn-boundary compaction is not active in this release.",
      );
      expect(presented.timingNote).toBeNull();
    });

    it("renders applied 1-marker, 2-marker, coincident-marker, and Off states from binding fixtures", () => {
      const cmdId = CommandId.make("cmd-applied");
      const appliedTwo = select(
        policyProjection({
          maxTokens: 200_000,
          observedThreshold: 170_000,
          thread: {
            contextPolicy: {
              mode: "threshold",
              at: { unit: "tokens", value: 160_000 },
              backgroundAt: { unit: "tokens", value: 120_000 },
            },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: {
              mode: "threshold",
              at: { unit: "tokens", value: 160_000 },
              backgroundAt: { unit: "tokens", value: 120_000 },
            },
          },
          providerThread: {
            contextPolicyBinding: {
              key: { source: "thread", revision: cmdId },
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              attachment: policyAttachment,
              result: {
                status: "applied",
                target: { mode: "threshold", atTokens: 160_000, backgroundAtTokens: 120_000 },
              },
            },
          },
        }),
        policyConfig(nativeTwoThresholdsWithOff),
      )!;
      expect(appliedTwo.context.policy?.status).toMatchObject({
        kind: "applied",
        target: { mode: "threshold", atTokens: 160_000, backgroundAtTokens: 120_000 },
        backgroundPointInactive: false,
      });
      expect(appliedTwo.context.meterMarkers).toEqual([
        { percent: 60, tokens: 120_000, kind: "appliedBackground" },
        { percent: 80, tokens: 160_000, kind: "applied" },
      ]);
      const presentedAppliedTwo = presentAgentPanel(appliedTwo, "en", mFallback);
      expect(presentedAppliedTwo.contextPolicy?.badgeLabel).toBe("Applied");
      // Applied native threshold replaces the earlier provider estimate row as well as the tick.
      expect(presentedAppliedTwo.contextRows.find((row) => row.id === "threshold")).toBeUndefined();

      // Near-coincident distinct counts keep exact per-kind provenance without merging into one count.
      const nearCoincident = select(
        policyProjection({
          maxTokens: 200_000,
          observedThreshold: 159_500,
          thread: {
            contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 160_000 } },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: { mode: "threshold", at: { unit: "tokens", value: 160_000 } },
          },
          providerThread: {
            contextPolicyBinding: {
              key: { source: "thread", revision: cmdId },
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              attachment: policyAttachment,
              result: {
                status: "applied",
                target: { mode: "threshold", atTokens: 160_000 },
              },
            },
          },
        }),
        policyConfig(acpNegotiatedCap),
      )!;
      expect(nearCoincident.context.meterMarkers).toEqual([
        { percent: 79.75, tokens: 159_500, kind: "observed" },
        { percent: 80, tokens: 160_000, kind: "applied" },
      ]);
      const presentedNear = presentAgentPanel(nearCoincident, "en", mFallback);
      expect(presentedNear.contextMeter.ticks).toEqual([79.75, 80]);
      expect(presentedNear.contextMeter.markers[0]?.label).toContain("estimate");
      expect(presentedNear.contextMeter.markers[0]?.label).toContain("159,500");
      expect(presentedNear.contextMeter.markers[1]?.label).toContain(
        "Applied compaction threshold",
      );
      expect(presentedNear.contextMeter.markers[1]?.label).toContain("160,000");
      expect(presentedNear.contextRows.find((row) => row.id === "threshold")?.label).toContain(
        "estimate",
      );

      const coincident = select(
        policyProjection({
          maxTokens: 200_000,
          observedThreshold: 160_000,
          thread: {
            contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 160_000 } },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: { mode: "threshold", at: { unit: "tokens", value: 160_000 } },
          },
          providerThread: {
            contextPolicyBinding: {
              key: { source: "thread", revision: cmdId },
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              attachment: policyAttachment,
              result: {
                status: "applied",
                target: { mode: "threshold", atTokens: 160_000 },
              },
            },
          },
        }),
        policyConfig(acpNegotiatedCap),
      )!;
      expect(coincident.context.meterMarkers).toEqual([
        { percent: 80, tokens: 160_000, kind: "applied" },
        { percent: 80, tokens: 160_000, kind: "observed" },
      ]);
      const presentedCoincident = presentAgentPanel(coincident, "en", mFallback);
      expect(presentedCoincident.contextMeter.ticks).toEqual([80]);
      expect(presentedCoincident.contextMeter.markers).toHaveLength(2);
      expect(presentedCoincident.contextMeter.markers[0]?.label).toContain(
        "Applied compaction threshold",
      );
      expect(presentedCoincident.contextMeter.markers[1]?.label).toContain("estimate");
      expect(presentedCoincident.contextPolicy?.nativeMayCompactEarlierNote).toContain(
        "may still run earlier",
      );

      const appliedOff = select(
        policyProjection({
          maxTokens: 200_000,
          observedThreshold: 170_000,
          thread: {
            contextPolicy: { mode: "off" },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: { mode: "off" },
          },
          providerThread: {
            contextPolicyBinding: {
              key: { source: "thread", revision: cmdId },
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              attachment: policyAttachment,
              result: { status: "applied", target: { mode: "off" } },
            },
          },
        }),
        policyConfig(nativeTwoThresholdsWithOff),
      )!;
      expect(appliedOff.context.meterMarkers).toEqual([]);
      expect(
        presentAgentPanel(appliedOff, "en", mFallback).contextRows.find(
          (row) => row.id === "threshold",
        ),
      ).toBeUndefined();
    });

    it("keeps previousApplied visible while a newer edit or reset to defaults is pending", () => {
      const oldCmd = CommandId.make("cmd-old");
      const newCmd = CommandId.make("cmd-new");
      const pendingEdit = select(
        policyProjection({
          maxTokens: 200_000,
          thread: {
            contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 140_000 } },
            contextPolicyRevision: newCmd,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: newCmd },
            policy: { mode: "threshold", at: { unit: "tokens", value: 140_000 } },
          },
          providerThread: {
            contextPolicyBinding: {
              key: { source: "thread", revision: oldCmd },
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              attachment: policyAttachment,
              result: {
                status: "applied",
                target: { mode: "threshold", atTokens: 160_000 },
              },
            },
          },
        }),
        policyConfig(nativeOneThreshold),
      )!;
      expect(pendingEdit.context.policy?.status).toMatchObject({
        kind: "pending",
        reason: "safeSession",
      });
      expect(pendingEdit.context.policy?.activeApplied?.target).toEqual({
        mode: "threshold",
        atTokens: 160_000,
      });
      expect(pendingEdit.context.meterMarkers).toEqual([
        { percent: 80, tokens: 160_000, kind: "applied" },
      ]);
      const presentedEdit = presentContextPolicy(pendingEdit.context.policy!, "en", mFallback);
      expect(presentedEdit.activeAppliedNote).toBe(
        "Current session still compacts at 160,000 tokens.",
      );
      expect(presentedEdit.activeAppliedNote).not.toContain("takes effect");
      expect(presentedEdit.statusDetail).not.toMatch(/takes effect/i);
      expect(presentedEdit.statusDetail).toContain("if this harness applies it");
      expect(presentedEdit.timingNote).toBeNull();

      const pendingReset = select(
        policyProjection({
          maxTokens: 200_000,
          thread: {
            contextPolicyRevision: newCmd,
          },
          effectiveContextPolicy: {
            key: { source: "baseline" },
          },
          providerThread: {
            contextPolicyBinding: {
              key: { source: "thread", revision: oldCmd },
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              attachment: policyAttachment,
              result: {
                status: "applied",
                target: { mode: "threshold", atTokens: 160_000 },
              },
            },
          },
        }),
        policyConfig(nativeOneThreshold),
      )!;
      expect(pendingReset.context.policy?.status).toEqual({
        kind: "pending",
        reason: "safeSession",
      });
      expect(pendingReset.context.policy?.activeApplied?.target).toEqual({
        mode: "threshold",
        atTokens: 160_000,
      });
    });

    it("surfaces binding failure/parked reasons and conditional timing copy", () => {
      const cmdId = CommandId.make("cmd-claude");
      const makeClaudePanel = (result: ContextPolicyBinding["result"]) =>
        select(
          policyProjection({
            maxTokens: 200_000,
            thread: {
              contextPolicy: { mode: "off" },
              contextPolicyRevision: cmdId,
            },
            effectiveContextPolicy: {
              key: { source: "thread", revision: cmdId },
              policy: { mode: "off" },
            },
            providerThread: {
              driver: ProviderDriverKind.make("claudeAgent"),
              contextPolicyBinding: {
                key: { source: "thread", revision: cmdId },
                basis: { modelSelection: targetSelection, windowTokens: 200_000 },
                attachment: policyAttachment,
                result,
              },
            },
          }),
          policyConfig(nativeTwoThresholdsWithOff, {
            driver: "claudeAgent",
            settings: DEFAULT_SERVER_SETTINGS,
          }),
        )!;

      const parkedOff = makeClaudePanel({ status: "parked", reason: "unsupportedOff" });
      const presentedParked = presentContextPolicy(parkedOff.context.policy!, "en", mFallback);
      expect(presentedParked.badgeTone).toBe("warning");
      expect(presentedParked.badgeLabel).toBe("Saved, not applied");
      expect(presentedParked.savedSummary).toBe("Off");
      expect(presentedParked.timingNote).toBeNull();

      const failed = makeClaudePanel({ status: "failed", reason: "bindingFailed" });
      const presentedFailed = presentContextPolicy(failed.context.policy!, "en", mFallback);
      expect(presentedFailed.badgeTone).toBe("error");
      expect(presentedFailed.badgeLabel).toBe("Saved, failed to apply");

      const appliedOff = makeClaudePanel({ status: "applied", target: { mode: "off" } });
      const presentedAppliedOff = presentContextPolicy(appliedOff.context.policy!, "en", mFallback);
      expect(presentedAppliedOff.badgeLabel).toBe("Applied");
      expect(presentedAppliedOff.savedSummary).toBe("Off");
      expect(presentedAppliedOff.statusDetail).toBe(
        "Automatic compaction is off for this session.",
      );

      // Unknown window pending state does not emit an unconditional timing note.
      const unknownWindowPending = select(
        policyProjection({
          thread: {
            contextPolicy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
          },
        }),
        policyConfig(nativeTwoThresholdsWithOff),
      )!;
      expect(
        presentContextPolicy(unknownWindowPending.context.policy!, "en", mFallback).timingNote,
      ).toBeNull();
      // Applied native policy carries conditional timing note.
      expect(presentedAppliedOff.timingNote).toBe(
        "When this harness applies it, changes apply on the next request.",
      );
    });

    it("handles divergent provider/model handoff without borrowing old session window or capabilities", () => {
      const cmdId = CommandId.make("cmd-handoff");
      const divergent = select(
        policyProjection({
          maxTokens: 200_000,
          thread: {
            providerInstanceId: previousInstance,
            modelSelection: { instanceId: previousInstance, model: "other-model" },
            contextPolicy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 7_000 } },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 7_000 } },
          },
        }),
        policyConfig(nativeTwoThresholdsWithOff),
      )!;
      expect(divergent.context.policy?.target.divergentFromLive).toBe(true);
      expect(divergent.context.policy?.target.liveProviderName).toBe("Work Codex");
      expect(divergent.context.policy?.editable.scaleWindowTokens).toBeUndefined();
      expect(divergent.context.policy?.status).toEqual({
        kind: "parked",
        reason: "unsupportedThreshold",
      });
      const divergenceNote = presentContextPolicy(
        divergent.context.policy!,
        "en",
        mFallback,
      ).divergenceNote;
      expect(divergenceNote).toBe(
        `Target is ${divergent.context.policy!.target.providerName} (${divergent.context.policy!.target.modelName}); current session is Work Codex (gpt-5.4).`,
      );
      expect(divergenceNote).not.toContain("Saved changes apply");

      // Active native applied binding (100k) + replaced estimate (130k), selected target has no policy declaration:
      // observed estimate must be omitted from BOTH the rows and the meter.
      const handoffToUndeclaredTarget = select(
        policyProjection({
          maxTokens: 200_000,
          observedThreshold: 130_000,
          thread: {
            providerInstanceId: previousInstance,
            modelSelection: { instanceId: previousInstance, model: "other-model" },
            contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
          },
          providerThread: {
            nativeMetadata: { modelSelection: targetSelection },
            contextPolicyBinding: {
              key: { source: "thread", revision: cmdId },
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              attachment: policyAttachment,
              result: { status: "applied", target: { mode: "threshold", atTokens: 100_000 } },
            },
          },
        }),
        policyConfig(nativeTwoThresholdsWithOff),
      )!;
      const presentedUndeclared = presentAgentPanel(handoffToUndeclaredTarget, "en", mFallback);
      expect(handoffToUndeclaredTarget.context.meterMarkers).toEqual([
        { kind: "applied", percent: 50, tokens: 100_000 },
      ]);
      expect(presentedUndeclared.contextRows.find((row) => row.id === "threshold")).toBeUndefined();

      // Active t3 binding (160k, nativeMayCompactEarlier) + estimate (130k), selected target is native (replaces estimate):
      // active attachment's declaration drives BOTH the rows and the meter, keeping the estimate visible.
      const t3ToNativeConfig: AgentPanelConfig = {
        ...policyConfig(acpNegotiatedCap),
        providers: [
          policyConfig(acpNegotiatedCap).providers[0]!,
          {
            ...config.providers[1]!,
            capabilities: {
              context: {
                usageReporting: "live",
                manualCompaction: true,
                autoCompaction: { mode: "native", threadPolicy: nativeTwoThresholdsWithOff },
              },
            },
          },
        ],
      };
      const handoffFromT3ToNative = select(
        policyProjection({
          maxTokens: 200_000,
          observedThreshold: 130_000,
          thread: {
            providerInstanceId: previousInstance,
            modelSelection: { instanceId: previousInstance, model: "other-model" },
            contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 160_000 } },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: { mode: "threshold", at: { unit: "tokens", value: 160_000 } },
          },
          providerThread: {
            nativeMetadata: { modelSelection: targetSelection },
            contextPolicyBinding: {
              key: { source: "thread", revision: cmdId },
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              attachment: policyAttachment,
              result: { status: "applied", target: { mode: "threshold", atTokens: 160_000 } },
            },
          },
        }),
        t3ToNativeConfig,
      )!;
      const presentedFromT3 = presentAgentPanel(handoffFromT3ToNative, "en", mFallback);
      expect(handoffFromT3ToNative.context.meterMarkers).toEqual([
        { kind: "observed", percent: 65, tokens: 130_000 },
        { kind: "applied", percent: 80, tokens: 160_000 },
      ]);
      expect(presentedFromT3.contextRows.find((row) => row.id === "threshold")).toMatchObject({
        id: "threshold",
        value: "About 130,000 tokens",
      });
    });

    it("handles linked previews honestly without local provider substitution and blocks subagents", () => {
      const cmdId = CommandId.make("cmd-linked");
      const linkedUnknown = selectAgentPanel({
        connection: "linked",
        environmentLabel: "Remote Box",
        projection: policyProjection({
          thread: {
            contextPolicy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
          },
        }),
      })!;
      expect(linkedUnknown.context.policy?.status).toEqual({ kind: "unknown", reason: "linked" });
      expect(linkedUnknown.context.policy?.editable.isDirect).toBe(false);
      expect(linkedUnknown.context.policy?.editable.canWriteAnyAction).toBe(false);
      expect(presentContextPolicy(linkedUnknown.context.policy!, "en", mFallback).badgeLabel).toBe(
        "Saved · Status unknown",
      );

      const linkedApplied = selectAgentPanel({
        connection: "linked",
        environmentLabel: "Remote Box",
        projection: policyProjection({
          maxTokens: 200_000,
          observedThreshold: 130_000,
          thread: {
            contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 150_000 } },
            contextPolicyRevision: cmdId,
          },
          effectiveContextPolicy: {
            key: { source: "thread", revision: cmdId },
            policy: { mode: "threshold", at: { unit: "tokens", value: 150_000 } },
          },
          providerThread: {
            contextPolicyBinding: {
              key: { source: "thread", revision: cmdId },
              basis: { modelSelection: targetSelection, windowTokens: 200_000 },
              attachment: policyAttachment,
              result: {
                status: "applied",
                target: { mode: "threshold", atTokens: 150_000 },
              },
            },
          },
        }),
      })!;
      expect(linkedApplied.context.policy?.status).toEqual({
        kind: "unknown",
        reason: "linked",
      });
      expect(linkedApplied.context.policy?.activeApplied).toBeNull();
      expect(linkedApplied.context.policy?.editable.canWriteAnyAction).toBe(false);
      expect(linkedApplied.context.meterMarkers).toEqual([]);
      const linkedAppliedCopy = presentAgentPanel(linkedApplied, "en", mFallback);
      expect(linkedAppliedCopy.contextPolicy?.badgeLabel).toBe("Saved · Status unknown");
      expect(linkedAppliedCopy.contextPolicy?.savedSummary).toBe("Compact at 150,000 tokens");
      expect(linkedAppliedCopy.contextPolicy?.statusDetail).toBe(
        "Connect to this environment to see whether the saved policy applies.",
      );
      expect(linkedAppliedCopy.contextMeter.ticks).toEqual([]);
      expect(linkedAppliedCopy.contextRows.find((row) => row.id === "threshold")).toBeUndefined();

      const linkedBaseline = selectAgentPanel({
        connection: "linked",
        environmentLabel: "Remote Box",
        projection: policyProjection({
          effectiveContextPolicy: { key: { source: "baseline" } },
        }),
      })!;
      expect(linkedBaseline.context.policy?.status).toEqual({ kind: "unknown", reason: "linked" });
      expect(presentContextPolicy(linkedBaseline.context.policy!, "en", mFallback)).toMatchObject({
        savedSummary: "Provider defaults",
        badgeLabel: "Status unknown",
        statusDetail: "Connect to this environment to see whether the saved policy applies.",
      });

      const subagent = select(
        policyProjection({
          thread: {
            lineage: {
              ...projection.thread.lineage,
              relationshipToParent: "subagent",
            },
          },
        }),
        policyConfig(nativeTwoThresholdsWithOff),
      )!;
      expect(subagent.context.policy?.editable.blockedByThreadState).toBe(true);
      expect(subagent.context.policy?.editable.canWriteAnyAction).toBe(false);
      expect(subagent.context.policy?.editable.cannotEditReason).toBe("subagentOrDeleted");
    });

    it("downgrades stale or cached direct bindings to unknown without confirmed ticks or edits", () => {
      const cmdId = CommandId.make("cmd-cached");
      const appliedThresholdProjection = policyProjection({
        maxTokens: 200_000,
        observedThreshold: 130_000,
        thread: {
          contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
          contextPolicyRevision: cmdId,
        },
        effectiveContextPolicy: {
          key: { source: "thread", revision: cmdId },
          policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
        },
        providerThread: {
          contextPolicyBinding: {
            key: { source: "thread", revision: cmdId },
            basis: { modelSelection: targetSelection, windowTokens: 200_000 },
            attachment: policyAttachment,
            result: {
              status: "applied",
              target: { mode: "threshold", atTokens: 100_000 },
            },
          },
        },
      });
      const cfg = policyConfig(nativeTwoThresholdsWithOff);

      const stale = selectAgentPanel({
        projection: appliedThresholdProjection,
        shell: null,
        config: cfg,
        projectPath: null,
        environmentLabel: "Cached Box",
        evidenceCurrent: false,
      })!;
      const staleCopy = presentAgentPanel(stale, "en", mFallback);
      expect(stale.context.policy?.status).toEqual({ kind: "unknown", reason: "stale" });
      expect(stale.context.policy?.activeApplied).toBeNull();
      expect(stale.context.policy?.editable.canWriteAnyAction).toBe(false);
      expect(staleCopy.contextPolicy?.badgeLabel).toBe("Status unknown");
      expect(staleCopy.contextPolicy?.savedSummary).toBe("Compact at 100,000 tokens");
      expect(staleCopy.contextPolicy?.statusDetail?.toLowerCase()).not.toContain("applied");
      expect(staleCopy.contextPolicy?.timingNote).toBeNull();
      expect(staleCopy.contextPolicy?.activeAppliedNote).toBeNull();
      expect(stale.context.meterMarkers).toEqual([]);
      expect(staleCopy.contextMeter.ticks).toEqual([]);
      expect(staleCopy.contextRows.find((row) => row.id === "threshold")).toBeUndefined();

      const fresh = selectAgentPanel({
        projection: appliedThresholdProjection,
        shell: null,
        config: cfg,
        projectPath: null,
        environmentLabel: "Cached Box",
        evidenceCurrent: true,
      })!;
      const freshCopy = presentAgentPanel(fresh, "en", mFallback);
      expect(fresh.context.policy?.status).toMatchObject({ kind: "applied" });
      expect(freshCopy.contextPolicy?.badgeLabel).toBe("Applied");
      expect(freshCopy.contextMeter.ticks).toContain(50);
      expect(fresh.context.policy?.editable.canWriteAnyAction).toBe(true);

      // Cached applied Off must not suppress the observed provider threshold or claim Off is active.
      const claudeInstance = ProviderInstanceId.make("claude-main");
      const claudeSelection = { instanceId: claudeInstance, model: "claude-opus-4-6" };
      const claudeAttachment = {
        ...policyAttachment,
        providerThreadId: activeThreadId,
      };
      const cachedOffProjection = policyProjection({
        maxTokens: 200_000,
        observedThreshold: 130_000,
        thread: {
          providerInstanceId: claudeInstance,
          modelSelection: claudeSelection,
          contextPolicy: { mode: "off" },
          contextPolicyRevision: cmdId,
        },
        effectiveContextPolicy: {
          key: { source: "thread", revision: cmdId },
          policy: { mode: "off" },
        },
        providerThread: {
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeInstance,
          nativeMetadata: { modelSelection: claudeSelection },
          contextPolicyBinding: {
            key: { source: "thread", revision: cmdId },
            basis: { modelSelection: claudeSelection, windowTokens: 200_000 },
            attachment: claudeAttachment,
            result: { status: "applied", target: { mode: "off" } },
          },
        },
      });
      const claudeConfig: AgentPanelConfig = {
        environment: { capabilities: { threadUsageTotals: true, threadContextPolicy: true } },
        providers: [
          {
            instanceId: claudeInstance,
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
            models: [],
            auth: { status: "authenticated" },
            capabilities: {
              context: {
                usageReporting: "live",
                manualCompaction: true,
                autoCompaction: { mode: "native", threadPolicy: nativeTwoThresholdsWithOff },
              },
            },
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
      };
      const staleOff = selectAgentPanel({
        projection: cachedOffProjection,
        shell: null,
        config: claudeConfig,
        projectPath: null,
        environmentLabel: "Cached Claude",
        evidenceCurrent: false,
      })!;
      const staleOffCopy = presentAgentPanel(staleOff, "en", mFallback);
      expect(staleOff.context.policy?.status).toEqual({ kind: "unknown", reason: "stale" });
      expect(staleOff.context.policy?.editable.canWriteAnyAction).toBe(false);
      expect(staleOffCopy.contextPolicy?.badgeLabel).toBe("Status unknown");
      expect(staleOffCopy.contextPolicy?.statusDetail?.toLowerCase()).not.toContain(
        "off for this session",
      );
      expect(staleOffCopy.contextRows.find((row) => row.id === "threshold")).toBeUndefined();
      expect(staleOff.context.meterMarkers).toEqual([]);
      expect(staleOffCopy.contextMeter.ticks).toEqual([]);
    });

    it("parses, converts, bounds, validates, and previews context points accurately", () => {
      expect(parseContextPointInput("tokens", "160,000")).toEqual({
        ok: true,
        point: { unit: "tokens", value: 160_000 },
      });
      expect(parseContextPointInput("tokens", "160 000")).toEqual({
        ok: true,
        point: { unit: "tokens", value: 160_000 },
      });
      expect(parseContextPointInput("tokens", "160\u202F000")).toEqual({
        ok: true,
        point: { unit: "tokens", value: 160_000 },
      });
      expect(parseContextPointInput("tokens", "160_000")).toEqual({
        ok: true,
        point: { unit: "tokens", value: 160_000 },
      });
      expect(parseContextPointInput("tokens", "7,5")).toEqual({
        ok: false,
        error: "invalidNumber",
      });
      expect(parseContextPointInput("tokens", "100.5")).toEqual({
        ok: false,
        error: "invalidNumber",
      });
      expect(parseContextPointInput("tokens", "0")).toEqual({ ok: false, error: "outOfRange" });
      expect(parseContextPointInput("windowShare", "82.5%")).toEqual({
        ok: true,
        point: { unit: "windowShare", basisPoints: 8_250 },
      });
      expect(parseContextPointInput("windowShare", "7,5")).toEqual({
        ok: true,
        point: { unit: "windowShare", basisPoints: 750 },
      });
      expect(parseContextPointInput("windowShare", "0,5")).toEqual({
        ok: true,
        point: { unit: "windowShare", basisPoints: 50 },
      });
      expect(parseContextPointInput("windowShare", "80,5")).toEqual({
        ok: true,
        point: { unit: "windowShare", basisPoints: 8_050 },
      });
      expect(parseContextPointInput("windowShare", "82,5%")).toEqual({
        ok: true,
        point: { unit: "windowShare", basisPoints: 8_250 },
      });
      expect(parseContextPointInput("windowShare", "1,200")).toEqual({
        ok: false,
        error: "invalidNumber",
      });
      expect(parseContextPointInput("windowShare", "1,2.3")).toEqual({
        ok: false,
        error: "invalidNumber",
      });
      expect(parseContextPointInput("windowShare", "80_5")).toEqual({
        ok: false,
        error: "invalidNumber",
      });
      expect(parseContextPointInput("windowShare", "80 5")).toEqual({
        ok: false,
        error: "invalidNumber",
      });
      expect(parseContextPointInput("windowShare", "0,0")).toEqual({
        ok: false,
        error: "outOfRange",
      });
      expect(parseContextPointInput("windowShare", "100,0")).toEqual({
        ok: false,
        error: "outOfRange",
      });
      expect(parseContextPointInput("windowShare", "100")).toEqual({
        ok: false,
        error: "outOfRange",
      });
      expect(formatContextPointForInput({ unit: "windowShare", basisPoints: 8_250 })).toBe("82.5");
      expect(formatContextPointForInput({ unit: "windowShare", basisPoints: 8_000 })).toBe("80");

      expect(
        convertContextPointUnit({ unit: "windowShare", basisPoints: 8_000 }, "tokens", 200_000),
      ).toEqual({ unit: "tokens", value: 160_000 });
      expect(
        convertContextPointUnit({ unit: "tokens", value: 150_000 }, "windowShare", 200_000),
      ).toEqual({ unit: "windowShare", basisPoints: 7_500 });

      expect(contextPolicyBoundsForScale(nativeOneThreshold, 200_000)).toEqual({
        minTokens: 10_000,
        maxTokens: 194_999,
        minBasisPoints: 500,
        maxBasisPoints: 9_749,
      });

      expect(
        validateThreadContextPolicyDraft({
          policy: {
            mode: "threshold",
            at: { unit: "tokens", value: 120_000 },
            backgroundAt: { unit: "tokens", value: 120_000 },
          },
          capability: nativeTwoThresholdsWithOff,
          windowTokens: 200_000,
          sessionQualified: true,
        }),
      ).toEqual({ valid: false, field: "backgroundAt", reason: "backgroundNotLower" });
      expect(
        validateThreadContextPolicyDraft({
          policy: { mode: "threshold", at: { unit: "tokens", value: 198_000 } },
          capability: nativeOneThreshold,
          windowTokens: 200_000,
          sessionQualified: true,
        }),
      ).toEqual({ valid: false, field: "at", reason: "outOfRange" });
      expect(
        validateThreadContextPolicyDraft({
          policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
          capability: nativeOneThreshold,
          windowTokens: undefined,
          sessionQualified: false,
        }),
      ).toEqual({ valid: true, pendingUnknownWindow: true });
      expect(
        validateThreadContextPolicyDraft({
          policy: { mode: "providerDefaults" },
          capability: unsupportedCap,
          windowTokens: undefined,
          sessionQualified: false,
        }),
      ).toEqual({ valid: true, pendingUnknownWindow: false });

      expect(
        validateProjectContextPolicyDraft({
          mode: "threshold",
          at: { unit: "tokens", value: 100_000 },
          backgroundAt: { unit: "tokens", value: 120_000 },
        }),
      ).toEqual({ valid: false, field: "backgroundAt", reason: "backgroundNotLower" });

      expect(
        readStoredProjectContextPolicy({
          contextPolicy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
        }),
      ).toEqual({
        effective: undefined,
        revision: undefined,
        unstampedRaw: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
      });
      expect(
        readStoredProjectContextPolicy({
          contextPolicy: { mode: "off" },
          contextPolicyRevision: "rev-1",
        }),
      ).toEqual({
        effective: { mode: "off" },
        revision: "rev-1",
        unstampedRaw: undefined,
      });

      expect(
        projectContextPolicyFitPreviews({
          mode: "threshold",
          at: { unit: "tokens", value: 250_000 },
          backgroundAt: { unit: "tokens", value: 180_000 },
        }),
      ).toEqual([
        {
          windowTokens: 200_000,
          atTokens: 250_000,
          backgroundAtTokens: 180_000,
          exceedsWindow: true,
          collapsed: false,
        },
        {
          windowTokens: 1_000_000,
          atTokens: 250_000,
          backgroundAtTokens: 180_000,
          exceedsWindow: false,
          collapsed: false,
        },
      ]);

      expect(
        selectContextMeterMarkers({
          windowMaxTokens: 200_000,
          observedThreshold: 170_000,
          policy: null,
        }),
      ).toEqual([{ percent: 85, tokens: 170_000, kind: "observed" }]);

      expect(CUSTOM_THRESHOLD_SWITCH_HELP).toBe(
        "Turning this off returns to the provider's own automatic compaction. Compaction can still happen.",
      );
      expect(
        describeContextPolicyValidationError(
          "outOfRange",
          mFallback,
          { minTokens: 10_000, windowReserveTokens: 5_000, windowTokens: 200_000 },
          "en",
        ),
      ).toBe("Threshold must be between 10,000 and 194,999 tokens.");
      expect(describeContextPointParseError("empty", "tokens", mFallback)).toBe("Enter a value.");
      expect(formatContextPoint({ unit: "windowShare", basisPoints: 8_000 }, "en", mFallback)).toBe(
        "80% of window",
      );
      expect(formatSavedContextPolicy({ mode: "off" }, "en", mFallback)).toBe("Off");
      expect(classifyContextPolicyCommandError({ _tag: "TimeoutError" })).toBe("unknown");
      expect(classifyContextPolicyCommandError({ _tag: "ConnectionTransientError" })).toBe(
        "unknown",
      );
      expect(classifyContextPolicyCommandError({ _tag: "EnvironmentRpcUnavailableError" })).toBe(
        "unknown",
      );
      expect(
        classifyContextPolicyCommandError({ _tag: "OrchestrationV2CommandError", message: "bad" }),
      ).toBe("rejected");
      expect(classifyContextPolicyCommandError(new Error("Validation failed"))).toBe("rejected");
    });

    it.each([
      {
        name: "two machines with the same name and different paths",
        members: [
          {
            environmentId: EnvironmentId.make("env-a"),
            projectId: ProjectId.make("proj-a"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/a/project",
            displayUrl: "https://alpha.ts.net:3773",
          },
          {
            environmentId: EnvironmentId.make("env-b"),
            projectId: ProjectId.make("proj-b"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/b/project",
            displayUrl: "https://beta.ts.net:3773",
          },
        ],
        expected: [
          ["env-a:proj-a", "QA Desktop · /work/a/project"],
          ["env-b:proj-b", "QA Desktop · /work/b/project"],
        ],
      },
      {
        name: "two machines with the same name and the same path (distinct hosts)",
        members: [
          {
            environmentId: EnvironmentId.make("env-a"),
            projectId: ProjectId.make("proj-a"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/project",
            displayUrl: "https://alpha.ts.net:3773",
          },
          {
            environmentId: EnvironmentId.make("env-b"),
            projectId: ProjectId.make("proj-b"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/project",
            displayUrl: "https://beta.ts.net:3773",
          },
        ],
        expected: [
          ["env-a:proj-a", "QA Desktop · alpha.ts.net:3773 · /work/project"],
          ["env-b:proj-b", "QA Desktop · beta.ts.net:3773 · /work/project"],
        ],
      },
      {
        name: "two machines with the same name, path, and host fall back to full displayUrl then environmentId",
        members: [
          {
            environmentId: EnvironmentId.make("env-a"),
            projectId: ProjectId.make("proj-a"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/project",
            displayUrl: "https://proxy.example.com/a",
          },
          {
            environmentId: EnvironmentId.make("env-b"),
            projectId: ProjectId.make("proj-b"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/project",
            displayUrl: "https://proxy.example.com/b",
          },
        ],
        expected: [
          ["env-a:proj-a", "QA Desktop · https://proxy.example.com/a · /work/project"],
          ["env-b:proj-b", "QA Desktop · https://proxy.example.com/b · /work/project"],
        ],
      },
      {
        name: "one machine with two checkouts",
        members: [
          {
            environmentId: EnvironmentId.make("env-a"),
            projectId: ProjectId.make("proj-a"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/a/project",
          },
          {
            environmentId: EnvironmentId.make("env-a"),
            projectId: ProjectId.make("proj-b"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/b/project",
          },
        ],
        expected: [
          ["env-a:proj-a", "QA Desktop · /work/a/project"],
          ["env-a:proj-b", "QA Desktop · /work/b/project"],
        ],
      },
      {
        name: "three members of which two collide, with duplicate identity collapsed",
        members: [
          {
            environmentId: EnvironmentId.make("env-a"),
            projectId: ProjectId.make("proj-a"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/project",
            displayUrl: "https://alpha.ts.net:3773",
          },
          {
            environmentId: EnvironmentId.make("env-a"),
            projectId: ProjectId.make("proj-a"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/project",
            displayUrl: "https://alpha.ts.net:3773",
          },
          {
            environmentId: EnvironmentId.make("env-b"),
            projectId: ProjectId.make("proj-b"),
            environmentLabel: "QA Desktop",
            workspaceRoot: "/work/project",
            displayUrl: "https://beta.ts.net:3773",
          },
          {
            environmentId: EnvironmentId.make("env-c"),
            projectId: ProjectId.make("proj-c"),
            environmentLabel: "Build Box",
            workspaceRoot: "/work/project",
            displayUrl: "https://build.ts.net:3773",
          },
        ],
        expected: [
          ["env-a:proj-a", "QA Desktop · alpha.ts.net:3773 · /work/project"],
          ["env-b:proj-b", "QA Desktop · beta.ts.net:3773 · /work/project"],
          ["env-c:proj-c", "Build Box"],
        ],
      },
    ])("formats project checkout labels by identity: $name", ({ members, expected }) => {
      expect(Array.from(formatProjectCheckoutLabels(members).entries())).toEqual(expected);
    });
  });

  it("exposes read-only managed host recovery status in direct and linked agent panels", () => {
    const recoveringRun: OrchestrationV2ThreadProjection["runs"][number] = {
      id: "run-recovery" as never,
      threadId: projection.thread.id,
      ordinal: 1,
      status: "interrupted",
      userMessageId: "msg-1" as never,
      providerInstanceId: activeInstance,
      modelSelection: selection,
      providerThreadId: activeThreadId,
      rootNodeId: NodeId.make("root"),
      activeAttemptId: null,
      checkpointId: null,
      contextHandoffId: null,
      requestedAt: v2Now,
      startedAt,
      completedAt,
      managedHostRecovery: {
        state: "blocked",
        blocker: "credential-unavailable",
        retryable: true,
      },
    };
    const directPanel = select({ ...projection, runs: [recoveringRun] })!;
    const linkedPanel = selectAgentPanel({
      connection: "linked",
      environmentLabel: "Linked Studio",
      projection: { ...projection, runs: [recoveringRun] },
    })!;
    for (const candidate of [directPanel, linkedPanel]) {
      expect(presentAgentPanel(candidate, "en", mFallback).sessionRows).toContainEqual({
        id: "recovery",
        label: "Recovery",
        value: "Recovery required · The saved secret reference did not return a usable API key.",
      });
    }
  });

  it("keeps mounted Tasks registry completely isolated from streaming transcript updates", () => {
    const registry = AtomRegistry.make();
    try {
      const linkedViewAtom = Atom.make<{
        readonly thread: { readonly projection: OrchestrationV2ThreadProjection | null };
      } | null>({
        thread: { projection },
      });
      const quietPanelAtom = quietLinkedAgentPanelProjectionAtom(linkedViewAtom as never);

      // Separate opt-in Tasks atom in the same registry, completely decoupled from transcript state.
      const tasksStateAtom = Atom.make<ThreadTasksState>(initialThreadTasksState);
      let tasksDerivationCount = 0;
      let tasksRenderCount = 0;
      const tasksViewAtom = Atom.make((get) => {
        tasksDerivationCount += 1;
        return selectThreadTasks(get(tasksStateAtom));
      });

      const unmountPanel = registry.mount(quietPanelAtom);
      const unmountTasks = registry.mount(tasksViewAtom);
      const unsubTasks = registry.subscribe(tasksViewAtom, () => {
        tasksRenderCount += 1;
      });

      // Seed initial ready Tasks cut.
      let nextTasks = reduceThreadTasks(initialThreadTasksState, {
        kind: "connect",
        connectionId: "conn:1",
        owner: threadTasksFixtures.local.owner,
        mode: "direct",
      });
      for (const frame of threadTasksFixtures.local.frames) {
        nextTasks = reduceThreadTasks(nextTasks, {
          kind: "frame",
          connectionId: "conn:1",
          frame,
        });
      }
      registry.set(tasksStateAtom, nextTasks);

      const derivationsBeforeStream = tasksDerivationCount;
      const rendersBeforeStream = tasksRenderCount;
      expect(registry.get(tasksViewAtom).status).toBe("ready");

      // Simulate 20 streaming assistant text updates on the transcript projection.
      for (let i = 1; i <= 20; i += 1) {
        registry.set(linkedViewAtom, {
          thread: {
            projection: {
              ...projection,
              messages: [
                {
                  id: "msg:stream" as never,
                  threadId: projection.thread.id,
                  runId: null,
                  nodeId: null,
                  role: "assistant",
                  text: `streaming token chunk ${i}`,
                  attachments: [],
                  streaming: true,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: v2Now,
                  updatedAt: v2Now,
                },
              ],
            },
          },
        });
        registry.get(quietPanelAtom);
      }

      // ZERO Tasks derivations or renders during transcript streaming!
      expect(tasksDerivationCount).toBe(derivationsBeforeStream);
      expect(tasksRenderCount).toBe(rendersBeforeStream);

      // Live Tasks update propagates cleanly on its own atom.
      const idleCut = threadTasksFixtures.idle.frames.reduce(
        (state, frame) =>
          reduceThreadTasks(state, { kind: "frame", connectionId: "conn:2", frame }),
        reduceThreadTasks(nextTasks, {
          kind: "connect",
          connectionId: "conn:2",
          owner: threadTasksFixtures.idle.owner,
          mode: "direct",
          retainCut: true,
        }),
      );
      registry.set(tasksStateAtom, idleCut);
      expect(registry.get(tasksViewAtom)).toMatchObject({ status: "ready", rowCount: 0 });
      expect(tasksDerivationCount).toBe(derivationsBeforeStream + 1);
      expect(tasksRenderCount).toBe(rendersBeforeStream + 1);

      unsubTasks();
      unmountTasks();
      unmountPanel();
    } finally {
      registry.dispose();
    }
  });
});
