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
import { useGT } from "gt-react";
import { useId, useState, type FormEvent } from "react";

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
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { WsConnectSessions } from "./WsConnectSessions";
import {
  useWsConnectRequest,
  WsConnectConfirmButton,
  WsConnectDisplayNameAction,
  WsConnectIssueMessage,
  WsConnectPagedList,
  WsConnectTextAction,
} from "./WsConnectSettingsParts";

type Snapshot = WsConnectListInvitationsResponse & {
  readonly users: readonly WsConnectAdminUser[];
};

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
  const { busy, issue, run } = useWsConnectRequest();

  async function refresh() {
    const result = await run(async () => {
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

  const onChanged = () => void refresh();
  const adminCount = snapshot?.users.filter(isWsConnectEligibleAdmin).length ?? 0;
  const byUser = new Map(snapshot?.invitations.map((entry) => [entry.userId, entry]));
  const resetInvitations = snapshot?.invitations.filter(({ purpose }) => purpose === "reset") ?? [];

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Accounts")}</h3>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={onChanged}>
            {snapshot ? gt("Refresh accounts") : gt("Load accounts")}
          </Button>
          <InvitationButton
            label={gt("Invite someone")}
            settings={settings}
            disabled={busy}
            onChanged={onChanged}
          />
        </div>
      </div>
      <WsConnectIssueMessage issue={issue} />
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
                disabled={busy}
                settings={settings}
                onChanged={onChanged}
              />
            )}
          />
          <h4 className="text-sm font-medium">{gt("Pending invitations")}</h4>
          {snapshot.pendingUsers.length === 0 && resetInvitations.length === 0 ? (
            <p className="text-sm text-muted-foreground">{gt("No pending invitations.")}</p>
          ) : null}
          <WsConnectPagedList
            items={snapshot.pendingUsers}
            renderItem={(user) => (
              <PendingAccountRow
                key={user.userId}
                user={user}
                invitation={byUser.get(user.userId)}
                displayNamesAvailable={displayNamesAvailable}
                settings={settings}
                disabled={busy}
                onChanged={onChanged}
              />
            )}
          />
          <WsConnectPagedList
            items={resetInvitations}
            renderItem={(invitation) => (
              <li key={invitation.userId} className="space-y-2 py-2">
                <p className="wrap-anywhere text-sm">
                  {gt("Password reset for {username}", {
                    username: formatWsConnectAccountLabel(invitation),
                  })}
                </p>
                <InvitationStatus invitation={invitation} />
                <InvitationActions
                  invitation={invitation}
                  settings={settings}
                  disabled={busy}
                  onChanged={onChanged}
                />
              </li>
            )}
          />
        </>
      ) : null}
    </section>
  );
}

interface AccountActionsProps {
  readonly settings: WsConnectSettingsSession;
  readonly disabled: boolean;
  readonly onChanged: () => void;
}

function AccountRow({
  user,
  lastAdmin,
  manageSessions,
  displayNamesAvailable,
  settings,
  disabled,
  onChanged,
}: AccountActionsProps & {
  readonly user: WsConnectAdminUser;
  readonly lastAdmin: boolean;
  readonly manageSessions: boolean;
  readonly displayNamesAvailable: boolean;
}) {
  const gt = useGT();
  const id = useId();
  const { busy, issue, run } = useWsConnectRequest();
  const protectedReason = lastAdmin
    ? gt("At least one enabled installation administrator must remain.")
    : null;
  const promotionBlocked = isWsConnectAdminPromotionBlocked(user);
  const resetReason =
    user.role === "admin"
      ? gt("Reset invitations are available only for members.")
      : !user.enabled
        ? gt("Enable this account before taking this action.")
        : null;

  async function change(operation: () => ReturnType<WsConnectSettingsSession["updateUser"]>) {
    const result = await run(operation);
    if (result.status === "ok") onChanged();
  }

  return (
    <li className="space-y-2 py-3">
      <p className="wrap-anywhere text-sm">
        {formatWsConnectAccountLabel(user)} ·{" "}
        {user.role === "admin" ? gt("Installation administrator") : gt("Member")} ·{" "}
        {user.enabled ? gt("Enabled") : gt("Disabled")}
      </p>
      <div className="flex flex-wrap gap-2">
        {displayNamesAvailable ? (
          <AccountDisplayNameButton
            user={user}
            settings={settings}
            disabled={disabled || busy}
            onChanged={onChanged}
          />
        ) : null}
        <RenameAccountButton
          user={user}
          settings={settings}
          disabled={disabled || busy}
          onChanged={onChanged}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || busy || lastAdmin}
          aria-label={
            user.enabled
              ? gt("Disable {username}", { username: formatWsConnectAccountLabel(user) })
              : gt("Enable {username}", { username: formatWsConnectAccountLabel(user) })
          }
          aria-describedby={protectedReason ? id : undefined}
          onClick={() => void change(() => settings.setUserEnabled(user.userId, !user.enabled))}
        >
          {user.enabled ? gt("Disable") : gt("Enable")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || busy || lastAdmin || promotionBlocked}
          aria-describedby={protectedReason ? id : promotionBlocked ? `${id}-disabled` : undefined}
          onClick={() =>
            void change(() =>
              settings.updateUser(user.userId, {
                role: user.role === "admin" ? "member" : "admin",
              }),
            )
          }
        >
          {user.role === "admin"
            ? gt("Remove administrator role")
            : gt("Make installation administrator")}
        </Button>
        <InvitationButton
          label={gt("Send reset invitation")}
          input={{ purpose: "reset", userId: user.userId }}
          settings={settings}
          disabled={disabled || busy || resetReason !== null}
          describedBy={resetReason ? `${id}-reset` : undefined}
          onChanged={onChanged}
        />
        <CloseAccountButton
          user={user}
          settings={settings}
          disabled={disabled || busy || lastAdmin}
          describedBy={protectedReason ? id : undefined}
          onChanged={onChanged}
        />
      </div>
      {protectedReason ? (
        <p id={id} className="text-xs text-muted-foreground">
          {protectedReason}
        </p>
      ) : null}
      {promotionBlocked ? (
        <p id={`${id}-disabled`} className="text-xs text-muted-foreground">
          {gt("Enable this account before making it an installation administrator.")}
        </p>
      ) : null}
      {resetReason ? (
        <p id={`${id}-reset`} className="text-xs text-muted-foreground">
          {resetReason}
        </p>
      ) : null}
      <WsConnectIssueMessage issue={issue} />
      {manageSessions && user.enabled ? (
        <WsConnectSessions settings={settings} user={user} />
      ) : null}
    </li>
  );
}

