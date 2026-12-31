import type { SkillsTab } from "@t3tools/client-runtime/skillsManager";
import type {
  SkillsCopyIdentity,
  SkillsDetailOperation,
  SkillsManagerSnapshot,
  SkillsManagerSource,
  SkillsPinTarget,
  SkillsSourceProgress,
  SkillsSourceStatus,
  SkillsSourceView,
} from "@t3tools/client-runtime/state/skillsManager";
import type { SkillInventoryInstanceStatus } from "@t3tools/contracts";

import { formatConnectSpaceLabel } from "./skillsLibraryLabels";
import { fallbackTag, formatSkillsError, type GtFn } from "./skillsReasonLabels";

export type { GtFn } from "./skillsReasonLabels";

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
      return gt("Connect", { $context: "product name" });
  }
}

export function sourceDisplayLabel(source: SkillsManagerSource, gt: GtFn): string {
  if (source.spaceLabel !== null) return formatConnectSpaceLabel(source.spaceLabel, gt);
  if (source.id === "inventory") return gt("Inventory");
  if (source.id === "local") return gt("Local Library");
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
  }
  if (source.id === "local") {
    if (progress.reason === "indexing") {
      return gt("Indexing Local Library. Continue search to scan more packages.");
    }
    if (progress.reason === "index-too-large") {
      return gt("Local index limit reached. Filter by exact package ID or open Package tools.");
    }
    if (progress.mode === "packages") return gt("Package-level Local Library fallback.");
  }
  const { reason } = progress;
  if (
    !reason ||
    reason === "ready" ||
    reason === "held" ||
    reason === "indexing" ||
    reason === "index-too-large" ||
    reason === "partial-no-fs-read" ||
    reason === "partial-pending" ||
    reason === "partial-truncated"
  ) {
    return null;
  }
  if (reason === "offline") return gt("Connect is offline.");
  if (reason === "denied") {
    return source.id === "inventory" || source.id === "local"
      ? gt("You do not have permission for this source.")
      : gt("Access to this Connect space was refused.");
  }
  return formatSkillsError(reason, gt);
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
    case "package":
      return gt("Package");
    case "empty":
      return gt("No skills");
    case "manifest-missing":
      return gt("Manifest missing");
    case "manifest-invalid":
      return gt("Manifest invalid");
    case "too-large":
      return gt("Too large for summary");
    case "incomplete":
      return gt("Incomplete summary");
    case "unknown":
      return gt("Summary unknown");
    case "ok":
      return gt("Ready");
    default:
      return fallbackTag(badge);
  }
}

export function inventoryInstanceStatusLabel(
  status: SkillInventoryInstanceStatus["status"],
  gt: GtFn,
): string {
  switch (status) {
    case "held":
      return gt("Held metadata");
    case "stale":
      return gt("Out of date");
    case "disabled":
      return gt("Disabled");
    case "unsupported":
      return gt("Unsupported");
    case "unavailable":
      return gt("Unavailable");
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

export function pinTargetLabel(target: SkillsPinTarget, gt: GtFn): string {
  return pinScopeLabel(target.scope, target.driver, gt);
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

export function emptyReasonLabel(
  reason: NonNullable<SkillsManagerSnapshot["emptyReason"]>,
  query: string,
  gt: GtFn,
): string {
  switch (reason) {
    case "signed-out":
      return gt("Sign in to your Connect account to browse Personal and Team skills.");
    case "loading":
      return gt("Loading skills…");
    case "no-match":
      return query.trim()
        ? gt("No skills match “{query}” in the loaded results.", { query: query.trim() })
        : gt("No skills match the current filter.");
    case "nothing-here":
      return gt("No skills to show in this view.");
    case "unavailable":
      return gt("Skills are unavailable for this target.");
  }
}

export function configuredPinStatusLabel(
  status: "present" | "missing" | "unknown",
  gt: GtFn,
): string {
  switch (status) {
    case "present":
      return gt("In inventory");
    case "missing":
      return gt("Not in this inventory");
    case "unknown":
      return gt("Inventory status unknown");
  }
}

export function copyIdentitySummary(identity: SkillsCopyIdentity, gt: GtFn): string {
  const provenance = badgeLabel(identity.provenance, gt);
  if (identity.path) return `${provenance} · ${identity.path}`;
  const shortId = identity.copyId.length > 10 ? identity.copyId.slice(0, 8) : identity.copyId;
  return `${provenance} · #${shortId}`;
}

export function detailStatusBannerText(
  status: "checking" | "stale" | undefined,
  saveError: "conflict" | undefined,
  gt: GtFn,
): string | null {
  if (saveError === "conflict") {
    return gt("This file changed elsewhere. Your draft is preserved; reload to compare.");
  }
  if (status === "checking") return gt("Rechecking this item against the latest state…");
  if (status === "stale") {
    return gt("This item is out of date. Your unsaved edits stay here until you reload or close.");
  }
  return null;
}

export function detailOperationLabel(op: SkillsDetailOperation, gt: GtFn): string {
  switch (op.kind) {
    case "row":
      return gt("Loading skill details");
    case "created-copy":
      return gt("Opening created skill");
    case "pins":
      return gt("Loading harness pins ({driver})", { driver: op.driver });
    case "instructions":
      return gt("Loading T3 instructions");
    case "checkout":
      return op.registered ? gt("Inspecting registered checkout") : gt("Inspecting checkout pin");
    case "pull":
      return gt("Preparing pull review");
    case "publish":
      return gt("Preparing publish review");
  }
}
