import type {
  ContextPolicyAttachment,
  ContextPolicyBinding,
  ContextPolicyEffectiveKey,
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

import { modelSelectionsEqual } from "./model.ts";

export type ClaudeLaunchEvidence = NonNullable<ContextPolicyBinding["claudeLaunch"]>;

type ProviderThreadAttachment = Pick<
  OrchestrationV2ProviderThread,
  "id" | "providerSessionId" | "nativeThreadRef" | "status"
>;

export function sameContextPolicyEffectiveKey(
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

export function matchesProviderThreadContextPolicyAttachment(
  attachment: ContextPolicyAttachment,
  providerThread: ProviderThreadAttachment | undefined,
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

export function selectClaudeLaunchPolicy(input: {
  readonly providerThread:
    | (ProviderThreadAttachment &
        Pick<
          OrchestrationV2ProviderThread,
          "driver" | "contextPolicyBinding" | "contextRescueRetired"
        >)
    | null
    | undefined;
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "modelSelection" | "contextPolicy" | "contextPolicyRevision"
  >;
  readonly effectiveContextPolicy: OrchestrationV2ThreadProjection["effectiveContextPolicy"];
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
