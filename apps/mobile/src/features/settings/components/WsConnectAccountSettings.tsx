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
import * as Device from "expo-device";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { authClientMetadata } from "../../../lib/authClientMetadata";
import { I18nProvider } from "../../../i18n/I18nProvider";
import { isWsConnectAvailable } from "../../cloud/publicConfig";
import { wsConnectAddressController, wsConnectController } from "../../cloud/wsConnect";
import { PersonalEnvironmentsPanel } from "./PersonalEnvironments";
import { SettingsSection } from "./SettingsSection";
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
  if (!isWsConnectAvailable()) return null;
  return (
    <I18nProvider>
      <AccountSection />
    </I18nProvider>
  );
}

function AccountSection() {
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
  return (
    <SettingsSection title={gt("Connect", { $context: "product name" })}>
      <View className="gap-4 p-4">
        {address ? (
          <RelayAddressForm settings={address} />
        ) : (
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {gt("Loading relay address…")}
          </Text>
        )}
        {origin ? (
          <AccountPanel
            key={origin}
            controller={wsConnectController}
            origin={origin}
            state={state}
            capabilities={capabilities.value}
          />
        ) : null}
        {origin && capabilities.pending && !capabilities.value ? (
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {gt("Checking which settings this relay supports…")}
          </Text>
        ) : null}
        {origin && capabilities.issue ? (
          <View className="gap-2">
            <WsConnectIssueMessage issue={capabilities.issue} />
            <Button
              size="compact"
              label={gt("Retry checking settings")}
              onPress={() => void wsConnectController.discoverSettings()}
            />
          </View>
        ) : null}
        {capabilities.legacyWriteBlocked && isInstallationAdmin ? (
          <Text accessibilityLiveRegion="polite" className="text-sm">
            {gt("Use an invitation to add a member or help them reset their password.")}
          </Text>
        ) : null}
        <AccountStatus state={state} onRestoreRetry={wsConnectController.refreshSession} />
      </View>
    </SettingsSection>
  );
}

