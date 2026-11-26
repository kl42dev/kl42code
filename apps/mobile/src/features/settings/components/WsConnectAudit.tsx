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
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Menu } from "../../../components/ui/Menu";
import {
  useWsConnectCursorList,
  WsConnectField,
  WsConnectIssueMessage,
  WsConnectRow,
  WsConnectSection,
} from "./WsConnectSettingsParts";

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

  return (
    <WsConnectSection
      title={
        team
          ? gt("{team} action record", { team: formatWsConnectTeamLabel(team.label) })
          : gt("Installation action record")
      }
      actions={
        <Button
          size="compact"
          label={open ? gt("Refresh action record") : gt("Show action record")}
          loading={list.busy}
          onPress={() => {
            setOpen(true);
            void load(filters, false);
          }}
        />
      }
    >
      {open ? (
        <>
          <AuditFilters
            busy={list.busy}
            teamView={team !== undefined}
            events={list.items ?? []}
            onApply={(query) => {
              setFilters(query);
              list.clear();
              void load(query, false);
            }}
          />
          <WsConnectIssueMessage issue={list.issue} />
          {list.items?.length === 0 ? (
            <Text className="text-sm text-foreground-muted">
              {gt("No actions match these filters.")}
            </Text>
          ) : null}
          {list.items?.map((event) => (
            <AuditRow key={event.id} event={event} teamView={team !== undefined} />
          ))}
          {list.cursor ? (
            <Button
              label={gt("Load more")}
              size="compact"
              loading={list.busy}
              onPress={() => void load(filters, true)}
            />
          ) : null}
        </>
      ) : null}
    </WsConnectSection>
  );
}

const emptyDraft = { from: "", to: "", action: "", actorId: "", targetType: "", targetId: "" };

function AuditFilters({
  busy,
  events,
  teamView,
  onApply,
}: {
  readonly busy: boolean;
  readonly events: readonly WsConnectAuditEntry[];
  readonly teamView: boolean;
  readonly onApply: (query: WsConnectAuditAdminQuery) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState(emptyDraft);
  const [invalidDate, setInvalidDate] = useState(false);
  const people = new Map(
    events.flatMap((event) =>
      event.actorId ? ([[event.actorId, wsConnectAuditActorName(event)]] as const) : [],
    ),
  );
  const field = (key: keyof typeof emptyDraft, value: string) =>
    setDraft((old) => ({ ...old, [key]: value }));

  function apply() {
    const query = wsConnectAuditFilters(draft);
    setInvalidDate(query === null);
    if (query) onApply(query);
  }

  return (
    <View className="gap-2">
      <WsConnectField
        label={gt("From (UTC)")}
        placeholder={gt("YYYY-MM-DD")}
        value={draft.from}
        maxLength={27}
        editable={!busy}
        onChangeText={(value) => field("from", value)}
      />
      <WsConnectField
        label={gt("Before (UTC)")}
        placeholder={gt("YYYY-MM-DD")}
        value={draft.to}
        maxLength={27}
        editable={!busy}
        onChangeText={(value) => field("to", value)}
      />
      <AuditChoice
        title={gt("Action")}
        empty={gt("Any action")}
        selected={draft.action}
        choices={WsConnectAuditAction.literals.map((action) => ({
          id: action,
          label: wsConnectAuditActionText(action, m, teamView),
        }))}
        onSelect={(value) => field("action", value)}
      />
      {people.size > 0 ? (
        <AuditChoice
          title={gt("Person")}
          empty={gt("Any person")}
          selected={draft.actorId}
          choices={[...people].map(([id, label]) => ({ id, label }))}
          onSelect={(value) => field("actorId", value)}
        />
      ) : null}
      <WsConnectField
        label={gt("Person’s account ID")}
        placeholder={gt("Account ID or system")}
        value={draft.actorId}
        maxLength={36}
        editable={!busy}
        autoCapitalize="none"
        onChangeText={(value) => field("actorId", value)}
      />
      <AuditChoice
        title={gt("Target type")}
        empty={gt("Any target")}
        selected={draft.targetType}
        choices={WsConnectAuditTargetType.literals.map((type) => ({
          id: type,
          label: wsConnectAuditTargetText(type, m),
        }))}
        onSelect={(value) => field("targetType", value)}
      />
      <WsConnectField
        label={gt("Target ID")}
        value={draft.targetId}
        maxLength={255}
        editable={!busy}
        autoCapitalize="none"
        onChangeText={(value) => field("targetId", value)}
      />
      {invalidDate ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {gt("Enter a valid date for the time filter.")}
        </Text>
      ) : null}
      <Button label={gt("Apply filters")} loading={busy} onPress={apply} />
    </View>
  );
}

function AuditChoice({
  title,
  empty,
  selected,
  choices,
  onSelect,
}: {
  readonly title: string;
  readonly empty: string;
  readonly selected: string;
  readonly choices: readonly { readonly id: string; readonly label: string }[];
  readonly onSelect: (id: string) => void;
}) {
  const label = choices.find(({ id }) => id === selected)?.label ?? (selected || empty);
  return (
    <Menu
      actions={[{ id: "", label: empty }, ...choices].map((entry) => ({
        id: entry.id || "all",
        title: entry.label,
        state: entry.id === selected ? "on" : "off",
      }))}
      onPressAction={({ nativeEvent }) =>
        onSelect(nativeEvent.event === "all" ? "" : nativeEvent.event)
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${label}`}
        className="min-h-11 flex-row items-center justify-between gap-3 rounded-xl bg-card px-3 active:opacity-70"
      >
        <Text className="shrink text-sm">
          {title} · {label}
        </Text>
        <SymbolView name="chevron.down" size={14} tintColorClassName="accent-chevron" />
      </Pressable>
    </Menu>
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
    <WsConnectRow>
      <Text className="text-sm font-t3-semibold">
        {wsConnectAuditActorName(event)} · {wsConnectAuditActionText(event.action, m, teamView)}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {wsConnectAuditTargetText(event.targetType, m)} · {wsConnectAuditTargetName(event)}
      </Text>
      <Text className="text-xs text-foreground-muted">{wsConnectTime(event.occurredAt)}</Text>
      <Button
        size="compact"
        tone="text"
        label={details ? gt("Hide technical details") : gt("Technical details")}
        onPress={() => setDetails(!details)}
      />
      {details ? (
        <Text selectable className="font-mono text-xs">
          {JSON.stringify(event, null, 2)}
        </Text>
      ) : null}
    </WsConnectRow>
  );
}
