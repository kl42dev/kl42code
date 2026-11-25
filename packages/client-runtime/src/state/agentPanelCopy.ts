import type {
  ContextPoint,
  ContextPolicy,
  ContextPolicyTarget,
  OrchestrationV2ProviderThread,
  ServerProvider,
  ThreadContextPolicy,
  ThreadUsageTotals,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatCount } from "@t3tools/shared/usageFormat";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  formatContextPointForInput,
  type AgentPanel,
  type AgentPanelContextPolicy,
  type AgentPanelContextPolicyParkedReason,
  type AgentPanelContextPolicyPendingReason,
  type AgentPanelContextPolicySource,
  type AgentPanelCostReading,
  type ContextMeterMarker,
  type ContextPointParseResult,
  type ThreadContextPolicyValidationResult,
} from "./agentPanel.ts";

type Reading<Value> =
  | { readonly kind: "known"; readonly value: Value }
  | { readonly kind: "unknown" }
  | { readonly kind: "unsupported" };
type Costs = NonNullable<ThreadUsageTotals["costs"]>;
type Cost = Costs[number];

const TOKEN_LABELS = {
  input: msg("Input tokens"),
  output: msg("Output tokens"),
  cacheRead: msg("Cache read tokens"),
  cacheWrite: msg("Cache write tokens"),
  reasoning: msg("Reasoning tokens"),
};

const SESSION_STATUS: Record<OrchestrationV2ProviderThread["status"], string> = {
  not_loaded: msg("Not loaded"),
  idle: msg("Idle"),
  active: msg("Active"),
  archived: msg("Archived"),
  closed: msg("Closed"),
  error: msg("Error"),
};

const COST_SOURCES: Record<Cost["source"], string> = {
  providerReported: msg("Reported by the provider"),
  modelPriced: msg("Estimated by T3"),
  mixed: msg("Includes T3 estimates"),
};

function createFormatters(locale: string) {
  return {
    date: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }),
    cost: new Intl.NumberFormat(locale, { maximumSignificantDigits: 6 }),
    costFloor: new Intl.NumberFormat(locale, {
      maximumSignificantDigits: 6,
      roundingMode: "floor",
    }),
  };
}

const formattersByLocale = new Map<string, ReturnType<typeof createFormatters>>();

function formattersFor(locale: string) {
  let formatters = formattersByLocale.get(locale);
  if (formatters === undefined) {
    formatters = createFormatters(locale);
    formattersByLocale.set(locale, formatters);
  }
  return formatters;
}

export function linkedAgentPanelNote(label: string, resolve: MFunctionType): string {
  return resolve(
    msg("Connect to {label} to see its provider account and usage limits.", { label }),
  );
}

function formatReading<Value>(
  measurement: Reading<Value>,
  format: (value: Value) => string,
  resolve: MFunctionType,
) {
  switch (measurement.kind) {
    case "known":
      return format(measurement.value);
    case "unknown":
      return resolve(msg("Unknown"));
    case "unsupported":
      return resolve(msg("Not supported by this provider"));
  }
}

export function formatAgentPanelCosts(
  costs: AgentPanelCostReading,
  locale: string,
  resolve: MFunctionType,
) {
  const hasUnpricedTurns = costs.hasUnpricedTurns;
  const formatters = formattersFor(locale);
  const amountFormat = hasUnpricedTurns === true ? formatters.costFloor : formatters.cost;
  const value = formatReading(
    costs,
    (values) =>
      values
        .map(({ amount, currency, source }) => {
          const value = amountFormat.format(amount);
          const cost = resolve(
            msg("{value} {currency} · {source}", {
              value,
              currency,
              source: resolve(COST_SOURCES[source]),
            }),
          );
          return hasUnpricedTurns === true ? resolve(msg("At least {cost}", { cost })) : cost;
        })
        .join("\n"),
    resolve,
  );
  const coverageNote =
    hasUnpricedTurns === true
      ? resolve(msg("Cost is unknown for some finished turns."))
      : hasUnpricedTurns === false && costs.kind === "known" && costs.value.length > 0
        ? resolve(msg("Cost is available for every included turn."))
        : null;
  return { value, coverageNote };
}

const CONTEXT_POLICY_SOURCE_LABELS: Record<AgentPanelContextPolicySource, string> = {
  thread: msg("Thread override"),
  project: msg("Project default"),
  providerDefaults: msg("Thread bypasses project default"),
  baseline: msg("Default"),
};

