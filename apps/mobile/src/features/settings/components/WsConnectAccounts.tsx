import {
  formatWsConnectAccountLabel,
  isWsConnectAdminPromotionBlocked,
  isWsConnectEligibleAdmin,
  isWsConnectLastEligibleAdmin,
  wsConnectTime,
  type WsConnectSettingsSession,
} from "@t3tools/client-runtime/relay";
import type {
  WsConnectAccountIdentity,
  WsConnectAdminUser,
  WsConnectInvitation,
  WsConnectIssueInvitationRequest,
  WsConnectListInvitationsResponse,
} from "@t3tools/contracts/wsConnectAuth";
import * as Clipboard from "expo-clipboard";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { useAppActive } from "../../../lib/appState";
import { WsConnectSessions } from "./WsConnectSessions";
import {
  useWsConnectRequest,
  WsConnectActions,
  WsConnectConfirmButton,
  WsConnectDisplayNameAction,
  WsConnectField,
  WsConnectIssueMessage,
  WsConnectPagedList,
  WsConnectRow,
  WsConnectSection,
  WsConnectSheet,
  WsConnectTextAction,
} from "./WsConnectSettingsParts";

type Snapshot = WsConnectListInvitationsResponse & {
  readonly users: readonly WsConnectAdminUser[];
};

interface AccountActions {
  readonly settings: WsConnectSettingsSession;
  readonly disabled: boolean;
  readonly onChanged: () => void;
}

export function WsConnectAccounts({
  settings,
  sessionAdminId,
  displayNamesAvailable = false,
}: {
  readonly settings: WsConnectSettingsSession;
  readonly sessionAdminId?: string | undefined;
  readonly displayNamesAvailable?: boolean;
}) {
  const gt = useGT();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const request = useWsConnectRequest();

  async function refresh() {
    const result = await request.run(async () => {
      const [accounts, invitations] = await Promise.all([
        settings.listUsers(),
        settings.listInvitations(),
      ]);
      if (accounts.status !== "ok") return accounts;
      if (invitations.status !== "ok") return invitations;
      return {
        status: "ok",
        value: { ...invitations.value, users: accounts.value.users },
      } as const;
    });
    if (result.status === "ok") setSnapshot(result.value);
    if (result.status === "error" && result.issue.code === "accessDenied") setSnapshot(null);
  }

  const actions = { settings, disabled: request.busy, onChanged: () => void refresh() };
  const adminCount = snapshot?.users.filter(isWsConnectEligibleAdmin).length ?? 0;
  const invitations = new Map(snapshot?.invitations.map((entry) => [entry.userId, entry]));
  const resets = snapshot?.invitations.filter(({ purpose }) => purpose === "reset") ?? [];

  return (
    <WsConnectSection
      title={gt("Accounts")}
      actions={
        <>
          <Button
            size="compact"
            label={snapshot ? gt("Refresh accounts") : gt("Load accounts")}
            loading={request.busy}
            onPress={actions.onChanged}
          />
          <InvitationButton label={gt("Invite someone")} {...actions} />
        </>
      }
    >
      <WsConnectIssueMessage issue={request.issue} />
      {snapshot ? (
        <>
          <WsConnectPagedList
            items={snapshot.users}
            renderItem={(user) => (
              <AccountRow
                key={user.userId}
                user={user}
                manageSessions={sessionAdminId !== undefined && sessionAdminId !== user.userId}
                lastAdmin={isWsConnectLastEligibleAdmin(user, adminCount)}
                displayNamesAvailable={displayNamesAvailable}
                {...actions}
              />
            )}
          />
          <Text accessibilityRole="header" className="text-sm font-t3-semibold">
            {gt("Pending invitations")}
          </Text>
          {snapshot.pendingUsers.length === 0 && resets.length === 0 ? (
            <Text className="text-sm text-foreground-muted">{gt("No pending invitations.")}</Text>
          ) : null}
          <WsConnectPagedList
            items={snapshot.pendingUsers}
            renderItem={(user) => (
              <WsConnectRow key={user.userId}>
                <Text className="text-sm">
                  {gt("{username} · Waiting for activation", {
                    username: formatWsConnectAccountLabel(user),
                  })}
                </Text>
                <InvitationRow user={user} invitation={invitations.get(user.userId)} {...actions} />
                <WsConnectActions>
                  {displayNamesAvailable ? (
                    <AccountDisplayNameButton user={user} {...actions} />
                  ) : null}
                  <RenameAccountButton user={user} {...actions} />
                  <CloseAccountButton user={user} {...actions} />
                </WsConnectActions>
              </WsConnectRow>
            )}
          />
          <WsConnectPagedList
            items={resets}
            renderItem={(invitation) => (
              <WsConnectRow key={invitation.userId}>
                <Text className="text-sm">
                  {gt("Password reset for {username}", {
                    username: formatWsConnectAccountLabel(invitation),
                  })}
                </Text>
                <InvitationRow user={invitation} invitation={invitation} {...actions} />
              </WsConnectRow>
            )}
          />
        </>
      ) : null}
    </WsConnectSection>
  );
}

