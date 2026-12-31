import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  formatWsConnectAccountLabel,
  wsConnectDeviceLabel,
  teamHostDetachOutcomeAtom,
  type WsConnectAccountState,
  type WsConnectAddressSettings,
  type WsConnectSessionController,
  wsConnectAccountAtom,
  wsConnectAddressAtom,
  wsConnectInstallationAdminAtom,
  wsConnectMyTeamsAtom,
  wsConnectOriginAtom,
  wsConnectSettingsCapabilitiesAtom,
  wsConnectSettingsSessionAtom,
} from "@t3tools/client-runtime/relay";
import {
  WS_CONNECT_PASSWORD_MAX_BYTES,
  type WsConnectCapabilities,
} from "@t3tools/contracts/wsConnectAuth";
import { WS_CONNECT_URL_MAX_LENGTH } from "@t3tools/shared/relayUrl";
import { useGT } from "gt-react";
import { useEffect, useId, useState, type ReactNode } from "react";

import { APP_BASE_NAME } from "../../branding";
import { isWsConnectAvailable } from "../../cloud/publicConfig";
import { wsConnectAddressController, wsConnectController } from "../../cloud/wsConnect";
import { environmentCatalog } from "../../connection/catalog";
import { currentClientMetadata } from "../../connection/platform";
import { ensureLocalApi } from "../../localApi";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { PersonalEnvironmentsPanel } from "./PersonalEnvironments";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { DetachResultBanner } from "./TeamHostAdminPanel";
import { TeamHostManagement } from "./TeamHostManagement";
import { TeamHostMemberPanel } from "./TeamHostMemberPanel";
import { WsConnectAccounts } from "./WsConnectAccounts";
import { WsConnectActivation } from "./WsConnectActivation";
import { WsConnectAudit } from "./WsConnectAudit";
import { WsConnectClosedLibraries } from "./WsConnectClosedLibraries";
import { WsConnectSessions } from "./WsConnectSessions";
import { WsConnectDisplayNameAction, WsConnectIssueMessage } from "./WsConnectSettingsParts";
import { WsConnectTeams } from "./WsConnectTeams";

export function WsConnectAccountSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const address = useAtomValue(wsConnectAddressAtom);
  const origin = useAtomValue(wsConnectOriginAtom);
  const state = useAtomValue(wsConnectAccountAtom);
  const accountId = state.account?.userId ?? null;
  const isInstallationAdmin = useAtomValue(wsConnectInstallationAdminAtom);
  const capabilities = useAtomValue(wsConnectSettingsCapabilitiesAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Discover relay settings when this screen opens.
  useEffect(() => {
    if (origin) void wsConnectController.discoverSettings({ accountId });
  }, [origin, accountId]);
  if (!isWsConnectAvailable()) return null;

  return (
    <SettingsSection
      {...searchableSetting("ws-connect-account")}
      title={gt("Connect", { $context: "product name" })}
    >
      <div className="space-y-4 p-4">
        {address ? (
          <RelayAddressForm settings={address} />
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {gt("Loading relay address…")}
          </p>
        )}
        {origin ? (
          <AccountPanel
            key={origin}
            origin={origin}
            controller={wsConnectController}
            state={state}
            capabilities={capabilities.value}
          />
        ) : null}
        {origin && capabilities.pending && !capabilities.value ? (
          <p role="status" className="text-sm text-muted-foreground">
            {gt("Checking which settings this relay supports…")}
          </p>
        ) : null}
        {origin && capabilities.issue ? (
          <div className="flex flex-wrap items-center gap-2">
            <WsConnectIssueMessage issue={capabilities.issue} />
            <Button
              size="sm"
              variant="outline"
              onClick={() => void wsConnectController.discoverSettings()}
            >
              {gt("Retry checking settings")}
            </Button>
          </div>
        ) : null}
        {capabilities.legacyWriteBlocked && isInstallationAdmin ? (
          <p role="status" className="text-sm">
            {gt("Use an invitation to add a member or help them reset their password.")}
          </p>
        ) : null}
        <AccountStatus state={state} onRestoreRetry={wsConnectController.refreshSession} />
      </div>
    </SettingsSection>
  );
}