function PendingAccountRow({
  user,
  invitation,
  displayNamesAvailable,
  settings,
  disabled,
  onChanged,
}: AccountActionsProps & {
  readonly user: WsConnectAccountIdentity;
  readonly invitation: WsConnectInvitation | undefined;
  readonly displayNamesAvailable: boolean;
}) {
  const gt = useGT();
  return (
    <li className="space-y-2 py-3">
      <p className="wrap-anywhere text-sm">
        {gt("{username} · Waiting for activation", { username: formatWsConnectAccountLabel(user) })}
      </p>
      <InvitationStatus invitation={invitation} />
      {invitation ? (
        <InvitationActions
          invitation={invitation}
          settings={settings}
          disabled={disabled}
          onChanged={onChanged}
        />
      ) : (
        <InvitationButton
          label={gt("Reissue invitation")}
          input={{ purpose: "activate", userId: user.userId }}
          settings={settings}
          disabled={disabled}
          onChanged={onChanged}
        />
      )}
      <div className="flex flex-wrap gap-2">
        {displayNamesAvailable ? (
          <AccountDisplayNameButton
            user={user}
            settings={settings}
            disabled={disabled}
            onChanged={onChanged}
          />
        ) : null}
        <RenameAccountButton
          user={user}
          settings={settings}
          disabled={disabled}
          onChanged={onChanged}
        />
        <CloseAccountButton
          user={user}
          settings={settings}
          disabled={disabled}
          onChanged={onChanged}
        />
      </div>
    </li>
  );
}

function InvitationStatus({
  invitation,
}: {
  readonly invitation: WsConnectInvitation | undefined;
}) {
  const gt = useGT();
  return (
    <p className="text-xs text-muted-foreground">
      {!invitation
        ? gt("No active invitation.")
        : invitation.ticketExpiresAt
          ? gt("Code used. Password setup expires {time}.", {
              time: wsConnectTime(invitation.ticketExpiresAt),
            })
          : gt("Code expires {time}.", { time: wsConnectTime(invitation.expiresAt) })}
    </p>
  );
}

function InvitationActions({
  invitation,
  settings,
  disabled,
  onChanged,
}: AccountActionsProps & { readonly invitation: WsConnectInvitation }) {
  const gt = useGT();
  const { busy, issue, run } = useWsConnectRequest();
  async function revoke() {
    const result = await run(() => settings.revokeInvitation(invitation.invitationId));
    if (result.status === "ok") onChanged();
  }
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <InvitationButton
          label={gt("Reissue invitation")}
          input={{ purpose: invitation.purpose, userId: invitation.userId }}
          settings={settings}
          disabled={disabled || busy}
          onChanged={onChanged}
        />
        <WsConnectConfirmButton
          label={gt("Revoke invitation")}
          title={gt("Revoke the invitation for {username}?", {
            username: formatWsConnectAccountLabel(invitation),
          })}
          description={gt(
            "This code and any password setup started with it will stop working. You can issue a new code later.",
          )}
          disabled={disabled || busy}
          onConfirm={() => void revoke()}
        />
      </div>
      <WsConnectIssueMessage issue={issue} />
    </>
  );
}

