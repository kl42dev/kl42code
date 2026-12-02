import {
  isModelGatewayInstanceId,
  PROVIDER_DISPLAY_NAMES,
  resolveContextPoint,
  resolveContextPolicy,
  type ContextPoint,
  type ContextPolicy,
  type ContextPolicyAttachment,
  type ContextPolicyBasis,
  type ContextPolicyBinding,
  type ContextPolicyCapability,
  type ContextPolicyEffectiveKey,
  type ContextPolicyTarget,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type ModelSelection,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  type ProjectSettingsOverrides,
  type ProviderInstanceId,
  type ProviderOptionSelectionValue,
  type ServerProvider,
  type ServerProviderCapabilities,
  type ServerSettings,
  type ThreadContextPolicy,
  type ThreadUsageTotals,
} from "@t3tools/contracts";
import {
  getProviderOptionDescriptors,
  getProviderOptionStatedValue,
  modelSelectionsEqual,
} from "@t3tools/shared/model";
import { withoutIncompleteProjectContextDefaults } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import { isRpcClientError } from "../rpc/client.ts";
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
    readonly capabilities: Pick<
      ExecutionEnvironmentCapabilities,
      "threadUsageTotals" | "threadContextPolicy" | "projectContextPolicy"
    >;
  };
  readonly providers: ReadonlyArray<Provider>;
  readonly settings?: Pick<ServerSettings, "projectSettingsOverrides">;
}

export type AgentPanelContextPolicySource = "project" | "thread" | "providerDefaults" | "baseline";

export type AgentPanelContextPolicyPendingReason =
  | "unknownWindow"
  | "sessionCheck"
  | "safeSession"
  | "nextRequest"
  | "qualifiedUsage"
  | "idleBoundary"
  | "turnBoundaryUnavailable";

export type AgentPanelContextPolicyParkedReason =
  | "unsupportedThreshold"
  | "unsupportedOff"
  | "unsupportedBackground"
  | "outOfRange"
  | "collapsedPoints"
  | "providerDisabled"
  | "managedRestriction"
  | "noConfiguredMethods"
  | "pausedAfterAttempt";

export type AgentPanelContextPolicyStatus =
  | { readonly kind: "defaults" }
  | {
      readonly kind: "applied";
      readonly target: ContextPolicyTarget;
      readonly basis: ContextPolicyBasis;
      readonly backgroundPointInactive: boolean;
    }
  | {
      readonly kind: "pending";
      readonly reason: AgentPanelContextPolicyPendingReason;
      readonly resolvedTarget?: ContextPolicyTarget;
    }
  | {
      readonly kind: "parked";
      readonly reason: AgentPanelContextPolicyParkedReason;
    }
  | {
      readonly kind: "failed";
      readonly reason: "bindingFailed";
    }
  | { readonly kind: "unknown"; readonly reason?: "linked" | "stale" };

export interface AgentPanelContextPolicyActiveBinding {
  readonly key: ContextPolicyEffectiveKey;
  readonly basis: ContextPolicyBasis;
  readonly target: ContextPolicyTarget;
}

export interface AgentPanelContextPolicyTargetInfo {
  readonly selection: ModelSelection;
  readonly providerName: string;
  readonly modelName: string;
  readonly driver: Provider["driver"] | undefined;
  readonly divergentFromLive: boolean;
  readonly liveProviderName: string | null;
  readonly liveModelName: string | null;
}

export interface AgentPanelContextPolicyEditability {
  readonly isDirect: boolean;
  readonly supportedByServer: boolean;
  readonly blockedByThreadState: boolean;
  readonly canSaveThreshold: boolean;
  readonly canSaveOff: boolean;
  readonly supportsBackground: boolean;
  readonly showCustomThresholdSwitch: boolean;
  readonly canWriteAnyAction: boolean;
  readonly cannotEditReason: "unsupported" | "sessionCheck" | "subagentOrDeleted" | null;
  readonly limits:
    | {
        readonly minTokens?: number;
        readonly maxTokens?: number;
        readonly windowReserveTokens?: number;
      }
    | undefined;
  readonly qualifiedWindowTokens: number | undefined;
  readonly scaleWindowTokens: number | undefined;
  readonly sessionQualified: boolean;
}

export interface AgentPanelContextPolicy {
  readonly evidenceCurrent: boolean;
  readonly source: AgentPanelContextPolicySource;
  readonly effectiveKey: ContextPolicyEffectiveKey;
  readonly effectivePolicy: ThreadContextPolicy | undefined;
  readonly threadOverride: ThreadContextPolicy | undefined;
  readonly projectDefault: ContextPolicy | undefined;
  readonly hasThreadOverride: boolean;
  readonly canResetToProject: boolean;
  readonly canBypassToProviderDefaults: boolean;
  readonly capability: ContextPolicyCapability | undefined;
  readonly target: AgentPanelContextPolicyTargetInfo;
  readonly status: AgentPanelContextPolicyStatus;
  readonly activeApplied: AgentPanelContextPolicyActiveBinding | null;
  readonly claudeLaunch?: ClaudeLaunchEvidence;
  readonly previewTokens: {
    readonly atTokens: number | undefined;
    readonly backgroundAtTokens: number | undefined;
    readonly windowTokens: number | undefined;
    readonly windowQualified: boolean;
  };
  readonly editable: AgentPanelContextPolicyEditability;
}