function RelayAddressForm({ settings }: { readonly settings: WsConnectAddressSettings }) {
  const gt = useGT();
  const inputId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"invalid" | "failed" | null>(null);
  const value = draft ?? settings.override ?? "";

  async function change(value: string) {
    setBusy(true);
    setError(null);
    const result = await wsConnectAddressController.change(value, (previous, next) =>
      ensureLocalApi().dialogs.confirm(
        next === null
          ? gt(
              "Remove the Connect relay address {previous}? This signs you out and disconnects you from team servers.",
              { previous },
            )
          : gt(
              "Change the Connect relay from {previous} to {next}? This signs you out and disconnects you from team servers.",
              { previous, next },
            ),
      ),
    );
    setBusy(false);
    if (result === "saved") {
      setDraft(null);
      setError(null);
    } else if (result !== "cancelled") setError(result);
  }

  return (
    <form
      className="space-y-2 border-b border-border pb-4"
      onSubmit={(event) => {
        event.preventDefault();
        void change(value);
      }}
    >
      <label htmlFor={inputId} className="text-sm font-medium">
        {gt("Relay address")}
      </label>
      <p className="break-all text-sm">
        {settings.origin ?? gt("No relay address is configured.")}
      </p>
      {settings.source ? (
        <p className="text-xs text-muted-foreground">
          {settings.source === "build"
            ? gt("Using the build default.")
            : settings.source === "configured"
              ? gt("Using the configured default.")
              : gt("Using your custom address.")}
        </p>
      ) : null}
      <Input
        id={inputId}
        autoComplete="off"
        inputMode="url"
        maxLength={WS_CONNECT_URL_MAX_LENGTH}
        spellCheck={false}
        disabled={busy}
        aria-invalid={error === "invalid"}
        value={value}
        onChange={(event) => {
          setDraft(event.target.value);
          setError(null);
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy || value === (settings.override ?? "")}>
          {gt("Save address")}
        </Button>
        {settings.override !== null ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void change("")}
          >
            {settings.fallback === null ? gt("Clear address") : gt("Use default address")}
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error === "invalid"
            ? gt("Enter an HTTPS origin. HTTP works only on loopback.")
            : gt("Could not save the relay address.")}
        </p>
      ) : null}
    </form>
  );
}