const CONTEXT_POLICY_PENDING_REASONS: Record<AgentPanelContextPolicyPendingReason, string> = {
  unknownWindow: msg("Waiting for the session to report a qualified context window size."),
  sessionCheck: msg("Waiting for the session to report whether it supports compaction."),
  safeSession: msg("Applies when a new session starts if this harness applies it."),
  nextRequest: msg("Applies on the next request if this harness applies it."),
  qualifiedUsage: msg("Waiting for a qualified context usage measurement."),
  idleBoundary: msg("Waiting for the current turn to finish."),
  turnBoundaryUnavailable: msg("Automatic turn-boundary compaction is not active in this release."),
};

const CONTEXT_POLICY_PARKED_REASONS: Record<AgentPanelContextPolicyParkedReason, string> = {
  unsupportedThreshold: msg(
    "This provider or model version does not support custom compaction thresholds.",
  ),
  unsupportedOff: msg("This provider or model version cannot turn automatic compaction off."),
  unsupportedBackground: msg(
    "This provider or model version does not support a separate background compaction threshold.",
  ),
  outOfRange: msg("The saved threshold is outside this model's allowed range."),
  collapsedPoints: msg(
    "The background and main thresholds resolve to the same token count for this window.",
  ),
  providerDisabled: msg("Automatic compaction is disabled by the provider configuration."),
  managedRestriction: msg("Blocked by a managed provider restriction."),
  noConfiguredMethods: msg("No compaction method is available for this session."),
  pausedAfterAttempt: msg("Paused after a recent compaction attempt."),
};

export const CUSTOM_THRESHOLD_SWITCH_HELP = msg(
  "Turning this off returns to the provider's own automatic compaction. Compaction can still happen.",
);

export function formatContextPoint(
  point: ContextPoint,
  locale: string,
  resolve: MFunctionType,
): string {
  if (point.unit === "tokens") {
    return resolve(msg("{tokens} tokens", { tokens: formatCount(point.value, locale) }));
  }
  return resolve(msg("{percent}% of window", { percent: formatContextPointForInput(point) }));
}

export function formatSavedContextPolicy(
  policy: ThreadContextPolicy | ContextPolicy | undefined,
  locale: string,
  resolve: MFunctionType,
): string {
  if (policy === undefined || policy.mode === "providerDefaults") {
    return resolve(msg("Provider defaults"));
  }
  if (policy.mode === "off") {
    return resolve(msg("Off"));
  }
  const at = formatContextPoint(policy.at, locale, resolve);
  if (policy.backgroundAt !== undefined) {
    return resolve(
      msg("Compact at {at} · Background at {background}", {
        at,
        background: formatContextPoint(policy.backgroundAt, locale, resolve),
      }),
    );
  }
  return resolve(msg("Compact at {at}", { at }));
}

function formatAppliedContextPolicyTarget(
  target: ContextPolicyTarget,
  locale: string,
  resolve: MFunctionType,
): string {
  if (target.mode === "defaults") return resolve(msg("Provider defaults"));
  if (target.mode === "off") return resolve(msg("Automatic compaction is off for this session."));
  const at = formatCount(target.atTokens, locale);
  if (target.backgroundAtTokens !== undefined) {
    return resolve(
      msg("Applied at {at} tokens · Background at {background} tokens", {
        at,
        background: formatCount(target.backgroundAtTokens, locale),
      }),
    );
  }
  return resolve(msg("Applied at {at} tokens", { at }));
}

export function describeContextPointParseError(
  error: Extract<ContextPointParseResult, { readonly ok: false }>["error"],
  unit: ContextPoint["unit"],
  resolve: MFunctionType,
): string {
  switch (error) {
    case "empty":
      return resolve(msg("Enter a value."));
    case "invalidNumber":
      return unit === "tokens"
        ? resolve(msg("Enter a whole number of tokens."))
        : resolve(msg("Enter a percentage between 0.01 and 99.99."));
    case "outOfRange":
      return unit === "tokens"
        ? resolve(msg("Enter at least 1 token."))
        : resolve(msg("Enter a percentage between 0.01% and 99.99%."));
  }
}