function AccountRow({
  user,
  lastAdmin,
  manageSessions,
  displayNamesAvailable,
  settings,
  disabled,
  onChanged,
}: AccountActions & {
  readonly user: WsConnectAdminUser;
  readonly lastAdmin: boolean;
  readonly manageSessions: boolean;
  readonly displayNamesAvailable: boolean;
}) {
  const gt = useGT();
  const request = useWsConnectRequest();
  const protectedReason = lastAdmin
    ? gt("At least one enabled installation administrator must remain.")
    : undefined;
  const promotionReason = isWsConnectAdminPromotionBlocked(user)
    ? gt("Enable this account before making it an installation administrator.")
    : undefined;
  const resetReason =
    user.role === "admin"
      ? gt("Reset invitations are available only for members.")
      : !user.enabled
        ? gt("Enable this account before taking this action.")
        : undefined;
  const actions = { settings, disabled: disabled || request.busy, onChanged };

  async function change(operation: () => ReturnType<WsConnectSettingsSession["updateUser"]>) {
    const result = await request.run(operation);
    if (result.status === "ok") onChanged();
  }

  return (
    <WsConnectRow>
      <Text className="text-sm">
        {formatWsConnectAccountLabel(user)} ·{" "}
        {user.role === "admin" ? gt("Installation administrator") : gt("Member")} ·{" "}
        {user.enabled ? gt("Enabled") : gt("Disabled")}
      </Text>
      <WsConnectActions>
        {displayNamesAvailable ? <AccountDisplayNameButton user={user} {...actions} /> : null}
        <RenameAccountButton user={user} {...actions} />
        <Button
          size="compact"
          label={user.enabled ? gt("Disable") : gt("Enable")}
          disabled={actions.disabled || lastAdmin}
          {...(protectedReason && { accessibilityHint: protectedReason })}
          onPress={() => void change(() => settings.setUserEnabled(user.userId, !user.enabled))}
        />
        <Button
          size="compact"
          label={
            user.role === "admin"
              ? gt("Remove administrator role")
              : gt("Make installation administrator")
          }
          disabled={actions.disabled || lastAdmin || promotionReason !== undefined}
          accessibilityHint={protectedReason ?? promotionReason}
          onPress={() =>
            void change(() =>
              settings.updateUser(user.userId, {
                role: user.role === "admin" ? "member" : "admin",
              }),
            )
          }
        />
        <InvitationButton
          {...actions}
          label={gt("Send reset invitation")}
          input={{ purpose: "reset", userId: user.userId }}
          disabled={actions.disabled || resetReason !== undefined}
          reason={resetReason}
        />
        <CloseAccountButton
          {...actions}
          user={user}
          disabled={actions.disabled || lastAdmin}
          reason={protectedReason}
        />
      </WsConnectActions>
      {protectedReason ? (
        <Text className="text-xs text-foreground-muted">{protectedReason}</Text>
      ) : null}
      {promotionReason ? (
        <Text className="text-xs text-foreground-muted">{promotionReason}</Text>
      ) : null}
      {resetReason ? <Text className="text-xs text-foreground-muted">{resetReason}</Text> : null}
      <WsConnectIssueMessage issue={request.issue} />
      {manageSessions && user.enabled ? (
        <WsConnectSessions settings={settings} user={user} />
      ) : null}
    </WsConnectRow>
  );
}

function InvitationRow({
  user,
  invitation,
  settings,
  disabled,
  onChanged,
}: AccountActions & {
  readonly user: WsConnectAccountIdentity;
  readonly invitation: WsConnectInvitation | undefined;
}) {
  const gt = useGT();
  const request = useWsConnectRequest();
  async function revoke(id: string) {
    const result = await request.run(() => settings.revokeInvitation(id));
    if (result.status === "ok") onChanged();
  }

  return (
    <>
      <Text className="text-xs text-foreground-muted">
        {!invitation
          ? gt("No active invitation.")
          : invitation.ticketExpiresAt
            ? gt("Code used. Password setup expires {time}.", {
                time: wsConnectTime(invitation.ticketExpiresAt),
              })
            : gt("Code expires {time}.", { time: wsConnectTime(invitation.expiresAt) })}
      </Text>
      <WsConnectActions>
        <InvitationButton
          label={gt("Reissue invitation")}
          input={{ purpose: invitation?.purpose ?? "activate", userId: user.userId }}
          settings={settings}
          disabled={disabled || request.busy}
          onChanged={onChanged}
        />
        {invitation ? (
          <WsConnectConfirmButton
            label={gt("Revoke invitation")}
            title={gt("Revoke the invitation for {username}?", {
              username: formatWsConnectAccountLabel(user),
            })}
            description={gt(
              "This code and any password setup started with it will stop working. You can issue a new code later.",
            )}
            disabled={disabled || request.busy}
            onConfirm={() => void revoke(invitation.invitationId)}
          />
        ) : null}
      </WsConnectActions>
      <WsConnectIssueMessage issue={request.issue} />
    </>
  );
}

