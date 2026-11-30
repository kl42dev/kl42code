import type { SkillsManagerSnapshot } from "@t3tools/client-runtime/state/skillsManager";
import type { LibraryBlockedMcpReason, LibraryLockChange } from "@t3tools/contracts/library";
import type { LibraryCheckoutPin } from "@t3tools/contracts/libraryRpc";

import { fallbackTag, type GtFn } from "./skillsLabels";

export function connectRoleLabel(role: string, gt: GtFn): string {
  switch (role) {
    case "owner":
      return gt("Owner");
    case "admin":
      return gt("Admin");
    case "member":
      return gt("Member");
    default:
      return fallbackTag(role);
  }
}

export function compareHeadLabel(status: "present" | "removed" | "unknown", gt: GtFn): string {
  switch (status) {
    case "present":
      return gt("Present in head revision");
    case "removed":
      return gt("Removed in head revision");
    case "unknown":
      return gt("Head revision status unknown");
  }
}

export function connectSpaceLabel(
  scope: string,
  teams: SkillsManagerSnapshot["teams"],
  gt: GtFn,
): string {
  if (scope === "private") return gt("Personal");
  return teams.find((team) => team.ref.scope === scope)?.displayName ?? fallbackTag(scope);
}

export function selectionChangeLabel(change: LibraryLockChange["change"], gt: GtFn): string {
  switch (change) {
    case "added":
      return gt("Added");
    case "changed":
      return gt("Updated");
    case "removed":
      return gt("Removed");
  }
}

export function blockedMcpReasonLabel(
  reason: LibraryBlockedMcpReason | undefined,
  gt: GtFn,
): string {
  switch (reason) {
    case "broker-required":
      return gt("Requires MCP broker (off in this release)");
    case "definition-missing":
      return gt("MCP definition file missing");
    case "definition-too-large":
      return gt("MCP definition exceeds 64 KiB");
    case "definition-invalid":
      return gt("MCP definition invalid");
    default:
      return gt("MCP component blocked");
  }
}

export function checkoutAppliesLabel(applies: LibraryCheckoutPin["applies"], gt: GtFn): string {
  if (applies === "repository") return gt("Applies: checkout declaration (t3.json)");
  if (applies === "environment") return gt("Applies: environment selection");
  return gt("Applies: nothing selected");
}

export function checkoutStatusLabel(pin: LibraryCheckoutPin, gt: GtFn): string {
  switch (pin.status) {
    case "absent":
      return gt("No checkout declaration.");
    case "valid":
      return gt("Lock is current.");
    case "missing":
      return gt("Lock missing. Sessions in this checkout fail until it is generated.");
    case "stale":
      return gt(
        "Lock is stale: t3.json or local revisions changed. Sessions fail until it is regenerated.",
      );
    case "invalid":
      return pin.lockGeneration === null
        ? gt("Lock is unreadable. Fix or delete t3.library.lock.json, then generate it again.")
        : gt("Lock is invalid or was edited by hand. Sessions fail until it is regenerated.");
    case "unavailable":
      return gt(
        "A declared revision is not in this environment's Library. Import or transfer it; sessions fail until then.",
      );
    case "conflict":
      return (pin.blockedMcp?.length ?? 0) > 0
        ? gt("Remove blocked MCP components before writing the lock.")
        : gt("Resolve selection conflicts before writing the lock.");
    case "declaration-invalid":
      return gt(
        "t3.json or its library key is invalid. Sessions do not fall back to the saved selection.",
      );
  }
}