export function describeContextPolicyValidationError(
  reason: Extract<ThreadContextPolicyValidationResult, { readonly valid: false }>["reason"],
  resolve: MFunctionType,
  limits?: {
    readonly minTokens?: number;
    readonly maxTokens?: number;
    readonly windowReserveTokens?: number;
    readonly windowTokens?: number;
  },
  locale = "en",
): string {
  if (reason === "backgroundNotLower") {
    return resolve(msg("Background compaction must be lower than the main threshold."));
  }
  if (reason === "unitMismatch") {
    return resolve(msg("Main and background thresholds must use the same unit."));
  }
  if (reason === "sessionCheck") {
    return resolve(CONTEXT_POLICY_PENDING_REASONS.sessionCheck);
  }
  if (reason === "outOfRange" && limits !== undefined) {
    const min = limits.minTokens;
    const maxFromWindow =
      limits.windowTokens === undefined
        ? undefined
        : limits.windowTokens - 1 - (limits.windowReserveTokens ?? 0);
    const max =
      limits.maxTokens !== undefined && maxFromWindow !== undefined
        ? Math.min(limits.maxTokens, maxFromWindow)
        : (limits.maxTokens ?? maxFromWindow);
    if (min !== undefined && max !== undefined && max >= min) {
      return resolve(
        msg("Threshold must be between {min} and {max} tokens.", {
          min: formatCount(min, locale),
          max: formatCount(max, locale),
        }),
      );
    }
    if (min !== undefined) {
      return resolve(
        msg("Threshold must be at least {min} tokens.", { min: formatCount(min, locale) }),
      );
    }
    if (max !== undefined && max > 0) {
      return resolve(
        msg("Threshold must be at most {max} tokens.", { max: formatCount(max, locale) }),
      );
    }
  }
  return resolve(CONTEXT_POLICY_PARKED_REASONS[reason]);
}

export interface PresentedContextPolicy {
  readonly savedSummary: string;
  readonly sourceLabel: string;
  readonly badgeLabel: string;
  readonly badgeTone: "neutral" | "applied" | "warning" | "error";
  readonly statusDetail: string | null;
  readonly activeAppliedNote: string | null;
  readonly timingNote: string | null;
  readonly divergenceNote: string | null;
  readonly claudeIdleCompactionNote: string | null;
  readonly backgroundIgnoredNote: string | null;
  readonly nativeMayCompactEarlierNote: string | null;
  readonly cannotEditNote: string | null;
}

