import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  canRemoveWithoutHost,
  isBatchEnrollable,
  personalHostAccessNote,
  personalHostDrafts,
  personalHostEligibilityText,
  personalHostErrorText,
  personalHostReEnrollNote,
  personalHostRemovalText,
  type PersonalHostDraft,
  type PersonalHostError,
  type PersonalHostManagementRow,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useContext, useId, useState } from "react";

import { personalHosts } from "../../connection/personalHosts";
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
import { Textarea } from "../ui/textarea";
import { WsConnectConfirmButton } from "./WsConnectSettingsParts";

/** Mounted only while open: it asks each saved environment what this device may do there. */
export function PersonalEnvironmentManagement() {
  const gt = useGT();
  const m = useMessages();
  const rows = useAtomValue(personalHosts.management);
  const [enrolling, setEnrolling] = useState<ReadonlyArray<PersonalHostManagementRow> | null>(null);
  const batch = rows.filter(isBatchEnrollable);
  return (
    <div className="min-w-0 space-y-3">
      <p className="text-xs text-muted-foreground">{personalHostAccessNote(m)}</p>
      {batch.length > 0 ? (
        <Button size="sm" onClick={() => setEnrolling(batch)}>
          {gt("Enroll all eligible ({count})", { count: batch.length })}
        </Button>
      ) : null}
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt("Add an environment to this device first, then enroll it here.")}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((row) => (
            <ManagementRow key={row.environmentId} row={row} onEdit={() => setEnrolling([row])} />
          ))}
        </ul>
      )}
      {enrolling ? <EnrollDialog rows={enrolling} onClose={() => setEnrolling(null)} /> : null}
    </div>
  );
}

function ManagementRow({
  row,
  onEdit,
}: {
  readonly row: PersonalHostManagementRow;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<PersonalHostError | null>(null);
  const { label, record, eligibility } = row;
  const eligible = eligibility === "eligible";
  const relayOnly =
    (!eligible && eligibility !== "checking") || (error !== null && canRemoveWithoutHost(error));

  async function remove() {
    if (record === null) return;
    setRemoving(true);
    setError(null);
    setError(await personalHosts.removePersonalHost(registry, record, { relayOnly }));
    setRemoving(false);
  }

  return (
    <li className="flex flex-wrap items-center justify-between gap-2 py-2">
      <div className="min-w-0 space-y-1">
        <p className="wrap-anywhere text-sm font-medium">{label}</p>
        {record?.enrollment ? (
          <p className="wrap-anywhere text-xs text-muted-foreground">
            {record.enrollment.origins.join(" · ")}
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {record && eligible ? gt("Enrolled") : personalHostEligibilityText(eligibility, m)}
        </p>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {personalHostErrorText(error, m)}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {eligible ? (
          <Button
            size="sm"
            variant="outline"
            disabled={removing}
            aria-label={
              record ? gt("Edit addresses of {label}", { label }) : gt("Enroll {label}", { label })
            }
            onClick={onEdit}
          >
            {record ? gt("Edit addresses") : gt("Enroll")}
          </Button>
        ) : null}
        {record ? (
          <WsConnectConfirmButton
            label={relayOnly ? gt("Remove from account only") : gt("Remove")}
            ariaLabel={
              relayOnly
                ? gt("Remove {label} from account only", { label })
                : gt("Remove {label}", { label })
            }
            title={gt("Remove {label}?", { label })}
            description={personalHostRemovalText(label, relayOnly, m)}
            disabled={removing || eligibility === "checking"}
            onConfirm={() => void remove()}
          />
        ) : null}
      </div>
    </li>
  );
}

/** Reviews one environment or several at once. Those that fail stay open to correct and retry. */
function EnrollDialog({
  rows,
  onClose,
}: {
  readonly rows: ReadonlyArray<PersonalHostManagementRow>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const updating = rows.some(({ record }) => record !== null);
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState(() => personalHostDrafts(rows));
  const edit = (
    environmentId: EnvironmentId,
    change: Partial<Pick<PersonalHostDraft, "label" | "addresses">>,
  ) =>
    setDrafts((current) =>
      current.map((draft) =>
        draft.environmentId === environmentId ? { ...draft, ...change, invalid: false } : draft,
      ),
    );

  async function submit() {
    setBusy(true);
    const left = await personalHosts.enrollDrafts(registry, drafts);
    setBusy(false);
    if (left.length === 0) onClose();
    else setDrafts(left);
  }

  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            {updating ? gt("Edit addresses") : gt("Enroll personal environments")}
          </DialogTitle>
          <DialogDescription>
            {updating
              ? personalHostReEnrollNote(m)
              : gt(
                  "Every device signed in to your WS Connect account can then connect to them. Keep only addresses your other devices can reach.",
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
            <div className="space-y-5">
              {drafts.map((draft) => (
                <DraftFields
                  key={draft.environmentId}
                  draft={draft}
                  disabled={busy}
                  onChange={(change) => edit(draft.environmentId, change)}
                />
              ))}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button size="sm" variant="outline" disabled={busy} />}>
              {gt("Cancel")}
            </DialogClose>
            <Button type="submit" size="sm" disabled={busy}>
              {busy
                ? gt("Working…")
                : updating
                  ? gt("Save")
                  : gt("Enroll ({count})", { count: drafts.length })}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function DraftFields({
  draft,
  disabled,
  onChange,
}: {
  readonly draft: PersonalHostDraft;
  readonly disabled: boolean;
  readonly onChange: (change: Partial<Pick<PersonalHostDraft, "label" | "addresses">>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2">
      <legend className="wrap-anywhere text-sm font-medium">{draft.name}</legend>
      <label className="block space-y-1 text-sm">
        <span>{gt("Name")}</span>
        <Input
          value={draft.label}
          maxLength={128}
          autoComplete="off"
          onChange={(event) => onChange({ label: event.target.value })}
        />
      </label>
      <label className="block space-y-1 text-sm">
        <span>{gt("Addresses, one per line")}</span>
        <Textarea
          rows={3}
          value={draft.addresses}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={draft.invalid}
          aria-describedby={`${id}-problem`}
          onChange={(event) => onChange({ addresses: event.target.value })}
        />
      </label>
      <p id={`${id}-problem`} role="alert" className="text-xs text-destructive empty:hidden">
        {draft.invalid
          ? gt(
              "Enter a name and 1 to 8 addresses. Use HTTPS, or HTTP on a private network, without a path.",
            )
          : draft.error
            ? personalHostErrorText(draft.error, m)
            : null}
      </p>
    </fieldset>
  );
}
