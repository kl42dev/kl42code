import {
  ProviderDriverKind,
  type ContextPolicySnapshot,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type ProviderSessionId,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import { suppressesClaudeLegacyIdleCompaction } from "@t3tools/shared/claudeCompaction";
import * as Effect from "effect/Effect";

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

function positiveContextWindow(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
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
  readonly providerSessions?:
    | {
        readonly isLive: (
          providerSessionId: ProviderSessionId,
          continuationGeneration?: string,
          threadId?: ThreadId,
        ) => Effect.Effect<boolean>;
      }
    | undefined;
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
  const binding = input.providerThread?.contextPolicyBinding;
  if (binding === undefined || input.providerSessions === undefined) return false;
  const live = yield* input.providerSessions.isLive(
    binding.attachment.providerSessionId,
    binding.attachment.generation,
    input.thread.id,
  );
  if (!live) return false;
  const threadWindow = positiveContextWindow(input.providerThread?.contextUsage?.maxTokens);
  const turnWindow = positiveContextWindow(input.observedWindowTokens);
  const windowTokens =
    threadWindow !== undefined && turnWindow !== undefined && threadWindow !== turnWindow
      ? undefined
      : (threadWindow ?? turnWindow ?? binding.basis.windowTokens);
  return suppressesClaudeLegacyIdleCompaction({
    driver: input.driver,
    desired: {
      ...effective,
      basis: {
        modelSelection: input.modelSelection,
        ...(windowTokens === undefined ? {} : { windowTokens }),
      },
    },
    ...(input.providerThread === undefined ? {} : { providerThread: input.providerThread }),
    liveGeneration: binding.attachment.generation,
  });
});
