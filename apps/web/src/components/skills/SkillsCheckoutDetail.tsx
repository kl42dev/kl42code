import type { SkillsCheckoutLockDiagnostic } from "@t3tools/client-runtime/state/skillsManager";
import type { LibraryCheckoutPin as CheckoutPin } from "@t3tools/contracts/libraryRpc";
import { msg, useGT, useMessages } from "gt-react";

import { SkillsAction, skillsReasonLabels, useSkillsFeedback } from "./SkillsFeedback";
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

const lockDiagnosticLabels = {
  ...lockLabels,
  denied: skillsReasonLabels.denied,
  unsupported: skillsReasonLabels.unsupported,
  unknown: msg("Checkout lock status unknown"),
  "worktree-missing": msg("Worktree missing"),
  "unreadable-lock": msg(
    "Lock is unreadable. Fix or delete t3.library.lock.json, then generate it again.",
  ),
  "invalid-lock": lockLabels.invalid,
  "blocked-mcp": msg("Remove blocked MCP components before writing the lock."),
  "selection-conflict": msg("Resolve selection conflicts before writing the lock."),
} satisfies Record<SkillsCheckoutLockDiagnostic, string>;

export function SkillsCheckoutSummary({ pin }: { readonly pin: CheckoutPin | null }) {
  const gt = useGT();
  const resolve = useMessages();
  if (pin?.checkoutState === "worktree-missing") return <p>{gt("Worktree missing")}</p>;
  if (pin === null) return <p>{gt("Checkout lock status unknown")}</p>;
  return (
    <div className="space-y-1 text-sm wrap-anywhere text-muted-foreground">
      <p>{resolve(lockLabels[pin.status])}</p>
      <CheckoutPinFacts pin={pin} />
    </div>
  );
}

function CheckoutPinFacts({ pin }: { readonly pin: CheckoutPin }) {
  const gt = useGT();
  return (
    <>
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
    </>
  );
}

export function SkillsCheckoutDetail({
  detail,
  adapter,
}: Pick<SkillsDetailProps<"checkout">, "detail" | "adapter">) {
  const gt = useGT();
  const resolve = useMessages();
  const feedback = useSkillsFeedback();
  const { checkoutKind, lockAction, lockDiagnostic, path, pin } = detail;
  const worktree = checkoutKind === "worktree";
  return (
    <>
      <h3 className="font-medium">
        {worktree ? gt("Thread worktree") : gt("Registered checkout")}
      </h3>
      <p className="text-sm wrap-anywhere">{path}</p>
      <div className="space-y-1 text-sm wrap-anywhere text-muted-foreground">
        <p>{resolve(lockDiagnosticLabels[lockDiagnostic])}</p>
        {pin && lockDiagnostic !== "worktree-missing" ? <CheckoutPinFacts pin={pin} /> : null}
      </div>
      {worktree ? (
        <p className="text-sm text-muted-foreground">{gt("Worktree locks are read-only here.")}</p>
      ) : null}
      {lockAction ? (
        <SkillsAction
          capability={lockAction.capability}
          onClick={() => void adapter.writeLock().then(feedback)}
        >
          {lockAction.kind === "generate" ? gt("Generate lock") : gt("Regenerate lock")}
        </SkillsAction>
      ) : null}
    </>
  );
}