function AccountPanel({
  controller,
  origin,
  state,
  capabilities,
}: {
  readonly controller: WsConnectSessionController;
  readonly origin: string;
  readonly state: WsConnectAccountState;
  readonly capabilities: WsConnectCapabilities | null;
}) {
  const gt = useGT();
  const detachOutcome = useAtomValue(teamHostDetachOutcomeAtom);
  const setDetachOutcome = useAtomSet(teamHostDetachOutcomeAtom);
  const { account, pending } = state;
  const busy = pending !== null;
  const signedOutDetach =
    !account && state.error === "sessionExpired" && detachOutcome?.origin === origin
      ? detachOutcome.outcome
      : null;
  const invitations = capabilities?.accountAdminV2 === true;
  const settings = useAtomValue(wsConnectSettingsSessionAtom);
  const teams = useAtomValue(wsConnectMyTeamsAtom).value?.teams;
  const canManageTeamServers =
    account?.role === "admin" ||
    (capabilities?.teamHostLinksV1 === true &&
      teams?.some(({ archivedAt, role }) => archivedAt === null && role === "admin"));
  const isInstallationAdmin = useAtomValue(wsConnectInstallationAdminAtom);
  const metadata = currentClientMetadata();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const computerName = useAtomValue(environmentCatalog.catalogValueAtom, ({ entries }) =>
    metadata.surface === "desktop" && localId ? entries.get(localId)?.target.label : undefined,
  );
  const deviceLabel = wsConnectDeviceLabel(
    metadata,
    computerName
      ? APP_BASE_NAME
      : metadata.surface === "desktop"
        ? gt("Desktop app")
        : gt("Web browser"),
    computerName,
  );
  return (
    <>
      {signedOutDetach ? (
        <DetachResultBanner result={signedOutDetach} onDismiss={() => setDetachOutcome(null)} />
      ) : null}
      {account ? (
        <div key={account.userId} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 wrap-anywhere text-sm font-medium">
              {formatWsConnectAccountLabel(account)} ·{" "}
              {account.role === "admin" ? gt("Installation administrator") : gt("Member")}
            </p>
            <Button size="sm" variant="outline" onClick={() => void controller.signOut()}>
              {gt("Sign out")}
            </Button>
          </div>
          {capabilities?.accountDisplayNameV1 && settings ? (
            <WsConnectDisplayNameAction
              account={account}
              disabled={busy}
              onSubmit={settings.setOwnDisplayName}
            />
          ) : null}
          {state.notice === "accessChanged" ? (
            <p role="status" className="text-sm text-muted-foreground">
              {gt("Your access changed.")}
            </p>
          ) : null}
          <AccountForm
            busy={busy}
            submitLabel={gt("Change password")}
            onSubmit={(data) =>
              controller.changePassword({
                currentPassword: String(data.get("currentPassword") ?? ""),
                newPassword: String(data.get("newPassword") ?? ""),
              })
            }
          >
            <CredentialField label={gt("Current password")} name="currentPassword" />
            <CredentialField label={gt("New password")} name="newPassword" />
          </AccountForm>
          {invitations && settings ? (
            <WsConnectSessions
              key={`sessions:${settings.key}`}
              settings={settings}
              signOut={capabilities?.sessionManagementV1 ? controller.signOut : undefined}
              accountId={capabilities?.teamsV1 ? account.userId : undefined}
            />
          ) : null}
          {capabilities?.teamsV1 && settings ? (
            <WsConnectTeams
              key={`teams:${settings.key}`}
              settings={settings}
              userId={account.userId}
              installationAdmin={isInstallationAdmin}
              addMembersAvailable={capabilities.teamMemberAddOnlyV1 === true}
              teamAccountsAvailable={capabilities.teamAccountsV1 === true}
              auditAvailable={capabilities.auditV1 === true}
            />
          ) : null}
          {capabilities?.personalHostsV1 ? <PersonalEnvironmentsPanel /> : null}
          {origin.startsWith("https:") ? <TeamHostMemberPanel /> : null}
          {isInstallationAdmin ? (
            <>
              {invitations && settings ? (
                <div key={`accounts:${settings.key}`} className="space-y-4">
                  <WsConnectAccounts
                    settings={settings}
                    sessionAdminId={capabilities?.sessionManagementV1 ? account.userId : undefined}
                    displayNamesAvailable={capabilities?.accountDisplayNameV1 === true}
                  />
                  <WsConnectClosedLibraries
                    settings={settings}
                    teamsAvailable={capabilities?.teamsV1 === true}
                  />
                </div>
              ) : null}
              {capabilities && !invitations ? (
                <LegacyUsersPanel
                  controller={controller}
                  account={account}
                  users={state.users}
                  busy={busy}
                />
              ) : null}
              {capabilities?.auditV1 && settings ? (
                <WsConnectAudit key={`audit:${settings.key}`} settings={settings} />
              ) : null}
            </>
          ) : null}
          {origin.startsWith("https:") && canManageTeamServers ? (
            <TeamHostManagement
              users={state.users}
              onLoadUsers={() => void controller.listUsers()}
            />
          ) : null}
        </div>
      ) : (
        <div className="space-y-3">
          <p className="break-all text-sm">{gt("Signing in to {address}", { address: origin })}</p>
          <AccountForm
            busy={busy || state.retryAfterSeconds !== null}
            submitLabel={gt("Sign in")}
            onSubmit={(data) =>
              controller.signIn({
                username: String(data.get("username") ?? ""),
                password: String(data.get("password") ?? ""),
                deviceLabel,
              })
            }
          >
            <CredentialField label={gt("Username")} name="username" />
            <CredentialField label={gt("Password")} name="password" />
          </AccountForm>
          {invitations ? (
            <WsConnectActivation
              controller={controller}
              deviceLabel={deviceLabel}
              disabled={busy || state.restoreStatus === "checking"}
            />
          ) : null}
        </div>
      )}
    </>
  );
}

