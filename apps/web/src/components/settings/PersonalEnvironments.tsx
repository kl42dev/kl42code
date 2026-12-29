import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  personalHostErrorText,
  personalHostStatusText,
  personalHostSummaryText,
  type PersonalHostDirectoryView,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { isWsConnectAvailable } from "../../cloud/publicConfig";
import { personalHosts } from "../../connection/personalHosts";
import { Button } from "../ui/button";
import { PersonalEnvironmentManagement } from "./PersonalEnvironmentManagement";
import { SettingsSection } from "./settingsLayout";

/** The signed-in account's environments on Settings → WS Connect, with enrollment. */
export function PersonalEnvironmentsPanel() {
  const gt = useGT();
  const view = useAtomValue(personalHosts.view);
  const [managing, setManaging] = useState(false);
  if (view === null || view.status === "unsupported") return null;
  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-4">
      <h3 className="text-sm font-medium">{gt("Personal environments")}</h3>
      <PersonalEnvironmentRows view={view}>
        {gt("No environments are enrolled in this account yet.")}
      </PersonalEnvironmentRows>
      <Button
        size="sm"
        variant="outline"
        aria-expanded={managing}
        onClick={() => setManaging(!managing)}
      >
        {gt("Manage my relay environments")}
      </Button>
      {managing ? <PersonalEnvironmentManagement /> : null}
    </div>
  );
}

/** The same environments on Settings → Environments, beside the ones saved on this device. */
export function PersonalRelayEnvironmentRows() {
  return isWsConnectAvailable() ? <PersonalRelayEnvironments /> : null;
}

function PersonalRelayEnvironments() {
  const gt = useGT();
  const view = useAtomValue(personalHosts.view);
  if (view === null || view.status === "unsupported") return null;
  return (
    <SettingsSection title={gt("Personal environments")}>
      <div className="p-4">
        <PersonalEnvironmentRows view={view}>
          <T>
            No environments are enrolled in this account yet. Enroll them in{" "}
            <Link to="/settings/ws-connect" className="underline underline-offset-2">
              WS Connect
            </Link>
            .
          </T>
        </PersonalEnvironmentRows>
      </div>
    </SettingsSection>
  );
}

function PersonalEnvironmentRows({
  view,
  children,
}: {
  readonly view: PersonalHostDirectoryView;
  /** Shown when the account has no environments. */
  readonly children: React.ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { rows, status, connectable, summary, error } = view;
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {connectable > 0 || view.connecting ? (
          <Button
            size="sm"
            disabled={connectable === 0}
            onClick={() => void personalHosts.connectAll(registry)}
          >
            {connectable > 0
              ? gt("Connect all ({count})", { count: connectable })
              : gt("Connecting…")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          disabled={status === "loading" || view.checking}
          onClick={() => void personalHosts.refresh(registry)}
        >
          {view.checking ? gt("Checking…") : gt("Refresh")}
        </Button>
      </div>
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {summary ? personalHostSummaryText(summary, m) : null}
      </p>
      {status === "loading" ? (
        <p role="status" className="text-sm text-muted-foreground">
          {gt("Loading personal environments…")}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {personalHostErrorText(error, m)}
        </p>
      ) : null}
      {status === "ready" && rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{children}</p>
      ) : null}
      {rows.length > 0 ? (
        <ul className="divide-y divide-border">
          {rows.map((row) => (
            <PersonalEnvironmentRow key={row.enrollmentId} row={row} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function PersonalEnvironmentRow({
  row,
}: {
  readonly row: PersonalHostDirectoryView["rows"][number];
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { label, origin, origins, status, connecting, signInAgain } = row;
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 py-2">
      <div className="min-w-0 space-y-1">
        <p className="wrap-anywhere text-sm font-medium">{label}</p>
        <p className="wrap-anywhere text-xs text-muted-foreground">
          {origin ?? origins.join(" · ")}
        </p>
        <p role="status" className="wrap-anywhere text-xs text-muted-foreground">
          {personalHostStatusText(row, m)}
        </p>
      </div>
      {status === "reachable" || signInAgain ? (
        <Button
          size="sm"
          variant="outline"
          disabled={connecting}
          aria-label={
            signInAgain
              ? gt("Sign in again to {label}", { label })
              : gt("Connect to {label}", { label })
          }
          onClick={() => void personalHosts.connectOne(registry, row.enrollmentId)}
        >
          {signInAgain ? gt("Sign in again") : gt("Connect")}
        </Button>
      ) : null}
    </li>
  );
}
