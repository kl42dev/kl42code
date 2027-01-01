import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  connectAccountMembership,
  environmentTeams,
} from "@t3tools/client-runtime/relay/connect-environments";
import {
  accountOnlyRemoval,
  personalHostAccessNote,
  personalHostEligibilityText,
  personalHostErrorText,
  personalHostLeftoverNote,
  personalHostReEnrollNote,
  personalHostRemovalText,
  type PersonalHostError,
  type PersonalHostManagementRow,
  type PersonalHostRemoval,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { isWsConnectAvailable } from "../../cloud/publicConfig";
import { personalHosts } from "../../connection/personalHosts";
import { requestConfirmDialog } from "../../confirmDialog";
import type { EnvironmentPresentation } from "../../state/environments";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";

/**
 * Whether the user's other devices find this environment in their Connect account. Mount it only
 * while it is on screen: it asks the saved environments what this device may do there.
 */
export function ConnectAccountSwitch({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  return isWsConnectAvailable() && environmentTeams(environment.entry).length === 0 ? (
    <ManagedAccountSwitch environmentId={environment.environmentId} />
  ) : null;
}

function ManagedAccountSwitch({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const rows = useAtomValue(personalHosts.management);
  const row = rows.find((candidate) => candidate.environmentId === environmentId);
  return row ? <AccountSwitch row={row} /> : null;
}

function AccountSwitch({ row }: { readonly row: PersonalHostManagementRow }) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState<{
    readonly removal: PersonalHostRemoval;
    readonly error: PersonalHostError;
  } | null>(null);
  const { label, record, eligibility, removal, environmentId } = row;
  const { kept, changeable, leftover } = connectAccountMembership(row);
  const eligible = eligibility === "eligible";
  const accountOnly = failed && accountOnlyRemoval(failed.removal, failed.error);

  async function remove(reviewed: PersonalHostRemoval) {
    const title =
      reviewed.mode === "host-only"
        ? gt("Sign out devices from {label}", { label })
        : gt("Remove {label} from account", { label });
    const confirmed = await requestConfirmDialog(
      `${title}\n${personalHostRemovalText(label, reviewed, m)}`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    setRemoving(true);
    const error = await personalHosts.removePersonalHost(registry, reviewed);
    setFailed(error && { removal: reviewed, error });
    setRemoving(false);
  }

  return (
    <div className="flex flex-wrap items-start justify-between gap-3 py-3 text-xs">
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm font-medium">{gt("Keep in my Connect account")}</p>
        <p className="wrap-anywhere text-muted-foreground">
          {leftover
            ? personalHostLeftoverNote(m)
            : record?.enrollment
              ? record.enrollment.origins.join(" · ")
              : eligible
                ? gt("Your other devices can then add it from Connect.")
                : personalHostEligibilityText(eligibility, m)}
        </p>
        {record && !eligible ? (
          <p className="text-muted-foreground">{personalHostEligibilityText(eligibility, m)}</p>
        ) : null}
        {kept ? <p className="text-muted-foreground">{personalHostAccessNote(m)}</p> : null}
        {failed ? (
          <p role="alert" className="text-destructive">
            {personalHostErrorText(failed.error, m)}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2 empty:hidden">
          {record && eligible ? (
            <Button
              size="xs"
              variant="outline"
              disabled={removing}
              onClick={() => setEditing(true)}
            >
              {gt("Edit addresses")}
            </Button>
          ) : null}
          {eligibility === "check-failed" ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => personalHosts.checkEnrollment(registry, environmentId)}
            >
              {gt("Check again")}
            </Button>
          ) : null}
          {leftover ? (
            <Button
              size="xs"
              variant="outline"
              disabled={removing}
              onClick={() => void remove(leftover)}
            >
              {gt("Sign out devices from {label}", { label })}
            </Button>
          ) : null}
          {accountOnly ? (
            <Button
              size="xs"
              variant="outline"
              disabled={removing}
              onClick={() => void remove(accountOnly)}
            >
              {gt("Remove from account only")}
            </Button>
          ) : null}
        </div>
      </div>
      <Switch
        size="sm"
        checked={kept}
        disabled={removing || !changeable}
        aria-label={gt("Keep {label} in my Connect account", { label })}
        onCheckedChange={(checked) => {
          if (checked) setEditing(true);
          else if (removal) void remove(removal);
        }}
      />
      {editing ? <DetailsDialog row={row} onClose={() => setEditing(false)} /> : null}
    </div>
  );
}

/** Reviews the name and addresses that the account's other devices get. */
function DetailsDialog({
  row,
  onClose,
}: {
  readonly row: PersonalHostManagementRow;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [updating] = useState(row.record !== null);
  const [label, setLabel] = useState(row.suggested.label);
  const [addresses, setAddresses] = useState(row.suggested.origins.join("\n"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PersonalHostError | null>(null);

  async function submit() {
    setBusy(true);
    const problem = await personalHosts.enroll(registry, {
      environmentId: row.environmentId,
      label,
      addresses,
    });
    setBusy(false);
    setError(problem);
    if (problem === null) onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            {updating ? gt("Edit addresses") : gt("Keep in my Connect account")}
          </DialogTitle>
          <DialogDescription>
            {updating
              ? personalHostReEnrollNote(m)
              : gt(
                  "Every device signed in to your Connect account can then connect to it. Keep only addresses your other devices can reach.",
                )}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 min-w-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void submit();
          }}
        >
          <DialogPanel>
            <fieldset disabled={busy} className="min-w-0 space-y-2">
              <label className="block space-y-1 text-sm">
                <span>{gt("Name")}</span>
                <Input
                  value={label}
                  maxLength={128}
                  autoComplete="off"
                  onChange={(event) => setLabel(event.target.value)}
                />
              </label>
              <label className="block space-y-1 text-sm">
                <span>{gt("Addresses, one per line")}</span>
                <Textarea
                  rows={3}
                  value={addresses}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(event) => setAddresses(event.target.value)}
                />
              </label>
              <p role="alert" className="text-xs text-destructive empty:hidden">
                {error ? personalHostErrorText(error, m) : null}
              </p>
            </fieldset>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button size="sm" variant="outline" disabled={busy} />}>
              {gt("Cancel")}
            </DialogClose>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? gt("Working…") : gt("Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