function RelayAddressForm({ settings }: { readonly settings: WsConnectAddressSettings }) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"invalid" | "failed" | null>(null);
  const value = draft ?? settings.override ?? "";
  const canSave = !busy && value !== (settings.override ?? "");
  const label = gt("Relay address");
  const clearLabel = gt("Clear address");

  async function change(value: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await wsConnectAddressController.change(
      value,
      (previous, next) =>
        new Promise((resolve) =>
          Dialog.confirm({
            title: label,
            message:
              next === null
                ? gt(
                    "Remove the Connect relay address {previous}? This signs you out and disconnects you from team servers.",
                    { previous },
                  )
                : gt(
                    "Change the Connect relay from {previous} to {next}? This signs you out and disconnects you from team servers.",
                    { previous, next },
                  ),
            confirmText: next === null ? clearLabel : gt("Save address"),
            onConfirm: () => resolve(true),
            onCancel: () => resolve(false),
          }),
        ),
    );
    setBusy(false);
    if (result === "saved") setDraft(null);
    else if (result !== "cancelled") setError(result);
  }

  return (
    <View className="gap-2 border-b border-border-subtle pb-4">
      <Text className="text-sm font-t3-semibold text-foreground">{label}</Text>
      <Text className="text-sm text-foreground">
        {settings.origin ?? gt("No relay address is configured.")}
      </Text>
      {settings.source ? (
        <Text className="text-xs text-foreground-muted">
          {settings.source === "build"
            ? gt("Using the build default.")
            : settings.source === "configured"
              ? gt("Using the configured default.")
              : gt("Using your custom address.")}
        </Text>
      ) : null}
      <AppTextInput
        accessibilityLabel={label}
        className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        maxLength={WS_CONNECT_URL_MAX_LENGTH}
        editable={!busy}
        value={value}
        onChangeText={(next) => {
          setDraft(next);
          setError(null);
        }}
        onSubmitEditing={() => {
          if (canSave) void change(value);
        }}
      />
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          disabled={!canSave}
          label={gt("Save address")}
          onPress={() => void change(value)}
        />
        {settings.override !== null ? (
          <Button
            size="compact"
            disabled={busy}
            label={settings.fallback === null ? clearLabel : gt("Use default address")}
            onPress={() => void change("")}
          />
        ) : null}
      </View>
      {error ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="text-sm text-danger-foreground"
        >
          {error === "invalid"
            ? gt("Enter an HTTPS origin. HTTP works only on loopback.")
            : gt("Could not save the relay address.")}
        </Text>
      ) : null}
    </View>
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
  const metadata = authClientMetadata();
  const deviceLabel = wsConnectDeviceLabel(
    metadata,
    metadata.os === "iOS" ? gt("iOS app") : gt("Android app"),
    Device.deviceName,
  );
  return (
    <>
      {signedOutDetach ? (
        <DetachResultBanner result={signedOutDetach} onDismiss={() => setDetachOutcome(null)} />
      ) : null}
      {account ? (
        <View key={account.userId} className="gap-4">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Text className="shrink text-sm font-t3-semibold text-foreground">
              {formatWsConnectAccountLabel(account)} ·{" "}
              {account.role === "admin" ? gt("Installation administrator") : gt("Member")}
            </Text>
            <Button
              size="compact"
              label={gt("Sign out")}
              onPress={() => void controller.signOut()}
            />
          </View>
          {capabilities?.accountDisplayNameV1 && settings ? (
            <WsConnectDisplayNameAction
              account={account}
              disabled={busy}
              onSubmit={settings.setOwnDisplayName}
            />
          ) : null}
          {state.notice === "accessChanged" ? (
            <Text
              role="status"
              accessibilityLiveRegion="polite"
              className="text-sm text-foreground-muted"
            >
              {gt("Your access changed.")}
            </Text>
          ) : null}
          <AccountForm
            busy={busy}
            fields={["currentPassword", "newPassword"]}
            submitLabel={gt("Change password")}
            onSubmit={({ currentPassword, newPassword }) =>
              controller.changePassword({ currentPassword, newPassword })
            }
          />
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
                <View key={`accounts:${settings.key}`} className="gap-4">
                  <WsConnectAccounts
                    settings={settings}
                    sessionAdminId={capabilities?.sessionManagementV1 ? account.userId : undefined}
                    displayNamesAvailable={capabilities?.accountDisplayNameV1 === true}
                  />
                  <WsConnectClosedLibraries
                    settings={settings}
                    teamsAvailable={capabilities?.teamsV1 === true}
                  />
                </View>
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
        </View>
      ) : (
        <View className="gap-3">
          <Text className="text-sm text-foreground">
            {gt("Signing in to {address}", { address: origin })}
          </Text>
          <AccountForm
            busy={busy || state.retryAfterSeconds !== null}
            fields={["username", "password"]}
            submitLabel={gt("Sign in")}
            onSubmit={({ username, password }) =>
              controller.signIn({ username, password, deviceLabel })
            }
          />
          {invitations ? (
            <WsConnectActivation
              controller={controller}
              deviceLabel={deviceLabel}
              disabled={busy || state.restoreStatus === "checking"}
            />
          ) : null}
        </View>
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
            {formatWsConnectAccountLabel(user)} ·{" "}
            {user.role === "admin" ? gt("Installation administrator") : gt("Member")} ·{" "}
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
                    ? gt("Disable {username}", { username: formatWsConnectAccountLabel(user) })
                    : gt("Enable {username}", { username: formatWsConnectAccountLabel(user) })
                }
                onPress={() => void controller.setUserEnabled(user.userId, !user.enabled)}
              />
              <Button
                size="compact"
                disabled={busy}
                label={gt("Reset password")}
                accessibilityLabel={gt("Reset password for {username}", {
                  username: formatWsConnectAccountLabel(user),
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
  const status =
    state.pending || state.restoreStatus === "checking"
      ? gt("Working…")
      : state.notice && state.notice !== "accessChanged"
        ? notices[state.notice]
        : null;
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
