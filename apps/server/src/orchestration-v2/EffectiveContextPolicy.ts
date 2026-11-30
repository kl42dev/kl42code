import {
  ProviderDriverKind,
  resolveContextPoint,
  type ContextPolicySnapshot,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderThreadId,
  type ServerSettings,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { matchesContextPolicyAttachment } from "./ContextPolicyAttachment.ts";
import type { ProviderSessionManagerV2Shape } from "./ProviderSessionManager.ts";

const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");

export function resolveEffectiveContextPolicy(
  thread: Pick<OrchestrationV2AppThread, "projectId" | "contextPolicy" | "contextPolicyRevision">,
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): Pick<ContextPolicySnapshot, "key" | "policy" | "threadRevision"> {
  const { projectId, contextPolicy: threadPolicy, contextPolicyRevision: threadRevision } = thread;
  if (threadPolicy !== undefined && threadRevision !== undefined) {
    return {
      key: { source: "thread", revision: threadRevision },
      policy: threadPolicy,
      threadRevision,
    };
  }

  const { contextPolicy: projectPolicy, contextPolicyRevision: projectRevision } =
    settings.projectSettingsOverrides[projectId] ?? {};
  const reset = threadRevision === undefined ? {} : { threadRevision };
  return projectPolicy !== undefined && projectRevision !== undefined
    ? {
        key: { source: "project", projectId, revision: projectRevision },
        policy: projectPolicy,
        ...reset,
      }
    : { key: { source: "baseline" }, ...reset };
}

export function suppressesClaudeLegacyIdleCompaction(input: {
  readonly driver: ProviderDriverKind;
  readonly desired: Pick<ContextPolicySnapshot, "policy" | "key" | "threadRevision" | "basis">;
  readonly providerThread?: OrchestrationV2ProviderThread;
  readonly liveGeneration?: string;
}): boolean {
  if (input.driver !== CLAUDE_DRIVER_KIND) return false;
  const { policy, key, threadRevision, basis } = input.desired;
  if (policy?.mode === "off") return true;
  const thread = input.providerThread;
  const binding = thread?.contextPolicyBinding;
  return (
    policy?.mode === "threshold" &&
    thread?.driver === CLAUDE_DRIVER_KIND &&
    thread.providerInstanceId === basis.modelSelection.instanceId &&
    binding?.result.status === "applied" &&
    binding.result.target.mode === "threshold" &&
    binding.attachment.generation === input.liveGeneration &&
    matchesContextPolicyAttachment(binding.attachment, thread) &&
    Equal.equals(binding.key, key) &&
    binding.threadRevision === threadRevision &&
    modelSelectionsEqual(binding.basis.modelSelection, basis.modelSelection) &&
    basis.windowTokens !== undefined &&
    binding.basis.windowTokens === basis.windowTokens &&
    binding.result.target.atTokens === resolveContextPoint(policy.at, basis.windowTokens)
  );
}

function positiveContextWindow(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function latestObservedProviderThreadWindowTokens(
  providerThreadId: ProviderThreadId | null | undefined,
  providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "tokenUsage" | "ordinal">
  >,
): number | undefined {
  if (providerThreadId == null) return undefined;
  let latestUpdatedAt = Number.NEGATIVE_INFINITY;
  let latestOrdinal = Number.NEGATIVE_INFINITY;
  let latestWindow: number | undefined;
  for (const turn of providerTurns) {
    if (turn.providerThreadId !== providerThreadId || turn.tokenUsage === undefined) continue;
    const updatedAt = Date.parse(turn.tokenUsage.updatedAt);
    if (!Number.isFinite(updatedAt)) continue;
    if (
      updatedAt > latestUpdatedAt ||
      (updatedAt === latestUpdatedAt && turn.ordinal > latestOrdinal)
    ) {
      latestUpdatedAt = updatedAt;
      latestOrdinal = turn.ordinal;
      latestWindow = positiveContextWindow(turn.tokenUsage.maxTokens);
    }
  }
  return latestWindow;
}

// Inline helper called inside already-traced timer, dispatch, and turn-start operations.
export const isClaudeLegacyIdleCompactionSuppressed = Effect.fnUntraced(function* (input: {
  readonly driver: ProviderDriverKind;
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "id" | "projectId" | "contextPolicy" | "contextPolicyRevision"
  >;
  readonly modelSelection: ModelSelection;
  readonly settings: Pick<ServerSettings, "projectSettingsOverrides">;
  readonly providerThread?: OrchestrationV2ProviderThread | undefined;
  readonly observedWindowTokens?: number | null | undefined;
  readonly providerSessions?: Pick<ProviderSessionManagerV2Shape, "peek"> | undefined;
}): Effect.fn.Return<boolean> {
  if (input.driver !== CLAUDE_DRIVER_KIND) return false;
  const effective = resolveEffectiveContextPolicy(input.thread, input.settings);
  if (effective.policy?.mode === "off") {
    return suppressesClaudeLegacyIdleCompaction({
      driver: input.driver,
      desired: { ...effective, basis: { modelSelection: input.modelSelection } },
    });
  }
  if (effective.policy?.mode !== "threshold") return false;
  const providerThread = input.providerThread;
  if (providerThread?.contextPolicyBinding === undefined || input.providerSessions === undefined)
    return false;
  const binding = providerThread.contextPolicyBinding;
  const runtime = Option.getOrUndefined(
    yield* input.providerSessions.peek(
      binding.attachment.providerSessionId,
      binding.attachment.generation,
      input.thread.id,
    ),
  );
  const liveEvidence = yield* runtime?.currentContextPolicyBinding ?? Effect.undefined;
  if (liveEvidence === undefined || !Equal.equals(liveEvidence.binding, binding)) return false;
  const definedWindows = [
    positiveContextWindow(liveEvidence.windowTokens),
    positiveContextWindow(providerThread.contextUsage?.maxTokens),
    positiveContextWindow(input.observedWindowTokens),
  ].filter((value): value is number => value !== undefined);
  if (definedWindows.length === 0 || new Set(definedWindows).size > 1) return false;
  const windowTokens = definedWindows[0]!;
  return suppressesClaudeLegacyIdleCompaction({
    driver: input.driver,
    desired: {
      ...effective,
      basis: {
        modelSelection: input.modelSelection,
        windowTokens,
      },
    },
    providerThread,
    liveGeneration: liveEvidence.binding.attachment.generation,
  });
});