function AccountDisplayNameButton({
  user,
  settings,
  disabled,
  onChanged,
}: AccountActionsProps & { readonly user: WsConnectAccountIdentity }) {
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
}: AccountActionsProps & { readonly user: WsConnectAccountIdentity }) {
  const gt = useGT();
  const title = gt("Rename {username}", { username: formatWsConnectAccountLabel(user) });
  return (
    <WsConnectTextAction
      label={gt("Rename")}
      ariaLabel={title}
      title={title}
      field={gt("Username")}
      maxLength={64}
      initialValue={user.username}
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
  describedBy,
  onChanged,
}: AccountActionsProps & {
  readonly user: WsConnectAccountIdentity;
  readonly describedBy?: string | undefined;
}) {
  const gt = useGT();
  const { busy, issue, run } = useWsConnectRequest();
  async function closeAccount() {
    const result = await run(() => settings.closeUser(user.userId));
    if (result.status === "ok") onChanged();
  }
  return (
    <>
      <WsConnectConfirmButton
        label={gt("Close account")}
        ariaLabel={gt("Close account for {username}", {
          username: formatWsConnectAccountLabel(user),
        })}
        title={gt("Close {username}’s account?", { username: formatWsConnectAccountLabel(user) })}
        description={gt(
          "They can no longer sign in. Their username stays reserved and their Private Library is kept until you decide what to do with it. Closing the account cannot be undone.",
        )}
        disabled={disabled || busy}
        describedBy={describedBy}
        onConfirm={() => void closeAccount()}
      />
      <WsConnectIssueMessage issue={issue} />
    </>
  );
}

function InvitationButton({
  label,
  input,
  describedBy,
  settings,
  disabled,
  onChanged,
}: AccountActionsProps & {
  readonly label: string;
  readonly input?: WsConnectIssueInvitationRequest;
  readonly describedBy?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button size="sm" variant="outline" disabled={disabled} aria-describedby={describedBy} />
        }
      >
        {label}
      </DialogTrigger>
      {open ? (
        <InvitationForm label={label} input={input} settings={settings} onChanged={onChanged} />
      ) : null}
    </Dialog>
  );
}

function InvitationForm({
  label,
  input,
  settings,
  onChanged,
}: {
  readonly label: string;
  readonly input: WsConnectIssueInvitationRequest | undefined;
  readonly settings: WsConnectSettingsSession;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const [code, setCode] = useState<string | null>(null);
  const [copy, setCopy] = useState<"copied" | "failed" | null>(null);
  const { busy, issue, run } = useWsConnectRequest();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const username = String(new FormData(event.currentTarget).get("username") ?? "").trim();
    const result = await run(() =>
      settings.issueInvitation(input ?? { purpose: "activate", username }),
    );
    if (result.status === "ok") {
      setCode(result.value.code);
      onChanged();
    }
  }

  async function copyCode(value: string) {
    const copied = await navigator.clipboard?.writeText(value).then(
      () => true,
      () => false,
    );
    setCopy(copied ? "copied" : "failed");
  }

  return (
    <DialogPopup showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>{code ? gt("Invitation code") : label}</DialogTitle>
        {code ? (
          <DialogDescription>
            {gt("This code cannot be shown again and expires in 48 hours.")}
          </DialogDescription>
        ) : null}
      </DialogHeader>
      {code ? (
        <>
          <DialogPanel>
            <p className="wrap-anywhere select-all font-mono text-sm">{code}</p>
            {copy === "failed" ? (
              <p role="alert" className="text-sm text-destructive">
                {gt("Could not copy. Select the code to copy it.")}
              </p>
            ) : null}
            {copy === "copied" ? (
              <p role="status" className="text-sm">
                {gt("Copied")}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => void copyCode(code)}>
              {gt("Copy code")}
            </Button>
            <DialogClose render={<Button size="sm" />}>{gt("Done")}</DialogClose>
          </DialogFooter>
        </>
      ) : (
        <form
          method="post"
          className="flex min-h-0 min-w-0 flex-col"
          onSubmit={(event) => void submit(event)}
        >
          <DialogPanel>
            {input ? (
              <p className="text-sm">
                {gt("Issuing a code replaces any current invitation for this account.")}
              </p>
            ) : (
              <label className="block space-y-1 text-sm">
                <span>{gt("Username")}</span>
                <Input
                  name="username"
                  required
                  maxLength={64}
                  disabled={busy}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </label>
            )}
            <WsConnectIssueMessage issue={issue} />
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button size="sm" variant="outline" />}>
              {gt("Cancel")}
            </DialogClose>
            <Button size="sm" type="submit" disabled={busy}>
              {gt("Issue code")}
            </Button>
          </DialogFooter>
        </form>
      )}
    </DialogPopup>
  );
}
