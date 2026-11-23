import {
  formatWsConnectTeamLabel,
  isWsConnectAdminPromotionBlocked,
  isWsConnectEligibleAdmin,
  isWsConnectLastEligibleAdmin,
  isWsConnectTeamAccessLost,
  prependWsConnectTeamMember,
  wsConnectIssueText,
  wsConnectTeamLabels,
  type WsConnectTeamLabel,
  type WsConnectSettingsResult,
  type WsConnectSettingsSession,
} from "@t3tools/client-runtime/relay";
import type {
  WsConnectListMyTeamsResponse,
  WsConnectTeam,
  WsConnectTeamMember,
} from "@t3tools/contracts/wsConnectAuth";
import { T, Var, useGT, useMessages } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { WsConnectAudit } from "./WsConnectAudit";
import { WsConnectTeamIdentity } from "./WsConnectTeamIdentity";
import {
  useWsConnectRequest,
  WsConnectActions,
  WsConnectConfirmButton,
  WsConnectIssueMessage,
  WsConnectPagedList,
  WsConnectRow,
  WsConnectSection,
  WsConnectTextAction,
} from "./WsConnectSettingsParts";

export function WsConnectTeams({
  settings,
  installationAdmin,
  auditAvailable,
  userId,
}: {
  readonly settings: WsConnectSettingsSession;
  readonly installationAdmin: boolean;
  readonly auditAvailable: boolean;
  readonly userId: string;
}) {
  const gt = useGT();
  const [mine, setMine] = useState<WsConnectSettingsResult<WsConnectListMyTeamsResponse> | null>(
    null,
  );
  const [all, setAll] = useState<readonly WsConnectTeam[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [accessChanged, setAccessChanged] = useState(false);
  const myTeamsRequest = useRef(0);
  const request = useWsConnectRequest();

  const loadMyTeams = useCallback(async () => {
    const started = ++myTeamsRequest.current;
    const result = await settings.listMyTeams();
    if (started !== myTeamsRequest.current) return { status: "stale" } as const;
    setMine(result);
    return result;
  }, [settings]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load team roles when WS Connect settings opens.
  useEffect(() => {
    void loadMyTeams();
    return () => {
      myTeamsRequest.current += 1;
    };
  }, [loadMyTeams]);

  const myTeams = mine?.status === "ok" ? mine.value.teams : [];
  const visibleTeams = installationAdmin && all ? all : myTeams;
  const labelFor = wsConnectTeamLabels([...myTeams, ...visibleTeams]);
  const administered = new Set(myTeams.filter(({ role }) => role === "admin").map(({ id }) => id));
  const selected = myTeams.find(({ id }) => id === selectedId && administered.has(id));
  const showSection = installationAdmin || myTeams.length > 1 || administered.size > 0;

  async function refresh(loadAll?: boolean) {
    const includeInstallation = loadAll ?? all !== null;
    await request.run<unknown>(async () => {
      const result = await loadMyTeams();
      if (result.status !== "ok" || !installationAdmin || !includeInstallation) return result;
      const installation = await settings.listAdminTeams();
      if (installation.status === "ok") setAll(installation.value.teams);
      if (installation.status === "error" && installation.issue.code === "accessDenied")
        setAll(null);
      return installation;
    });
  }

  function handleAccessLost(teamId: string) {
    setAccessChanged(true);
    setSelectedId((current) => (current === teamId ? null : current));
    setMine((current) =>
      current?.status === "ok"
        ? { status: "ok", value: { teams: current.value.teams.filter(({ id }) => id !== teamId) } }
        : current,
    );
    void loadMyTeams();
  }

  const accessNotice = accessChanged ? (
    <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
      {gt("Your access changed.")}
    </Text>
  ) : null;
  if (!showSection && mine?.status !== "error") return accessNotice;

  return (
    <WsConnectSection
      title={gt("Teams")}
      actions={
        <>
          <Button
            size="compact"
            label={
              installationAdmin && all === null
                ? gt("Load installation teams")
                : gt("Refresh teams")
            }
            loading={request.busy}
            disabled={mine === null}
            onPress={() => void refresh(installationAdmin)}
          />
          {installationAdmin ? (
            <WsConnectTextAction
              label={gt("Create team")}
              title={gt("Create a team")}
              field={gt("Team name")}
              maxLength={128}
              disabled={request.busy || mine === null}
              onSubmit={async (name) => {
                const result = await settings.createTeam({ name });
                if (result.status === "ok") void refresh(true);
                return result;
              }}
            />
          ) : null}
        </>
      }
    >
      {accessNotice}
      <WsConnectIssueMessage
        issue={request.issue ?? (mine?.status === "error" ? mine.issue : null)}
      />
      <WsConnectPagedList
        items={visibleTeams}
        renderItem={(team) => (
          <TeamRow
            key={team.id}
            team={team}
            label={labelFor(team.id)}
            settings={settings}
            canManage={administered.has(team.id)}
            installationAdmin={installationAdmin}
            busy={request.busy}
            selected={selected?.id === team.id}
            onChanged={() => void refresh()}
            onAccessLost={() => handleAccessLost(team.id)}
            onSelect={() => setSelectedId(selected?.id === team.id ? null : team.id)}
          />
        )}
      />
      {selected ? (
        <View key={selected.id} className="gap-3">
          <TeamRoster
            team={selected}
            label={labelFor(selected.id)}
            settings={settings}
            userId={userId}
            onAccessLost={() => handleAccessLost(selected.id)}
            onSelfMembershipChanged={() => {
              setSelectedId(null);
              void refresh();
            }}
          />
          {auditAvailable ? (
            <WsConnectAudit
              settings={settings}
              team={{ id: selected.id, label: labelFor(selected.id) }}
              onAccessLost={() => handleAccessLost(selected.id)}
            />
          ) : null}
        </View>
      ) : null}
    </WsConnectSection>
  );
}

function TeamRow({
  team,
  label,
  settings,
  canManage,
  installationAdmin,
  busy,
  selected,
  onSelect,
  onChanged,
  onAccessLost,
}: {
  readonly team: WsConnectTeam;
  readonly label: WsConnectTeamLabel;
  readonly settings: WsConnectSettingsSession;
  readonly canManage: boolean;
  readonly installationAdmin: boolean;
  readonly busy: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly onChanged: () => void;
  readonly onAccessLost: () => void;
}) {
  const gt = useGT();
  const [appointedUsername, setAppointedUsername] = useState<string | null>(null);
  const teamText = formatWsConnectTeamLabel(label);
  const archived = team.archivedAt !== null;
  const request = useWsConnectRequest();
  const disabled = busy || request.busy;

  async function setArchived(value: boolean) {
    const result = await request.run(() => settings.setTeamArchived(team.id, value));
    if (result.status === "ok") onChanged();
  }

  return (
    <WsConnectRow>
      <Text className="text-sm font-t3-semibold">
        <WsConnectTeamIdentity {...label} />
        {archived ? (
          <> · {gt("Archived")}</>
        ) : canManage ? (
          <> · {gt("Team administrator")}</>
        ) : null}
      </Text>
      <WsConnectActions>
        {canManage && !archived ? (
          <>
            <Button
              size="compact"
              label={selected ? gt("Hide roster") : gt("Manage roster")}
              onPress={onSelect}
            />
            <WsConnectTextAction
              label={gt("Rename")}
              title={gt("Rename {team}", { team: teamText })}
              field={gt("Team name")}
              initialValue={team.name}
              maxLength={128}
              disabled={disabled}
              onSubmit={async (name) => {
                const result = await settings.renameTeam(team.id, name);
                if (result.status === "ok") onChanged();
                if (isWsConnectTeamAccessLost(result)) onAccessLost();
                return result;
              }}
            />
          </>
        ) : null}
        {installationAdmin ? (
          archived ? (
            <Button
              size="compact"
              label={gt("Restore team")}
              disabled={disabled}
              onPress={() => void setArchived(false)}
            />
          ) : (
            <WsConnectConfirmButton
              label={gt("Archive team")}
              title={gt("Archive {team}?", { team: teamText })}
              description={gt(
                "The team's shared servers are suspended and their access grants are revoked. The team's Library is kept. You can restore the team later.",
              )}
              disabled={disabled}
              onConfirm={() => void setArchived(true)}
            />
          )
        ) : null}
        {installationAdmin && (!canManage || archived) ? (
          <WsConnectTextAction
            label={gt("Appoint team administrator")}
            title={gt("Appoint an administrator for {team}", { team: teamText })}
            field={gt("Account ID")}
            maxLength={36}
            disabled={disabled}
            description={gt(
              "Ask the person for the account ID shown with their WS Connect sessions.",
            )}
            onSubmit={async (id) => {
              const result = await settings.putTeamMember(team.id, id, {
                role: "admin",
                recovery: true,
              });
              if (result.status === "ok") {
                setAppointedUsername(result.value.member.username);
                onChanged();
              }
              return result;
            }}
          />
        ) : null}
      </WsConnectActions>
      {installationAdmin && !canManage && !archived ? (
        <Text className="text-xs text-foreground-muted">
          {gt("A team administrator can rename the team and manage its roster.")}
        </Text>
      ) : null}
      {appointedUsername ? (
        <>
          <TeamMemberAdded username={appointedUsername} team={label} />
          <Text className="text-sm">
            {appointedUsername} · {gt("Team administrator")}
          </Text>
        </>
      ) : null}
      <WsConnectIssueMessage issue={request.issue} />
    </WsConnectRow>
  );
}

function TeamRoster({
  team,
  label,
  settings,
  userId,
  onSelfMembershipChanged,
  onAccessLost,
}: {
  readonly team: WsConnectTeam;
  readonly label: WsConnectTeamLabel;
  readonly settings: WsConnectSettingsSession;
  readonly userId: string;
  readonly onSelfMembershipChanged: () => void;
  readonly onAccessLost: () => void;
}) {
  const gt = useGT();
  const teamText = formatWsConnectTeamLabel(label);
  const m = useMessages();
  const [members, setMembers] = useState<readonly WsConnectTeamMember[] | null>(null);
  const [addedUsername, setAddedUsername] = useState<string | null>(null);
  const { busy, issue, run } = useWsConnectRequest();
  const adminCount = members?.filter(isWsConnectEligibleAdmin).length ?? 0;

  async function load() {
    setAddedUsername(null);
    const result = await run(() => settings.listTeamMembers(team.id));
    if (result.status === "ok") setMembers(result.value.members);
    if (isWsConnectTeamAccessLost(result)) onAccessLost();
  }
  async function add(id: string) {
    if (members?.some(({ userId }) => userId === id.toLowerCase())) {
      return { status: "error", issue: { code: "alreadyTeamMember" } } as const;
    }
    const result = await settings.putTeamMember(team.id, id, { role: "member" });
    if (result.status === "ok") {
      setMembers((old) => prependWsConnectTeamMember(old ?? [], result.value.member));
      setAddedUsername(result.value.member.username);
    }
    if (isWsConnectTeamAccessLost(result)) onAccessLost();
    return result;
  }
  async function changeMember(member: WsConnectTeamMember, remove: boolean) {
    const result = await run<unknown>(async () => {
      if (remove) return settings.removeTeamMember(team.id, member.userId);
      const result = await settings.putTeamMember(team.id, member.userId, {
        role: member.role === "admin" ? "member" : "admin",
      });
      if (result.status === "ok")
        setMembers(
          (old) =>
            old?.map((entry) => (entry.userId === member.userId ? result.value.member : entry)) ??
            null,
        );
      return result;
    });
    if (isWsConnectTeamAccessLost(result)) onAccessLost();
    if (result.status !== "ok") return;
    if (member.userId === userId && member.role === "admin") onSelfMembershipChanged();
    else if (remove)
      setMembers((old) => old?.filter((entry) => entry.userId !== member.userId) ?? null);
  }

  return (
    <View className="gap-3 rounded-xl border border-border-subtle p-3">
      <Text accessibilityRole="header" className="text-sm font-t3-semibold">
        <T>
          <Var>
            <WsConnectTeamIdentity {...label} />
          </Var>{" "}
          roster
        </T>
      </Text>
      <WsConnectActions>
        <Button
          size="compact"
          label={members ? gt("Refresh roster") : gt("Load roster")}
          loading={busy}
          onPress={() => void load()}
        />
        {members ? (
          <WsConnectTextAction
            label={gt("Add member")}
            title={gt("Add a member to {team}", { team: teamText })}
            field={gt("Account ID")}
            maxLength={36}
            disabled={busy}
            description={gt(
              "Ask the person for the account ID shown with their WS Connect sessions.",
            )}
            onSubmit={add}
          />
        ) : null}
      </WsConnectActions>
      <WsConnectIssueMessage issue={issue} />
      {addedUsername ? <TeamMemberAdded username={addedUsername} team={label} /> : null}
      {members ? (
        <WsConnectPagedList
          items={members}
          renderItem={(member) => {
            const lastAdmin = isWsConnectLastEligibleAdmin(member, adminCount);
            const promotionBlocked = isWsConnectAdminPromotionBlocked(member);
            const protectedReason = lastAdmin
              ? wsConnectIssueText({ code: "lastTeamAdmin" }, m)
              : undefined;
            const roleReason =
              protectedReason ??
              (promotionBlocked
                ? gt("Enable this account before making it a team administrator.")
                : undefined);
            return (
              <WsConnectRow key={member.userId}>
                <Text className="text-sm">
                  {member.username} ·{" "}
                  {member.role === "admin" ? gt("Team administrator") : gt("Member")}
                  {!member.enabled ? <> · {gt("Disabled")}</> : null}
                </Text>
                <WsConnectActions>
                  <Button
                    size="compact"
                    label={
                      member.role === "admin" ? gt("Make member") : gt("Make team administrator")
                    }
                    disabled={busy || lastAdmin || promotionBlocked}
                    accessibilityHint={roleReason}
                    onPress={() => void changeMember(member, false)}
                  />
                  <Button
                    size="compact"
                    label={gt("Remove member")}
                    disabled={busy || lastAdmin}
                    accessibilityHint={protectedReason}
                    onPress={() => void changeMember(member, true)}
                  />
                </WsConnectActions>
                {roleReason ? (
                  <Text className="text-xs text-foreground-muted">{roleReason}</Text>
                ) : null}
              </WsConnectRow>
            );
          }}
        />
      ) : null}
    </View>
  );
}

function TeamMemberAdded({
  username,
  team,
}: {
  readonly username: string;
  readonly team: WsConnectTeamLabel;
}) {
  return (
    <Text role="status" accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
      <T>
        Added <Var>{username}</Var> to{" "}
        <Var>
          <WsConnectTeamIdentity {...team} />
        </Var>
        .
      </T>
    </Text>
  );
}
