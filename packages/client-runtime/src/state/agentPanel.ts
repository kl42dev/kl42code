import {
  isModelGatewayInstanceId,
  PROVIDER_DISPLAY_NAMES,
  type ExecutionEnvironmentCapabilities,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ThreadProjection,
  type ProviderInstanceId,
  type ProviderOptionSelectionValue,
  type ServerProvider,
  type ServerProviderCapabilities,
  type ThreadUsageTotals,
} from "@t3tools/contracts";
import { getProviderOptionDescriptors, getProviderOptionStatedValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import type { LinkedThreadView } from "../linkedThread.ts";
import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "./contextWindow.ts";
import type {
  EnvironmentThreadShell,
  ThreadStructure,
  ThreadStructureTurnItem,
  ThreadStructureVisibleTurnItem,
} from "./models.ts";
import { sameThreadStructure } from "./threadDetail.ts";
import { managedThreadRecovery } from "./threadExecution.ts";

type Reading<Value> =
  | { readonly kind: "known"; readonly value: Value }
  | { readonly kind: "unknown" }
  | { readonly kind: "unsupported" };

function reading<Value>(value: Value | null | undefined, supported = true): Reading<Value> {
  if (value != null) return { kind: "known", value };
  return { kind: supported ? "unknown" : "unsupported" };
}

type Provider = Pick<
  ServerProvider,
  | "instanceId"
  | "driver"
  | "displayName"
  | "auth"
  | "usageLimits"
  | "models"
  | "capabilities"
  | "gatewayStatus"
>;

export interface AgentPanelConfig {
  readonly environment: {
    readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "threadUsageTotals">;
  };
  readonly providers: ReadonlyArray<Provider>;
}

type PanelShell = Pick<
  EnvironmentThreadShell,
  | "title"
  | "modelSelection"
  | "activeProviderThreadId"
  | "pendingBackgroundTasks"
  | "providerInstanceHistory"
> &
  Partial<Pick<EnvironmentThreadShell, "runtime">>;

type ContextCompaction = Extract<ThreadStructureTurnItem, { readonly type: "compaction" }>;
type TokenCapabilities = NonNullable<NonNullable<ServerProviderCapabilities["usage"]>["tokens"]>;
type Costs = NonNullable<ThreadUsageTotals["costs"]>;
export type AgentPanelCostReading = Reading<Costs> & Pick<ThreadUsageTotals, "hasUnpricedTurns">;

const TOKEN_ROWS = {
  input: { field: "inputTokens" },
  output: { field: "outputTokens" },
  cacheRead: { field: "cachedInputTokens" },
  cacheWrite: { field: "cacheCreationTokens" },
  reasoning: { field: "reasoningTokens" },
} as const;
const TOKEN_KEYS = Object.keys(TOKEN_ROWS) as Array<keyof typeof TOKEN_ROWS>;

function tokenReadings(
  usage:
    | Partial<Record<(typeof TOKEN_ROWS)[keyof typeof TOKEN_ROWS]["field"], number | undefined>>
    | undefined,
  explicitlyUnsupported: (key: keyof TokenCapabilities) => boolean,
) {
  return TOKEN_KEYS.map((key) => ({
    key,
    measurement: reading(usage?.[TOKEN_ROWS[key].field], !explicitlyUnsupported(key)),
  }));
}

function modelOptions(
  selection: ModelSelection | null,
  model: Provider["models"][number] | undefined,
) {
  const descriptors = model?.capabilities
    ? getProviderOptionDescriptors({ caps: model.capabilities, selections: selection?.options })
    : [];
  const options = new Map<
    string,
    { id: string; label: string; value: ProviderOptionSelectionValue }
  >();
  for (const descriptor of descriptors) {
    const value = descriptor.currentValue ?? getProviderOptionStatedValue(descriptor.id, selection);
    if (value === undefined) continue;
    options.set(descriptor.id, {
      id: descriptor.id,
      label: descriptor.label,
      value:
        descriptor.type === "select"
          ? (descriptor.options.find((choice) => choice.id === value)?.label ?? value)
          : value,
    });
  }
  for (const option of selection?.options ?? []) {
    if (!options.has(option.id)) options.set(option.id, { ...option, label: option.id });
  }
  return [...options.values()];
}

function latestSettledTurn(turns: ThreadStructure["providerTurns"]) {
  let latest: OrchestrationV2ProviderTurn | undefined;
  let latestAt = -Infinity;
  for (const turn of turns) {
    if (turn.status === "pending" || turn.status === "running") continue;
    const time = turn.completedAt ?? turn.startedAt;
    const at = time === null ? -Infinity : DateTime.toEpochMillis(time);
    if (
      latest === undefined ||
      at > latestAt ||
      (at === latestAt && turn.ordinal >= latest.ordinal)
    ) {
      latest = turn;
      latestAt = at;
    }
  }
  return latest;
}

function turnDuration(turn: OrchestrationV2ProviderTurn | undefined) {
  if (turn?.startedAt == null || turn.completedAt === null) return undefined;
  const duration =
    DateTime.toEpochMillis(turn.completedAt) - DateTime.toEpochMillis(turn.startedAt);
  return duration >= 0 ? duration : undefined;
}

function observedToolUses(
  projection: ThreadStructure | null,
  turn: OrchestrationV2ProviderTurn | undefined,
) {
  if (projection === null || turn === undefined) return undefined;
  let count = 0;
  for (const item of projection.turnItems) {
    if (item.providerTurnId !== turn.id || item.status === "pending") continue;
    switch (item.type) {
      case "command_execution":
      case "dynamic_tool":
      case "file_change":
      case "file_search":
      case "web_search":
        count += 1;
        break;
    }
  }
  return count > 0 ? count : undefined;
}

export function selectAgentPanelThreadCosts(
  config: Pick<AgentPanelConfig, "environment"> | null,
  projection: Pick<ThreadStructure, "thread" | "providerThreads" | "usageTotals"> | null,
  shell: Pick<PanelShell, "modelSelection" | "providerInstanceHistory"> | null,
): AgentPanelCostReading {
  const thread = projection?.thread ?? shell;
  return readThreadCosts(
    config?.environment.capabilities.threadUsageTotals === true
      ? projection?.usageTotals
      : undefined,
    [
      ...(thread === null ? [] : [thread.modelSelection.instanceId]),
      ...(shell?.providerInstanceHistory ?? []),
      ...(projection?.providerThreads ?? []).map(({ providerInstanceId }) => providerInstanceId),
    ],
  );
}

// A coding plan's turns have no cost: they are neither priced nor unpriced.
function readThreadCosts(
  totals: ThreadUsageTotals | undefined,
  instances: ReadonlyArray<ProviderInstanceId>,
): AgentPanelCostReading {
  if (instances.length > 0 && instances.every(isModelGatewayInstanceId)) {
    return reading<Costs>(undefined, false);
  }
  const costs = totals?.costs;
  const hasUnpricedTurns =
    totals?.hasUnpricedTurns === false && instances.some(isModelGatewayInstanceId)
      ? undefined
      : totals?.hasUnpricedTurns;
  return {
    ...reading(costs?.length ? costs : undefined),
    ...(hasUnpricedTurns === undefined ? {} : { hasUnpricedTurns }),
  };
}

export const quietLinkedAgentPanelProjectionAtom = Atom.family(
  (view: Atom.Atom<LinkedThreadView | null>) => {
    let previous: OrchestrationV2ThreadProjection | null = null;
    let structure: ThreadStructure | null = null;
    return Atom.make((get) => {
      const next = get(view)?.thread.projection ?? null;
      if (next === null || previous === null || !sameThreadStructure(previous, next)) {
        structure = next;
      }
      previous = next;
      return structure;
    }).pipe(Atom.setIdleTTL(0));
  },
);

export function selectAgentPanel(
  input: {
    readonly projection: ThreadStructure | null;
    readonly environmentLabel: string;
  } & (
    | {
        readonly connection?: "direct";
        readonly shell: PanelShell | null;
        readonly config: AgentPanelConfig | null;
        readonly projectPath: string | null;
      }
    | { readonly connection: "linked" }
  ),
) {
  const { projection } = input;
  const isLinked = input.connection === "linked";
  const shell = isLinked ? null : input.shell;
  const config = isLinked ? null : input.config;
  const thread = projection?.thread ?? shell;
  if (thread === null) return null;
  const providerThreads = projection?.providerThreads ?? [];
  const providerTurns = projection?.providerTurns ?? [];
  const active = providerThreads.find(
    (threadState) => threadState.id === thread.activeProviderThreadId,
  );
  const instanceId = active?.providerInstanceId ?? thread.modelSelection.instanceId;
  const provider = config?.providers.find((entry) => entry.instanceId === instanceId);
  const reportedSelection = active?.nativeMetadata?.modelSelection;
  const selection =
    reportedSelection?.instanceId === instanceId
      ? reportedSelection
      : thread.modelSelection.instanceId === instanceId
        ? thread.modelSelection
        : null;
  const model = provider?.models.find((entry) => entry.slug === selection?.model);

  const session = {
    title: thread.title,
    projectPath: isLinked ? null : input.projectPath,
    environment: input.environmentLabel,
    instanceId,
    providerName:
      provider?.displayName ??
      (provider ? PROVIDER_DISPLAY_NAMES[provider.driver] : undefined) ??
      (active ? PROVIDER_DISPLAY_NAMES[active.driver] : undefined) ??
      instanceId,
    account: reading(provider?.auth.label ?? provider?.auth.email),
    limits: provider?.usageLimits,
    status: reading(
      active?.status ?? (thread.activeProviderThreadId === null ? "not_loaded" : null),
    ),
    recovery:
      (projection === null ? null : (managedThreadRecovery(projection)?.recovery ?? null)) ??
      shell?.runtime?.managedHostRecovery ??
      null,
    backgroundWork: reading(shell?.pendingBackgroundTasks.length),
    model: reading(model?.name ?? selection?.model),
    options: modelOptions(selection, model),
    nativeSessionId: reading(active?.nativeThreadRef?.nativeId),
    selection,
  };

  const contextCapabilities = provider?.capabilities?.context;
  const contextRows = projection?.visibleTurnItems ?? [];
  const latestCompaction = contextRows.findLast(
    (row): row is ThreadStructureVisibleTurnItem & { readonly item: ContextCompaction } =>
      row.item.type === "compaction" &&
      row.item.status === "completed" &&
      row.item.providerThreadId !== null &&
      row.item.providerThreadId === active?.id,
  )?.item;
  const activeTurns = providerTurns.filter(
    (turn) => turn.providerThreadId === thread.activeProviderThreadId,
  );
  const liveUsage = latestProviderTurnTokenUsage(activeTurns, projection, active);
  const window = deriveLatestContextWindowSnapshot(
    active === undefined ? [] : contextRows,
    liveUsage,
    active,
  );
  const context = {
    window: reading(window, contextCapabilities?.usageReporting !== "none"),
    autoCompactThreshold:
      window?.autoCompactThreshold ??
      liveUsage?.autoCompactThreshold ??
      active?.contextUsage?.autoCompactThreshold ??
      null,
    lastCompaction: reading(
      latestCompaction && {
        at: DateTime.formatIso(latestCompaction.completedAt ?? latestCompaction.updatedAt),
        before: latestCompaction.beforeTokenCount,
        after: latestCompaction.afterTokenCount,
      },
    ),
    manualCompaction: contextCapabilities?.manualCompaction === true,
  };

  const usageTotalsSupported =
    isLinked || config?.environment.capabilities.threadUsageTotals === true;
  const totals = usageTotalsSupported ? projection?.usageTotals : undefined;
  const lastTurn = latestSettledTurn(providerTurns);
  const lastProviderThread = providerThreads.find(
    (candidate) => candidate.id === lastTurn?.providerThreadId,
  );
  const lastProvider =
    lastTurn === undefined
      ? provider
      : config?.providers.find(
          (entry) => entry.instanceId === lastProviderThread?.providerInstanceId,
        );
  const lastCapabilities = lastProvider?.capabilities;
  const totalsInstances = new Set([
    instanceId,
    ...(shell?.providerInstanceHistory ?? []),
    ...providerThreads.map(({ providerInstanceId }) => providerInstanceId),
  ]);
  const totalsCapabilities = [...totalsInstances].map(
    (id) => config?.providers.find((entry) => entry.instanceId === id)?.capabilities?.usage?.tokens,
  );
  const codingPlanSubscription =
    provider?.gatewayStatus !== undefined ||
    lastProvider?.gatewayStatus !== undefined ||
    [...totalsInstances].some((id) => isModelGatewayInstanceId(id));
  const lastTurnSubscription = isModelGatewayInstanceId(
    lastProviderThread?.providerInstanceId ?? instanceId,
  );
  const costs =
    usageTotalsSupported && !lastTurnSubscription && lastTurn?.cost ? [lastTurn.cost] : undefined;
  const usage = usageTotalsSupported ? lastTurn?.turnTokenUsage : undefined;
  const stats = {
    totals: {
      tokens: tokenReadings(totals, (key) =>
        totalsCapabilities.every((capability) => capability?.[key] === false),
      ),
      cost: readThreadCosts(totals, [...totalsInstances]),
    },
    lastTurn: {
      tokens: tokenReadings(usage, (key) => lastCapabilities?.usage?.tokens?.[key] === false),
      usageStatus: usage?.usageStatus,
      cost: reading(costs, !lastTurnSubscription),
      duration: reading(turnDuration(lastTurn)),
      toolUses: reading(observedToolUses(projection, lastTurn)),
    },
    codingPlanSubscription,
  };
  return { session, context, stats };
}

export type AgentPanel = NonNullable<ReturnType<typeof selectAgentPanel>>;

export function agentPanelCompactionBlocked(input: {
  readonly sendUnavailable: boolean;
  readonly runActive: boolean;
  readonly awaitingInput: boolean;
  readonly freshSessionPending: boolean;
  readonly queueHeld: boolean;
  readonly hasQueuedRuns: boolean;
  readonly recoveryBlocked?: boolean;
}): boolean {
  return (
    input.sendUnavailable ||
    input.runActive ||
    input.awaitingInput ||
    input.freshSessionPending ||
    input.queueHeld ||
    input.hasQueuedRuns ||
    input.recoveryBlocked === true
  );
}

export function selectAgentPanelCompaction(
  panel: AgentPanel | null,
  target: ModelSelection | null | undefined,
  blocked: boolean,
): "hidden" | "disabled" | "enabled" {
  if (panel?.context.manualCompaction !== true) return "hidden";
  if (blocked || !agentPanelMatchesSelection(panel.session.selection, target)) return "disabled";
  return "enabled";
}

export function agentPanelMatchesSelection(
  session: ModelSelection | null,
  target: ModelSelection | null | undefined,
): boolean {
  return (
    session !== null &&
    target != null &&
    target.instanceId === session.instanceId &&
    target.model === session.model
  );
}
