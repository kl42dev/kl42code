import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { isWsConnectRestoring, wsConnectAccountAtom } from "@t3tools/client-runtime/relay";
import {
  environmentAccessLabel,
  type ConnectEnvironmentRow,
  type ConnectEnvironmentsView,
} from "@t3tools/client-runtime/relay/connect-environments";
import {
  personalHostErrorText,
  personalHostRemovalText,
  personalHostStatusText,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { wsConnectController } from "../../cloud/wsConnect";
import { connectEnvironments, personalHosts } from "../../connection/personalHosts";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { toastManager } from "../ui/toast";
import { WsConnectConfirmButton } from "./WsConnectSettingsParts";

/** The environments of the signed-in Connect account that this device does not have yet. */
export function ConnectEnvironmentList({ onAdded }: { readonly onAdded?: () => void }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const account = useAtomValue(wsConnectAccountAtom);
  const view = useAtomValue(connectEnvironments.view);
  if (view !== null) {
    return (
      <Offered
        view={view}
        onRefresh={() => void connectEnvironments.refresh(registry)}
        onAdded={onAdded}
      />
    );
  }
  if (isWsConnectRestoring(account)) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {gt("Loading your environments…")}
      </p>
    );
  }
  if (account.restoreStatus === "failed") {
    return <NotAnswering onRetry={() => void wsConnectController.refreshSession()} />;
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-0 flex-1 text-sm text-muted-foreground">
        {gt("Sign in to Connect to add machines from your account and your teams.")}
      </p>
      <Button size="sm" variant="outline" render={<Link to="/settings/ws-connect" />}>
        {gt("Sign in to Connect")}
      </Button>
    </div>
  );
}

function NotAnswering({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-0 flex-1 text-sm text-muted-foreground">
        {gt("Connect is not answering. The environments on this device keep working.")}
      </p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        {gt("Try again")}
      </Button>
    </div>
  );
}

function Offered({
  view,
  onRefresh,
  onAdded,
}: {
  readonly view: ConnectEnvironmentsView;
  readonly onRefresh: () => void;
  readonly onAdded: (() => void) | undefined;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { rows, status, checking } = view;
  // Everything that answers is chosen until the user says otherwise.
  const [picked, setPicked] = useState<ReadonlyMap<EnvironmentId, boolean>>(new Map());
  const [adding, setAdding] = useState(false);
  const isChosen = ({ environmentId, ready }: ConnectEnvironmentRow) =>
    picked.get(environmentId) ?? ready;
  const chosen = rows.filter(isChosen);

  async function add() {
    const environmentIds = chosen.map(({ environmentId }) => environmentId);
    setAdding(true);
    setPicked(new Map(environmentIds.map((environmentId) => [environmentId, true])));
    const failed = await connectEnvironments.add(registry, environmentIds);
    setAdding(false);
    setPicked(new Map());
    if (failed.length === 0) onAdded?.();
    else {
      toastManager.add({
        type: "error",
        title: gt("Could not add {environments}", { environments: failed.join(", ") }),
      });
    }
  }

  return (
    <div className="min-w-0 space-y-3">
      {status === "failed" ? <NotAnswering onRetry={onRefresh} /> : null}
      {rows.length > 0 ? (
        <ul className="divide-y divide-border">
          {rows.map((row) => (
            <OfferedRow
              key={row.environmentId}
              row={row}
              chosen={isChosen(row)}
              disabled={adding}
              onChoose={(value) => setPicked(new Map(picked).set(row.environmentId, value))}
            />
          ))}
        </ul>
      ) : status !== "failed" ? (
        <p role="status" className="text-sm text-muted-foreground">
          {checking
            ? gt("Loading your environments…")
            : gt("Every environment in your Connect account is on this device.")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {rows.length > 0 ? (
          <Button size="sm" disabled={adding || chosen.length === 0} onClick={() => void add()}>
            {adding
              ? gt("Adding…")
              : chosen.length > 1 && chosen.length === rows.length
                ? gt("Add all ({count})", { count: chosen.length })
                : gt("Add ({count})", { count: chosen.length })}
          </Button>
        ) : null}
        {status === "failed" ? null : (
          <Button size="sm" variant="outline" disabled={checking || adding} onClick={onRefresh}>
            {checking ? gt("Checking…") : gt("Refresh")}
          </Button>
        )}
      </div>
    </div>
  );
}

function OfferedRow({
  row,
  chosen,
  disabled,
  onChoose,
}: {
  readonly row: ConnectEnvironmentRow;
  readonly chosen: boolean;
  readonly disabled: boolean;
  readonly onChoose: (chosen: boolean) => void;
}) {
  const m = useMessages();
  const { label, address, teams, own } = row;
  return (
    <li className="flex items-center gap-3 py-2">
      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
        <Checkbox checked={chosen} disabled={disabled} onCheckedChange={onChoose} />
        <span className="min-w-0">
          <span className="block wrap-anywhere text-sm font-medium">{label}</span>
          <span className="block wrap-anywhere text-xs text-muted-foreground">
            {address === label ? null : `${address} · `}
            {environmentAccessLabel(teams, m)}
          </span>
          {own && !row.ready ? (
            <span role="status" className="block wrap-anywhere text-xs text-muted-foreground">
              {personalHostStatusText(own, m)}
            </span>
          ) : null}
        </span>
      </label>
      {own && !row.ready ? <RemoveFromAccount own={own} disabled={disabled} /> : null}
    </li>
  );
}

/** For a machine that is gone: nothing on this device could take it out of the account. */
function RemoveFromAccount({
  own,
  disabled,
}: {
  readonly own: NonNullable<ConnectEnvironmentRow["own"]>;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { label, accountRemoval, connecting, status } = own;
  if (accountRemoval === null || connecting || status === "checking") return null;
  return (
    <WsConnectConfirmButton
      label={gt("Remove from account")}
      ariaLabel={gt("Remove {label} from account", { label })}
      title={gt("Remove {label} from account", { label })}
      description={personalHostRemovalText(label, accountRemoval, m)}
      disabled={disabled}
      onConfirm={() =>
        void personalHosts.removePersonalHost(registry, accountRemoval).then((error) => {
          if (error) toastManager.add({ type: "error", title: personalHostErrorText(error, m) });
        })
      }
    />
  );
}

/** The step's place on an Environments screen that has nothing saved yet. */
export function ConnectEnvironmentsEmptyState() {
  const gt = useGT();
  return (
    <div className="space-y-3 border-t border-border/60 px-3 py-4 sm:px-4">
      <h3 className="text-sm font-medium">{gt("From Connect")}</h3>
      <ConnectEnvironmentList />
    </div>
  );
}
