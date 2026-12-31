import type {
  SkillsCreationPathPrecision,
  SkillsFailure,
  SkillsUnavailable,
  SkillsOperationReasonGroup,
  SkillsOperationUnavailable,
  SkillsOperationView,
  SkillsOperationTitle,
  SkillsOperationTargetView,
  SkillsRepairDisposition,
} from "@t3tools/client-runtime/state/skillsManager";
import type { useGT } from "gt-react-native";

export type GtFn = ReturnType<typeof useGT>;

export const fallbackTag = (raw: string): string =>
  raw.includes(" ") ? raw : raw.replace(/[-_]+/g, " ");

export function unavailableReasonLabel(reason: SkillsUnavailable, gt: GtFn): string {
  switch (reason) {
    case "busy":
      return gt("Another action is in progress.");
    case "hidden":
      return gt("This view is closed.");
    case "suspended":
      return gt("Paused while this screen is in the background.");
    case "checking":
      return gt("Checking for updates…");
    case "stale":
      return gt("This item is out of date. Refresh or reload first.");
    case "unavailable":
      return gt("This action is currently unavailable.");
    case "unsupported":
      return gt("Not supported by this server or harness.");
    case "denied":
      return gt("You do not have permission for this action.");
    case "inactive-lane":
      return gt("Switch to this source's tab to load more.");
    case "no-more":
      return gt("No more results available.");
    case "signed-out":
      return gt("Sign in to your Connect account to use this.");
    case "space-not-found":
      return gt("This Connect space was not found in your account.");
    case "no-public-config":
      return gt("Connect is not configured in this build.");
    case "unselected":
      return gt("Select this space first.");
    case "needs-project":
      return gt("Choose a project checkout first.");
    case "needs-pin-scope":
      return gt("Open a thread, project, or environment tab to change pins.");
    case "no-providers":
      return gt("No enabled provider here supports creating skill files.");
    case "driver-mismatch":
      return gt("Not available for this harness.");
    case "needs-thread":
      return gt("Open a saved thread to use this.");
    case "needs-detail":
      return gt("Open an item first.");
    case "needs-choice":
      return gt("Choose a source space first.");
    case "read-only":
      return gt("This item is read-only here.");
    case "paused-add":
      return gt("Active prompts are paused. Turn them on in Labs before adding new pins.");
    case "policy-locked":
      return gt("Managed policy locks these pins. Only resetting a stored override is allowed.");
    case "pin-limit":
      return gt("Maximum number of pins reached.");
    case "invalid-pins":
      return gt("Pin list is invalid or exceeds the maximum allowed.");
    case "no-pins":
      return gt("No pins are set in this scope.");
    case "already-inherited":
      return gt("Already inheriting with no stored override.");
    case "catalog-pending":
      return gt("Waiting for the skill catalog to finish refreshing.");
    case "catalog-failed":
      return gt("Skill catalog refresh failed. Refresh before reloading.");
    case "missing-copy":
      return gt("This skill copy is no longer present.");
    case "no-review":
      return gt("Preview changes before confirming.");
    case "blocked-selection":
      return gt("Resolve selection conflicts or blocked MCP components first.");
    case "too-large":
      return gt("This revision exceeds Connect size limits.");
    case "already-selected":
      return gt("Already included in this project's selection.");
    case "not-applicable":
      return gt("Not applicable here.");
    case "already-visible":
      return gt("Already visible.");
    case "no-receipt":
      return gt("No file receipt to dismiss.");
    case "no-earlier-results":
      return gt("Already showing the first results.");
    case "window-full":
      return gt("Result window is full. Return to first results or narrow search.");
    case "lock-current":
      return gt("Lock is already current.");
    case "lock-needs-inspection":
      return gt("Inspect the checkout lock first.");
    case "lock-unwritable":
      return gt("Fix or remove invalid declaration or lock conflicts before generating the lock.");
    case "not-selected":
      return gt("Not included in this project's selection.");
  }
}

export function formatSkillsError(reason: SkillsFailure, gt: GtFn): string {
  switch (reason) {
    case "operation-failed":
      return gt("The operation failed. Try again.");
    case "target-changed":
      return gt("Target machine or checkout changed while drafting. Review before trying again.");
    case "offline":
      return gt("Offline. Check your connection and try again.");
    case "incompatible":
      return gt("This relay returned incomplete skill summary data.");
    case "cursor-invalid":
    case "cursor-expired":
    case "snapshot-changed":
      return gt("Results changed while loading. Refresh to restart from the beginning.");
    case "revision-gone":
      return gt("This revision is no longer available on Connect.");
    case "cancelled":
      return gt("Action was cancelled.");
    case "destination-denied":
      return gt("Destination environment denied importing this revision.");
    case "target-unavailable":
      return gt("The target thread or project is unavailable.");
    case "project-unavailable":
      return gt("This project is no longer available on the environment.");
    case "revision-unavailable":
      return gt("This revision is no longer available in the Local Library.");
    case "checkout-unavailable":
      return gt("This checkout is unavailable on the environment.");
    case "source-changed":
      return gt("Source files changed before the action finished. Refresh and try again.");
    case "selection-stale":
      return gt("The selection or preview expired. Open it again to retry.");
    case "lock-changed":
      return gt("The checkout declaration or lock changed elsewhere. Re-inspect and try again.");
    case "io-error":
      return gt("Could not read or write the skill file.");
    case "conflict":
      return gt("This file changed elsewhere. Reload to compare before saving again.");
    case "already-exists":
      return gt("A skill with that name already exists in this location.");
    case "invalid-name":
      return gt("Enter a valid skill name.");
    case "reduce-pins":
      return gt("Existing pins exceed current limits. Remove pins or reset to continue.");
    default:
      return unavailableReasonLabel(reason, gt);
  }
}