export function presentContextPolicy(
  policy: AgentPanelContextPolicy,
  locale: string,
  resolve: MFunctionType,
): PresentedContextPolicy {
  const savedSummary = formatSavedContextPolicy(policy.effectivePolicy, locale, resolve);
  const sourceLabel = resolve(CONTEXT_POLICY_SOURCE_LABELS[policy.source]);

  let badgeLabel: string;
  let badgeTone: PresentedContextPolicy["badgeTone"];
  let statusDetail: string | null = null;
  switch (policy.status.kind) {
    case "defaults":
      badgeLabel = resolve(msg("Provider defaults"));
      badgeTone = "neutral";
      break;
    case "applied":
      badgeLabel = resolve(msg("Applied"));
      badgeTone = "applied";
      statusDetail = formatAppliedContextPolicyTarget(policy.status.target, locale, resolve);
      break;
    case "pending":
      badgeLabel = resolve(msg("Saved, not applied"));
      badgeTone = "neutral";
      statusDetail = resolve(CONTEXT_POLICY_PENDING_REASONS[policy.status.reason]);
      break;
    case "parked":
      badgeLabel = resolve(msg("Saved, not applied"));
      badgeTone = "warning";
      statusDetail = resolve(CONTEXT_POLICY_PARKED_REASONS[policy.status.reason]);
      break;
    case "failed":
      badgeLabel = resolve(msg("Saved, failed to apply"));
      badgeTone = "error";
      statusDetail = resolve(
        msg("The provider rejected or failed to apply the saved context policy."),
      );
      break;
    case "unknown":
      if (policy.status.reason === "stale") {
        badgeLabel = resolve(msg("Status unknown"));
        badgeTone = "neutral";
        statusDetail = resolve(
          msg("Waiting for this environment to confirm current policy status."),
        );
      } else {
        badgeLabel =
          policy.effectivePolicy === undefined
            ? resolve(msg("Status unknown"))
            : resolve(msg("Saved · Status unknown"));
        badgeTone = "neutral";
        statusDetail = resolve(
          msg("Connect to this environment to see whether the saved policy applies."),
        );
      }
      break;
  }

  let activeAppliedNote: string | null = null;
  if (policy.activeApplied !== null) {
    const activeTarget = policy.activeApplied.target;
    if (activeTarget.mode === "off") {
      activeAppliedNote = resolve(
        msg("Current session still has automatic compaction turned off."),
      );
    } else if (activeTarget.mode === "threshold") {
      activeAppliedNote =
        activeTarget.backgroundAtTokens !== undefined
          ? resolve(
              msg("Current session still compacts at {at} tokens (background {background}).", {
                at: formatCount(activeTarget.atTokens, locale),
                background: formatCount(activeTarget.backgroundAtTokens, locale),
              }),
            )
          : resolve(
              msg("Current session still compacts at {at} tokens.", {
                at: formatCount(activeTarget.atTokens, locale),
              }),
            );
    }
  }

  const timingNote =
    policy.evidenceCurrent &&
    policy.capability !== undefined &&
    policy.capability.mode === "native" &&
    (policy.status.kind === "applied" || policy.status.kind === "defaults")
      ? policy.capability.applies === "nextRequest"
        ? resolve(msg("When this harness applies it, changes apply on the next request."))
        : policy.capability.applies === "nextSession"
          ? resolve(msg("When this harness applies it, changes apply on the next new session."))
          : null
      : null;

  let divergenceNote: string | null = null;
  if (policy.target.divergentFromLive) {
    const live =
      policy.target.liveProviderName !== null && policy.target.liveModelName !== null
        ? `${policy.target.liveProviderName} (${policy.target.liveModelName})`
        : (policy.target.liveProviderName ?? resolve(msg("current session")));
    divergenceNote = resolve(
      msg(
        "Target is {provider} ({model}); current session is {live}. Saved changes apply to the selected target.",
        {
          provider: policy.target.providerName,
          model: policy.target.modelName,
          live,
        },
      ),
    );
  }

  let claudeIdleCompactionNote: string | null = null;
  if (
    policy.claudeLegacyIdleCompaction !== null &&
    policy.claudeLegacyIdleCompaction.mode !== "off"
  ) {
    if (policy.claudeLegacyIdleCompaction.suppressedByAppliedPolicy) {
      claudeIdleCompactionNote =
        policy.claudeLegacyIdleCompaction.mode === "beforeCacheExpires"
          ? resolve(
              msg(
                "On-return compaction is paused while this applied policy is active; server compaction before the prompt cache expires still follows the Claude idle setting.",
              ),
            )
          : resolve(
              msg(
                "On-return compaction prompt and pre-send compaction are paused while this applied policy is active.",
              ),
            );
    } else if (policy.effectivePolicy?.mode === "off") {
      claudeIdleCompactionNote = resolve(
        msg("Claude idle compaction is still active because Off is not applied on this session."),
      );
    } else if (policy.effectivePolicy?.mode === "threshold") {
      claudeIdleCompactionNote = resolve(
        msg("Claude idle compaction remains active while this policy is not applied."),
      );
    }
  }

  const backgroundIgnoredNote =
    (policy.status.kind === "applied" && policy.status.backgroundPointInactive) ||
    (policy.status.kind === "pending" &&
      policy.effectivePolicy?.mode === "threshold" &&
      policy.effectivePolicy.backgroundAt !== undefined &&
      policy.capability !== undefined &&
      policy.capability.mode !== "none" &&
      policy.capability.thresholds < 2)
      ? resolve(msg("This provider ignores the separate background compaction point."))
      : null;

  const nativeMayCompactEarlierNote =
    policy.status.kind === "applied" &&
    policy.capability !== undefined &&
    policy.capability.mode === "t3" &&
    policy.capability.nativeMayCompactEarlier === true
      ? resolve(msg("The provider's own automatic compaction may still run earlier."))
      : null;

  let cannotEditNote: string | null = null;
  if (
    policy.evidenceCurrent &&
    policy.editable.isDirect &&
    policy.editable.supportedByServer &&
    !policy.editable.canSaveThreshold &&
    !policy.editable.canSaveOff
  ) {
    if (policy.editable.cannotEditReason === "subagentOrDeleted") {
      cannotEditNote = resolve(msg("Context policy cannot be edited on this thread."));
    } else if (
      policy.editable.cannotEditReason === "sessionCheck" &&
      policy.status.kind === "defaults"
    ) {
      cannotEditNote = resolve(CONTEXT_POLICY_PENDING_REASONS.sessionCheck);
    } else if (
      policy.editable.cannotEditReason === "unsupported" &&
      policy.status.kind === "defaults"
    ) {
      cannotEditNote = resolve(CONTEXT_POLICY_PARKED_REASONS.unsupportedThreshold);
    }
  }

  return {
    savedSummary,
    sourceLabel,
    badgeLabel,
    badgeTone,
    statusDetail,
    activeAppliedNote,
    timingNote,
    divergenceNote,
    claudeIdleCompactionNote,
    backgroundIgnoredNote,
    nativeMayCompactEarlierNote,
    cannotEditNote,
  };
}

