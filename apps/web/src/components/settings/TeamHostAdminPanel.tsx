import {
  canDisableInstallationHost,
  classifyLinkTargetSupport,
  deriveTeamHostLinkPanelVisibility,
  formatTeamHostShortTeamId,
  formatTeamHostTeamLabel,
  shouldShowInstallationHostsSection,
  splitInstallationHostTeams,
  splitTeamHostVisibilitySummary,
  type HostLinkApprovalReview,
  type PendingTeamLink,
  type TeamHostAdminController,
  type TeamHostAdminErrorReason,
  type TeamHostAdminHost,
  type TeamHostAdminProfile,
  type TeamHostDetachOutcome,
  type TeamHostDisableOutcome,
  type TeamHostGrantTarget,
} from "@t3tools/client-runtime/relay/team-host-admin";
import { isolateBidiText } from "@t3tools/client-runtime/state/connectRegistry";
import type { EnvironmentId } from "@t3tools/contracts";
import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react";
import { useId, useState, useSyncExternalStore } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

type AdminState = ReturnType<TeamHostAdminController["getSnapshot"]>;

export interface TeamHostAdminHostChoice {
  readonly label: string;
  readonly canApproveViewer: boolean;
  readonly canApproveOperator: boolean;
  readonly supportsLinkApproval?: boolean;
}

