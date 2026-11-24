import type {
  ContextPolicyAttachment,
  ContextPolicyBinding,
  ContextPolicyMeasurement,
  ContextPolicyNegotiation,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts";

export function matchesContextPolicyAttachment(
  attachment: ContextPolicyAttachment,
  providerThread: OrchestrationV2ProviderThread,
): boolean {
  return (
    attachment.providerThreadId === providerThread.id &&
    attachment.providerSessionId === providerThread.providerSessionId &&
    attachment.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
    providerThread.status !== "error" &&
    providerThread.status !== "closed" &&
    providerThread.status !== "archived"
  );
}

export function filterContextPolicyEvidence(
  thread: OrchestrationV2ProviderThread,
  isCurrent: (
    evidence: ContextPolicyBinding | ContextPolicyNegotiation | ContextPolicyMeasurement,
  ) => boolean,
): OrchestrationV2ProviderThread {
  const { contextPolicyBinding: binding, contextPolicyNegotiation: negotiation } = thread;
  const measurement = thread.contextUsage?.policyMeasurement;
  const validBinding = binding === undefined || isCurrent(binding);
  const validNegotiation = negotiation === undefined || isCurrent(negotiation);
  const validMeasurement = measurement === undefined || isCurrent(measurement);
  if (validBinding && validNegotiation && validMeasurement) return thread;
  const {
    contextPolicyBinding: _binding,
    contextPolicyNegotiation: _negotiation,
    ...rest
  } = thread;
  let contextUsage = thread.contextUsage;
  if (!validMeasurement && contextUsage != null) {
    const { policyMeasurement: _measurement, ...displayUsage } = contextUsage;
    contextUsage = displayUsage;
  }
  return {
    ...rest,
    contextUsage,
    ...(validBinding && binding !== undefined ? { contextPolicyBinding: binding } : {}),
    ...(validNegotiation && negotiation !== undefined
      ? { contextPolicyNegotiation: negotiation }
      : {}),
  };
}