function formatMeterMarkerLabel(
  marker: ContextMeterMarker,
  locale: string,
  resolve: MFunctionType,
): string {
  const tokens = formatCount(marker.tokens, locale);
  switch (marker.kind) {
    case "observed":
      return resolve(msg("Provider auto-compaction estimate (~{tokens} tokens)", { tokens }));
    case "applied":
      return resolve(msg("Applied compaction threshold ({tokens} tokens)", { tokens }));
    case "appliedBackground":
      return resolve(msg("Applied background compaction threshold ({tokens} tokens)", { tokens }));
  }
}

export function presentAgentPanel(panel: AgentPanel, locale: string, resolve: MFunctionType) {
  const { session, context, stats } = panel;
  const formatNumber = (value: number) => formatCount(value, locale);
  const formatText = (value: string) => value;
  const dateFormat = formattersFor(locale).date;
  const formatDate = (iso: string) => dateFormat.format(Date.parse(iso));
  const formatLimit = (limit: NonNullable<ServerProvider["usageLimits"]>["windows"][number]) => {
    const left = remainingPercent(limit);
    const resetsAt = Date.parse(limit.resetsAt ?? "");
    return Number.isFinite(resetsAt)
      ? resolve(msg("{left}% left · Resets {time}", { left, time: dateFormat.format(resetsAt) }))
      : resolve(msg("{left}% left", { left }));
  };

  const instance =
    session.providerName === session.instanceId
      ? session.providerName
      : `${session.providerName} (${session.instanceId})`;
  const sessionRows = [
    { id: "title", label: resolve(msg("Thread")), value: session.title },
    {
      id: "project",
      label: resolve(msg("Project path")),
      value: session.projectPath ?? resolve(msg("Unknown")),
    },
    { id: "environment", label: resolve(msg("Environment")), value: session.environment },
    { id: "provider", label: resolve(msg("Provider instance")), value: instance },
    {
      id: "account",
      label: resolve(msg("Account")),
      value: formatReading(session.account, formatText, resolve),
    },
    {
      id: "status",
      label: resolve(msg("Session status")),
      value: formatReading(session.status, (status) => resolve(SESSION_STATUS[status]), resolve),
    },
    {
      id: "background",
      label: resolve(msg("Background work")),
      value: formatReading(session.backgroundWork, formatNumber, resolve),
    },
    {
      id: "model",
      label: resolve(msg("Model")),
      value: formatReading(session.model, formatText, resolve),
    },
    ...session.options.map(({ id, label, value }) => ({
      id: `option:${id}`,
      label,
      value: typeof value === "boolean" ? resolve(value ? msg("On") : msg("Off")) : value,
    })),
    {
      id: "native-session",
      label: resolve(msg("Native session ID")),
      value: formatReading(session.nativeSessionId, formatText, resolve),
      copyable: session.nativeSessionId.kind === "known",
    },
    ...(session.limits?.unavailable ||
    (!session.limits?.windows.length && !session.limits?.zeroSpendCap)
      ? [
          {
            id: "limits",
            label: resolve(msg("Usage limits")),
            value: session.limits
              ? (limitsNotice(session.limits, resolve) ?? resolve(msg("Unknown")))
              : resolve(msg("Unknown")),
          },
        ]
      : [
          ...session.limits.windows.map((limit) => ({
            id: `limit:${limit.id}`,
            label: limit.label,
            value: formatLimit(limit),
          })),
          ...(session.limits.zeroSpendCap
            ? [
                {
                  id: "spend-cap",
                  label: resolve(msg("Monthly spend cap")),
                  value: resolve(msg("$0")),
                },
              ]
            : []),
        ]),
  ];

  const threshold = context.autoCompactThreshold;
  const confirmedOffOnLive =
    context.policy !== null &&
    ((context.policy.status.kind === "applied" &&
      !context.policy.target.divergentFromLive &&
      context.policy.status.target.mode === "off") ||
      context.policy.activeApplied?.target.mode === "off");
  const nativeAppliedReplacesEstimate =
    context.policy !== null &&
    ((context.policy.status.kind === "applied" &&
      !context.policy.target.divergentFromLive &&
      context.policy.status.target.mode === "threshold") ||
      context.policy.activeApplied?.target.mode === "threshold") &&
    context.policy.capability?.mode === "native" &&
    context.policy.capability.nativeMayCompactEarlier !== true;
  const contextRows = [
    {
      id: "window",
      label: resolve(msg("Context window")),
      value: formatReading(
        context.window,
        (window) => {
          const used = formatNumber(window.usedTokens);
          return window.maxTokens != null && window.maxTokens > 0
            ? resolve(msg("{used} of {max} tokens", { used, max: formatNumber(window.maxTokens) }))
            : resolve(msg("{used} tokens used · Window size unknown", { used }));
        },
        resolve,
      ),
    },
    ...(threshold === null || confirmedOffOnLive || nativeAppliedReplacesEstimate
      ? []
      : [
          {
            id: "threshold",
            label: resolve(msg("Provider auto-compaction estimate")),
            value: resolve(msg("About {tokens} tokens", { tokens: formatNumber(threshold) })),
          },
        ]),
    {
      id: "last-compaction",
      label: resolve(msg("Last compaction")),
      value: formatReading(
        context.lastCompaction,
        ({ at, before, after }) =>
          before === undefined || after === undefined
            ? formatDate(at)
            : resolve(
                msg("{time} · {before} to {after} tokens", {
                  time: formatDate(at),
                  before: formatNumber(before),
                  after: formatNumber(after),
                }),
              ),
        resolve,
      ),
    },
  ];
  const markers = context.meterMarkers.map((marker) => ({
    ...marker,
    label: formatMeterMarkerLabel(marker, locale, resolve),
  }));
  const contextMeter = {
    used: context.window.kind === "known" ? context.window.value.usedPercentage : null,
    ticks: Array.from(new Set(markers.map((marker) => marker.percent))),
    markers,
  };
  const contextPolicy =
    context.policy === null ? null : presentContextPolicy(context.policy, locale, resolve);

  const totalCost = formatAgentPanelCosts(stats.totals.cost, locale, resolve);
  const statsRows = [
    ...stats.totals.tokens.map(({ key, measurement }, index) => ({
      id: key,
      label: resolve(TOKEN_LABELS[key]),
      total: formatReading(measurement, formatNumber, resolve),
      last: formatReading(stats.lastTurn.tokens[index]!.measurement, formatNumber, resolve),
    })),
    ...(stats.totals.cost.kind === "unsupported"
      ? []
      : [
          {
            id: "cost",
            label: resolve(msg("Cost")),
            total: totalCost.value,
            last: formatAgentPanelCosts(stats.lastTurn.cost, locale, resolve).value,
          },
        ]),
    {
      id: "tools",
      label: resolve(msg("Observed tool uses")),
      total: resolve(msg("Unknown")),
      last: formatReading(stats.lastTurn.toolUses, formatNumber, resolve),
    },
    {
      id: "duration",
      label: resolve(msg("Duration")),
      total: resolve(msg("Unknown")),
      last: formatReading(
        stats.lastTurn.duration,
        (duration) =>
          duration === 0 ? resolve(msg("{ms}ms", { ms: 0 })) : formatDuration(duration, resolve),
        resolve,
      ),
    },
  ];
  const statsNotes = [
    resolve(
      msg(
        "Totals cover recorded measurements. Input includes cache tokens and output includes reasoning tokens.",
      ),
    ),
    ...(totalCost.coverageNote === null ? [] : [totalCost.coverageNote]),
    ...(stats.lastTurn.usageStatus === "partial"
      ? [resolve(msg("The last turn reported partial token usage."))]
      : []),
    ...(stats.codingPlanSubscription
      ? [resolve(msg("Coding plans are subscriptions. T3 shows token usage."))]
      : []),
  ];
  return { sessionRows, contextRows, contextMeter, contextPolicy, statsRows, statsNotes };
}
