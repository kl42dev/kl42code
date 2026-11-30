import type { SkillsResult } from "@t3tools/client-runtime/state/skillsManager";
import { msg, useGT, useMessages } from "gt-react";
import { useId, type ReactNode } from "react";

import { Button, type ButtonVariant } from "../ui/button";
import { toastManager } from "../ui/toast";

const reasonLabels: Readonly<Record<string, string>> = {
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
};

export function useSkillsReason() {
  const m = useMessages();
  return (tag: string) => {
    const label = Object.hasOwn(reasonLabels, tag) ? reasonLabels[tag] : undefined;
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
}: {
  readonly reason?: string | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
  readonly variant?: ButtonVariant;
}) {
  const reasonId = useId();
  return (
    <div className="min-w-0">
      <Button
        size="sm-multiline"
        variant={variant}
        disabled={reason !== undefined}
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
