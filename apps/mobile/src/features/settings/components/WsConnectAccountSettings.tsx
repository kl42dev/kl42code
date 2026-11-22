import { useAtomValue } from "@effect/atom-react";
import {
  type WsConnectAccountState,
  type WsConnectSessionController,
  wsConnectAccountAtom,
} from "@t3tools/client-runtime/relay";
import { WS_CONNECT_PASSWORD_MAX_BYTES } from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { I18nProvider } from "../../../i18n/I18nProvider";
import { hasWsConnectPublicConfig } from "../../cloud/publicConfig";
import { wsConnectController } from "../../cloud/wsConnect";
import { SettingsSection } from "./SettingsSection";
import { TeamHostManagement } from "./TeamHostManagement";
import { TeamHostMemberPanel } from "./TeamHostMemberPanel";

export function WsConnectAccountSettings() {
  if (!hasWsConnectPublicConfig()) return null;
  return (
    <I18nProvider>
      <AccountSection />
    </I18nProvider>
  );
}

function AccountSection() {
  const gt = useGT();
  return (
    <SettingsSection title={gt("WS Connect")}>
      <View className="gap-4 p-4">
        {wsConnectController ? (
          <AccountPanel controller={wsConnectController} />
        ) : (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {gt("WS Connect requires an HTTPS origin.")}
          </Text>
        )}
      </View>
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
        <View key={account.userId} className="gap-4">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Text className="shrink text-sm font-t3-semibold text-foreground">
              {account.username} · {account.role === "admin" ? gt("Admin") : gt("Member")}
            </Text>
            <Button
              size="compact"
              label={gt("Sign out")}
              onPress={() => void controller.signOut()}
            />
          </View>
          <AccountForm
            busy={busy}
            fields={["currentPassword", "newPassword"]}
            submitLabel={gt("Change password")}
            onSubmit={({ currentPassword, newPassword }) =>
              controller.changePassword({ currentPassword, newPassword })
            }
          />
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
        </View>
      ) : (
        <AccountForm
          busy={busy}
          fields={["username", "password"]}
          submitLabel={gt("Sign in")}
          onSubmit={({ username, password }) => controller.signIn({ username, password })}
        />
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
    <View className="gap-3 border-t border-border-subtle pt-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text accessibilityRole="header" className="text-sm font-t3-semibold text-foreground">
          {gt("Users")}
        </Text>
        <Button
          size="compact"
          disabled={busy}
          label={users ? gt("Refresh users") : gt("Load users")}
          onPress={() => void controller.listUsers()}
        />
      </View>
      {users?.map((user) => (
        <View key={user.userId} className="gap-2 border-b border-border-subtle pb-3">
          <Text className="text-sm text-foreground">
            {user.username} · {user.role === "admin" ? gt("Admin") : gt("Member")} ·{" "}
            {user.enabled ? gt("Enabled") : gt("Disabled")}
          </Text>
          {user.userId !== account.userId ? (
            <View className="flex-row flex-wrap gap-2">
              <Button
                size="compact"
                disabled={busy}
                label={user.enabled ? gt("Disable") : gt("Enable")}
                accessibilityLabel={
                  user.enabled
                    ? gt("Disable {username}", { username: user.username })
                    : gt("Enable {username}", { username: user.username })
                }
                onPress={() => void controller.setUserEnabled(user.userId, !user.enabled)}
              />
              <Button
                size="compact"
                disabled={busy}
                label={gt("Reset password")}
                accessibilityLabel={gt("Reset password for {username}", {
                  username: user.username,
                })}
                onPress={() => setResetTarget(resetTarget === user.userId ? null : user.userId)}
              />
            </View>
          ) : null}
          {resetTarget === user.userId ? (
            <AccountForm
              busy={busy}
              fields={["newPassword"]}
              submitLabel={gt("Reset password")}
              onSubmit={({ newPassword }) =>
                controller.resetUserPassword(user.userId, { newPassword })
              }
            />
          ) : null}
        </View>
      ))}
      <AccountForm
        busy={busy}
        fields={["username", "newPassword"]}
        submitLabel={gt("Create user")}
        onSubmit={({ username, newPassword }) =>
          controller.createUser({ username, password: newPassword })
        }
      />
    </View>
  );
}

const autoComplete = {
  username: "username",
  password: "current-password",
  currentPassword: "current-password",
  newPassword: "new-password",
} as const;
const emptyFields = { username: "", password: "", currentPassword: "", newPassword: "" };

function AccountForm({
  busy,
  fields,
  submitLabel,
  onSubmit,
}: {
  readonly busy: boolean;
  readonly fields: ReadonlyArray<keyof typeof autoComplete>;
  readonly submitLabel: string;
  readonly onSubmit: (data: typeof emptyFields) => Promise<void>;
}) {
  const gt = useGT();
  const [values, setValues] = useState(emptyFields);
  const labels = {
    username: gt("Username"),
    password: gt("Password"),
    currentPassword: gt("Current password"),
    newPassword: gt("New password"),
  };
  const canSubmit = !busy && fields.every((field) => values[field].length > 0);
  const submit = () => {
    if (!canSubmit) return;
    setValues(emptyFields);
    void onSubmit(values);
  };

  return (
    <View className="gap-2">
      {fields.map((field, index) => (
        <View key={field} className="gap-1">
          <Text className="text-sm text-foreground">{labels[field]}</Text>
          <AppTextInput
            accessibilityLabel={labels[field]}
            className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
            autoComplete={autoComplete[field]}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry={field !== "username"}
            maxLength={field === "username" ? 64 : WS_CONNECT_PASSWORD_MAX_BYTES}
            value={values[field]}
            editable={!busy}
            onChangeText={(value) => setValues((previous) => ({ ...previous, [field]: value }))}
            onSubmitEditing={index === fields.length - 1 ? submit : undefined}
          />
        </View>
      ))}
      {fields.includes("username") && fields.includes("newPassword") ? (
        <Text className="text-xs text-foreground-muted">
          {gt(
            "Use 3–64 lowercase letters, digits, dots, underscores or hyphens. Start with a letter or digit.",
          )}
        </Text>
      ) : null}
      {fields.includes("newPassword") ? (
        <Text className="text-xs text-foreground-muted">
          {gt("New passwords need at least 12 characters and can use up to 256 UTF-8 bytes.")}
        </Text>
      ) : null}
      <Button label={submitLabel} size="compact" disabled={!canSubmit} onPress={submit} />
    </View>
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
  const status =
    state.pending || state.restoreStatus === "checking"
      ? gt("Working…")
      : state.notice
        ? notices[state.notice]
        : null;
  return (
    <>
      {state.error ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="text-sm text-danger-foreground"
        >
          {errors[state.error]}
        </Text>
      ) : null}
      {status ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {status}
        </Text>
      ) : null}
      {state.restoreStatus === "failed" ? (
        <View className="flex-row flex-wrap items-center gap-2">
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {gt("Your saved sign-in could not be checked.")}
          </Text>
          <Button
            size="compact"
            label={gt("Retry")}
            disabled={state.pending !== null}
            onPress={() => void onRestoreRetry()}
          />
        </View>
      ) : null}
      {state.storageIssue && storageIssues[state.storageIssue] ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {storageIssues[state.storageIssue]}
        </Text>
      ) : null}
    </>
  );
}