function sameContextPolicyEffectiveKey(
  left: ContextPolicyEffectiveKey,
  right: ContextPolicyEffectiveKey,
): boolean {
  if (left.source !== right.source) return false;
  switch (left.source) {
    case "baseline":
      return true;
    case "thread":
      return right.source === "thread" && left.revision === right.revision;
    case "project":
      return (
        right.source === "project" &&
        left.projectId === right.projectId &&
        left.revision === right.revision
      );
  }
}

function matchesProviderThreadContextPolicyAttachment(
  attachment: ContextPolicyAttachment,
  providerThread:
    | Pick<OrchestrationV2ProviderThread, "id" | "providerSessionId" | "nativeThreadRef" | "status">
    | undefined,
): boolean {
  if (providerThread === undefined) return false;
  if (providerThread.status === "closed" || providerThread.status === "archived") return false;
  return (
    attachment.providerThreadId === providerThread.id &&
    providerThread.providerSessionId !== null &&
    attachment.providerSessionId === providerThread.providerSessionId &&
    providerThread.nativeThreadRef !== null &&
    attachment.nativeThreadId === providerThread.nativeThreadRef.nativeId
  );
}

type ClaudeLaunchEvidence = NonNullable<ContextPolicyBinding["claudeLaunch"]>;

export function selectClaudeLaunchPolicy(input: {
  readonly providerThread: OrchestrationV2ProviderThread | null | undefined;
  readonly thread: Pick<
    ThreadStructure["thread"],
    "modelSelection" | "contextPolicy" | "contextPolicyRevision"
  >;
  readonly effectiveContextPolicy: ThreadStructure["effectiveContextPolicy"];
  readonly evidenceCurrent: boolean;
}):
  | { readonly launch: ClaudeLaunchEvidence | null; readonly thresholdTokens: number | null }
  | undefined {
  const { providerThread, thread, effectiveContextPolicy, evidenceCurrent } = input;
  const binding = providerThread?.contextPolicyBinding;
  const launch = binding?.claudeLaunch;
  if (providerThread?.driver !== "claudeAgent" || binding === undefined || launch === undefined)
    return undefined;
  if (
    !evidenceCurrent ||
    providerThread.status === "error" ||
    providerThread.contextRescueRetired === true ||
    !matchesProviderThreadContextPolicyAttachment(binding.attachment, providerThread)
  ) {
    return { launch: null, thresholdTokens: null };
  }
  const key =
    effectiveContextPolicy?.key ??
    (thread.contextPolicy !== undefined && thread.contextPolicyRevision !== undefined
      ? { source: "thread", revision: thread.contextPolicyRevision }
      : { source: "baseline" });
  const isRetained =
    launch.state === "retained" ||
    !sameContextPolicyEffectiveKey(binding.key, key) ||
    binding.threadRevision !==
      (effectiveContextPolicy?.threadRevision ?? thread.contextPolicyRevision) ||
    !modelSelectionsEqual(launch.modelSelection, thread.modelSelection);
  return {
    launch: isRetained ? { ...launch, state: "retained" } : launch,
    thresholdTokens: launch.thresholdTokens,
  };
}

export interface StoredProjectContextPolicyState {
  readonly effective: ContextPolicy | undefined;
  readonly revision: string | undefined;
  readonly unstampedRaw: ContextPolicy | undefined;
}

export function readStoredProjectContextPolicy(
  entry: ProjectSettingsOverrides | undefined,
): StoredProjectContextPolicyState {
  if (entry === undefined) {
    return { effective: undefined, revision: undefined, unstampedRaw: undefined };
  }
  const complete = withoutIncompleteProjectContextDefaults(entry);
  if (complete.contextPolicy !== undefined && complete.contextPolicyRevision !== undefined) {
    return {
      effective: complete.contextPolicy,
      revision: complete.contextPolicyRevision,
      unstampedRaw: undefined,
    };
  }
  return {
    effective: undefined,
    revision: undefined,
    unstampedRaw: entry.contextPolicy,
  };
}

export type ContextPointParseResult =
  | { readonly ok: true; readonly point: ContextPoint }
  | { readonly ok: false; readonly error: "empty" | "invalidNumber" | "outOfRange" };

const TOKENS_INPUT_PATTERN =
  /^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,3}(?:[ \u00A0\u202F]\d{3})+|\d+(?:_\d+)+)$/;
const WINDOW_SHARE_INPUT_PATTERN = /^\d+(?:[.,]\d{1,2})?$/;

export function parseContextPointInput(
  unit: ContextPoint["unit"],
  raw: string,
): ContextPointParseResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, error: "empty" };
  if (unit === "tokens") {
    if (!TOKENS_INPUT_PATTERN.test(trimmed)) return { ok: false, error: "invalidNumber" };
    const value = Number(trimmed.replace(/[,_ \u00A0\u202F]/g, ""));
    if (!Number.isSafeInteger(value) || value < 1) return { ok: false, error: "outOfRange" };
    return { ok: true, point: { unit: "tokens", value } };
  }
  const stripped = trimmed.endsWith("%") ? trimmed.slice(0, -1).trim() : trimmed;
  if (!WINDOW_SHARE_INPUT_PATTERN.test(stripped)) return { ok: false, error: "invalidNumber" };
  const [wholePart = "0", fracPart = ""] = stripped.replace(",", ".").split(".");
  const basisPoints = Number(wholePart) * 100 + Number(fracPart.padEnd(2, "0"));
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 1 || basisPoints > 9_999) {
    return { ok: false, error: "outOfRange" };
  }
  return { ok: true, point: { unit: "windowShare", basisPoints } };
}

