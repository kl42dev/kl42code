import type { SkillsTab } from "@t3tools/client-runtime/skillsManager";
import type {
  SkillsSourceProgress,
  SkillsSourceStatus,
  SkillsSourceView,
} from "@t3tools/client-runtime/state/skillsManager";
import type { useGT } from "gt-react-native";

export type GtFn = ReturnType<typeof useGT>;

export const fallbackTag = (raw: string): string =>
  raw.includes(" ") ? raw : raw.replace(/[-_]+/g, " ");

export function tabLabel(tab: SkillsTab, gt: GtFn): string {
  switch (tab) {
    case "thread":
      return gt("Thread");
    case "project":
      return gt("Project");
    case "environment":
      return gt("Environment");
    case "library":
      return gt("Library");
    case "connect":
      return gt("Connect");
  }
}

export function sourceDisplayLabel(source: SkillsSourceView, gt: GtFn): string {
  if (source.id === "inventory") return gt("Inventory");
  if (source.id === "local") return gt("Local Library");
  if (source.id === "private") return gt("Personal");
  return source.label;
}

export function sourceStatusLabel(status: SkillsSourceStatus, gt: GtFn, hasMore = false): string {
  switch (status) {
    case "loading":
      return gt("Loading");
    case "ready":
      return gt("Ready");
    case "partial":
      return gt("Partial");
    case "truncated":
      return hasMore ? gt("More available") : gt("Limited results");
    case "error":
      return gt("Error");
    case "denied":
      return gt("Access denied");
    case "unavailable":
      return gt("Unavailable");
  }
}

export function sourceProgressSummary(
  source: SkillsSourceView,
  progress: SkillsSourceProgress | undefined,
  gt: GtFn,
): string | null {
  if (!progress) return null;
  if (source.id === "inventory") {
    if (progress.mode === "held") return gt("Showing held provider metadata from an older server.");
    if (progress.inventory?.checkout === "worktree-missing") {
      return gt("Worktree missing. Showing registered checkout read-only.");
    }
    if (progress.inventory?.coverage === "partial-no-fs-read") {
      return gt("Held metadata only; filesystem read access is unavailable.");
    }
    if (progress.inventory?.coverage === "partial-pending") {
      return gt("Supplemental scan still running. Refresh to capture the latest files.");
    }
    if (progress.inventory?.coverage === "partial-truncated") {
      return gt("Inventory truncated at server limits.");
    }
    return null;
  }
  if (source.id === "local") {
    if (progress.reason === "indexing") {
      return gt("Indexing Local Library. Continue search to scan more packages.");
    }
    if (progress.reason === "index-too-large") {
      return gt("Local index limit reached. Filter by exact package ID or open Package tools.");
    }
    if (progress.mode === "packages") return gt("Package-level Local Library fallback.");
    return null;
  }
  if (progress.reason === "offline") return gt("Connect is offline.");
  if (progress.reason === "denied") return gt("Access to this Connect space was refused.");
  if (progress.reason === "incompatible")
    return gt("This relay returned incomplete skill summary data.");
  if (progress.reason === "admission-refused")
    return gt("Too many active spaces are open at once.");
  return progress.reason ? formatSkillsError(progress.reason, gt) : null;
}

export function formatSkillsError(reason: string, gt: GtFn): string {
  switch (reason) {
    case "offline":
      return gt("Offline. Check your connection and try again.");
    case "denied":
    case "forbidden":
      return gt("You do not have permission for this action.");
    case "stale":
      return gt("The selection or preview expired. Open it again to retry.");
    case "conflict":
      return gt("This item changed elsewhere. Refresh and review before trying again.");
    case "paused-add":
      return gt("Active prompts are paused. Turn them on in Labs before adding new pins.");
    case "policy-locked":
      return gt("Managed policy locks these pins. Only resetting a stored override is allowed.");
    case "invalid-pins":
      return gt("Pin list is invalid or exceeds the maximum allowed.");
    case "reduce-pins":
      return gt("Existing pins exceed current limits. Remove pins or reset to continue.");
    case "project-unavailable":
      return gt("This project is no longer available on the environment.");
    case "unsupported-driver":
      return gt("This harness does not support per-driver pin overrides here.");
    case "settings-unavailable":
      return gt("Server settings could not be updated right now.");
    case "target-unavailable":
      return gt("The target thread or project is unavailable.");
    case "cursor-expired":
    case "cursor-invalid":
    case "snapshot-changed":
      return gt("Results changed while loading. Refresh to restart from the beginning.");
    case "unavailable":
      return gt("This action is currently unavailable.");
    case "io-error":
      return gt("Could not read or write the skill file.");
    default:
      return fallbackTag(reason);
  }
}

