import type { SkillsTab } from "@t3tools/client-runtime/skillsManager";
import {
  EnvironmentId,
  ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { LibraryPackageId } from "@t3tools/contracts/library";

export type SkillsRouteParams = {
  readonly environmentId?: EnvironmentId | undefined;
  readonly fileViewer?: "thread" | "thread-and-draft";
  readonly savedThreadId?: ThreadId | null | undefined;
  readonly draftProjectId?: ProjectId | null | undefined;
  readonly isScratch?: boolean | undefined;
  readonly requestedTab?: SkillsTab | undefined;
  readonly requestedDriver?: ProviderDriverKind | undefined;
  readonly draftInstanceId?: ProviderInstanceId | undefined;
  readonly groupProjectIds?: readonly ProjectId[] | undefined;
  readonly packageTools?: boolean | undefined;
  readonly localPackageFilter?: LibraryPackageId | null | undefined;
  readonly teamScope?: ConnectRegistryScope | undefined;
};

export type LibraryDeepLinkParams = {
  readonly tab?: string | undefined;
  readonly scope?: string | undefined;
  readonly packageId?: string | undefined;
  readonly packageTools?: boolean | string | undefined;
  readonly environmentId?: string | undefined;
  readonly projectId?: string | undefined;
};

const parseFlag = (value: boolean | string | undefined): boolean | undefined =>
  typeof value === "boolean"
    ? value
    : value === "true" || value === "1"
      ? true
      : value === "false" || value === "0"
        ? false
        : undefined;

/** Translates legacy `settings/library` deep-link parameters to Skills / Package tools route params. */
export function resolveLibraryDeepLinkParams(
  params?: LibraryDeepLinkParams | undefined,
): SkillsRouteParams {
  const { tab, scope } = params ?? {};
  const explicitTools = parseFlag(params?.packageTools);
  const shared = {
    environmentId: params?.environmentId ? EnvironmentId.make(params.environmentId) : undefined,
    draftProjectId: params?.projectId ? ProjectId.make(params.projectId) : undefined,
    localPackageFilter: params?.packageId ? (params.packageId as LibraryPackageId) : undefined,
    teamScope:
      scope === "private" || scope?.startsWith("team:")
        ? (scope as ConnectRegistryScope)
        : undefined,
  };
  if (tab === "skills") {
    return {
      ...shared,
      requestedTab: shared.localPackageFilter !== undefined ? "library" : undefined,
      packageTools: explicitTools ?? false,
    };
  }
  if (tab === "thread" || tab === "project" || tab === "environment") {
    return { ...shared, requestedTab: tab, packageTools: explicitTools ?? false };
  }
  if (tab === "connect" || scope === "private" || shared.teamScope !== undefined) {
    return { ...shared, requestedTab: "connect", packageTools: explicitTools ?? true };
  }
  return { ...shared, requestedTab: "library", packageTools: explicitTools ?? true };
}
