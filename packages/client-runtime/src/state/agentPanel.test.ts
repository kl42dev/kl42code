import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  TurnItemId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ServerProviderCapabilities,
  type ThreadUsageTotals,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  agentPanelCompactionBlocked,
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
  selectAgentPanelCompaction,
  type AgentPanelConfig,
} from "./agentPanel.ts";
import { presentAgentPanel } from "./agentPanelCopy.ts";
import { v2Now, v2Projection } from "./orchestrationV2TestFixtures.ts";
import {
  initialThreadTasksState,
  reduceThreadTasks,
  selectThreadTasks,
  type ThreadTasksState,
} from "./threadTasks.ts";
import { threadTasksFixtures } from "./threadTasks.test-fixtures.ts";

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