export function fileReadStatusLabel(status: string, gt: GtFn): string {
  switch (status) {
    case "held":
      return gt("Held provider observation. File preview is unavailable.");
    case "virtual":
      return gt("Virtual skill entry with no editable file on disk.");
    case "missing":
      return gt("Skill file could not be found on disk.");
    case "unreadable":
      return gt("Skill file could not be read.");
    case "forbidden":
      return gt("Filesystem read permission is required to view this file.");
    default:
      return gt("Skill file preview is unavailable ({status}).", { status: fallbackTag(status) });
  }
}

export function observationResolutionLabel(resolution: string, gt: GtFn): string {
  switch (resolution) {
    case "winner":
      return gt("Active");
    case "disabled":
      return gt("Disabled");
    case "shadowed":
      return gt("Shadowed");
    case "none":
      return gt("Not active");
    default:
      return fallbackTag(resolution);
  }
}

export function deliveryChannelLabel(channel: string, gt: GtFn): string {
  switch (channel) {
    case "native":
      return gt("Native");
    case "push":
      return gt("Pushed");
    case "pull":
      return gt("On demand");
    case "planned-library":
      return gt("Library");
    default:
      return fallbackTag(channel);
  }
}

export function disabledReasonLabel(reason: string, gt: GtFn): string {
  switch (reason) {
    case "provider-disabled":
      return gt("Provider disabled");
    case "shadowed":
      return gt("Shadowed by another copy");
    case "invalid":
      return gt("Invalid skill file");
    default:
      return fallbackTag(reason);
  }
}

export function badgeLabel(badge: string, gt: GtFn): string {
  switch (badge) {
    case "workspace":
      return gt("Workspace");
    case "user":
      return gt("User");
    case "neutral":
      return gt("Neutral");
    case "built-in":
      return gt("Built-in");
    case "admin":
      return gt("Admin");
    case "managed":
      return gt("Managed");
    case "plugin":
      return gt("Plugin");
    case "account-synced":
      return gt("Account synced");
    case "trash":
      return gt("Trash");
    case "held":
      return gt("Held");
    case "protected":
      return gt("Read-only");
    case "supplemental":
      return gt("Supplemental");
    case "empty":
      return gt("No skills");
    case "manifest-missing":
      return gt("Manifest missing");
    case "manifest-invalid":
      return gt("Manifest invalid");
    case "too-large":
      return gt("Too large for summary");
    default:
      return fallbackTag(badge);
  }
}

export function pinScopeLabel(
  scope: "thread" | "project" | "environment" | "driver",
  driver: string | undefined,
  gt: GtFn,
): string {
  if (scope === "thread") return gt("Thread pins");
  if (scope === "project") return gt("Project pins");
  if (scope === "environment") return gt("Environment pins");
  return driver ? gt("Harness pins · {driver}", { driver }) : gt("Harness pins");
}

export function pinSourceLabel(
  source: "thread" | "driver" | "project" | "environment" | "none",
  gt: GtFn,
): string {
  switch (source) {
    case "thread":
      return gt("Thread override");
    case "driver":
      return gt("Harness override");
    case "project":
      return gt("Project default");
    case "environment":
      return gt("Environment default");
    case "none":
      return gt("None");
  }
}
