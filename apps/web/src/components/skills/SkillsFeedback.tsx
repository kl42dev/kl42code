import type {
  SkillsCapability,
  SkillsCreatedCopy,
  SkillsCreationPinSkipReason,
  SkillsFailure,
  SkillsFileReceipt,
  SkillsResult,
  SkillsSourceProgressReason,
} from "@t3tools/client-runtime/state/skillsManager";
import type { SKILL_INVENTORY_DISABLED_REASONS } from "@t3tools/contracts";
import type { LibraryBlockedMcpReason, LibraryLockChange } from "@t3tools/contracts/library";
import { msg, useGT, useMessages } from "gt-react";
import { useId, type ReactNode } from "react";

import { Button, type ButtonSize, type ButtonVariant } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { SkillsViewProps } from "./useSkillsManager";

type SkillsReason =
  | SkillsFailure
  | SkillsCreationPinSkipReason
  | SkillsSourceProgressReason
  | (typeof SKILL_INVENTORY_DISABLED_REASONS)[number]
  | LibraryBlockedMcpReason
  | LibraryLockChange["change"];

export const skillsReasonLabels = {
  busy: msg("A Skills action is already in progress."),
  hidden: msg("Open Skills to use this action."),
  suspended: msg("Return to Skills to continue."),
  checking: msg("Checking that these details are still current…"),
  stale: msg("These details are out of date."),
  unavailable: msg("Unavailable"),
  unsupported: msg("Update the server to use this feature."),
  denied: msg("This action is unavailable for the current connection or target."),
  "inactive-lane": msg("This source is outside the current view."),
  "no-more": msg("There are no more results."),
  "signed-out": msg("Sign in to browse Connect skills."),
  "connect-loading": msg("Connect is still loading."),
  "space-not-found": msg("This Connect space is not available in your account."),
  "no-public-config": msg("The Connect registry is not configured."),
  unselected: msg("Select this team to use its skills."),
  "needs-project": msg("Choose a project checkout first."),
  "needs-pin-scope": msg("Open a Thread, Project, or Environment view to pin skills."),
  "no-providers": msg("No provider instance is available for skill creation."),
  "driver-mismatch": msg("This instance uses a different harness from the pin editor."),
  "needs-thread": msg("Open a saved thread first."),
  "needs-detail": msg("Open the relevant details first."),
  "needs-choice": msg("Choose a source for this skill."),
  "read-only": msg("Read-only"),
  "paused-add": msg("Turn on Active prompts in Labs to add pins."),
  "policy-locked": msg("Managed by policy"),
  "pin-limit": msg("Remove a pin before adding another."),
  "invalid-pins": msg("Enter valid skill names."),
  "no-pins": msg("There are no pins to remove."),
  "already-inherited": msg("This scope already inherits its pins."),
  "catalog-pending": msg("Waiting for the skill inventory."),
  "catalog-failed": msg("Retry the skill inventory before reloading this file."),
  "missing-copy": msg("This skill copy is no longer available."),
  "no-review": msg("Open a review first."),
  "blocked-selection": msg("Resolve selection conflicts before saving."),
  "too-large": msg("This revision exceeds the registry limits."),
  "already-selected": msg("Already selected"),
  "not-applicable": msg("This action does not apply here."),
  "already-visible": msg("Skills is already open."),
  "no-receipt": msg("There is no file result to dismiss."),
  "no-earlier-results": msg("You are already at the first results."),
  "window-full": msg("Advance the results before continuing this revision."),
  "lock-current": msg("Lock is current."),
  "lock-needs-inspection": msg("Inspect the checkout again before writing the lock."),
  "lock-unwritable": msg(
    "Lock cannot be written. Check the t3.json declaration and the lock file.",
  ),
  "not-selected": msg("Not selected"),
  "operation-failed": msg("Request failed"),
  "target-changed": msg("The target changed. Your draft was kept."),
  offline: msg("Offline"),
  incompatible: msg("Update the server to use this feature."),
  "cursor-invalid": msg("Results changed. Refresh and try again."),
  "cursor-expired": msg("Results changed. Refresh and try again."),
  "snapshot-changed": msg("Results changed. Refresh and try again."),
  "revision-gone": msg("This revision is no longer available."),
  cancelled: msg("Cancelled"),
  "destination-denied": msg("This action is unavailable for the current connection or target."),
  "target-unavailable": msg("The selected target is unavailable."),
  "project-unavailable": msg("Project no longer exists on this environment."),
  "revision-unavailable": msg("This revision is no longer available."),
  "checkout-unavailable": msg("The checkout is unavailable."),
  "source-changed": msg("Source changed. Inspect it again before importing."),
  "selection-stale": msg("Selection changed elsewhere. Preview again before saving."),
  "lock-changed": msg("Lock changed on disk. Review the current state, then try again."),
  "io-error": msg("Could not read or write the skill file."),
  conflict: msg("The file changed on disk. Reload it to review the current version."),
  "already-exists": msg("A skill with this name already exists."),
  "invalid-name": msg("Enter valid skill names."),
  "reduce-pins": msg("Remove invalid pins or reset before adding new ones."),
  "not-requested": msg("Pinning was not requested."),
  "not-discovered": msg("The provider has not reported this skill yet."),
  "provider-disabled": msg("Disabled by the provider"),
  shadowed: msg("Another copy takes precedence"),
  invalid: msg("Invalid skill"),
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
  ready: msg("Ready", { $context: "Skills source status" }),
  "broker-required": msg("Requires MCP broker (off in this release)"),
  "definition-missing": msg("MCP definition file missing"),
  "definition-too-large": msg("MCP definition exceeds 64 KiB"),
  "definition-invalid": msg("MCP definition invalid"),
  added: msg("Added"),
  removed: msg("Removed"),
  changed: msg("Changed"),
} satisfies Record<SkillsReason, string>;