export function creationPathPrecisionLabel(
  precision: SkillsCreationPathPrecision,
  gt: GtFn,
): string {
  switch (precision) {
    case "exact":
      return gt("Exact destination path");
    case "home-relative":
      return gt("Estimated path under the server user's home directory");
    case "host-override":
      return gt("Estimated path from the host's configured directory override");
    case "windows-home":
      return gt("Estimated path under the Windows user profile");
    case "server-relative":
      return gt("Estimated path relative to the server's working directory");
  }
}

export function operationUnavailableLabel(reason: SkillsOperationUnavailable, gt: GtFn): string {
  switch (reason) {
    case "invalid-name":
      return gt("This skill name cannot be used for installation.");
    case "link-needs-registered":
      return gt("Link requires a registered checkout.");
    case "no-placement":
      return gt("This placement is no longer available.");
    default:
      return unavailableReasonLabel(reason, gt);
  }
}

export function operationReasonLabel(reason: SkillsOperationReasonGroup, gt: GtFn): string {
  return {
    permission: gt("You do not have permission for this action."),
    "unavailable-here": gt("This action is unavailable here."),
    "link-unavailable": gt("Link is unavailable for this skill."),
    "needs-owned-git": gt("This action requires an owned Git checkout."),
    "git-tracked": gt("Git already tracks this path."),
    "git-ignore": gt("The Git ignore rules could not be updated."),
    "claude-alias": gt("The Claude alias needs attention."),
    occupied: gt("Another entry occupies this path."),
    "edited-copy": gt("This copy has local edits."),
    changed: gt("The checkout changed after the review."),
    "invalid-skill": gt("The skill is invalid."),
    "revision-unavailable": gt("The skill revision is unavailable."),
    storage: gt("The operation could not access its files."),
    capacity: gt("This operation exceeds the storage or review limit."),
    busy: gt("Another skill change is running."),
    "review-expired": gt("The review expired. Preview again."),
    "review-used": gt("That review is no longer valid."),
    "already-current": gt("The skill is already up to date."),
    "already-configured": gt("This checkout is already configured."),
    "undo-unavailable": gt("The previous state cannot be restored."),
    "repair-required": gt("This operation requires repair."),
    "checkout-gone": gt("The original checkout is unavailable."),
    "unsupported-platform": gt("This platform does not support the change."),
    worker: gt("The operation worker could not finish."),
    restored: gt("The previous state was restored."),
    other: gt("The skill change could not be completed."),
  }[reason];
}

export function operationStatusLabel(
  status: Extract<SkillsOperationView, { state: "settled" }>["status"] | "not-attempted",
  gt: GtFn,
) {
  return {
    pending: gt("Pending"),
    applied: gt("Applied"),
    conflict: gt("Conflict"),
    partial: gt("Partially applied"),
    "repair-required": gt("Repair required"),
    retired: gt("Retired"),
    "not-attempted": gt("Not attempted"),
  }[status];
}

export function operationInterruptionLabel(
  kind: Extract<SkillsOperationView, { state: "interrupted" }>["kind"],
  gt: GtFn,
) {
  return {
    expired: gt("The review expired. Preview again."),
    "nothing-changed": gt("Nothing was changed. Preview again."),
    unknown: gt("The outcome is unknown. Check Operation History."),
  }[kind];
}

export function operationDispositionLabel(disposition: SkillsRepairDisposition, gt: GtFn) {
  return {
    restore: gt("Restore"),
    "restore-saved": gt("Restore saved copy"),
    acknowledge: gt("Acknowledge"),
  }[disposition];
}

export function operationIntentLabel(intent: SkillsOperationTitle["intent"], gt: GtFn) {
  return {
    setup: gt("Set up skill placement"),
    install: gt("Install"),
    update: gt("Update"),
    "remove-copy": gt("Remove copy"),
    unlink: gt("Unlink", { $context: "Remove a skill link" }),
    relink: gt("Relink"),
    forget: gt("Forget placement"),
  }[intent];
}

export function operationTitleLabel(title: SkillsOperationTitle, gt: GtFn) {
  const intent = operationIntentLabel(title.intent, gt);
  const action = title.mode
    ? gt("{action} · {mode}", {
        action: intent,
        mode:
          title.mode === "copy"
            ? gt("Copy", { $context: "Skill placement mode: a copy" })
            : gt("Link"),
      })
    : intent;
  if (title.direction === "undo") return gt("Undo · {action}", { action });
  if (title.direction === "forward") return action;
  return title.disposition === null
    ? gt("Repair · {action}", { action })
    : gt("Repair · {action} · {disposition}", {
        action,
        disposition: operationDispositionLabel(title.disposition, gt),
      });
}

export function operationGitLabel(target: SkillsOperationTargetView, removing: boolean, gt: GtFn) {
  const path = `\u2068.agents/skills/${target.leaf}\u2069`;
  return {
    none: null,
    "stageable-copy": gt("Git can stage this copy."),
    "stageable-alias": gt("Git can stage the Claude alias."),
    "protected-link": removing
      ? gt("Git keeps ignoring {path} because another link or operation still uses it.", { path })
      : gt("Git will ignore {path}.", { path }),
    "leaf-rule-removal": gt("Git will stop ignoring {path}.", { path }),
  }[target.gitEffect];
}

export function formatPlacementError(reason: SkillsFailure | SkillsOperationUnavailable, gt: GtFn) {
  return reason === "invalid-name" ||
    reason === "link-needs-registered" ||
    reason === "no-placement"
    ? operationUnavailableLabel(reason, gt)
    : formatSkillsError(reason, gt);
}
