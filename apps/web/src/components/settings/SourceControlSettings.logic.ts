import type { EnvironmentId, SourceControlDiscoveryResult } from "@t3tools/contracts";

export function gitAdvisoryEnvironments<T extends { readonly environmentId: EnvironmentId }>(
  environments: readonly T[],
  discovery: (environmentId: EnvironmentId) => SourceControlDiscoveryResult | null,
): readonly T[] {
  return environments.filter(
    ({ environmentId }) => discovery(environmentId)?.gitAdvisory === "settings-channel-unavailable",
  );
}