export function useSkillsReason() {
  const gt = useGT();
  const resolve = useMessages();
  return (reason: SkillsReason, context?: "file") =>
    context === "file" && reason === "too-large"
      ? gt("The skill file is too large.")
      : resolve(skillsReasonLabels[reason]);
}

export function useSkillsFeedback(context?: "file") {
  const gt = useGT();
  const reason = useSkillsReason();
  return (result: SkillsResult<unknown>) => {
    if (!result.ok && result.error !== "cancelled") {
      toastManager.add({
        type: "error",
        title: gt("Skills action failed"),
        description: reason(result.error, context),
      });
    }
  };
}

export function SkillsDisabledReason({
  capability,
  id,
}: {
  readonly capability: SkillsCapability;
  readonly id?: string;
}) {
  const reason = useSkillsReason();
  return capability.enabled ? null : (
    <span id={id} className="block text-xs wrap-anywhere text-muted-foreground">
      {reason(capability.reason)}
    </span>
  );
}

export function SkillsAction({
  capability,
  onClick,
  children,
  variant = "outline",
  size = "sm-multiline",
  type = "button",
  label,
  pressed,
  opensDetail,
  reasonId,
}: {
  readonly capability: SkillsCapability;
  readonly onClick?: () => void;
  readonly children: ReactNode;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly type?: "button" | "submit";
  readonly label?: string;
  readonly pressed?: boolean;
  readonly opensDetail?: true;
  readonly reasonId?: string;
}) {
  const actionReasonId = useId();
  const descriptionId = reasonId ?? actionReasonId;
  return (
    <div className="min-w-0 space-y-1">
      <Button
        size={size}
        variant={variant}
        type={type}
        disabled={!capability.enabled}
        aria-label={label}
        aria-pressed={pressed}
        aria-describedby={capability.enabled ? undefined : descriptionId}
        data-skills-detail-trigger={opensDetail}
        onClick={onClick}
      >
        <span className="wrap-anywhere">{children}</span>
      </Button>
      <SkillsDisabledReason id={descriptionId} capability={capability} />
    </div>
  );
}