export function classifyContextPolicyCommandError(error: unknown): "rejected" | "unknown" {
  if (isRpcClientError(error)) return "unknown";
  if (typeof error !== "object" || error === null || !("_tag" in error)) return "rejected";
  return error._tag === "TimeoutError" ||
    error._tag === "TimeoutException" ||
    error._tag === "ConnectionTransientError" ||
    error._tag === "EnvironmentRpcUnavailableError"
    ? "unknown"
    : "rejected";
}

export function formatContextPointForInput(point: ContextPoint): string {
  if (point.unit === "tokens") return String(point.value);
  const whole = Math.floor(point.basisPoints / 100);
  const frac = point.basisPoints % 100;
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(2, "0").replace(/0+$/, "")}`;
}

export function convertContextPointUnit(
  point: ContextPoint,
  nextUnit: ContextPoint["unit"],
  windowTokens: number | undefined,
): ContextPoint {
  if (point.unit === nextUnit) return point;
  if (nextUnit === "tokens") {
    const resolved = resolveContextPoint(point, windowTokens);
    return { unit: "tokens", value: resolved !== undefined && resolved >= 1 ? resolved : 100_000 };
  }
  if (point.unit !== "tokens") return point;
  if (windowTokens === undefined || !Number.isSafeInteger(windowTokens) || windowTokens < 1) {
    return { unit: "windowShare", basisPoints: 8_000 };
  }
  const basisPoints = Math.min(
    9_999,
    Math.max(1, Math.round((point.value / windowTokens) * 10_000)),
  );
  return { unit: "windowShare", basisPoints };
}

export interface ContextPolicyScaleBounds {
  readonly minTokens: number;
  readonly maxTokens: number;
  readonly minBasisPoints: number;
  readonly maxBasisPoints: number;
}

export function contextPolicyBoundsForScale(
  capability: ContextPolicyCapability | undefined,
  windowTokens: number,
): ContextPolicyScaleBounds | null {
  if (!Number.isSafeInteger(windowTokens) || windowTokens < 2) return null;
  const limits =
    capability !== undefined && capability.mode !== "none" ? capability.limits : undefined;
  const minTokens = Math.max(1, limits?.minTokens ?? 1);
  const maxTokens = Math.min(
    limits?.maxTokens ?? Number.MAX_SAFE_INTEGER,
    windowTokens - 1 - (limits?.windowReserveTokens ?? 0),
  );
  if (maxTokens < minTokens) return null;
  const minBasisPoints = Math.max(1, Math.ceil((minTokens / windowTokens) * 10_000));
  const maxBasisPoints = Math.min(9_999, Math.floor((maxTokens / windowTokens) * 10_000));
  return {
    minTokens,
    maxTokens,
    minBasisPoints: Math.min(minBasisPoints, Math.max(1, maxBasisPoints)),
    maxBasisPoints: Math.max(1, maxBasisPoints),
  };
}

export type ThreadContextPolicyValidationResult =
  | { readonly valid: true; readonly pendingUnknownWindow: boolean }
  | {
      readonly valid: false;
      readonly field: "mode" | "at" | "backgroundAt";
      readonly reason:
        | AgentPanelContextPolicyParkedReason
        | "sessionCheck"
        | "backgroundNotLower"
        | "unitMismatch";
    };

export function validateThreadContextPolicyDraft(input: {
  readonly policy: ThreadContextPolicy | null;
  readonly capability: ContextPolicyCapability | undefined;
  readonly windowTokens: number | undefined;
  readonly sessionQualified: boolean;
}): ThreadContextPolicyValidationResult {
  const { policy, capability, windowTokens, sessionQualified } = input;
  if (policy === null || policy.mode === "providerDefaults") {
    return { valid: true, pendingUnknownWindow: false };
  }
  if (policy.mode === "threshold" && policy.backgroundAt !== undefined) {
    if (policy.backgroundAt.unit !== policy.at.unit) {
      return { valid: false, field: "backgroundAt", reason: "unitMismatch" };
    }
    const atValue = policy.at.unit === "tokens" ? policy.at.value : policy.at.basisPoints;
    const bgValue =
      policy.backgroundAt.unit === "tokens"
        ? policy.backgroundAt.value
        : policy.backgroundAt.basisPoints;
    if (bgValue >= atValue) {
      return { valid: false, field: "backgroundAt", reason: "backgroundNotLower" };
    }
  }
  const resolution = resolveContextPolicy({
    policy,
    capability,
    windowTokens,
    sessionQualified,
    editing: true,
  });
  if (resolution.status === "parked") {
    const field =
      resolution.reason === "unsupportedBackground" || resolution.reason === "collapsedPoints"
        ? "backgroundAt"
        : resolution.reason === "unsupportedOff"
          ? "mode"
          : "at";
    return { valid: false, field, reason: resolution.reason };
  }
  if (resolution.status === "pending" && resolution.reason === "sessionCheck") {
    return { valid: false, field: "mode", reason: "sessionCheck" };
  }
  return { valid: true, pendingUnknownWindow: resolution.status === "pending" };
}

export type ProjectContextPolicyValidationResult =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly field: "at" | "backgroundAt";
      readonly reason: "backgroundNotLower" | "unitMismatch";
    };

export function validateProjectContextPolicyDraft(
  policy: ContextPolicy | null,
): ProjectContextPolicyValidationResult {
  if (policy === null || policy.mode === "off") return { valid: true };
  if (policy.backgroundAt !== undefined) {
    if (policy.backgroundAt.unit !== policy.at.unit) {
      return { valid: false, field: "backgroundAt", reason: "unitMismatch" };
    }
    const atValue = policy.at.unit === "tokens" ? policy.at.value : policy.at.basisPoints;
    const bgValue =
      policy.backgroundAt.unit === "tokens"
        ? policy.backgroundAt.value
        : policy.backgroundAt.basisPoints;
    if (bgValue >= atValue) {
      return { valid: false, field: "backgroundAt", reason: "backgroundNotLower" };
    }
  }
  return { valid: true };
}

export interface ProjectContextPolicyFitPreview {
  readonly windowTokens: number;
  readonly atTokens: number | undefined;
  readonly backgroundAtTokens: number | undefined;
  readonly exceedsWindow: boolean;
  readonly collapsed: boolean;
}

const DEFAULT_PROJECT_POLICY_PREVIEW_WINDOWS = [200_000, 1_000_000] as const;

export function projectContextPolicyFitPreviews(
  policy: Extract<ContextPolicy, { readonly mode: "threshold" }>,
  sampleWindows: ReadonlyArray<number> = DEFAULT_PROJECT_POLICY_PREVIEW_WINDOWS,
): ReadonlyArray<ProjectContextPolicyFitPreview> {
  return sampleWindows.map((windowTokens) => {
    const atTokens = resolveContextPoint(policy.at, windowTokens);
    const backgroundAtTokens =
      policy.backgroundAt === undefined
        ? undefined
        : resolveContextPoint(policy.backgroundAt, windowTokens);
    return {
      windowTokens,
      atTokens,
      backgroundAtTokens,
      exceedsWindow: atTokens !== undefined && atTokens >= windowTokens,
      collapsed:
        atTokens !== undefined &&
        backgroundAtTokens !== undefined &&
        backgroundAtTokens >= atTokens,
    };
  });
}

export interface ContextMeterMarker {
  readonly kind: "observed" | "applied" | "appliedBackground";
  readonly percent: number;
  readonly tokens: number;
}

const CONTEXT_METER_MARKER_KIND_ORDER: Record<ContextMeterMarker["kind"], number> = {
  appliedBackground: 0,
  applied: 1,
  observed: 2,
};

function liveAppliedContextPolicyTarget(
  policy: AgentPanelContextPolicy | null,
): ContextPolicyTarget | null {
  if (policy === null || policy.status.kind === "unknown") return null;
  if (policy.status.kind === "applied" && !policy.target.divergentFromLive) {
    return policy.status.target;
  }
  return policy.activeApplied !== null ? policy.activeApplied.target : null;
}

/**
 * Single visibility decision for an observed provider auto-compaction estimate, shared by both
 * the context rows and the meter marker. Derived from the active attachment's binding and active
 * provider declaration (never the selected target's declaration); held off while policy status
 * is unknown.
 */
function shouldShowObservedAutoCompactEstimate(input: {
  readonly observedThreshold: number | null;
  readonly policy: AgentPanelContextPolicy | null;
  readonly activeCapability: ContextPolicyCapability | undefined;
}): boolean {
  const { observedThreshold, policy, activeCapability } = input;
  if (observedThreshold === null) return false;
  if (policy === null) return true;
  if (policy.status.kind === "unknown") return false;
  const liveAppliedTarget = liveAppliedContextPolicyTarget(policy);
  if (liveAppliedTarget === null || liveAppliedTarget.mode === "defaults") return true;
  if (liveAppliedTarget.mode === "off") return false;
  return (
    activeCapability?.mode === "t3" ||
    (activeCapability?.mode === "native" && activeCapability.nativeMayCompactEarlier === true)
  );
}

/**
 * Computes confirmed markers on the active conversation's context meter.
 * Never places an unapplied/pending/parked/failed saved policy on the meter, and keeps exact
 * per-kind token counts without merging distinct values into one.
 */
export function selectContextMeterMarkers(input: {
  readonly windowMaxTokens: number | null;
  readonly observedThreshold: number | null;
  readonly policy: AgentPanelContextPolicy | null;
  readonly activeCapability?: ContextPolicyCapability | undefined;
  readonly showObservedEstimate?: boolean;
  readonly claudeLaunchThreshold?: number | null;
}): ReadonlyArray<ContextMeterMarker> {
  const { windowMaxTokens, observedThreshold, policy } = input;
  if (windowMaxTokens === null || windowMaxTokens <= 0) return [];
  const markers: Array<ContextMeterMarker> = [];
  const push = (tokens: number, kind: ContextMeterMarker["kind"]) => {
    if (!Number.isFinite(tokens) || tokens <= 0 || tokens >= windowMaxTokens) return;
    markers.push({ kind, percent: (tokens / windowMaxTokens) * 100, tokens });
  };
  const liveAppliedTarget =
    input.claudeLaunchThreshold === undefined
      ? liveAppliedContextPolicyTarget(policy)
      : input.claudeLaunchThreshold === null
        ? null
        : { mode: "threshold" as const, atTokens: input.claudeLaunchThreshold };

  if (liveAppliedTarget?.mode === "threshold") {
    if (liveAppliedTarget.backgroundAtTokens !== undefined) {
      push(liveAppliedTarget.backgroundAtTokens, "appliedBackground");
    }
    push(liveAppliedTarget.atTokens, "applied");
  }
  const showObserved =
    input.showObservedEstimate ??
    shouldShowObservedAutoCompactEstimate({
      observedThreshold,
      policy,
      activeCapability: input.activeCapability,
    });
  if (showObserved && observedThreshold !== null) {
    push(observedThreshold, "observed");
  }

  markers.sort(
    (left, right) =>
      left.percent - right.percent ||
      CONTEXT_METER_MARKER_KIND_ORDER[left.kind] - CONTEXT_METER_MARKER_KIND_ORDER[right.kind],
  );
  return markers;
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

function selectContextPolicy(input: {
  readonly projection: ThreadStructure | null;
  readonly active: OrchestrationV2ProviderThread | undefined;
  readonly config: AgentPanelConfig | null;
  readonly isLinked: boolean;
  readonly evidenceCurrent: boolean;
  readonly displayWindowTokens: number | undefined;
  readonly claudeLaunch: ReturnType<typeof selectClaudeLaunchPolicy>;
}): AgentPanelContextPolicy | null {
  const { projection, active, config, isLinked, evidenceCurrent, displayWindowTokens } = input;
  if (projection === null) return null;

  if (!isLinked) {
    if (config?.environment.capabilities.threadContextPolicy !== true) return null;
  } else {
    const hasLinkedPolicyData =
      projection.effectiveContextPolicy !== undefined ||
      projection.thread.contextPolicy !== undefined ||
      projection.thread.contextPolicyRevision !== undefined ||
      active?.contextPolicyBinding !== undefined ||
      active?.contextPolicyNegotiation !== undefined ||
      projection.thread.contextPolicyGate !== undefined;
    if (!hasLinkedPolicyData) return null;
  }

  const targetSelection = projection.thread.modelSelection;
  const reportedLiveSelection =
    input.claudeLaunch === undefined
      ? active?.nativeMetadata?.modelSelection
      : (input.claudeLaunch.launch?.modelSelection ?? undefined);
  const activeUsable =
    active !== undefined && active.status !== "closed" && active.status !== "archived";
  const providerDiverged = activeUsable && active.providerInstanceId !== targetSelection.instanceId;
  const modelDiverged =
    activeUsable &&
    reportedLiveSelection !== undefined &&
    !modelSelectionsEqual(reportedLiveSelection, targetSelection);
  const divergentFromLive = providerDiverged || modelDiverged;

  const targetProvider = isLinked
    ? undefined
    : config?.providers.find((entry) => entry.instanceId === targetSelection.instanceId);
  const targetModel = targetProvider?.models.find((entry) => entry.slug === targetSelection.model);
  const targetDriver = targetProvider?.driver ?? (!providerDiverged ? active?.driver : undefined);
  const targetProviderName =
    targetProvider?.displayName ??
    (targetProvider ? PROVIDER_DISPLAY_NAMES[targetProvider.driver] : undefined) ??
    (!providerDiverged && active ? PROVIDER_DISPLAY_NAMES[active.driver] : undefined) ??
    targetSelection.instanceId;
  const targetModelName = targetModel?.name ?? targetSelection.model;

  const liveProvider =
    !isLinked && active !== undefined
      ? config?.providers.find((entry) => entry.instanceId === active.providerInstanceId)
      : undefined;
  const liveProviderName =
    divergentFromLive && active !== undefined
      ? (liveProvider?.displayName ??
        (liveProvider ? PROVIDER_DISPLAY_NAMES[liveProvider.driver] : undefined) ??
        PROVIDER_DISPLAY_NAMES[active.driver] ??
        active.providerInstanceId)
      : null;
  const liveModel =
    liveProvider !== undefined && reportedLiveSelection !== undefined
      ? liveProvider.models.find((entry) => entry.slug === reportedLiveSelection.model)
      : undefined;
  const liveModelName =
    divergentFromLive && reportedLiveSelection !== undefined
      ? (liveModel?.name ?? reportedLiveSelection.model)
      : null;

  const threadOverride = projection.thread.contextPolicy;
  const hasThreadOverride = threadOverride !== undefined;
  const storedProject = isLinked
    ? { effective: undefined, revision: undefined, unstampedRaw: undefined }
    : readStoredProjectContextPolicy(
        config?.settings?.projectSettingsOverrides[projection.thread.projectId],
      );
  const effective = projection.effectiveContextPolicy;
  const effectiveKey: ContextPolicyEffectiveKey =
    effective?.key ??
    (threadOverride !== undefined && projection.thread.contextPolicyRevision !== undefined
      ? { source: "thread", revision: projection.thread.contextPolicyRevision }
      : { source: "baseline" });
  const effectivePolicy: ThreadContextPolicy | undefined =
    effective !== undefined ? effective.policy : threadOverride;
  const projectDefault: ContextPolicy | undefined =
    storedProject.effective ??
    (effectiveKey.source === "project" &&
    effectivePolicy !== undefined &&
    effectivePolicy.mode !== "providerDefaults"
      ? effectivePolicy
      : undefined);
  const source: AgentPanelContextPolicySource =
    effectivePolicy?.mode === "providerDefaults"
      ? "providerDefaults"
      : effectiveKey.source === "thread"
        ? "thread"
        : effectiveKey.source === "project"
          ? "project"
          : "baseline";

  const capability = targetProvider?.capabilities?.context?.autoCompaction?.threadPolicy;
  const liveBinding =
    active?.contextPolicyBinding !== undefined &&
    matchesProviderThreadContextPolicyAttachment(active.contextPolicyBinding.attachment, active) &&
    (reportedLiveSelection === undefined ||
      modelSelectionsEqual(active.contextPolicyBinding.basis.modelSelection, reportedLiveSelection))
      ? active.contextPolicyBinding
      : undefined;
  const matchingNegotiation =
    active?.contextPolicyNegotiation !== undefined &&
    matchesProviderThreadContextPolicyAttachment(
      active.contextPolicyNegotiation.attachment,
      active,
    ) &&
    modelSelectionsEqual(active.contextPolicyNegotiation.basis.modelSelection, targetSelection)
      ? active.contextPolicyNegotiation
      : undefined;
  const matchingBinding =
    liveBinding !== undefined &&
    modelSelectionsEqual(liveBinding.basis.modelSelection, targetSelection)
      ? liveBinding
      : undefined;
  const matchingMeasurement =
    active?.contextUsage?.policyMeasurement !== undefined &&
    matchesProviderThreadContextPolicyAttachment(
      active.contextUsage.policyMeasurement.attachment,
      active,
    ) &&
    modelSelectionsEqual(
      active.contextUsage.policyMeasurement.basis.modelSelection,
      targetSelection,
    )
      ? active.contextUsage.policyMeasurement
      : undefined;

  const qualifiedWindowTokens =
    matchingNegotiation?.basis.windowTokens ??
    matchingBinding?.basis.windowTokens ??
    matchingMeasurement?.basis.windowTokens;
  const sessionQualified = matchingNegotiation?.canCompact === true;
  const scaleWindowTokens =
    qualifiedWindowTokens ?? (!divergentFromLive ? displayWindowTokens : undefined);

  const threadRevisionMatches =
    matchingBinding !== undefined &&
    (effectiveKey.source === "thread" ||
      projection.thread.contextPolicyRevision === undefined ||
      matchingBinding.threadRevision === undefined ||
      matchingBinding.threadRevision === projection.thread.contextPolicyRevision);
  const currentBindingMatchesDesired =
    matchingBinding !== undefined &&
    sameContextPolicyEffectiveKey(matchingBinding.key, effectiveKey) &&
    threadRevisionMatches;

  let status: AgentPanelContextPolicyStatus;
  let activeApplied: AgentPanelContextPolicyActiveBinding | null = null;

  if (isLinked) {
    status = { kind: "unknown", reason: "linked" };
  } else if (!evidenceCurrent) {
    status = { kind: "unknown", reason: "stale" };
  } else if (currentBindingMatchesDesired) {
    const result = matchingBinding.result;
    if (result.status === "applied") {
      if (
        result.target.mode === "defaults" &&
        (effectivePolicy === undefined || effectivePolicy.mode === "providerDefaults")
      ) {
        status = { kind: "defaults" };
      } else {
        const backgroundPointInactive =
          effectivePolicy?.mode === "threshold" &&
          effectivePolicy.backgroundAt !== undefined &&
          result.target.mode === "threshold" &&
          result.target.backgroundAtTokens === undefined;
        status = {
          kind: "applied",
          target: result.target,
          basis: matchingBinding.basis,
          backgroundPointInactive,
        };
      }
    } else {
      if (
        matchingBinding.previousApplied !== undefined &&
        matchingBinding.previousApplied.target.mode !== "defaults"
      ) {
        activeApplied = {
          key: matchingBinding.previousApplied.key,
          basis: matchingBinding.previousApplied.basis,
          target: matchingBinding.previousApplied.target,
        };
      }
      if (result.status === "pending") {
        status = { kind: "pending", reason: result.reason };
      } else if (result.status === "parked") {
        status = { kind: "parked", reason: result.reason };
      } else {
        status = { kind: "failed", reason: "bindingFailed" };
      }
    }
  } else {
    if (liveBinding !== undefined) {
      if (
        liveBinding.result.status === "applied" &&
        liveBinding.result.target.mode !== "defaults"
      ) {
        activeApplied = {
          key: liveBinding.key,
          basis: liveBinding.basis,
          target: liveBinding.result.target,
        };
      } else if (
        liveBinding.previousApplied !== undefined &&
        liveBinding.previousApplied.target.mode !== "defaults"
      ) {
        activeApplied = {
          key: liveBinding.previousApplied.key,
          basis: liveBinding.previousApplied.basis,
          target: liveBinding.previousApplied.target,
        };
      }
    }

    if (effectivePolicy === undefined || effectivePolicy.mode === "providerDefaults") {
      if (activeApplied !== null) {
        const reason: AgentPanelContextPolicyPendingReason =
          capability !== undefined &&
          capability.mode !== "none" &&
          capability.applies === "nextRequest"
            ? "nextRequest"
            : "safeSession";
        status = { kind: "pending", reason };
      } else {
        status = { kind: "defaults" };
      }
    } else {
      const resolution = resolveContextPolicy({
        policy: effectivePolicy,
        capability,
        windowTokens: qualifiedWindowTokens,
        sessionQualified,
      });
      if (resolution.status === "parked") {
        status = { kind: "parked", reason: resolution.reason };
      } else if (resolution.status === "pending") {
        status = { kind: "pending", reason: resolution.reason };
      } else if (capability !== undefined && capability.mode === "t3") {
        // Turn-boundary automatic compaction (G3b) is not active in this release.
        status = {
          kind: "pending",
          reason: "turnBoundaryUnavailable",
          resolvedTarget: resolution.target,
        };
      } else {
        const reason: AgentPanelContextPolicyPendingReason =
          capability !== undefined &&
          capability.mode !== "none" &&
          capability.applies === "nextRequest"
            ? "nextRequest"
            : "safeSession";
        status = { kind: "pending", reason, resolvedTarget: resolution.target };
      }
    }
  }

  const launch = input.claudeLaunch?.launch;
  if (launch?.state === "retained" && (status.kind === "defaults" || status.kind === "applied")) {
    status = { kind: "pending", reason: "safeSession" };
  }

  const supportedByServer =
    !isLinked && config?.environment.capabilities.threadContextPolicy === true;
  const blockedByThreadState =
    projection.thread.deletedAt !== null ||
    projection.thread.lineage.relationshipToParent === "subagent";
  const hasThresholdCap =
    capability !== undefined && capability.mode !== "none" && capability.thresholds > 0;
  const hasOffCap =
    capability !== undefined && capability.mode !== "none" && capability.canDisableRoutine;
  const needsSessionCheck =
    capability !== undefined &&
    capability.mode !== "none" &&
    capability.requiresSessionCheck === true &&
    !sessionQualified;
  const canSaveThreshold =
    evidenceCurrent &&
    supportedByServer &&
    !blockedByThreadState &&
    hasThresholdCap &&
    !needsSessionCheck;
  const canSaveOff =
    evidenceCurrent &&
    supportedByServer &&
    !blockedByThreadState &&
    hasOffCap &&
    !needsSessionCheck;
  const supportsBackground = canSaveThreshold && capability?.thresholds === 2;
  const canResetToProject =
    evidenceCurrent && supportedByServer && !blockedByThreadState && hasThreadOverride;
  const canBypassToProviderDefaults =
    evidenceCurrent &&
    supportedByServer &&
    !blockedByThreadState &&
    projectDefault !== undefined &&
    effectivePolicy?.mode !== "providerDefaults";
  const canWriteAnyAction =
    canSaveThreshold || canSaveOff || canResetToProject || canBypassToProviderDefaults;
  const cannotEditReason: AgentPanelContextPolicyEditability["cannotEditReason"] = !evidenceCurrent
    ? null
    : blockedByThreadState
      ? "subagentOrDeleted"
      : needsSessionCheck
        ? "sessionCheck"
        : !hasThresholdCap && !hasOffCap
          ? "unsupported"
          : null;

  const previewAtTokens =
    effectivePolicy?.mode === "threshold"
      ? resolveContextPoint(effectivePolicy.at, scaleWindowTokens)
      : undefined;
  const previewBackgroundAtTokens =
    effectivePolicy?.mode === "threshold" && effectivePolicy.backgroundAt !== undefined
      ? resolveContextPoint(effectivePolicy.backgroundAt, scaleWindowTokens)
      : undefined;

  return {
    evidenceCurrent,
    source,
    effectiveKey,
    effectivePolicy,
    threadOverride,
    projectDefault,
    hasThreadOverride,
    canResetToProject,
    canBypassToProviderDefaults,
    capability,
    target: {
      selection: targetSelection,
      providerName: targetProviderName,
      modelName: targetModelName,
      driver: targetDriver,
      divergentFromLive,
      liveProviderName,
      liveModelName,
    },
    status,
    activeApplied,
    ...(launch == null ? {} : { claudeLaunch: launch }),
    previewTokens: {
      atTokens: previewAtTokens,
      backgroundAtTokens: previewBackgroundAtTokens,
      windowTokens: scaleWindowTokens,
      windowQualified: qualifiedWindowTokens !== undefined,
    },
    editable: {
      isDirect: !isLinked,
      supportedByServer,
      blockedByThreadState,
      canSaveThreshold,
      canSaveOff,
      supportsBackground,
      showCustomThresholdSwitch: canSaveThreshold && !canSaveOff,
      canWriteAnyAction,
      cannotEditReason,
      limits:
        capability !== undefined && capability.mode !== "none" ? capability.limits : undefined,
      qualifiedWindowTokens,
      scaleWindowTokens,
      sessionQualified,
    },
  };
}

export function selectAgentPanel(
  input: {
    readonly projection: ThreadStructure | null;
    readonly environmentLabel: string;
  } & (
    | {
        readonly connection?: "direct";
        readonly evidenceCurrent?: boolean;
        readonly shell: PanelShell | null;
        readonly config: AgentPanelConfig | null;
        readonly projectPath: string | null;
      }
    | { readonly connection: "linked" }
  ),
) {
  const { projection } = input;
  const isLinked = input.connection === "linked";
  const evidenceCurrent = isLinked ? false : (input.evidenceCurrent ?? true);
  const shell = isLinked ? null : input.shell;
  const config = isLinked ? null : input.config;
  const thread = projection?.thread ?? shell;
  if (thread === null) return null;
  const providerThreads = projection?.providerThreads ?? [];
  const providerTurns = projection?.providerTurns ?? [];
  const active = providerThreads.find(
    (threadState) => threadState.id === thread.activeProviderThreadId,
  );
  const claudeLaunch = selectClaudeLaunchPolicy({
    providerThread: active,
    thread,
    effectiveContextPolicy: projection?.effectiveContextPolicy,
    evidenceCurrent,
  });
  const instanceId = active?.providerInstanceId ?? thread.modelSelection.instanceId;
  const provider = config?.providers.find((entry) => entry.instanceId === instanceId);
  const reportedSelection = active?.nativeMetadata?.modelSelection;
  const selection =
    claudeLaunch !== undefined
      ? claudeLaunch.launch === null
        ? thread.modelSelection
        : claudeLaunch.launch.modelSelection
      : reportedSelection?.instanceId === instanceId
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
  const autoCompactThreshold =
    claudeLaunch !== undefined
      ? claudeLaunch.thresholdTokens
      : (window?.autoCompactThreshold ??
        liveUsage?.autoCompactThreshold ??
        active?.contextUsage?.autoCompactThreshold ??
        null);
  const displayWindowTokens =
    window?.maxTokens != null && window.maxTokens > 0 ? window.maxTokens : undefined;
  const policy = selectContextPolicy({
    projection,
    active,
    config,
    isLinked,
    evidenceCurrent,
    displayWindowTokens,
    claudeLaunch,
  });
  const activeCapability =
    !isLinked && active !== undefined
      ? provider?.capabilities?.context?.autoCompaction?.threadPolicy
      : undefined;
  const showObservedAutoCompactEstimate =
    claudeLaunch === undefined &&
    shouldShowObservedAutoCompactEstimate({
      observedThreshold: autoCompactThreshold,
      policy,
      activeCapability,
    });
  const meterMarkers = selectContextMeterMarkers({
    windowMaxTokens: window?.maxTokens ?? null,
    observedThreshold: autoCompactThreshold,
    policy,
    showObservedEstimate: showObservedAutoCompactEstimate,
    ...(claudeLaunch === undefined ? {} : { claudeLaunchThreshold: claudeLaunch.thresholdTokens }),
  });
  const context = {
    window: reading(
      window !== null && claudeLaunch !== undefined
        ? { ...window, autoCompactThreshold: claudeLaunch.thresholdTokens }
        : window,
      contextCapabilities?.usageReporting !== "none",
    ),
    autoCompactThreshold,
    ...(claudeLaunch === undefined ? {} : { claudeLaunch }),
    showObservedAutoCompactEstimate,
    lastCompaction: reading(
      latestCompaction && {
        at: DateTime.formatIso(latestCompaction.completedAt ?? latestCompaction.updatedAt),
        before: latestCompaction.beforeTokenCount,
        after: latestCompaction.afterTokenCount,
      },
    ),
    manualCompaction: contextCapabilities?.manualCompaction === true,
    policy,
    meterMarkers,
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

interface ProjectCheckoutLabelInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly environmentLabel: string;
  readonly workspaceRoot?: string | null | undefined;
  readonly displayUrl?: string | null | undefined;
}

function projectCheckoutConnectionAddress(entry: {
  readonly environmentId: EnvironmentId;
  readonly displayUrl?: string | null | undefined;
}): string {
  const url = entry.displayUrl?.trim();
  if (!url) return entry.environmentId;
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/**
 * Formats checkout labels for a project scope, keyed strictly by `(environmentId, projectId)`.
 * Adds the checkout path when another unique member shares the display name, and adds the
 * environment's existing connection address (host, full displayUrl, or environmentId) when both
 * display name and path collide.
 */
export function formatProjectCheckoutLabels(
  members: readonly ProjectCheckoutLabelInput[],
): ReadonlyMap<string, string> {
  const uniqueMembers: Array<{
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly displayName: string;
    readonly path: string;
    readonly displayUrl: string | null;
  }> = [];
  const seen = new Set<string>();
  for (const member of members) {
    const key = `${member.environmentId}:${member.projectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueMembers.push({
      key,
      environmentId: member.environmentId,
      projectId: member.projectId,
      displayName: member.environmentLabel.trim() || member.environmentId,
      path: member.workspaceRoot?.trim() ?? "",
      displayUrl: member.displayUrl?.trim() || null,
    });
  }

  const labels = new Map<string, string>();
  for (const entry of uniqueMembers) {
    const sameName = uniqueMembers.filter(
      (other) => other.key !== entry.key && other.displayName === entry.displayName,
    );
    if (sameName.length === 0) {
      labels.set(entry.key, entry.displayName);
      continue;
    }
    const sameNameAndPath = sameName.filter((other) => other.path === entry.path);
    if (entry.path.length > 0 && sameNameAndPath.length === 0) {
      labels.set(entry.key, `${entry.displayName} · ${entry.path}`);
      continue;
    }
    const connectionPeers = (entry.path.length === 0 ? sameName : sameNameAndPath).filter(
      (other) => other.environmentId !== entry.environmentId,
    );
    let connectionIdentifier = "";
    if (connectionPeers.length > 0) {
      const address = projectCheckoutConnectionAddress(entry);
      const addressCollides = connectionPeers.some(
        (other) => projectCheckoutConnectionAddress(other) === address,
      );
      if (!addressCollides) {
        connectionIdentifier = address;
      } else {
        const fullUrl = entry.displayUrl || entry.environmentId;
        const fullUrlCollides = connectionPeers.some(
          (other) => (other.displayUrl || other.environmentId) === fullUrl,
        );
        connectionIdentifier = fullUrlCollides ? entry.environmentId : fullUrl;
      }
    }
    const sameEnvCollides = sameNameAndPath.some(
      (other) => other.environmentId === entry.environmentId,
    );
    const pathPart = entry.path || (sameEnvCollides ? entry.projectId : "");
    const sameEnvDisambiguator = sameEnvCollides && entry.path.length > 0 ? entry.projectId : "";
    labels.set(
      entry.key,
      [entry.displayName, connectionIdentifier, pathPart, sameEnvDisambiguator]
        .filter(Boolean)
        .join(" · "),
    );
  }
  return labels;
}
