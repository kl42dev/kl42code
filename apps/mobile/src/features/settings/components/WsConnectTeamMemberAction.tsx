import {
  filterWsConnectTeamAccounts,
  isWsConnectTeamAccessLost,
  type WsConnectSettingsResult,
  type WsConnectSettingsSession,
} from "@t3tools/client-runtime/relay";
import type {
  WsConnectListTeamAccountsResponse,
  WsConnectTeamMember,
} from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { SelectionRow } from "../../../components/ui/SelectionRow";
import {
  useWsConnectRequest,
  WsConnectField,
  WsConnectIssueMessage,
  WsConnectPagedList,
  WsConnectSheet,
  WsConnectTextForm,
} from "./WsConnectSettingsParts";

type AccountListResult = WsConnectSettingsResult<WsConnectListTeamAccountsResponse>;
type SubmitMember = (userId: string) => Promise<WsConnectSettingsResult<unknown>>;

export function WsConnectTeamMemberAction({
  title,
  settings,
  teamId,
  roster,
  teamAccountsAvailable,
  disabled,
  onAccessLost,
  onSubmit,
}: {
  readonly title: string;
  readonly settings: WsConnectSettingsSession;
  readonly teamId: string;
  readonly roster: readonly WsConnectTeamMember[];
  readonly teamAccountsAvailable: boolean;
  readonly disabled: boolean;
  readonly onAccessLost: () => void;
  readonly onSubmit: SubmitMember;
}) {
  const gt = useGT();
  const [opening, setOpening] = useState<{ readonly result: AccountListResult | null } | null>(
    null,
  );
  const [routeMissing, setRouteMissing] = useState(false);
  const useAccountId = !teamAccountsAvailable || routeMissing;

  function open() {
    const pending = { result: null };
    setOpening(pending);
    if (useAccountId) return;
    void settings.listTeamAccounts(teamId).then((result) => {
      if (isWsConnectTeamAccessLost(result)) onAccessLost();
      if (result.status === "error" && result.issue.code === "featureUnavailable") {
        setRouteMissing(true);
      }
      setOpening((current) =>
        current === pending ? (result.status === "stale" ? null : { result }) : current,
      );
    });
  }

  return (
    <>
      <Button size="compact" label={gt("Add member")} disabled={disabled} onPress={open} />
      {opening ? (
        <TeamMemberSheet
          title={title}
          list={opening.result}
          useAccountId={useAccountId}
          roster={roster}
          onSubmit={onSubmit}
          onClose={() => setOpening((current) => (current === opening ? null : current))}
        />
      ) : null}
    </>
  );
}

function TeamMemberSheet({
  title,
  list,
  useAccountId,
  roster,
  onSubmit,
  onClose,
}: {
  readonly title: string;
  readonly list: AccountListResult | null;
  readonly useAccountId: boolean;
  readonly roster: readonly WsConnectTeamMember[];
  readonly onSubmit: SubmitMember;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { busy, issue, run } = useWsConnectRequest();
  const accounts = list?.status === "ok" ? list.value.accounts : [];
  const rows = filterWsConnectTeamAccounts(accounts, roster, query);
  const selected = rows.find(({ account, reason }) => account.userId === selectedId && !reason);
  const reasonText = {
    alreadyTeamMember: gt("Already in this team"),
    disabled: gt("Disabled"),
    closed: gt("Closed"),
  };
  const status =
    list === null
      ? gt("Loading accounts…")
      : list.status === "ok"
        ? accounts.length === 0 || (!query.trim() && rows.every(({ reason }) => reason))
          ? gt("No accounts to add.")
          : rows.length === 0
            ? gt("No accounts match this search.")
            : null
        : null;

  async function confirm() {
    if (!selected) return;
    const result = await run(() => onSubmit(selected.account.userId));
    if (result.status === "ok") onClose();
  }

  return (
    <WsConnectSheet
      title={title}
      onClose={onClose}
      footer={
        useAccountId ? null : (
          <Button
            tone="primary"
            fullWidth
            label={gt("Add member")}
            loading={busy}
            disabled={!selected}
            onPress={() => void confirm()}
          />
        )
      }
    >
      {useAccountId ? (
        <WsConnectTextForm
          label={gt("Add member")}
          field={gt("Account ID")}
          maxLength={36}
          description={gt(
            "Ask the person for the account ID shown with their WS Connect sessions.",
          )}
          onSubmit={onSubmit}
          onDone={onClose}
        />
      ) : (
        <>
          <WsConnectField
            label={gt("Search accounts")}
            value={query}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            editable={!busy}
            onChangeText={(value) => {
              setQuery(value);
              setSelectedId(null);
            }}
          />
          {status ? (
            <Text
              role="status"
              accessibilityLiveRegion="polite"
              className="text-sm text-foreground-muted"
            >
              {status}
            </Text>
          ) : null}
          <WsConnectIssueMessage issue={list?.status === "error" ? list.issue : issue} />
          <WsConnectPagedList
            items={rows}
            renderItem={({ account, reason }) => {
              const subtitle = [
                reason ? reasonText[reason] : null,
                account.displayName ? account.username : null,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <SelectionRow
                  key={account.userId}
                  title={account.displayName ?? account.username}
                  {...(subtitle && { subtitle })}
                  subtitleNumberOfLines={2}
                  selected={selected?.account.userId === account.userId}
                  disabled={busy || reason !== null}
                  onPress={() => setSelectedId(account.userId)}
                  isFirst
                  isLast
                />
              );
            }}
          />
        </>
      )}
    </WsConnectSheet>
  );
}
