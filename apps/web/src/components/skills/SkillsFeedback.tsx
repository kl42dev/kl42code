import type {
  ActivePromptSkillError,
  ProjectHarnessPinsError,
  SkillInventoryError,
  SKILL_INVENTORY_DISABLED_REASONS,
  ThreadInstructionsReadError,
} from "@t3tools/contracts";
import type { ConnectSkillsFailure } from "@t3tools/client-runtime/state/connectRegistry";
import type { LibraryOperationError } from "@t3tools/contracts/libraryRpc";
import { describeThreadInstructionsError } from "@t3tools/client-runtime/thread-instructions";
import type { SkillsResult } from "@t3tools/client-runtime/state/skillsManager";
import { msg, useGT, useMessages } from "gt-react";
import { useId, type ReactNode } from "react";

import { Button, type ButtonVariant } from "../ui/button";
import { toastManager } from "../ui/toast";

type ContractSkillsReason =
  | ConnectSkillsFailure
  | (typeof SKILL_INVENTORY_DISABLED_REASONS)[number]
  | SkillInventoryError["reason"]
  | ProjectHarnessPinsError["reason"]
  | LibraryOperationError["reason"]
  | ActivePromptSkillError["code"];

const reasonLabels = {
  added: msg("Added"),
  removed: msg("Removed"),
  changed: msg("Changed"),
  "access-denied": msg("Access denied"),
  "operation-failed": msg("Request failed"),
  busy: msg("A Skills action is already in progress."),
  denied: msg("This action is unavailable for the current connection or target."),
  "destination-denied": msg("This action is unavailable for the current connection or target."),
  "policy-locked": msg("Managed by policy"),
  offline: msg("Offline"),
  incompatible: msg("Update the server to use this feature."),
  unavailable: msg("Unavailable"),
  "signed-out": msg("Sign in to browse Connect skills."),
  stale: msg("The target changed. Open it again and retry."),
  "paused-add": msg("Turn on Active prompts in Labs to add pins."),
  "invalid-pins": msg("Enter valid skill names."),
  "reduce-pins": msg("Remove invalid pins or reset before adding new ones."),
  "partial-no-fs-read": msg(
    "Showing held information. File inspection requires filesystem access.",
  ),
  "partial-pending": msg("Some provider observations are still pending."),
  "partial-truncated": msg("This source returned a limited inventory."),
  "index-too-large": msg(
    "This index is too large. Filter by exact package ID or open Package tools.",
  ),
  indexing: msg("The Library index is incomplete."),
  held: msg("Showing held provider observations."),
  "admission-refused": msg(
    "This source is at its open-view limit. Close another Skills view and retry.",
  ),
  "revision-gone": msg("This revision is no longer available."),
  conflict: msg("The file or selection changed. Open it again and retry."),
  "provider-disabled": msg("Disabled by the provider"),
  shadowed: msg("Another copy takes precedence"),
  invalid: msg("Invalid skill"),
  "target-unavailable": msg("The selected target is unavailable."),
  "cursor-invalid": msg("Results changed. Refresh and try again."),
  "cursor-expired": msg("Results changed. Refresh and try again."),
  "snapshot-changed": msg("Results changed. Refresh and try again."),
  "io-error": msg("Could not read the skill inventory."),
  "project-unavailable": msg("Project no longer exists on this environment."),
  "unsupported-driver": msg("This provider does not support harness pins."),
  "settings-unavailable": msg("Settings are unavailable."),
  "revision-unavailable": msg("This revision is no longer available."),
  "checkout-unavailable": msg("The checkout is unavailable."),
  "lock-changed": msg("Lock changed on disk. Review the current state, then try again."),
  "lock-unwritable": msg(
    "Lock cannot be written. Check the t3.json declaration and the lock file.",
  ),
  "source-changed": msg("Source changed. Inspect it again before importing."),
  "selection-stale": msg("Selection changed elsewhere. Preview again before saving."),
  "portable-invalid": msg("The portable revision is invalid."),
  "transfer-unavailable": msg("Transfer is unavailable."),
  "transfer-denied": msg("Access denied"),
  "transfer-unsupported": msg("This destination does not support portable revisions."),
  "import-unsupported": msg("Directory import is unavailable on this server's platform."),
  "source-invalid": msg(
    "Source rejected. Use an absolute package directory with a valid manifest and no sensitive or unsafe files.",
  ),
  "url-invalid": msg("Invalid source URL"),
  "ref-not-found": msg("Git reference not found"),
  "ref-ambiguous": msg("The Git reference is ambiguous."),
  "path-not-found": msg("Path not found"),
  "layout-mismatch": msg("The source does not match the selected layout."),
  "source-limit": msg("The source exceeds the import limits."),
  "source-unreachable": msg("The source could not be reached."),
  "rate-limited": msg("Too many requests. Try again later."),
  not_found: msg("File missing"),
  not_editable: msg("Read-only"),
  already_exists: msg("A skill with this name already exists."),
  invalid_name: msg("Enter valid skill names."),
  missing_workspace: msg("The checkout is unavailable."),
  unsupported: msg("Unavailable"),
  too_large: msg("The skill file is too large."),
  io_error: msg("Could not read or write the skill file."),
  cancelled: msg("Cancelled"),
  "revision-filter-requires-skills": msg("This server cannot filter skill revisions."),
} satisfies Record<ContractSkillsReason, string> & Record<string, string>;

export function isInstructionsError(tag: string): tag is ThreadInstructionsReadError["reason"] {
  return tag === "thread" || tag === "provider" || tag === "workspace";
}

export function useSkillsReason() {
  const m = useMessages();
  return (tag: string) => {
    if (isInstructionsError(tag)) return describeThreadInstructionsError(tag, m);
    const label = Object.hasOwn(reasonLabels, tag)
      ? reasonLabels[tag as keyof typeof reasonLabels]
      : undefined;
    return label ? m(label) : tag;
  };
}

export function useSkillsFeedback() {
  const gt = useGT();
  const reason = useSkillsReason();
  return (result: SkillsResult<unknown>) => {
    if (!result.ok && result.error !== "cancelled" && result.error !== "stale") {
      toastManager.add({
        type: "error",
        title: gt("Skills action failed"),
        description: reason(result.error),
      });
    }
  };
}

export function SkillsAction({
  reason,
  onClick,
  children,
  variant = "outline",
  opensDetail,
}: {
  readonly reason?: string | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
  readonly variant?: ButtonVariant;
  readonly opensDetail?: true;
}) {
  const reasonId = useId();
  return (
    <div className="min-w-0">
      <Button
        size="sm-multiline"
        variant={variant}
        disabled={reason !== undefined}
        data-skills-detail-trigger={opensDetail}
        aria-describedby={reason ? reasonId : undefined}
        onClick={onClick}
      >
        <span className="wrap-anywhere">{children}</span>
      </Button>
      {reason ? (
        <p id={reasonId} className="mt-1 text-xs wrap-anywhere text-muted-foreground">
          {reason}
        </p>
      ) : null}
    </div>
  );
}
