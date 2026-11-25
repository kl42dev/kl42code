import type {
  OrchestrationV2ProviderThread,
  ServerProvider,
  ThreadUsageTotals,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatCount } from "@t3tools/shared/usageFormat";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { managedRecoveryPresentation } from "../managedProviderHost.ts";
import type { AgentPanel, AgentPanelCostReading } from "./agentPanel.ts";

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
    ...(session.recovery === null
      ? []
      : (() => {
          const recovery = managedRecoveryPresentation(session.recovery, resolve);
          return [
            {
              id: "recovery",
              label: resolve(msg("Recovery")),
              value:
                recovery.reason === null
                  ? recovery.status
                  : `${recovery.status} · ${recovery.reason}`,
            },
          ];
        })()),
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
  const max = context.window.kind === "known" ? context.window.value.maxTokens : null;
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
    ...(threshold === null
      ? []
      : [
          {
            id: "threshold",
            label: resolve(msg("Auto-compaction threshold")),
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
  const contextMeter = {
    used: context.window.kind === "known" ? context.window.value.usedPercentage : null,
    ticks:
      max != null && threshold !== null && threshold > 0 && threshold < max
        ? [(threshold / max) * 100]
        : [],
  };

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
  return { sessionRows, contextRows, contextMeter, statsRows, statsNotes };
}
