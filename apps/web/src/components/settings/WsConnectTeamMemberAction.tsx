import {
  filterWsConnectTeamAccounts,
  formatWsConnectAccountLabel,
  isWsConnectTeamAccessLost,
  type WsConnectSettingsResult,
  type WsConnectSettingsSession,
} from "@t3tools/client-runtime/relay";
import type {
  WsConnectListTeamAccountsResponse,
  WsConnectTeamMember,
} from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxSearchInput,
  ComboboxStatus,
} from "../ui/combobox";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import {
  useWsConnectRequest,
  WsConnectIssueMessage,
  WsConnectTextForm,
} from "./WsConnectSettingsParts";

type AccountListResult = WsConnectSettingsResult<WsConnectListTeamAccountsResponse>;
type SubmitMember = (userId: string) => Promise<WsConnectSettingsResult<unknown>>;
const accountPageSize = 20;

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

  function changeOpen(open: boolean) {
    if (!open) {
      setOpening(null);
      return;
    }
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

  function complete() {
    setOpening((current) => (current === opening ? null : current));
  }

  return (
    <Dialog open={opening !== null} onOpenChange={changeOpen}>
      <DialogTrigger render={<Button size="sm" variant="outline" disabled={disabled} />}>
        {gt("Add member")}
      </DialogTrigger>
      {opening ? (
        <DialogPopup showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          {useAccountId ? (
            <WsConnectTextForm
              label={gt("Add member")}
              field={gt("Account ID")}
              maxLength={36}
              description={gt(
                "Ask the person for the account ID shown with their WS Connect sessions.",
              )}
              focusInput={opening.result?.status === "error"}
              onSubmit={onSubmit}
              onDone={complete}
            />
          ) : (
            <TeamAccountPicker
              list={opening.result}
              roster={roster}
              onSubmit={onSubmit}
              onDone={complete}
            />
          )}
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

function TeamAccountPicker({
  list,
  roster,
  onSubmit,
  onDone,
}: {
  readonly list: AccountListResult | null;
  readonly roster: readonly WsConnectTeamMember[];
  readonly onSubmit: SubmitMember;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [accountPage, setAccountPage] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { busy, issue, run } = useWsConnectRequest();
  const accounts = list?.status === "ok" ? list.value.accounts : [];
  const rows = filterWsConnectTeamAccounts(accounts, roster, query);
  const pageStart = accountPage * accountPageSize;
  const pageRows = rows.slice(pageStart, pageStart + accountPageSize);
  const ids = pageRows.map(({ account }) => account.userId);
  const selected = pageRows.find(({ account, reason }) => account.userId === selectedId && !reason);
  const reasonText = {
    alreadyTeamMember: gt("Already in this team"),
    disabled: gt("Disabled"),
    closed: gt("Closed"),
  };

  function changePage(page: number) {
    setAccountPage(page);
    setSelectedId(null);
  }

  async function confirm() {
    if (!selected) return;
    const result = await run(() => onSubmit(selected.account.userId));
    if (result.status === "ok") onDone();
  }

  return (
    <>
      <DialogPanel>
        <Combobox
          inline
          open
          items={ids}
          filteredItems={ids}
          filter={null}
          readOnly={busy}
          inputValue={query}
          value={selectedId}
          onValueChange={setSelectedId}
        >
          <ComboboxSearchInput
            aria-label={gt("Search accounts")}
            placeholder={gt("Search accounts")}
            onChange={(event) => {
              setQuery(event.target.value);
              changePage(0);
            }}
          />
          <ComboboxStatus>
            {list === null ? gt("Loading accounts…") : null}
            {list?.status === "ok"
              ? accounts.length === 0 || (!query.trim() && rows.every(({ reason }) => reason))
                ? gt("No accounts to add.")
                : rows.length === 0
                  ? gt("No accounts match this search.")
                  : null
              : null}
          </ComboboxStatus>
          <div className="grid max-h-64 grid-rows-[minmax(0,1fr)] overflow-hidden">
            <ComboboxList key={ids[0]}>
              {pageRows.map(({ account, reason }, index) => (
                <ComboboxItem
                  key={account.userId}
                  value={account.userId}
                  index={index}
                  disabled={reason !== null}
                >
                  <div className="min-w-0 flex-1 wrap-anywhere">
                    <div>{formatWsConnectAccountLabel(account)}</div>
                    {reason ? (
                      <div className="text-xs text-muted-foreground">{reasonText[reason]}</div>
                    ) : null}
                  </div>
                  {selected?.account.userId === account.userId ? <CheckIcon aria-hidden /> : null}
                </ComboboxItem>
              ))}
            </ComboboxList>
          </div>
        </Combobox>
        {rows.length > accountPageSize ? (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || accountPage === 0}
              onClick={() => changePage(accountPage - 1)}
            >
              {gt("Previous page")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || pageStart + accountPageSize >= rows.length}
              onClick={() => changePage(accountPage + 1)}
            >
              {gt("Next page")}
            </Button>
          </div>
        ) : null}
        <WsConnectIssueMessage issue={list?.status === "error" ? list.issue : issue} />
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button size="sm" variant="outline" />}>{gt("Cancel")}</DialogClose>
        <Button size="sm" disabled={busy || !selected} onClick={() => void confirm()}>
          {gt("Add member")}
        </Button>
      </DialogFooter>
    </>
  );
}
