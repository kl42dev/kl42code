import { useAtomValue } from "@effect/atom-react";
import {
  type WsConnectAccountState,
  type WsConnectSessionController,
  wsConnectAccountAtom,
} from "@t3tools/client-runtime/relay";
import { WS_CONNECT_PASSWORD_MAX_BYTES } from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react";
import { useId, useState, type ReactNode } from "react";

import { hasWsConnectPublicConfig } from "../../cloud/publicConfig";
import { wsConnectController } from "../../cloud/wsConnect";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { TeamHostManagement } from "./TeamHostManagement";
import { TeamHostMemberPanel } from "./TeamHostMemberPanel";

export function WsConnectAccountSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  if (!hasWsConnectPublicConfig()) return null;

  return (
    <SettingsSection {...searchableSetting("ws-connect-account")} title={gt("WS Connect")}>
      <div className="space-y-4 p-4">
        {wsConnectController ? (
          <AccountPanel controller={wsConnectController} />
        ) : (
          <p role="alert" className="text-sm text-destructive">
            {gt("WS Connect requires an HTTPS origin.")}
          </p>
        )}
      </div>
    </SettingsSection>
  );
}

function AccountPanel({ controller }: { readonly controller: WsConnectSessionController }) {
  const gt = useGT();
  const state = useAtomValue(wsConnectAccountAtom);
  const { account, pending } = state;
  const busy = pending !== null;
  return (
    <>
      {account ? (
        <div key={account.userId} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium">
              {account.username} · {account.role === "admin" ? gt("Admin") : gt("Member")}
            </p>
            <Button size="sm" variant="outline" onClick={() => void controller.signOut()}>
              {gt("Sign out")}
            </Button>
          </div>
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
          <TeamHostMemberPanel />
          {account.role === "admin" ? (
            <>
              <UsersPanel
                controller={controller}
                account={account}
                users={state.users}
                busy={busy}
              />
              <TeamHostManagement
                users={state.users}
                onLoadUsers={() => void controller.listUsers()}
              />
            </>
          ) : null}
        </div>
      ) : (
        <AccountForm
          busy={busy}
          submitLabel={gt("Sign in")}
          onSubmit={(data) =>
            controller.signIn({
              username: String(data.get("username") ?? ""),
              password: String(data.get("password") ?? ""),
            })
          }
        >
          <CredentialField label={gt("Username")} name="username" />
          <CredentialField label={gt("Password")} name="password" />
        </AccountForm>
      )}
      <AccountStatus state={state} onRestoreRetry={controller.refreshSession} />
    </>
  );
}

function UsersPanel({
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
                  {user.username} · {user.role === "admin" ? gt("Admin") : gt("Member")} ·{" "}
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
                          ? gt("Disable {username}", { username: user.username })
                          : gt("Enable {username}", { username: user.username })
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
                      aria-label={gt("Reset password for {username}", { username: user.username })}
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
    sessionExpired: gt("Your WS Connect session ended. Sign in again."),
    accessDenied: gt("An admin account is required."),
    invalidInput: gt("Check the username and password requirements."),
    usernameTaken: gt("This username is already in use."),
    accountProtected: gt("This account is protected."),
    rateLimited: gt("Too many attempts. Try again later."),
    invalidResponse: gt("WS Connect returned an unexpected response."),
    unavailable: gt("Could not reach WS Connect. Try again."),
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
      {state.error ? (
        <p role="alert" className="text-sm text-destructive">
          {errors[state.error]}
        </p>
      ) : null}
      <div role="status" className="text-sm text-muted-foreground empty:hidden">
        {state.pending || state.restoreStatus === "checking"
          ? gt("Working…")
          : state.notice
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