function AccountDisplayNameButton({
  user,
  settings,
  disabled,
  onChanged,
}: AccountActions & { readonly user: WsConnectAccountIdentity }) {
  return (
    <WsConnectDisplayNameAction
      account={user}
      disabled={disabled}
      onSubmit={async (displayName) => {
        const result = await settings.setUserDisplayName(user.userId, displayName);
        if (result.status === "ok") onChanged();
        return result;
      }}
    />
  );
}

function RenameAccountButton({
  user,
  settings,
  disabled,
  onChanged,
}: AccountActions & { readonly user: WsConnectAccountIdentity }) {
  const gt = useGT();
  return (
    <WsConnectTextAction
      label={gt("Rename")}
      title={gt("Rename {username}", { username: formatWsConnectAccountLabel(user) })}
      field={gt("Username")}
      initialValue={user.username}
      maxLength={64}
      description={gt(
        "Use 3–64 lowercase letters, digits, dots, underscores or hyphens. Start with a letter or digit.",
      )}
      disabled={disabled}
      onSubmit={async (username) => {
        const result = await settings.updateUser(user.userId, { username });
        if (result.status === "ok") onChanged();
        return result;
      }}
    />
  );
}

function CloseAccountButton({
  user,
  settings,
  disabled,
  reason,
  onChanged,
}: AccountActions & {
  readonly user: WsConnectAccountIdentity;
  readonly reason?: string | undefined;
}) {
  const gt = useGT();
  const request = useWsConnectRequest();
  async function close() {
    const result = await request.run(() => settings.closeUser(user.userId));
    if (result.status === "ok") onChanged();
  }
  return (
    <>
      <WsConnectConfirmButton
        label={gt("Close account")}
        title={gt("Close {username}’s account?", { username: formatWsConnectAccountLabel(user) })}
        description={gt(
          "They can no longer sign in. Their username stays reserved and their Private Library is kept until you decide what to do with it. Closing the account cannot be undone.",
        )}
        disabled={disabled || request.busy}
        reason={reason}
        onConfirm={() => void close()}
      />
      <WsConnectIssueMessage issue={request.issue} />
    </>
  );
}

function InvitationButton({
  label,
  input,
  settings,
  disabled,
  reason,
  onChanged,
}: AccountActions & {
  readonly label: string;
  readonly input?: WsConnectIssueInvitationRequest;
  readonly reason?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        label={label}
        size="compact"
        disabled={disabled}
        {...(reason && { accessibilityHint: reason })}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <InvitationSheet
          label={label}
          input={input}
          settings={settings}
          onChanged={onChanged}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function InvitationSheet({
  label,
  input,
  settings,
  onChanged,
  onClose,
}: {
  readonly label: string;
  readonly input: WsConnectIssueInvitationRequest | undefined;
  readonly settings: WsConnectSettingsSession;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [username, setUsername] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const appActive = useAppActive();
  const [copy, setCopy] = useState<"copied" | "failed" | null>(null);
  const { busy, issue, run } = useWsConnectRequest();

  async function submit() {
    if (!input && !username.trim()) return;
    const result = await run(() =>
      settings.issueInvitation(input ?? { purpose: "activate", username: username.trim() }),
    );
    if (result.status === "ok") {
      setCode(result.value.code);
      onChanged();
    }
  }

  async function copyCode(value: string) {
    const copied = await Clipboard.setStringAsync(value).catch(() => false);
    setCopy(copied ? "copied" : "failed");
  }

  return (
    <WsConnectSheet
      title={code ? gt("Invitation code") : label}
      onClose={onClose}
      coverContents={code !== null && !appActive}
    >
      {code ? (
        <>
          <Text className="text-sm text-foreground-muted">
            {gt("This code cannot be shown again and expires in 48 hours.")}
          </Text>
          <Text className="font-mono text-base" selectable>
            {code}
          </Text>
          {copy ? (
            <Text accessibilityLiveRegion="polite" className="text-sm">
              {copy === "copied" ? gt("Copied") : gt("Could not copy. Select the code to copy it.")}
            </Text>
          ) : null}
          <WsConnectActions>
            <Button label={gt("Copy code")} onPress={() => void copyCode(code)} />
            <Button tone="primary" label={gt("Done")} onPress={onClose} />
          </WsConnectActions>
        </>
      ) : (
        <>
          {input ? (
            <Text className="text-sm text-foreground-muted">
              {gt("Issuing a code replaces any current invitation for this account.")}
            </Text>
          ) : (
            <WsConnectField
              label={gt("Username")}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={64}
              value={username}
              onChangeText={setUsername}
              onSubmitEditing={() => void submit()}
              editable={!busy}
            />
          )}
          <WsConnectIssueMessage issue={issue} />
          <Button
            tone="primary"
            label={gt("Issue code")}
            disabled={!input && !username.trim()}
            loading={busy}
            onPress={() => void submit()}
          />
        </>
      )}
    </WsConnectSheet>
  );
}