function LegacyUsersPanel({
  controller,
  account,
  users,
  busy,
}: {
  readonly controller: WsConnectSessionController;
  readonly account: NonNullable<WsConnectAccountState["account"]>;
  readonly users: WsConnectAccountState["users"];
  readonly busy: boolean;
}) {
  const gt = useGT();
  const [resetTarget, setResetTarget] = useState<string | null>(null);
  return (
    <div className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Users")}</h3>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void controller.listUsers()}
        >
          {users ? gt("Refresh users") : gt("Load users")}
        </Button>
      </div>
      {users ? (
        <ul className="divide-y divide-border">
          {users.map((user) => (
            <li key={user.userId} className="space-y-2 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="break-all text-sm">
                  {formatWsConnectAccountLabel(user)} ·{" "}
                  {user.role === "admin" ? gt("Installation administrator") : gt("Member")} ·{" "}
                  {user.enabled ? gt("Enabled") : gt("Disabled")}
                </p>
                {user.userId !== account.userId ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      aria-label={
                        user.enabled
                          ? gt("Disable {username}", {
                              username: formatWsConnectAccountLabel(user),
                            })
                          : gt("Enable {username}", { username: formatWsConnectAccountLabel(user) })
                      }
                      onClick={() => void controller.setUserEnabled(user.userId, !user.enabled)}
                    >
                      {user.enabled ? gt("Disable") : gt("Enable")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      aria-expanded={resetTarget === user.userId}
                      aria-label={gt("Reset password for {username}", {
                        username: formatWsConnectAccountLabel(user),
                      })}
                      onClick={() =>
                        setResetTarget(resetTarget === user.userId ? null : user.userId)
                      }
                    >
                      {gt("Reset password")}
                    </Button>
                  </div>
                ) : null}
              </div>
              {resetTarget === user.userId ? (
                <AccountForm
                  busy={busy}
                  submitLabel={gt("Reset password")}
                  onSubmit={(data) =>
                    controller.resetUserPassword(user.userId, {
                      newPassword: String(data.get("newPassword") ?? ""),
                    })
                  }
                >
                  <CredentialField label={gt("New password")} name="newPassword" />
                </AccountForm>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <AccountForm
        busy={busy}
        submitLabel={gt("Create user")}
        onSubmit={(data) =>
          controller.createUser({
            username: String(data.get("username") ?? ""),
            password: String(data.get("newPassword") ?? ""),
          })
        }
      >
        <CredentialField label={gt("Username")} name="username" />
        <CredentialField label={gt("New password")} name="newPassword" />
        <p className="text-xs text-muted-foreground">
          {gt(
            "Use 3–64 lowercase letters, digits, dots, underscores or hyphens. Start with a letter or digit.",
          )}
        </p>
      </AccountForm>
    </div>
  );
}

function AccountForm({
  busy,
  submitLabel,
  onSubmit,
  children,
}: {
  readonly busy: boolean;
  readonly submitLabel: string;
  readonly onSubmit: (data: FormData) => Promise<void>;
  readonly children: ReactNode;
}) {
  return (
    <form
      method="post"
      className="max-w-sm"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        const form = event.currentTarget;
        const data = new FormData(form);
        form.reset();
        void onSubmit(data);
      }}
    >
      <fieldset disabled={busy} className="min-w-0 space-y-2">
        {children}
        <Button type="submit" size="sm">
          {submitLabel}
        </Button>
      </fieldset>
    </form>
  );
}

const autocomplete = {
  username: "username",
  password: "current-password",
  currentPassword: "current-password",
  newPassword: "new-password",
} as const;

function CredentialField({
  label,
  name,
}: {
  readonly label: string;
  readonly name: keyof typeof autocomplete;
}) {
  const gt = useGT();
  const id = useId();
  const username = name === "username";
  const requirementsId = name === "newPassword" ? `${id}-requirements` : undefined;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm">
        {label}
      </label>
      <Input
        id={id}
        name={name}
        type={username ? "text" : "password"}
        autoComplete={autocomplete[name]}
        autoCapitalize="none"
        spellCheck={false}
        aria-describedby={requirementsId}
        required
        maxLength={username ? 64 : WS_CONNECT_PASSWORD_MAX_BYTES}
      />
      {requirementsId ? (
        <p id={requirementsId} className="text-xs text-muted-foreground">
          {gt("New passwords need at least 12 characters and can use up to 256 UTF-8 bytes.")}
        </p>
      ) : null}
    </div>
  );
}

function AccountStatus({
  state,
  onRestoreRetry,
}: {
  readonly state: WsConnectAccountState;
  readonly onRestoreRetry: () => Promise<void>;
}) {
  const gt = useGT();
  const errors = {
    invalidCredentials: gt("Check your username and password."),
    currentPasswordIncorrect: gt("The current password is incorrect."),
    sessionExpired: gt("Your Connect session ended. Sign in again."),
    accessDenied: gt("An installation administrator is required."),
    invalidInput: gt("Check the username and password requirements."),
    usernameTaken: gt("This username is already in use."),
    accountProtected: gt("This account is protected."),
    invalidResponse: gt("The Connect relay returned an unexpected response."),
    unavailable: gt("Could not reach Connect. Try again."),
    logoutFailed: gt("Signed out on this device. The server could not revoke this session."),
  };
  const notices = {
    passwordChanged: gt("Password changed."),
    userCreated: gt("User created."),
    userStatusChanged: gt("User status updated."),
    userPasswordReset: gt("Password reset."),
  };
  const launchOnly = gt("Your sign-in is kept for this launch only.");
  const clearFailed = gt("Could not remove the saved sign-in from this device.");
  const storageIssues = {
    readFailed: gt("Could not update secure session storage on this device."),
    launchOnly: state.account ? launchOnly : null,
    clearFailed: state.account ? `${launchOnly} ${clearFailed}` : clearFailed,
  };
  return (
    <>
      {state.error === "rateLimited" ? (
        <WsConnectIssueMessage
          issue={{
            code: "rateLimited",
            ...(state.retryAfterSeconds === null
              ? {}
              : { retryAfterSeconds: state.retryAfterSeconds }),
          }}
        />
      ) : state.error ? (
        <p role="alert" className="text-sm text-destructive">
          {errors[state.error]}
        </p>
      ) : null}
      <div role="status" className="text-sm text-muted-foreground empty:hidden">
        {state.pending || state.restoreStatus === "checking"
          ? gt("Working…")
          : state.notice && state.notice !== "accessChanged"
            ? notices[state.notice]
            : null}
      </div>
      {state.restoreStatus === "failed" ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-sm text-muted-foreground">
            {gt("Your saved sign-in could not be checked.")}
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={state.pending !== null}
            onClick={() => void onRestoreRetry()}
          >
            {gt("Retry")}
          </Button>
        </div>
      ) : null}
      {state.storageIssue && storageIssues[state.storageIssue] ? (
        <p role="status" className="text-sm text-muted-foreground">
          {storageIssues[state.storageIssue]}
        </p>
      ) : null}
    </>
  );
}
