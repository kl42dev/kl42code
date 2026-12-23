import type { SkillsTab } from "@t3tools/client-runtime/skillsManager";
import { ProjectId, ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import { LibraryPackageId } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";

import type { SettingsScopeSearch } from "../settings/settingsScope";

const isThreadId = Schema.is(ThreadId);
const isProjectId = Schema.is(ProjectId);
const isDriver = Schema.is(ProviderDriverKind);
const isInstanceId = Schema.is(ProviderInstanceId);
const isConnectScope = Schema.is(ConnectRegistryScope);
const isLocalPackageFilter = Schema.is(LibraryPackageId);

export function validateSkillsRouteSearch(raw: Record<string, unknown>) {
  const tab = routeTab(raw.tab);
  return {
    ...(tab ? { tab } : {}),
    ...(typeof raw.packageTools === "boolean" ? { packageTools: raw.packageTools } : {}),
    ...(isThreadId(raw.thread) ? { thread: raw.thread } : {}),
    ...(isProjectId(raw.draftProject) ? { draftProject: raw.draftProject } : {}),
    ...(isDriver(raw.driver) ? { driver: raw.driver } : {}),
    ...(isInstanceId(raw.instance) ? { instance: raw.instance } : {}),
    ...(isConnectScope(raw.connectScope) ? { connectScope: raw.connectScope } : {}),
    ...(isLocalPackageFilter(raw.localPackageFilter)
      ? { localPackageFilter: raw.localPackageFilter }
      : {}),
  };
}

function routeTab(value: unknown): SkillsTab | undefined {
  switch (value) {
    case "thread":
    case "project":
    case "environment":
    case "library":
    case "connect":
      return value;
    case "local":
    case "checkouts":
      return "library";
    case "registry":
    case "published":
      return "connect";
    default:
      return undefined;
  }
}

export function skillsSearchAnchor(hash: string) {
  switch (hash.replace(/^#/, "")) {
    case "library-checkouts":
    case "project-library":
      return { tab: "library", packageTools: true } as const;
    case "connect-registry":
      return { tab: "connect", packageTools: true } as const;
    default:
      return null;
  }
}

export function legacyLibraryDestination(
  search: ReturnType<typeof validateSkillsRouteSearch> & SettingsScopeSearch,
  hash: string,
) {
  return {
    to: "/settings/skills",
    hash,
    search: {
      tab: "library",
      packageTools: true,
      ...skillsSearchAnchor(hash),
      ...search,
    },
    replace: true,
  } as const;
}