const receiptLabel = {
  saved: msg("Skill file saved"),
  conflict: msg("Skill file changed"),
  failed: msg("Skills action failed"),
  deleted: msg("Skill file deleted"),
  "not-deleted": msg("Skill file was not deleted"),
  created: msg("Skill file created"),
} satisfies Record<SkillsFileReceipt["kind"], string>;

const createdCopyOpenLabel = msg("Open", { $context: "action for a newly created skill file" });

export function useSkillsCreatedFeedback(adapter: SkillsViewProps["adapter"]) {
  const resolve = useMessages();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback("file");
  return (copy: SkillsCreatedCopy) => {
    const title = resolve(receiptLabel.created);
    if (copy.kind === "not-discovered-yet") {
      toastManager.add({ type: "success", title, description: reason("not-discovered") });
      return;
    }
    const id = toastManager.add({
      type: "success",
      title,
      ...(!copy.open.enabled ? { description: reason(copy.open.reason) } : {}),
      actionProps: {
        children: resolve(createdCopyOpenLabel),
        disabled: !copy.open.enabled,
        onClick: () => {
          void adapter.openCreatedSkill(copy.ref).then((result) => {
            feedback(result);
            if (result.ok) toastManager.close(id);
          });
        },
      },
    });
  };
}

export function SkillsReceipt({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback("file");
  const receipt = snapshot.fileReceipt;
  if (!receipt) return null;
  const copy = receipt.kind === "created" ? receipt.createdCopy : null;
  let note: string | undefined;
  switch (receipt.kind) {
    case "conflict":
      note = reason("conflict");
      break;
    case "failed":
      note = reason(receipt.reason, "file");
      break;
    case "created":
      if (receipt.pin.kind === "pinned") note = gt("The skill was pinned.");
      if (receipt.pin.kind === "failed")
        note = gt("The pin could not be updated. {reason}", { reason: reason(receipt.pin.reason) });
      if (
        receipt.pin.kind === "not-attempted" &&
        receipt.pin.reason !== "not-requested" &&
        receipt.pin.reason !== "not-discovered"
      )
        note = reason(receipt.pin.reason);
      break;
    case "deleted":
    case "not-deleted":
      if (receipt.pin.kind === "removed") note = gt("The pin was removed.");
      if (receipt.pin.kind === "kept-copy")
        note = gt("The pin was kept because another copy exists.");
      if (receipt.pin.kind === "kept-unknown")
        note = gt("The pin was kept because other copies could not be checked.");
      if (receipt.pin.kind === "kept-not-deleted") note = gt("The pin was kept.");
      if (receipt.pin.kind === "failed")
        note = gt("The pin could not be updated. {reason}", { reason: reason(receipt.pin.reason) });
      break;
  }
  return (
    <div className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border p-3">
      <div
        role="status"
        aria-label={gt("Skill file result")}
        className="min-w-0 space-y-1 wrap-anywhere"
      >
        <p className="text-sm font-medium">{resolve(receiptLabel[receipt.kind])}</p>
        <p className="text-sm text-muted-foreground">
          {receipt.name} · {receipt.targetLabel}
        </p>
        {copy?.kind === "not-discovered-yet" ? (
          <p className="text-sm text-muted-foreground">{reason("not-discovered")}</p>
        ) : null}
        {note ? <p className="text-sm text-muted-foreground">{note}</p> : null}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {copy?.kind === "discovered" ? (
          <SkillsAction
            capability={copy.open}
            opensDetail
            size="xs"
            onClick={() => void adapter.openCreatedSkill(copy.ref).then(feedback)}
          >
            {resolve(createdCopyOpenLabel)}
          </SkillsAction>
        ) : null}
        <SkillsAction
          capability={snapshot.controls.dismissFileReceipt}
          size="xs"
          variant="ghost"
          onClick={adapter.dismissFileReceipt}
        >
          {gt("Dismiss")}
        </SkillsAction>
      </div>
    </div>
  );
}
