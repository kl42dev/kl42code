import {
  formatWsConnectTeamLabel,
  type WsConnectTeamLabel,
  isWsConnectTeamAccessLost,
  wsConnectAuditActionText,
  wsConnectAuditActorName,
  wsConnectAuditFilters,
  wsConnectAuditTargetName,
  wsConnectAuditTargetText,
  wsConnectTime,
  type WsConnectSettingsSession,
} from "@t3tools/client-runtime/relay";
import {
  WsConnectAuditAction,
  WsConnectAuditTargetType,
  type WsConnectAuditAdminQuery,
  type WsConnectAuditEntry,
} from "@t3tools/contracts/wsConnectAudit";
import { useGT, useMessages } from "gt-react";
import { useId, useState, type FormEvent } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useWsConnectCursorList, WsConnectIssueMessage } from "./WsConnectSettingsParts";

export function WsConnectAudit({
  settings,
  team,
  onAccessLost,
}: {
  readonly settings: WsConnectSettingsSession;
  readonly team?: { readonly id: string; readonly label: WsConnectTeamLabel };
  readonly onAccessLost?: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [filters, setFilters] = useState<WsConnectAuditAdminQuery>({});
  const [invalidDate, setInvalidDate] = useState(false);
  const list = useWsConnectCursorList<WsConnectAuditEntry>();

  function load(query: WsConnectAuditAdminQuery, more: boolean) {
    return list.load(
      async (cursor) => {
        const result = await settings.listAudit(team?.id ?? null, {
          ...query,
          ...(cursor && { cursor }),
        });
        if (team && isWsConnectTeamAccessLost(result)) onAccessLost?.();
        return result;
      },
      (page) => page.events,
      more,
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? "");
    const query = wsConnectAuditFilters({
      from: field("from"),
      to: field("to"),
      action: field("action"),
      actorId: field("actorId"),
      targetType: field("targetType"),
      targetId: field("targetId"),
    });
    setInvalidDate(query === null);
    if (!query) return;
    setFilters(query);
    list.clear();
    void load(query, false);
  }

  return (
    <section className="min-w-0 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="wrap-anywhere text-sm font-medium">
          {team
            ? gt("{team} action record", { team: formatWsConnectTeamLabel(team.label) })
            : gt("Installation action record")}
        </h3>
        <Button
          variant="outline"
          size="sm"
          disabled={list.busy}
          onClick={() => {
            setOpen(true);
            void load(filters, false);
          }}
        >
          {open ? gt("Refresh action record") : gt("Show action record")}
        </Button>
      </div>
      {open ? (
        <>
          <AuditFilters
            onSubmit={submit}
            disabled={list.busy}
            people={list.items ?? []}
            teamView={team !== undefined}
          />
          {invalidDate ? (
            <p role="alert" className="text-sm text-destructive">
              {gt("Enter a valid date for the time filter.")}
            </p>
          ) : null}
          <WsConnectIssueMessage issue={list.issue} />
          {list.items?.length === 0 ? (
            <p className="text-sm text-muted-foreground">{gt("No actions match these filters.")}</p>
          ) : null}
          {list.items ? (
            <ol className="divide-y divide-border">
              {list.items.map((event) => (
                <AuditRow key={event.id} event={event} teamView={team !== undefined} />
              ))}
            </ol>
          ) : null}
          {list.cursor ? (
            <Button
              size="sm"
              variant="outline"
              disabled={list.busy}
              onClick={() => void load(filters, true)}
            >
              {gt("Load more")}
            </Button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function AuditFilters({
  disabled,
  teamView,
  people,
  onSubmit,
}: {
  readonly disabled: boolean;
  readonly teamView: boolean;
  readonly people: readonly WsConnectAuditEntry[];
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const peopleList = useId();
  const names = new Map(
    people.flatMap((event) =>
      event.actorId ? ([[event.actorId, wsConnectAuditActorName(event)]] as const) : [],
    ),
  );
  return (
    <form method="post" onSubmit={onSubmit}>
      <fieldset disabled={disabled} className="grid min-w-0 gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm">
          <span>{gt("From (UTC)")}</span>
          <Input type="datetime-local" name="from" />
        </label>
        <label className="space-y-1 text-sm">
          <span>{gt("Before (UTC)")}</span>
          <Input type="datetime-local" name="to" />
        </label>
        <AuditSelect
          label={gt("Action")}
          name="action"
          empty={gt("Any action")}
          disabled={disabled}
          items={WsConnectAuditAction.literals.map((action) => ({
            value: action,
            label: wsConnectAuditActionText(action, m, teamView),
          }))}
        />
        <label className="min-w-0 space-y-1 text-sm">
          <span>{gt("Person")}</span>
          <Input
            name="actorId"
            maxLength={36}
            placeholder={gt("Account ID or system")}
            list={peopleList}
          />
          <datalist id={peopleList}>
            {[...names].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </datalist>
        </label>
        <AuditSelect
          label={gt("Target type")}
          name="targetType"
          empty={gt("Any target")}
          disabled={disabled}
          items={WsConnectAuditTargetType.literals.map((type) => ({
            value: type,
            label: wsConnectAuditTargetText(type, m),
          }))}
        />
        <label className="min-w-0 space-y-1 text-sm">
          <span>{gt("Target ID")}</span>
          <Input name="targetId" maxLength={255} />
        </label>
        <div>
          <Button type="submit" size="sm">
            {gt("Apply filters")}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

function AuditSelect({
  name,
  label,
  empty,
  disabled,
  items,
}: {
  readonly name: string;
  readonly label: string;
  readonly empty: string;
  readonly disabled: boolean;
  readonly items: Array<{ readonly value: string; readonly label: string }>;
}) {
  return (
    <div className="min-w-0 space-y-1 text-sm">
      <p>{label}</p>
      <Select
        name={name}
        disabled={disabled}
        defaultValue=""
        items={[{ value: "", label: empty }, ...items]}
      >
        <SelectTrigger className="w-full min-w-0" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="">{empty}</SelectItem>
          {items.map((entry) => (
            <SelectItem key={entry.value} value={entry.value}>
              {entry.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function AuditRow({
  event,
  teamView,
}: {
  readonly event: WsConnectAuditEntry;
  readonly teamView: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [details, setDetails] = useState(false);
  return (
    <li className="min-w-0 space-y-1 py-3 text-sm">
      <p className="wrap-anywhere font-medium">
        {wsConnectAuditActorName(event)} · {wsConnectAuditActionText(event.action, m, teamView)}
      </p>
      <p className="wrap-anywhere text-muted-foreground">
        {wsConnectAuditTargetText(event.targetType, m)} · {wsConnectAuditTargetName(event)}
      </p>
      <p className="text-xs text-muted-foreground">
        <time dateTime={event.occurredAt}>{wsConnectTime(event.occurredAt)}</time>
      </p>
      <Button
        size="sm"
        variant="ghost"
        aria-expanded={details}
        onClick={() => setDetails(!details)}
      >
        {details ? gt("Hide technical details") : gt("Technical details")}
      </Button>
      {details ? (
        <pre className="max-h-64 overflow-auto wrap-anywhere whitespace-pre-wrap text-xs">
          {JSON.stringify(event, null, 2)}
        </pre>
      ) : null}
    </li>
  );
}
