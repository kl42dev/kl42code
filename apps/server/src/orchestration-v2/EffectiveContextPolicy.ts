import type {
  ContextPolicySnapshot,
  OrchestrationV2AppThread,
  ServerSettings,
} from "@t3tools/contracts";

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