export function TeamHostAdminPanel({
  controller,
  hosts,
  users,
  onLoadUsers,
}: {
  readonly controller: TeamHostAdminController;
  readonly hosts: ReadonlyMap<EnvironmentId, TeamHostAdminHostChoice>;
  readonly users: ReadonlyArray<WsConnectAdminUser> | null;
  readonly onLoadUsers: () => void;
}) {
  const gt = useGT();
  const [linkManagementExpanded, setLinkManagementExpanded] = useState(false);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const {
    busy,
    environmentId,
    selectedEnrollmentId,
    enrollments,
    installationHosts,
    installationHostsNextCursor,
    installationHostsError,
    installationHostsDenied,
    review,
    multiTeamSupported,
    teams,
    selectedTeamId,
    teamLinks,
    teamMembers,
    pendingLink,
    hostLinkReview,
    detachResult,
    disableResult,
  } = state;

  const activeTeam =
    selectedTeamId === null ? null : (teams?.find((team) => team.id === selectedTeamId) ?? null);
  const isTeamAdmin = activeTeam?.role === "admin";

  const relay = enrollments?.find((entry) => entry.environmentId === environmentId);
  const choices = new Map([...hosts].map(([id, access]) => [id, access.label]));
  for (const { environmentId: envId } of enrollments ?? []) {
    if (!choices.has(envId)) choices.set(envId, envId);
  }
  for (const { environmentId: envId } of teamLinks ?? []) {
    if (!choices.has(envId)) choices.set(envId, envId);
  }

  const approved = environmentId === null ? undefined : hosts.get(environmentId);
  const host = approved ? state.host : null;
  const installed = host?.enrollment ?? null;
  const hostLinks = host?.links ?? [];

  const activeEnrollmentId =
    selectedEnrollmentId ??
    installed?.enrollmentId ??
    relay?.enrollmentId ??
    teamLinks?.find((link) => link.environmentId === environmentId)?.enrollmentId ??
    null;
  const activeTeamLink =
    activeEnrollmentId === null
      ? null
      : (teamLinks?.find((link) => link.enrollmentId === activeEnrollmentId) ?? null);

  const {
    showTeamPicker,
    showTeamLinkSection,
    showHostLinkedTeams,
    showHostLinkApproval,
    showExpandLinkManagementToggle,
  } = deriveTeamHostLinkPanelVisibility({
    multiTeamSupported,
    teamCount: teams?.length ?? 0,
    hasActiveTeam: activeTeam !== null,
    hostInstalled: host !== null && installed !== null,
    hostApproved: approved !== undefined,
    hostSupportsLinkApproval: state.hostSupportsLinkApproval,
    hostLinksCount: hostLinks.length,
    hasExtraTeamLinks: teamLinks?.some((link) => link.approvalId !== null) ?? false,
    hasPendingLink: pendingLink !== null,
    hasHostLinkReview: hostLinkReview !== null,
    linkManagementExpanded,
  });

  const confirm = async (message: string, action: () => Promise<void>) => {
    if (await requestConfirmDialog(message, { variant: "destructive", initialFocus: "cancel" })) {
      await action();
    }
  };

  const teamNameForId = (teamId: string) =>
    teams?.find((team) => team.id === teamId)?.name ??
    installationHosts?.find((entry) => entry.anchorTeam.teamId === teamId)?.anchorTeam.name ??
    teamId;

  const showInstallationHosts = shouldShowInstallationHostsSection(state);

  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Manage team servers")}</h3>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void controller.refresh()}
        >
          {enrollments === null && teams === null && installationHosts === null
            ? gt("Load team server settings")
            : gt("Refresh team server settings")}
        </Button>
      </div>
      <AdminError reason={state.relayError} />
      {detachResult ? (
        <DetachResultBanner result={detachResult} onDismiss={controller.clearDetachResult} />
      ) : null}
      {disableResult ? (
        <DisableResultBanner
          result={disableResult}
          choices={choices}
          onDismiss={controller.clearDisableResult}
        />
      ) : null}
      {showInstallationHosts ? (
        <InstallationHostsSection
          controller={controller}
          hosts={installationHosts}
          nextCursor={installationHostsNextCursor}
          error={installationHostsError}
          isInstallationAdmin={state.isInstallationAdmin}
          installationHostsDenied={installationHostsDenied}
          busy={busy}
          choices={choices}
        />
      ) : null}

      {showTeamPicker && teams ? (
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">{gt("Team")}</p>
          <div className="flex flex-wrap gap-2" aria-label={gt("Choose a team")} role="group">
            {teams.map((team) => (
              <Button
                key={team.id}
                size="sm-multiline"
                className="max-w-full min-w-0 break-all text-left"
                variant={team.id === selectedTeamId ? "default" : "outline"}
                aria-pressed={team.id === selectedTeamId}
                disabled={busy}
                onClick={() => void controller.selectTeam(team.id)}
              >
                <span>
                  <bdi>{team.name}</bdi>
                  {` (${formatTeamHostShortTeamId(team.id)})`} ·{" "}
                  {team.role === "admin" ? gt("Team admin") : gt("Member")}
                </span>
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      {multiTeamSupported && activeTeam && !isTeamAdmin ? (
        <p className="break-words text-xs text-muted-foreground">
          {gt(
            "You are a member of {team}. Only team administrators can link hosts or manage grants for this team.",
            { team: formatTeamHostTeamLabel(activeTeam.id, activeTeam.name) },
          )}
        </p>
      ) : null}

      {enrollments !== null || teamLinks !== null || choices.size > 0 ? (
        choices.size === 0 ? (
          <p className="text-sm text-muted-foreground">
            {gt(
              "Connect to an environment with access and relay management permissions to enroll it.",
            )}
          </p>
        ) : (
          <div
            className="flex flex-wrap gap-2"
            aria-label={gt("Choose an environment")}
            role="group"
          >
            {[...choices].map(([id, label]) => (
              <Button
                key={id}
                size="sm-multiline"
                className="max-w-full min-w-0 break-all text-left"
                variant={id === environmentId ? "default" : "outline"}
                aria-pressed={id === environmentId}
                disabled={busy}
                onClick={() => void controller.select(id)}
              >
                {label}
              </Button>
            ))}
          </div>
        )
      ) : null}

      {showExpandLinkManagementToggle ? (
        <div>
          <Button
            size="sm"
            variant="outline"
            aria-expanded={linkManagementExpanded}
            onClick={() => setLinkManagementExpanded((expanded) => !expanded)}
          >
            {linkManagementExpanded
              ? gt("Hide additional team links")
              : gt("Additional team links")}
          </Button>
        </div>
      ) : null}

      {showTeamLinkSection && activeTeam ? (
        <TeamAdminLinkSection
          key={activeTeam.id}
          controller={controller}
          teamId={activeTeam.id}
          teamName={activeTeam.name}
          isTeamAdmin={isTeamAdmin}
          busy={busy}
          selectionResetCount={state.selectionResetCount}
          defaultEnrollmentId={
            installed && installed.teamId !== activeTeam.id ? installed.enrollmentId : ""
          }
          installedEnrollmentId={installed?.enrollmentId ?? null}
          hostSupportsLinkApproval={state.hostSupportsLinkApproval}
          hostCeiling={
            installed && installed.teamId !== activeTeam.id ? installed.profile : "trusted-operator"
          }
          pendingLink={pendingLink?.teamId === activeTeam.id ? pendingLink : null}
          hostApprovalInThisSession={hostLinkReview?.fromThisSession === true}
          teamLinks={teamLinks ?? []}
          enrollments={enrollments ?? []}
          selectedEnrollmentId={activeEnrollmentId}
          choices={choices}
          hosts={hosts}
        />
      ) : null}

      {environmentId !== null ? (
        <div className="space-y-3 rounded-lg border border-border p-3">
          <p className="break-all text-sm font-medium">
            {choices.get(environmentId) ?? environmentId}
          </p>
          <div className="space-y-1 text-xs text-muted-foreground" role="status">
            <p>
              {enrollments === null && teamLinks === null
                ? gt("Relay status unknown")
                : activeTeamLink
                  ? gt("Linked to {team}", { team: activeTeam?.name ?? activeTeamLink.teamId })
                  : relay?.status === "active"
                    ? gt("Relay access active")
                    : relay?.status === "pending"
                      ? gt("Relay enrollment pending")
                      : relay?.status === "disabled"
                        ? gt("Relay access disabled")
                        : gt("No relay enrollment")}
            </p>
            <p>
              {!host
                ? gt("Host status unknown")
                : installed
                  ? gt("Host linked")
                  : gt("Host unlinked")}
            </p>
            {host ? (
              <p>
                {gt("Host key fingerprint")}{" "}
                <span className="break-all font-mono">{host.hostKeyThumbprint}</span>
              </p>
            ) : null}
            {installed ? (
              <p className="break-all font-mono">
                {installed.relayIssuer} · {installed.enrollmentId}
              </p>
            ) : null}
            {host && multiTeamSupported && !state.hostSupportsLinkApproval ? (
              <p>{gt("Update this host to approve additional teams.")}</p>
            ) : null}
          </div>
          <AdminError reason={state.hostError} />

          {showHostLinkedTeams && installed ? (
            <div className="space-y-2 border-t border-border pt-3">
              <h4 className="text-sm font-medium">{gt("Linked teams on this host")}</h4>
              <p className="text-xs text-muted-foreground">
                {gt(
                  "Every linked team sees the same shared threads on this machine. Detaching an additional team takes effect immediately and ends its active sessions on this host.",
                )}
              </p>
              <ul className="divide-y divide-border">
                <li className="py-2 text-xs">
                  <p className="break-all text-sm">
                    <bdi>{teamNameForId(installed.teamId)}</bdi>{" "}
                    <span className="font-mono text-xs text-muted-foreground">
                      ({formatTeamHostShortTeamId(installed.teamId)})
                    </span>{" "}
                    · <ProfileLabel profile={installed.profile} /> · {gt("Primary team")}
                  </p>
                </li>
                {hostLinks.map((link) => (
                  <li
                    key={link.teamId}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="break-all text-sm">
                        <bdi>{link.teamName}</bdi>{" "}
                        <span className="font-mono text-xs text-muted-foreground">
                          ({formatTeamHostShortTeamId(link.teamId)})
                        </span>{" "}
                        · <ProfileLabel profile={link.profile} />
                      </p>
                      <p className="break-all font-mono text-xs text-muted-foreground">
                        {link.approvalId}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="destructive-outline"
                      disabled={busy}
                      onClick={() =>
                        void controller.detachLink(
                          link.enrollmentId,
                          link.teamId,
                          link.teamName,
                          installed.environmentId,
                        )
                      }
                    >
                      {gt("Detach team")}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {showHostLinkApproval && approved ? (
            <HostLinkApprovalSection
              key={hostLinkReview?.challengeId}
              controller={controller}
              review={hostLinkReview}
              busy={busy}
              canApproveViewer={approved.canApproveViewer}
              canApproveOperator={approved.canApproveOperator}
            />
          ) : null}

          {!review &&
          installed &&
          relay?.status === "pending" &&
          installed.enrollmentId === relay.enrollmentId ? (
            <p className="text-xs text-muted-foreground">
              {gt(
                "The host approved this enrollment. Unlink it from the host to start a new review.",
              )}
            </p>
          ) : null}
          {relay?.enrollment ? (
            <p className="text-xs text-muted-foreground">
              {gt("Profile ceiling")} · <ProfileLabel profile={relay.enrollment.profile} />
            </p>
          ) : activeTeamLink ? (
            <p className="text-xs text-muted-foreground">
              {gt("Team access ceiling")} · <ProfileLabel profile={activeTeamLink.profile} />
            </p>
          ) : null}
          {review ? (
            <Review
              key={`${review.enrollmentId}:${review.hostKeyThumbprint}`}
              controller={controller}
              review={review}
              busy={busy}
              blocked={
                !approved || (review.profile === "trusted-operator" && !approved.canApproveOperator)
              }
            />
          ) : host &&
            !installed &&
            enrollments &&
            relay?.status !== "active" &&
            state.isInstallationAdmin &&
            approved?.canApproveViewer ? (
            <EnrollmentForm
              key={environmentId}
              controller={controller}
              busy={busy}
              canApproveOperator={approved.canApproveOperator}
            />
          ) : null}
          <div className="space-y-2">
            {state.isInstallationAdmin &&
            !installationHostsDenied &&
            relay &&
            relay.status !== "disabled" &&
            (!multiTeamSupported ||
              !installationHosts?.some((item) => item.enrollmentId === relay.enrollmentId)) ? (
              multiTeamSupported ? (
                <div className="space-y-1">
                  <p className="text-xs text-muted-foreground">
                    {gt("Stops every team's access to this machine through the relay.")}
                  </p>
                  <Button
                    size="sm"
                    variant="destructive-outline"
                    disabled={busy}
                    onClick={() => void controller.disable(relay.enrollmentId, relay.revision)}
                  >
                    {gt("Disable relay access")}
                  </Button>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={busy}
                  onClick={() =>
                    void confirm(gt("Disable team access on the relay?"), () =>
                      controller.disable(relay.enrollmentId, relay.revision),
                    )
                  }
                >
                  {gt("Disable relay access")}
                </Button>
              )
            ) : null}
            {installed && approved ? (
              <div>
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={busy}
                  onClick={() =>
                    void confirm(gt("Unlink this host and end its team sessions?"), () =>
                      controller.unlink(installed.enrollmentId),
                    )
                  }
                >
                  {gt("Unlink from host")}
                </Button>
              </div>
            ) : null}
          </div>
          {multiTeamSupported && activeTeam && activeTeamLink && state.grants ? (
            <Grants
              controller={controller}
              enrollmentId={activeTeamLink.enrollmentId}
              users={teamMembers}
              onLoadUsers={() => void controller.refresh()}
              grants={state.grants}
              ceiling={activeTeamLink.profile}
              busy={busy}
              disabled={!isTeamAdmin}
            />
          ) : !multiTeamSupported &&
            relay?.status === "active" &&
            relay.enrollment &&
            state.grants ? (
            <Grants
              controller={controller}
              enrollmentId={relay.enrollmentId}
              users={users}
              onLoadUsers={onLoadUsers}
              grants={state.grants}
              ceiling={relay.enrollment.profile}
              busy={busy}
              disabled={false}
            />
          ) : null}
          <AdminError reason={state.grantError} />
        </div>
      ) : null}
    </div>
  );
}

function TeamAdminLinkSection({
  controller,
  teamId,
  teamName,
  isTeamAdmin,
  busy,
  selectionResetCount,
  defaultEnrollmentId,
  installedEnrollmentId,
  hostSupportsLinkApproval,
  hostCeiling,
  pendingLink,
  hostApprovalInThisSession,
  teamLinks,
  enrollments,
  selectedEnrollmentId,
  choices,
  hosts,
}: {
  readonly controller: TeamHostAdminController;
  readonly teamId: string;
  readonly teamName: string;
  readonly isTeamAdmin: boolean;
  readonly busy: boolean;
  readonly selectionResetCount: number;
  readonly defaultEnrollmentId: string;
  readonly installedEnrollmentId: string | null;
  readonly hostSupportsLinkApproval: boolean;
  readonly hostCeiling: TeamHostAdminProfile;
  readonly pendingLink: PendingTeamLink | null;
  readonly hostApprovalInThisSession: boolean;
  readonly teamLinks: NonNullable<AdminState["teamLinks"]>;
  readonly enrollments: NonNullable<AdminState["enrollments"]>;
  readonly selectedEnrollmentId: string | null;
  readonly choices: ReadonlyMap<EnvironmentId, string>;
  readonly hosts: ReadonlyMap<EnvironmentId, TeamHostAdminHostChoice>;
}) {
  const gt = useGT();
  const teamLabel = formatTeamHostTeamLabel(teamId, teamName);
  const enrollmentInputId = useId();
  const [draftEnrollmentId, setDraftEnrollmentId] = useState<string | null>(null);
  const [profileSelection, setProfileSelection] = useState<{
    readonly reset: number;
    readonly value: TeamHostAdminProfile;
  }>({ reset: selectionResetCount, value: "viewer" });

  const enrollmentId = draftEnrollmentId ?? defaultEnrollmentId;
  const trimmedEnrollmentId = enrollmentId.trim();
  const knownEnvironmentId =
    teamLinks.find((link) => link.enrollmentId === trimmedEnrollmentId)?.environmentId ??
    enrollments.find((item) => item.enrollmentId === trimmedEnrollmentId)?.environmentId ??
    null;
  const targetSupport = classifyLinkTargetSupport({
    enrollmentId: trimmedEnrollmentId,
    installedEnrollmentId,
    hostSupportsLinkApproval,
    knownEnvironmentId,
    hosts,
  });
  const selectedProfile =
    profileSelection.reset === selectionResetCount ? profileSelection.value : null;
  const effectiveProfile =
    selectedProfile === null
      ? null
      : hostCeiling === "viewer" && selectedProfile === "trusted-operator"
        ? null
        : selectedProfile;

  return (
    <div className="space-y-3 rounded-lg border border-border p-3">
      <h4 className="break-words text-sm font-medium">
        {gt("Hosts linked to {team}", { team: teamLabel })}
      </h4>
      {teamLinks.length > 0 ? (
        <ul className="divide-y divide-border">
          {teamLinks.map((link) => (
            <li
              key={link.enrollmentId}
              className="flex flex-wrap items-center justify-between gap-2 py-2"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="break-all text-sm">
                  {choices.get(link.environmentId) ?? link.environmentId} ·{" "}
                  <ProfileLabel profile={link.profile} />
                  {link.approvalId === null ? <> · {gt("Primary team")}</> : null}
                </p>
                <p className="break-all font-mono text-xs text-muted-foreground">
                  {link.enrollmentId}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant={selectedEnrollmentId === link.enrollmentId ? "default" : "outline"}
                  disabled={busy}
                  onClick={() =>
                    void controller.selectEnrollment(link.enrollmentId, link.environmentId)
                  }
                >
                  {gt("Manage grants")}
                </Button>
                {link.approvalId !== null ? (
                  <Button
                    size="sm"
                    variant="destructive-outline"
                    disabled={busy || !isTeamAdmin}
                    onClick={() =>
                      void controller.detachLink(
                        link.enrollmentId,
                        link.teamId,
                        teamName,
                        link.environmentId,
                      )
                    }
                  >
                    {gt("Detach team")}
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="break-words text-xs text-muted-foreground">
          {gt("No hosts are linked to {team} yet.", { team: teamLabel })}
        </p>
      )}

      {pendingLink ? (
        <div className="min-w-0 space-y-2 border-t border-border pt-3">
          <h5 className="text-sm font-medium">{gt("Waiting for host administrator approval")}</h5>
          <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt>{gt("Team")}</dt>
            <dd className="min-w-0 break-all">
              <bdi className="font-medium">{pendingLink.teamName}</bdi>{" "}
              <span className="font-mono text-muted-foreground">
                ({formatTeamHostShortTeamId(pendingLink.teamId)})
              </span>
            </dd>
            <dt>{gt("Enrollment ID")}</dt>
            <dd className="break-all font-mono">{pendingLink.enrollmentId}</dd>
            <dt>{gt("Profile ceiling")}</dt>
            <dd>
              <ProfileLabel profile={pendingLink.profile} />
            </dd>
            <dt>{gt("Challenge expires")}</dt>
            <dd>
              <time dateTime={pendingLink.challengeExpiresAt}>
                {pendingLink.challengeExpiresAt}
              </time>
            </dd>
          </dl>
          {pendingLink.hostApproved ? (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={busy || !isTeamAdmin}
                onClick={() => void controller.completeLink()}
              >
                {gt("Complete link on relay")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void controller.cancelPendingLink()}
              >
                {gt("Cancel pending link")}
              </Button>
            </div>
          ) : hostApprovalInThisSession ? (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                {gt(
                  "Review and approve this team on the connected host below, then complete the link on the relay.",
                )}
              </p>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void controller.cancelPendingLink()}
              >
                {gt("Cancel pending link")}
              </Button>
            </div>
          ) : (
            <PendingLinkHandoff
              key={pendingLink.approvalId}
              controller={controller}
              busy={busy}
              isTeamAdmin={isTeamAdmin}
            />
          )}
        </div>
      ) : (
        <form
          className="space-y-2 border-t border-border pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              !isTeamAdmin ||
              busy ||
              trimmedEnrollmentId.length === 0 ||
              effectiveProfile === null ||
              targetSupport === "unsupported"
            )
              return;
            void controller.startLink(enrollmentId, effectiveProfile);
          }}
        >
          <h5 className="break-words text-sm font-medium">
            {gt("Link an additional host to {team}", { team: teamLabel })}
          </h5>
          <label htmlFor={enrollmentInputId} className="block text-sm">
            {gt("Host enrollment ID")}
          </label>
          <Input
            id={enrollmentInputId}
            value={enrollmentId}
            onChange={(event) => setDraftEnrollmentId(event.currentTarget.value)}
            disabled={busy || !isTeamAdmin}
            spellCheck={false}
            autoCapitalize="none"
          />
          {targetSupport === "unsupported" ? (
            <p role="status" className="text-xs text-destructive">
              {gt(
                "This host does not support additional team links. Update the host before starting a link.",
              )}
            </p>
          ) : targetSupport === "unknown" ? (
            <p className="text-xs text-muted-foreground">
              {gt(
                "This host is not connected here, so its support for additional teams cannot be checked in advance. If it runs an older version, it will not be able to approve this link until updated.",
              )}
            </p>
          ) : null}
          <fieldset className="space-y-2" disabled={busy || !isTeamAdmin}>
            <legend className="mb-1 text-sm">{gt("Profile ceiling")}</legend>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant={effectiveProfile === "viewer" ? "default" : "outline"}
                aria-pressed={effectiveProfile === "viewer"}
                disabled={busy || !isTeamAdmin}
                onClick={() => setProfileSelection({ reset: selectionResetCount, value: "viewer" })}
              >
                {gt("Viewer")}
              </Button>
              <Button
                size="sm"
                variant={effectiveProfile === "trusted-operator" ? "default" : "outline"}
                aria-pressed={effectiveProfile === "trusted-operator"}
                disabled={busy || !isTeamAdmin || hostCeiling === "viewer"}
                onClick={() =>
                  setProfileSelection({ reset: selectionResetCount, value: "trusted-operator" })
                }
              >
                {gt("Trusted Operator")}
              </Button>
            </div>
            <OperatorDetail />
            <Button
              size="sm"
              type="submit"
              disabled={
                busy ||
                !isTeamAdmin ||
                trimmedEnrollmentId.length === 0 ||
                effectiveProfile === null ||
                targetSupport === "unsupported"
              }
            >
              {gt("Start link")}
            </Button>
          </fieldset>
        </form>
      )}
    </div>
  );
}

function PendingLinkHandoff({
  controller,
  busy,
  isTeamAdmin,
}: {
  readonly controller: TeamHostAdminController;
  readonly busy: boolean;
  readonly isTeamAdmin: boolean;
}) {
  const gt = useGT();
  const proofInputId = useId();
  const [proofDraft, setProofDraft] = useState("");
  const [copiedChallenge, setCopiedChallenge] = useState(false);

  const copyChallenge = () => {
    const token = controller.readPendingLinkChallenge();
    if (!token) return;
    void navigator.clipboard?.writeText(token).then(
      () => setCopiedChallenge(true),
      () => setCopiedChallenge(false),
    );
  };

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        {gt(
          "Approval must happen on the host machine by a host administrator with access and relay management permissions. Copy this challenge to the host administrator, then paste the signed proof they return.",
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={copyChallenge}>
          {copiedChallenge ? gt("Challenge copied") : gt("Copy link challenge")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void controller.cancelPendingLink()}
        >
          {gt("Cancel pending link")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {gt(
          "The challenge and proof expire at the time shown above and each work once. Closing the review clears them from the app.",
        )}
      </p>
      <label htmlFor={proofInputId} className="block text-sm">
        {gt("Host approval proof")}
      </label>
      <Textarea
        id={proofInputId}
        rows={2}
        value={proofDraft}
        onChange={(event) => setProofDraft(event.currentTarget.value)}
        disabled={busy || !isTeamAdmin}
        spellCheck={false}
        autoCapitalize="none"
      />
      <Button
        size="sm"
        disabled={busy || !isTeamAdmin || proofDraft.trim().length === 0}
        onClick={() => {
          const value = proofDraft;
          setProofDraft("");
          void controller.completeLink(value);
        }}
      >
        {gt("Complete link on relay")}
      </Button>
    </div>
  );
}

function HostLinkApprovalSection({
  controller,
  review,
  busy,
  canApproveViewer,
  canApproveOperator,
}: {
  readonly controller: TeamHostAdminController;
  readonly review: HostLinkApprovalReview | null;
  readonly busy: boolean;
  readonly canApproveViewer: boolean;
  readonly canApproveOperator: boolean;
}) {
  const gt = useGT();
  const challengeInputId = useId();
  const [challengeDraft, setChallengeDraft] = useState("");
  const [copiedProof, setCopiedProof] = useState(false);

  const copyProof = () => {
    const token = controller.readHostApprovalProof();
    if (!token) return;
    void navigator.clipboard?.writeText(token).then(
      () => setCopiedProof(true),
      () => setCopiedProof(false),
    );
  };

  if (review) {
    const blocked =
      !canApproveViewer || (review.profile === "trusted-operator" && !canApproveOperator);
    const shortTeamId = formatTeamHostShortTeamId(review.teamId);
    const summaryParts = splitTeamHostVisibilitySummary(review.visibility.summary, review.teamName);
    return (
      <div className="min-w-0 space-y-2 border-t border-border pt-3">
        <h4 className="text-sm font-medium">{gt("Approve additional team on this host")}</h4>
        <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt>{gt("Team")}</dt>
          <dd className="min-w-0 break-all">
            <bdi className="font-medium">{review.teamName}</bdi>{" "}
            <span className="font-mono text-muted-foreground">({shortTeamId})</span>
          </dd>
          <dt>{gt("Profile ceiling")}</dt>
          <dd>
            <ProfileLabel profile={review.profile} />
          </dd>
          <dt>{gt("Enrollment ID")}</dt>
          <dd className="break-all font-mono">{review.enrollmentId}</dd>
          <dt>{gt("Approval ID")}</dt>
          <dd className="break-all font-mono">{review.approvalId}</dd>
          <dt>{gt("Challenge expires")}</dt>
          <dd>
            <time dateTime={review.challengeExpiresAt}>{review.challengeExpiresAt}</time>
          </dd>
        </dl>
        <p
          role="note"
          className="rounded-md border border-border p-2 text-xs text-foreground break-words"
        >
          {summaryParts ? (
            <>
              {summaryParts.before}
              <bdi className="break-all">{summaryParts.name}</bdi>
              {summaryParts.after}
            </>
          ) : (
            review.visibility.summary
          )}
        </p>
        {review.approvedProofReady ? (
          <div className="space-y-2">
            <p role="status" className="break-words text-xs text-muted-foreground">
              {review.fromThisSession
                ? gt(
                    "Approved {team} ({teamId}) on this host. Complete the link on the relay above.",
                    {
                      team: isolateBidiText(review.teamName),
                      teamId: shortTeamId,
                    },
                  )
                : gt(
                    "Approved {team} ({teamId}) on this host. Send this signed proof to the initiating team administrator to complete the link on the relay.",
                    {
                      team: isolateBidiText(review.teamName),
                      teamId: shortTeamId,
                    },
                  )}
            </p>
            <div className="flex flex-wrap gap-2">
              {!review.fromThisSession ? (
                <Button size="sm" variant="outline" disabled={busy} onClick={copyProof}>
                  {copiedProof ? gt("Proof copied") : gt("Copy host approval proof")}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={controller.clearHostLinkReview}
              >
                {gt("Clear proof")}
              </Button>
            </div>
            {!review.fromThisSession ? (
              <p className="text-xs text-muted-foreground">
                {gt(
                  "The challenge and proof expire at the time shown above and each work once. Closing the review clears them from the app.",
                )}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy || blocked}
              onClick={() =>
                void controller.approveLinkOnHost({
                  approvalId: review.approvalId,
                  challengeId: review.challengeId,
                })
              }
            >
              {gt("Approve access")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={controller.clearHostLinkReview}
            >
              {gt("Cancel")}
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <form
      className="space-y-2 border-t border-border pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !canApproveViewer || challengeDraft.trim().length === 0) return;
        const value = challengeDraft;
        setChallengeDraft("");
        void controller.reviewLinkChallenge(value);
      }}
    >
      <h4 className="text-sm font-medium">{gt("Approve an additional team")}</h4>
      <p className="text-xs text-muted-foreground">
        {gt(
          "Paste a link challenge from another team administrator to review the team name, ceiling, and shared thread visibility before approving.",
        )}
      </p>
      <label htmlFor={challengeInputId} className="block text-sm">
        {gt("Team link challenge")}
      </label>
      <Textarea
        id={challengeInputId}
        rows={2}
        value={challengeDraft}
        onChange={(event) => setChallengeDraft(event.currentTarget.value)}
        disabled={busy || !canApproveViewer}
        spellCheck={false}
        autoCapitalize="none"
      />
      <Button
        size="sm"
        type="submit"
        disabled={busy || !canApproveViewer || challengeDraft.trim().length === 0}
      >
        {gt("Review link challenge")}
      </Button>
    </form>
  );
}

export function DetachResultBanner({
  result,
  onDismiss,
}: {
  readonly result: TeamHostDetachOutcome;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const bothDetached = result.relay === "detached" && result.host === "detached";
  const bothFailed = result.relay === "failed" && result.host === "failed";
  const isAlert = !bothDetached;

  const team = formatTeamHostTeamLabel(result.teamId, result.teamName);
  const summary = bothDetached
    ? gt("Detached {team} on both the relay and the host.", { team })
    : bothFailed
      ? gt("Could not detach {team}. Refresh the status before trying again.", {
          team,
        })
      : gt("Partial detach for {team}.", { team });

  const relayStatus =
    result.relay === "detached"
      ? gt("Relay: stopped new access.")
      : result.relay === "failed"
        ? result.relayError === "sessionExpired"
          ? gt(
              "Relay: failed because your WS Connect session ended. Sign in again to detach on the relay.",
            )
          : gt("Relay: failed. Retry on the relay to stop new access.")
        : gt("Relay: not detached from here. A team administrator must also detach on the relay.");

  const hostStatus =
    result.host === "detached"
      ? gt("Host: stopped and ended active sessions.")
      : result.host === "failed"
        ? gt("Host: failed. Active sessions may continue until their lease expires.")
        : gt(
            "Host: not reachable from here. Detach on the host to end active sessions immediately.",
          );

  return (
    <div className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border p-2">
      <div
        role={isAlert ? "alert" : "status"}
        className={
          isAlert
            ? "min-w-0 space-y-1 text-xs text-destructive"
            : "min-w-0 space-y-1 text-xs text-muted-foreground"
        }
      >
        <p className="font-medium break-words">{summary}</p>
        <p>{relayStatus}</p>
        <p>{hostStatus}</p>
      </div>
      <Button size="sm" variant="outline" onClick={onDismiss}>
        {gt("Dismiss")}
      </Button>
    </div>
  );
}

function DisableResultBanner({
  result,
  choices,
  onDismiss,
}: {
  readonly result: TeamHostDisableOutcome;
  readonly choices: ReadonlyMap<EnvironmentId, string>;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const host = choices.get(result.environmentId) ?? result.environmentId;
  const isAlert = result.status !== "disabled";
  const message =
    result.status === "disabled"
      ? gt("Disabled relay access for {host}. New relay access is stopped for every team.", {
          host,
        })
      : result.status === "staleVersion"
        ? result.listReloaded
          ? gt(
              "Could not disable {host} because its enrollment changed. The host list has been reloaded. Review the current state before trying again.",
              { host },
            )
          : gt(
              "Could not disable {host} because its enrollment changed. The host list could not be reloaded. Refresh to try again.",
              { host },
            )
        : result.status === "permissionDenied"
          ? gt(
              "Could not disable {host} because you no longer have installation administrator access.",
              { host },
            )
          : result.error === "notFound"
            ? gt(
                "Could not disable {host} because that enrollment is no longer present. The host list has been reloaded.",
                { host },
              )
            : gt("Could not disable {host}. Check the current status before trying again.", {
                host,
              });

  return (
    <div className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border p-2">
      <p
        role={isAlert ? "alert" : "status"}
        className={
          isAlert
            ? "min-w-0 break-words text-xs text-destructive"
            : "min-w-0 break-words text-xs text-muted-foreground"
        }
      >
        {message}
      </p>
      <Button size="sm" variant="outline" onClick={onDismiss}>
        {gt("Dismiss")}
      </Button>
    </div>
  );
}

function InstallationHostsSection({
  controller,
  hosts,
  nextCursor,
  error,
  isInstallationAdmin,
  installationHostsDenied,
  busy,
  choices,
}: {
  readonly controller: TeamHostAdminController;
  readonly hosts: ReadonlyArray<TeamHostAdminHost> | null;
  readonly nextCursor: string | null;
  readonly error: TeamHostAdminErrorReason | null;
  readonly isInstallationAdmin: boolean;
  readonly installationHostsDenied: boolean;
  readonly busy: boolean;
  readonly choices: ReadonlyMap<EnvironmentId, string>;
}) {
  const gt = useGT();
  return (
    <div className="min-w-0 space-y-3 rounded-lg border border-border p-3">
      <h4 className="text-sm font-medium">{gt("Hosts in this installation")}</h4>
      <AdminError reason={error} />
      {hosts !== null ? (
        hosts.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {gt("No hosts are currently enrolled in this installation.")}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {hosts.map((item) => {
              const { anchor, extraLinks } = splitInstallationHostTeams(item);
              const hostLabel = choices.get(item.environmentId);
              const showRawEnvId = hostLabel !== undefined && hostLabel !== item.environmentId;
              const statusLabel =
                item.status === "active"
                  ? gt("Active")
                  : item.status === "pending"
                    ? gt("Pending")
                    : gt("Disabled");
              const canDisable = canDisableInstallationHost(
                item,
                isInstallationAdmin,
                installationHostsDenied,
              );
              return (
                <li key={item.enrollmentId} className="space-y-2 py-2.5 first:pt-0 last:pb-0">
                  <div className="min-w-0 space-y-0.5">
                    <p className="break-all text-sm font-medium">
                      {hostLabel ?? item.environmentId} · {statusLabel}
                    </p>
                    <p className="break-all font-mono text-xs text-muted-foreground">
                      {showRawEnvId ? `${item.environmentId} · ` : ""}
                      {item.enrollmentId}
                    </p>
                    <p className="break-words text-xs text-muted-foreground">
                      {gt("Primary team")}: <bdi className="text-foreground">{anchor.name}</bdi>{" "}
                      <span className="font-mono">
                        ({formatTeamHostShortTeamId(anchor.teamId)})
                      </span>
                      {anchor.archived ? <> · {gt("Archived")}</> : null}
                    </p>
                    {extraLinks.length > 0 ? (
                      <p className="break-words text-xs text-muted-foreground">
                        {gt("Linked teams")}:{" "}
                        {extraLinks.map((link, index) => (
                          <span key={link.teamId}>
                            {index > 0 ? ", " : null}
                            <bdi className="text-foreground">{link.name}</bdi>{" "}
                            <span className="font-mono">
                              ({formatTeamHostShortTeamId(link.teamId)})
                            </span>
                            {link.archived ? <> · {gt("Archived")}</> : null}
                          </span>
                        ))}
                      </p>
                    ) : null}
                  </div>
                  {canDisable ? (
                    <div className="space-y-1">
                      <p className="text-xs text-muted-foreground">
                        {gt("Stops every team's access to this machine through the relay.")}
                      </p>
                      <Button
                        size="sm"
                        variant="destructive-outline"
                        disabled={busy}
                        onClick={() => void controller.disable(item.enrollmentId, item.revision)}
                      >
                        {gt("Disable relay access")}
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )
      ) : null}
      {nextCursor !== null ? (
        <div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void controller.loadMoreInstallationHosts()}
          >
            {gt("Load more hosts")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function EnrollmentForm({
  controller,
  busy,
  canApproveOperator,
}: {
  readonly controller: TeamHostAdminController;
  readonly busy: boolean;
  readonly canApproveOperator: boolean;
}) {
  const gt = useGT();
  const originsId = useId();
  const [origins, setOrigins] = useState("");
  const [selectedProfile, setProfile] = useState<TeamHostAdminProfile>("viewer");
  const profile = canApproveOperator ? selectedProfile : "viewer";
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        void controller.begin(origins, profile);
      }}
    >
      <label htmlFor={originsId} className="block text-sm">
        {gt("Approved HTTPS origins")}
      </label>
      <Textarea
        id={originsId}
        rows={2}
        value={origins}
        onChange={(event) => setOrigins(event.currentTarget.value)}
        required
        disabled={busy}
        spellCheck={false}
        autoCapitalize="none"
      />
      <p className="text-xs text-muted-foreground">
        {gt(
          "Enter up to eight HTTPS origins, one per line in connection order. Use the exact origin without a trailing slash.",
        )}
      </p>
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="mb-1 text-sm">{gt("Profile ceiling")}</legend>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant={profile === "viewer" ? "default" : "outline"}
            aria-pressed={profile === "viewer"}
            onClick={() => setProfile("viewer")}
          >
            {gt("Viewer")}
          </Button>
          <Button
            size="sm"
            variant={profile === "trusted-operator" ? "default" : "outline"}
            disabled={!canApproveOperator}
            aria-pressed={profile === "trusted-operator"}
            onClick={() => setProfile("trusted-operator")}
          >
            {gt("Trusted Operator")}
          </Button>
        </div>
        <OperatorDetail />
        <Button size="sm" type="submit" disabled={origins.trim().length === 0}>
          {gt("Create enrollment challenge")}
        </Button>
      </fieldset>
    </form>
  );
}

function Review({
  controller,
  review,
  busy,
  blocked,
}: {
  readonly controller: TeamHostAdminController;
  readonly review: NonNullable<AdminState["review"]>;
  readonly busy: boolean;
  readonly blocked: boolean;
}) {
  const gt = useGT();
  const [fingerprintConfirmed, setFingerprintConfirmed] = useState(false);
  return (
    <div className="min-w-0 space-y-2 border-t border-border pt-3">
      <h4 className="text-sm font-medium">
        {review.hostAccepted ? gt("Review host acceptance") : gt("Review relay trust")}
      </h4>
      <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
        <dt>{gt("Environment ID")}</dt>
        <dd className="break-all font-mono">{review.environmentId}</dd>
        <dt>{gt("Enrollment ID")}</dt>
        <dd className="break-all font-mono">{review.enrollmentId}</dd>
        {!review.hostAccepted ? (
          <>
            <dt>{gt("Challenge expires")}</dt>
            <dd>
              <time dateTime={review.challengeExpiresAt}>{review.challengeExpiresAt}</time>
            </dd>
          </>
        ) : null}
        <dt>{gt("Relay issuer")}</dt>
        <dd className="break-all font-mono">{review.relayIssuer}</dd>
        <dt>{gt("Relay key fingerprint")}</dt>
        <dd className="break-all font-mono">{review.relayKeyThumbprint}</dd>
        <dt>{gt("Host key fingerprint")}</dt>
        <dd className="break-all font-mono">{review.hostKeyThumbprint}</dd>
        <dt>{gt("Approved HTTPS origins")}</dt>
        <dd className="break-all font-mono">
          {review.origins.map((origin) => (
            <div key={origin}>{origin}</div>
          ))}
        </dd>
        <dt>{gt("Profile ceiling")}</dt>
        <dd>
          <ProfileLabel profile={review.profile} />
        </dd>
      </dl>
      {review.profile === "trusted-operator" ? <OperatorDetail /> : null}
      {review.hostAccepted ? (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={fingerprintConfirmed} onCheckedChange={setFingerprintConfirmed} />
          <span>{gt("I compared this fingerprint with the one shown on the host.")}</span>
        </label>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={busy || blocked || (review.hostAccepted && !fingerprintConfirmed)}
          onClick={() =>
            void (review.hostAccepted
              ? controller.complete(fingerprintConfirmed ? review.hostKeyThumbprint : "")
              : controller.accept())
          }
        >
          {review.hostAccepted ? gt("Complete relay enrollment") : gt("Approve on host")}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={controller.cancelReview}>
          {gt("Cancel review")}
        </Button>
      </div>
    </div>
  );
}

function Grants({
  controller,
  enrollmentId,
  users,
  onLoadUsers,
  grants,
  ceiling,
  busy,
  disabled,
}: {
  readonly controller: TeamHostAdminController;
  readonly enrollmentId: string;
  readonly users: ReadonlyArray<TeamHostGrantTarget & { readonly username: string }> | null;
  readonly onLoadUsers: () => void;
  readonly grants: NonNullable<AdminState["grants"]>;
  readonly ceiling: TeamHostAdminProfile;
  readonly busy: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <h4 className="text-sm font-medium">{gt("Member grants")}</h4>
      {ceiling === "trusted-operator" ? <OperatorDetail /> : null}
      {users === null ? (
        <Button size="sm" variant="outline" disabled={busy || disabled} onClick={onLoadUsers}>
          {gt("Load users")}
        </Button>
      ) : (
        <ul className="divide-y divide-border">
          {users.map((user) => {
            const grant = grants.find((item) => item.accountId === user.userId);
            const profile = grant?.enabled ? grant.profile : null;
            return (
              <li key={user.userId} className="space-y-2 py-2">
                <p className="break-all text-sm">
                  {user.username} · {profile ? <ProfileLabel profile={profile} /> : gt("No grant")}
                  {!user.enabled ? <> · {gt("Disabled")}</> : null}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || disabled || !user.enabled || profile === "viewer"}
                    onClick={() =>
                      void controller.setGrant(enrollmentId, user, grant?.version ?? 0, "viewer")
                    }
                  >
                    {gt("Grant Viewer")}
                  </Button>
                  {ceiling === "trusted-operator" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || disabled || !user.enabled || profile === "trusted-operator"}
                      onClick={() =>
                        void controller.setGrant(
                          enrollmentId,
                          user,
                          grant?.version ?? 0,
                          "trusted-operator",
                        )
                      }
                    >
                      {gt("Grant Trusted Operator")}
                    </Button>
                  ) : null}
                  {profile ? (
                    <Button
                      size="sm"
                      variant="destructive-outline"
                      disabled={busy || disabled}
                      onClick={() =>
                        void controller.setGrant(enrollmentId, user, grant?.version ?? 0, null)
                      }
                    >
                      {gt("Revoke grant")}
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function ProfileLabel({ profile }: { readonly profile: TeamHostAdminProfile }) {
  const gt = useGT();
  return profile === "viewer" ? gt("Viewer") : gt("Trusted Operator");
}

function OperatorDetail() {
  const gt = useGT();
  return (
    <p className="text-xs text-muted-foreground">
      {gt(
        "Trusted Operators can run agents with the authority of the account that runs the T3 host.",
      )}
    </p>
  );
}

function AdminError({ reason }: { readonly reason: TeamHostAdminErrorReason | null }) {
  const gt = useGT();
  if (!reason) return null;
  const messages = {
    scopeChanged: gt("The account or host connection changed. Refresh and start a new review."),
    sessionExpired: gt("Your WS Connect session ended. Sign in again."),
    hostAdminRequired: gt(
      "Host status requires a connected session with access and relay management permissions.",
    ),
    unsupportedHost: gt("This environment does not support the requested team host feature."),
    invalidOrigins: gt("Enter distinct, canonical HTTPS origins."),
    invalidRequest: gt(
      "The relay rejected the request format or timed out reading it. Check your input and try again.",
    ),
    invalidChallenge: gt(
      "The link challenge is invalid or does not match this host. Start a new challenge.",
    ),
    reviewMismatch: gt("The returned enrollment differs from the review. Refresh both statuses."),
    linkProofInvalid: gt(
      "The host approval proof did not match the pending challenge. Refresh and start a new challenge.",
    ),
    staleVersion: gt(
      "The enrollment or grant changed, or the challenge expired. Review the current status.",
    ),
    profileForbidden: gt(
      "That access level exceeds the host ceiling. Choose an allowed level and try again.",
    ),
    notFound: gt("The requested team, host, or account is no longer available."),
    permissionDenied: gt("The server denied the requested team host action."),
    unavailable: gt(
      "The request could not be confirmed. Check the current status before retrying.",
    ),
  } satisfies Record<TeamHostAdminErrorReason, string>;
  return (
    <p role="alert" className="text-sm text-destructive">
      {messages[reason]}
    </p>
  );
}
