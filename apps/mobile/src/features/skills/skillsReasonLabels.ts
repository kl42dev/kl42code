import type {
  SkillsCheckoutPinUnavailable,
  SkillsCreationPathPrecision,
  SkillsFailure,
  SkillsUnavailable,
} from "@t3tools/client-runtime/state/skillsManager";
import type { useGT } from "gt-react-native";

export type GtFn = ReturnType<typeof useGT>;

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
      return gt("Sign in to WS Connect to use this.");
    case "space-not-found":
      return gt("This Connect space was not found in your account.");
    case "no-public-config":
      return gt("WS Connect is not configured in this build.");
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

export function checkoutPinUnavailableLabel(
  reason: SkillsCheckoutPinUnavailable,
  gt: GtFn,
): string {
  switch (reason) {
    case "denied":
      return gt("Filesystem read permission is required to inspect this checkout lock.");
    case "unsupported":
      return gt("This server does not support inspecting checkout locks.");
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
