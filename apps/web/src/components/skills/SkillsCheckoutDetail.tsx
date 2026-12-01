import type { LibraryCheckoutPin as CheckoutPin } from "@t3tools/contracts/libraryRpc";
import { msg, useGT, useMessages } from "gt-react";

import { SkillsAction, useSkillsFeedback, useSkillsReason } from "./SkillsFeedback";
import { BlockedMcp, LockedComponents, SelectionEntryText } from "./SkillsSelectionEntries";
import type { SkillsDetailProps } from "./useSkillsManager";

const lockLabels = {
  absent: msg("No checkout lock"),
  valid: msg("Lock is current."),
  missing: msg("Lock missing"),
  stale: msg("Lock is stale"),
  invalid: msg("Lock is invalid"),
  unavailable: msg("Unavailable"),
  conflict: msg("Selection conflict"),
  "declaration-invalid": msg("Invalid t3.json declaration"),
} satisfies Record<CheckoutPin["status"], string>;

export function SkillsCheckoutSummary({ pin }: { readonly pin: CheckoutPin | null }) {
  const gt = useGT();
  const resolve = useMessages();
  if (pin?.checkoutState === "worktree-missing") return <p>{gt("Worktree missing")}</p>;
  if (pin === null) return <p>{gt("Checkout lock status unknown")}</p>;
  return (
    <div className="space-y-1 text-sm wrap-anywhere text-muted-foreground">
      <p>{resolve(lockLabels[pin.status])}</p>
      <p>
        {pin.applies === "repository"
          ? gt("Applies: checkout declaration (t3.json)")
          : pin.applies === "environment"
            ? gt("Applies: environment selection")
            : gt("Applies: nothing selected")}
      </p>
      {pin.applies === "repository" && pin.lockGeneration !== null ? (
        <p>
          {gt("Lock generation")} · {pin.lockGeneration}
        </p>
      ) : null}
      {pin.lockDigest ? <p>{pin.lockDigest}</p> : null}
      {pin.selection.length ? (
        <>
          <p>{gt("Declared selection")}</p>
          <ul>
            {pin.selection.map((entry) => (
              <li key={JSON.stringify([entry.packageId, entry.revisionId])}>
                <SelectionEntryText entry={entry} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <LockedComponents components={pin.locked} />
      {pin.blockedMcp ? <BlockedMcp components={pin.blockedMcp} /> : null}
    </div>
  );
}

export function SkillsCheckoutDetail({ detail, adapter, snapshot }: SkillsDetailProps<"checkout">) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const worktree = !detail.registered && snapshot.target.checkout?.kind === "worktree";
  return (
    <>
      <h3 className="font-medium">
        {worktree ? gt("Thread worktree") : gt("Registered checkout")}
      </h3>
      <p className="text-sm wrap-anywhere">{detail.path}</p>
      <SkillsCheckoutSummary pin={detail.pin} />
      {detail.pinUnavailableReason ? (
        <p className="text-sm text-muted-foreground">{reason(detail.pinUnavailableReason)}</p>
      ) : null}
      {worktree ? (
        <p className="text-sm text-muted-foreground">{gt("Worktree locks are read-only here.")}</p>
      ) : null}
      {detail.registered ? (
        <SkillsAction
          capability={snapshot.controls.writeLock}
          onClick={() => void adapter.writeLock().then(feedback)}
        >
          {gt("Write checkout lock")}
        </SkillsAction>
      ) : null}
    </>
  );
}
