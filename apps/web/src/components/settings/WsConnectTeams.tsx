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
import { T, Var, useGT, useMessages } from "gt-react";
import { useEffect, useId, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

import { Button } from "../ui/button";
import { WsConnectAudit } from "./WsConnectAudit";
import { WsConnectTeamIdentity } from "./WsConnectTeamIdentity";
import {
  useWsConnectRequest,
  WsConnectConfirmButton,
  WsConnectIssueMessage,
  WsConnectPagedList,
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
  const { busy, issue, run } = useWsConnectRequest();

  const loadMyTeams = useStableCallback(async (session: WsConnectSettingsSession) => {
    const started = ++myTeamsRequest.current;
    const result = await session.listMyTeams();
    if (started !== myTeamsRequest.current) return { status: "stale" } as const;
    setMine(result);
    return result;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load team roles when WS Connect settings opens.
  useEffect(() => {
    void loadMyTeams(settings);
    return () => {
      myTeamsRequest.current += 1;
    };
  }, [loadMyTeams, settings]);

  const myTeams = mine?.status === "ok" ? mine.value.teams : [];
  const visibleTeams = installationAdmin && all ? all : myTeams;
  const labelFor = wsConnectTeamLabels([...myTeams, ...visibleTeams]);
  const administered = new Set(myTeams.filter(({ role }) => role === "admin").map(({ id }) => id));
  const selected = myTeams.find(({ id }) => id === selectedId && administered.has(id));
  const showSection = installationAdmin || myTeams.length > 1 || administered.size > 0;

  async function refresh(loadAll?: boolean) {
    const includeInstallation = loadAll ?? all !== null;
    await run<unknown>(async () => {
      const result = await loadMyTeams(settings);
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
    void loadMyTeams(settings);
  }

  const accessNotice = accessChanged ? (
    <p role="status" className="text-sm text-muted-foreground">
      {gt("Your access changed.")}
    </p>
  ) : null;
  if (!showSection && mine?.status !== "error") return accessNotice;

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Teams")}</h3>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={busy || mine === null}
            onClick={() => void refresh(installationAdmin)}
          >
            {installationAdmin && all === null
              ? gt("Load installation teams")
              : gt("Refresh teams")}
          </Button>
          {installationAdmin ? (
            <WsConnectTextAction
              label={gt("Create team")}
              title={gt("Create a team")}
              field={gt("Team name")}
              maxLength={128}
              disabled={busy || mine === null}
              onSubmit={async (name) => {
                const result = await settings.createTeam({ name });
                if (result.status === "ok") void refresh(true);
                return result;
              }}
            />
          ) : null}
        </div>
      </div>
      {accessNotice}
      <WsConnectIssueMessage issue={issue ?? (mine?.status === "error" ? mine.issue : null)} />
      {visibleTeams.length > 0 ? (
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
              busy={busy}
              onChanged={() => void refresh()}
              onAccessLost={() => handleAccessLost(team.id)}
              selected={selected?.id === team.id}
              onSelect={() => setSelectedId(selected?.id === team.id ? null : team.id)}
            />
          )}
        />
      ) : null}
      {selected ? (
        <div key={selected.id} className="min-w-0 space-y-3">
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
        </div>
      ) : null}
    </section>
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
    <li className="space-y-2 py-3">
      <p className="wrap-anywhere text-sm font-medium">
        <WsConnectTeamIdentity {...label} />
        {archived ? (
          <> · {gt("Archived")}</>
        ) : canManage ? (
          <> · {gt("Team administrator")}</>
        ) : null}
      </p>
      <div className="flex flex-wrap gap-2">
        {canManage && !archived ? (
          <>
            <Button size="sm" variant="outline" aria-expanded={selected} onClick={onSelect}>
              {selected ? gt("Hide roster") : gt("Manage roster")}
            </Button>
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
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => void setArchived(false)}
            >
              {gt("Restore team")}
            </Button>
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
            description={gt(
              "Ask the person for the account ID shown with their WS Connect sessions.",
            )}
            disabled={disabled}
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
      </div>
      {installationAdmin && !canManage && !archived ? (
        <p className="text-xs text-muted-foreground">
          {gt("A team administrator can rename the team and manage its roster.")}
        </p>
      ) : null}
      {appointedUsername ? (
        <>
          <TeamMemberAdded username={appointedUsername} team={label} />
          <ul>
            <li className="wrap-anywhere text-sm">
              {appointedUsername} · {gt("Team administrator")}
            </li>
          </ul>
        </>
      ) : null}
      <WsConnectIssueMessage issue={request.issue} />
    </li>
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
  const reasonPrefix = useId();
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
      if (result.status === "ok") {
        setMembers(
          (old) =>
            old?.map((entry) => (entry.userId === member.userId ? result.value.member : entry)) ??
            null,
        );
      }
      return result;
    });
    if (isWsConnectTeamAccessLost(result)) onAccessLost();
    if (result.status !== "ok") return;
    if (member.userId === userId && member.role === "admin") {
      onSelfMembershipChanged();
    } else if (remove) {
      setMembers((old) => old?.filter((entry) => entry.userId !== member.userId) ?? null);
    }
  }

  return (
    <div className="min-w-0 space-y-3 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="wrap-anywhere text-sm font-medium">
          <T>
            <Var>
              <WsConnectTeamIdentity {...label} />
            </Var>{" "}
            roster
          </T>
        </h4>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>
            {members ? gt("Refresh roster") : gt("Load roster")}
          </Button>
          {members ? (
            <WsConnectTextAction
              label={gt("Add member")}
              title={gt("Add a member to {team}", { team: teamText })}
              field={gt("Account ID")}
              maxLength={36}
              description={gt(
                "Ask the person for the account ID shown with their WS Connect sessions.",
              )}
              disabled={busy}
              onSubmit={add}
            />
          ) : null}
        </div>
      </div>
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
            const reasonId = `${reasonPrefix}-${member.userId}`;
            return (
              <li key={member.userId} className="space-y-2 py-2">
                <p className="wrap-anywhere text-sm">
                  {member.username} ·{" "}
                  {member.role === "admin" ? gt("Team administrator") : gt("Member")}
                  {!member.enabled ? <> · {gt("Disabled")}</> : null}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || lastAdmin || promotionBlocked}
                    aria-describedby={roleReason ? reasonId : undefined}
                    onClick={() => void changeMember(member, false)}
                  >
                    {member.role === "admin" ? gt("Make member") : gt("Make team administrator")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || lastAdmin}
                    aria-describedby={protectedReason ? reasonId : undefined}
                    onClick={() => void changeMember(member, true)}
                  >
                    {gt("Remove member")}
                  </Button>
                </div>
                {roleReason ? (
                  <p id={reasonId} className="text-xs text-muted-foreground">
                    {roleReason}
                  </p>
                ) : null}
              </li>
            );
          }}
        />
      ) : null}
    </div>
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
    <p role="status" className="wrap-anywhere text-sm text-muted-foreground">
      <T>
        Added <Var>{username}</Var> to{" "}
        <Var>
          <WsConnectTeamIdentity {...team} />
        </Var>
        .
      </T>
    </p>
  );
}
