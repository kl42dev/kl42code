import {
  canDisableInstallationHost,
  classifyLinkTargetSupport,
  deriveTeamHostLinkPanelVisibility,
  formatTeamHostShortTeamId,
  isolateTeamDisplayName,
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
import type { EnvironmentId } from "@t3tools/contracts";
import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Alert, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";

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

  const confirm = (message: string, label: string, action: () => Promise<void>) =>
    Alert.alert(message, undefined, [
      { text: gt("Cancel"), style: "cancel" },
      { text: label, style: "destructive", onPress: () => void action() },
    ]);

  const teamNameForId = (teamId: string) =>
    teams?.find((team) => team.id === teamId)?.name ??
    installationHosts?.find((entry) => entry.anchorTeam.teamId === teamId)?.anchorTeam.name ??
    teamId;

  const showInstallationHosts = shouldShowInstallationHostsSection(state);

  return (
    <View className="gap-3 border-t border-border-subtle pt-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-sm font-t3-semibold text-foreground">
          {gt("Manage team servers")}
        </Text>
        <Button
          size="compact"
          disabled={busy}
          onPress={() => void controller.refresh()}
          label={
            enrollments === null && teams === null && installationHosts === null
              ? gt("Load team server settings")
              : gt("Refresh team server settings")
          }
        />
      </View>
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
        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">{gt("Team")}</Text>
          <View className="flex-row flex-wrap gap-2">
            {teams.map((team) => {
              const hasDuplicateName = teams.some(
                (other) => other.id !== team.id && other.name === team.name,
              );
              const nameLabel = hasDuplicateName
                ? `${isolateTeamDisplayName(team.name)} (${formatTeamHostShortTeamId(team.id)})`
                : isolateTeamDisplayName(team.name);
              return (
                <Button
                  key={team.id}
                  size="compact"
                  tone={team.id === selectedTeamId ? "primary" : "secondary"}
                  label={`${nameLabel} · ${team.role === "admin" ? gt("Team admin") : gt("Member")}`}
                  disabled={busy}
                  onPress={() => void controller.selectTeam(team.id)}
                />
              );
            })}
          </View>
        </View>
      ) : null}

      {multiTeamSupported && activeTeam && !isTeamAdmin ? (
        <Text className="text-xs text-foreground-muted">
          {gt(
            "You are a member of {team}. Only team administrators can link hosts or manage grants for this team.",
            { team: isolateTeamDisplayName(activeTeam.name) },
          )}
        </Text>
      ) : null}

      {enrollments !== null || teamLinks !== null || choices.size > 0 ? (
        choices.size === 0 ? (
          <Text className="text-sm text-foreground-muted">
            {gt(
              "Connect to an environment with access and relay management permissions to enroll it.",
            )}
          </Text>
        ) : (
          <View className="flex-row flex-wrap gap-2">
            {[...choices].map(([id, label]) => (
              <Button
                key={id}
                size="compact"
                tone={id === environmentId ? "primary" : "secondary"}
                label={label}
                disabled={busy}
                onPress={() => void controller.select(id)}
              />
            ))}
          </View>
        )
      ) : null}

      {showExpandLinkManagementToggle ? (
        <View className="flex-row">
          <Button
            size="compact"
            label={
              linkManagementExpanded
                ? gt("Hide additional team links")
                : gt("Additional team links")
            }
            onPress={() => setLinkManagementExpanded((expanded) => !expanded)}
          />
        </View>
      ) : null}

      {showTeamLinkSection && activeTeam ? (
        <TeamAdminLinkSection
          key={activeTeam.id}
          controller={controller}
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
        <View className="gap-3 rounded-xl border border-border-subtle p-3">
          <Text className="text-sm font-t3-semibold text-foreground">
            {choices.get(environmentId) ?? environmentId}
          </Text>
          <View accessibilityLiveRegion="polite" className="gap-1">
            <Text className="text-xs text-foreground-muted">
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
            </Text>
            <Text className="text-xs text-foreground-muted">
              {!host
                ? gt("Host status unknown")
                : installed
                  ? gt("Host linked")
                  : gt("Host unlinked")}
            </Text>
            {installed ? (
              <Text selectable className="text-xs text-foreground-muted">
                {installed.relayIssuer} · {installed.enrollmentId}
              </Text>
            ) : null}
            {host && multiTeamSupported && !state.hostSupportsLinkApproval ? (
              <Text className="text-xs text-foreground-muted">
                {gt("Update this host to approve additional teams.")}
              </Text>
            ) : null}
          </View>
          <AdminError reason={state.hostError} />
          {host ? (
            <View className="gap-0.5">
              <Text className="text-xs text-foreground-muted">{gt("Host key fingerprint")}</Text>
              <Text selectable className="text-sm text-foreground">
                {host.hostKeyThumbprint}
              </Text>
            </View>
          ) : null}

          {showHostLinkedTeams && installed ? (
            <View className="gap-2 border-t border-border-subtle pt-3">
              <Text className="text-sm font-t3-semibold text-foreground">
                {gt("Linked teams on this host")}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {gt(
                  "Every linked team sees the same shared threads on this machine. Detaching an additional team takes effect immediately and ends its active sessions on this host.",
                )}
              </Text>
              <View className="gap-1 border-b border-border-subtle pb-2">
                <Text className="text-sm text-foreground">
                  {isolateTeamDisplayName(teamNameForId(installed.teamId))} (
                  {formatTeamHostShortTeamId(installed.teamId)}) ·{" "}
                  <ProfileLabel profile={installed.profile} /> · {gt("Primary team")}
                </Text>
              </View>
              {hostLinks.map((link) => (
                <View key={link.teamId} className="gap-2 border-b border-border-subtle pb-2">
                  <Text className="text-sm text-foreground">
                    {isolateTeamDisplayName(link.teamName)} (
                    {formatTeamHostShortTeamId(link.teamId)}) ·{" "}
                    <ProfileLabel profile={link.profile} />
                  </Text>
                  <Text selectable className="text-xs text-foreground-muted">
                    {link.approvalId}
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    <Button
                      size="compact"
                      tone="danger"
                      disabled={busy}
                      label={gt("Detach team")}
                      onPress={() =>
                        void controller.detachLink(
                          link.enrollmentId,
                          link.teamId,
                          link.teamName,
                          installed.environmentId,
                        )
                      }
                    />
                  </View>
                </View>
              ))}
            </View>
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
            <Text className="text-xs text-foreground-muted">
              {gt(
                "The host approved this enrollment. Unlink it from the host to start a new review.",
              )}
            </Text>
          ) : null}
          {relay?.enrollment ? (
            <Text className="text-xs text-foreground-muted">
              {gt("Profile ceiling")} · <ProfileLabel profile={relay.enrollment.profile} />
            </Text>
          ) : activeTeamLink ? (
            <Text className="text-xs text-foreground-muted">
              {gt("Team access ceiling")} · <ProfileLabel profile={activeTeamLink.profile} />
            </Text>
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
          <View className="gap-2">
            {state.isInstallationAdmin &&
            !installationHostsDenied &&
            relay &&
            relay.status !== "disabled" &&
            (!multiTeamSupported ||
              !installationHosts?.some((item) => item.enrollmentId === relay.enrollmentId)) ? (
              multiTeamSupported ? (
                <View className="gap-1">
                  <Text className="text-xs text-foreground-muted">
                    {gt("Stops every team's access to this machine through the relay.")}
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    <Button
                      size="compact"
                      tone="danger"
                      disabled={busy}
                      label={gt("Disable relay access")}
                      onPress={() => void controller.disable(relay.enrollmentId, relay.revision)}
                    />
                  </View>
                </View>
              ) : (
                <View className="flex-row flex-wrap gap-2">
                  <Button
                    size="compact"
                    tone="danger"
                    disabled={busy}
                    label={gt("Disable relay access")}
                    onPress={() =>
                      confirm(
                        gt("Disable team access on the relay?"),
                        gt("Disable relay access"),
                        () => controller.disable(relay.enrollmentId, relay.revision),
                      )
                    }
                  />
                </View>
              )
            ) : null}
            {installed && approved ? (
              <View className="flex-row flex-wrap gap-2">
                <Button
                  size="compact"
                  tone="danger"
                  disabled={busy}
                  label={gt("Unlink from host")}
                  onPress={() =>
                    confirm(
                      gt("Unlink this host and end its team sessions?"),
                      gt("Unlink from host"),
                      () => controller.unlink(installed.enrollmentId),
                    )
                  }
                />
              </View>
            ) : null}
          </View>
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
        </View>
      ) : null}
    </View>
  );
}

function TeamAdminLinkSection({
  controller,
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
    <View className="gap-3 rounded-xl border border-border-subtle p-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {gt("Hosts linked to {team}", { team: isolateTeamDisplayName(teamName) })}
      </Text>
      {teamLinks.length > 0 ? (
        teamLinks.map((link) => (
          <View key={link.enrollmentId} className="gap-2 border-b border-border-subtle pb-2">
            <Text className="text-sm text-foreground">
              {choices.get(link.environmentId) ?? link.environmentId} ·{" "}
              <ProfileLabel profile={link.profile} />
              {link.approvalId === null ? <> · {gt("Primary team")}</> : null}
            </Text>
            <Text selectable className="text-xs text-foreground-muted">
              {link.enrollmentId}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              <Button
                size="compact"
                tone={selectedEnrollmentId === link.enrollmentId ? "primary" : "secondary"}
                disabled={busy}
                label={gt("Manage grants")}
                onPress={() =>
                  void controller.selectEnrollment(link.enrollmentId, link.environmentId)
                }
              />
              {link.approvalId !== null ? (
                <Button
                  size="compact"
                  tone="danger"
                  disabled={busy || !isTeamAdmin}
                  label={gt("Detach team")}
                  onPress={() =>
                    void controller.detachLink(
                      link.enrollmentId,
                      link.teamId,
                      teamName,
                      link.environmentId,
                    )
                  }
                />
              ) : null}
            </View>
          </View>
        ))
      ) : (
        <Text className="text-xs text-foreground-muted">
          {gt("No hosts are linked to {team} yet.", { team: isolateTeamDisplayName(teamName) })}
        </Text>
      )}

      {pendingLink ? (
        <View className="gap-2 border-t border-border-subtle pt-3">
          <Text className="text-sm font-t3-semibold text-foreground">
            {gt("Waiting for host administrator approval")}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt("Team")}: {isolateTeamDisplayName(pendingLink.teamName)} (
            {formatTeamHostShortTeamId(pendingLink.teamId)})
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Enrollment ID")}: {pendingLink.enrollmentId}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt("Profile ceiling")}: <ProfileLabel profile={pendingLink.profile} />
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt("Challenge expires")}: {pendingLink.challengeExpiresAt}
          </Text>
          {pendingLink.hostApproved ? (
            <View className="flex-row flex-wrap gap-2">
              <Button
                size="compact"
                tone="primary"
                disabled={busy || !isTeamAdmin}
                label={gt("Complete link on relay")}
                onPress={() => void controller.completeLink()}
              />
              <Button
                size="compact"
                disabled={busy}
                label={gt("Cancel pending link")}
                onPress={() => void controller.cancelPendingLink()}
              />
            </View>
          ) : hostApprovalInThisSession ? (
            <View className="gap-2">
              <Text className="text-xs text-foreground-muted">
                {gt(
                  "Review and approve this team on the connected host below, then complete the link on the relay.",
                )}
              </Text>
              <Button
                size="compact"
                disabled={busy}
                label={gt("Cancel pending link")}
                onPress={() => void controller.cancelPendingLink()}
              />
            </View>
          ) : (
            <PendingLinkHandoff
              key={pendingLink.approvalId}
              controller={controller}
              busy={busy}
              isTeamAdmin={isTeamAdmin}
            />
          )}
        </View>
      ) : (
        <View className="gap-2 border-t border-border-subtle pt-3">
          <Text className="text-sm font-t3-semibold text-foreground">
            {gt("Link an additional host to {team}", { team: isolateTeamDisplayName(teamName) })}
          </Text>
          <Text className="text-sm text-foreground">{gt("Host enrollment ID")}</Text>
          <AppTextInput
            accessibilityLabel={gt("Host enrollment ID")}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
            value={enrollmentId}
            onChangeText={setDraftEnrollmentId}
            editable={!busy && isTeamAdmin}
          />
          {targetSupport === "unsupported" ? (
            <Text accessibilityLiveRegion="polite" className="text-xs text-danger-foreground">
              {gt(
                "This host does not support additional team links. Update the host before starting a link.",
              )}
            </Text>
          ) : targetSupport === "unknown" ? (
            <Text className="text-xs text-foreground-muted">
              {gt(
                "This host is not connected here, so its support for additional teams cannot be checked in advance. If it runs an older version, it will not be able to approve this link until updated.",
              )}
            </Text>
          ) : null}
          <Text className="text-sm text-foreground">{gt("Profile ceiling")}</Text>
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone={effectiveProfile === "viewer" ? "primary" : "secondary"}
              disabled={busy || !isTeamAdmin}
              label={gt("Viewer")}
              onPress={() => setProfileSelection({ reset: selectionResetCount, value: "viewer" })}
            />
            <Button
              size="compact"
              tone={effectiveProfile === "trusted-operator" ? "primary" : "secondary"}
              disabled={busy || !isTeamAdmin || hostCeiling === "viewer"}
              label={gt("Trusted Operator")}
              onPress={() =>
                setProfileSelection({ reset: selectionResetCount, value: "trusted-operator" })
              }
            />
          </View>
          <OperatorDetail />
          <Button
            size="compact"
            tone="primary"
            disabled={
              busy ||
              !isTeamAdmin ||
              trimmedEnrollmentId.length === 0 ||
              effectiveProfile === null ||
              targetSupport === "unsupported"
            }
            label={gt("Start link")}
            onPress={() => {
              if (effectiveProfile !== null && targetSupport !== "unsupported") {
                void controller.startLink(enrollmentId, effectiveProfile);
              }
            }}
          />
        </View>
      )}
    </View>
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
  const [proofDraft, setProofDraft] = useState("");
  const [copiedChallenge, setCopiedChallenge] = useState(false);

  const copyChallenge = () => {
    const token = controller.readPendingLinkChallenge();
    if (!token) return;
    copyTextWithHaptic(token);
    setCopiedChallenge(true);
  };

  return (
    <View className="gap-2">
      <Text className="text-xs text-foreground-muted">
        {gt(
          "Approval must happen on the host machine by a host administrator with access and relay management permissions. Copy this challenge to the host administrator, then paste the signed proof they return.",
        )}
      </Text>
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          disabled={busy}
          label={copiedChallenge ? gt("Challenge copied") : gt("Copy link challenge")}
          onPress={copyChallenge}
        />
        <Button
          size="compact"
          disabled={busy}
          label={gt("Cancel pending link")}
          onPress={() => void controller.cancelPendingLink()}
        />
      </View>
      <Text className="text-xs text-foreground-muted">
        {gt(
          "The challenge and proof expire at the time shown above and each work once. Closing the review clears them from the app.",
        )}
      </Text>
      <Text className="text-sm text-foreground">{gt("Host approval proof")}</Text>
      <AppTextInput
        accessibilityLabel={gt("Host approval proof")}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        className="min-h-16 rounded-xl bg-card px-3 py-2 text-base text-foreground"
        value={proofDraft}
        onChangeText={setProofDraft}
        editable={!busy && isTeamAdmin}
      />
      <Button
        size="compact"
        tone="primary"
        disabled={busy || !isTeamAdmin || proofDraft.trim().length === 0}
        label={gt("Complete link on relay")}
        onPress={() => {
          const value = proofDraft;
          setProofDraft("");
          void controller.completeLink(value);
        }}
      />
    </View>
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
  const [challengeDraft, setChallengeDraft] = useState("");
  const [copiedProof, setCopiedProof] = useState(false);

  const copyProof = () => {
    const token = controller.readHostApprovalProof();
    if (!token) return;
    copyTextWithHaptic(token);
    setCopiedProof(true);
  };

  if (review) {
    const blocked =
      !canApproveViewer || (review.profile === "trusted-operator" && !canApproveOperator);
    const shortTeamId = formatTeamHostShortTeamId(review.teamId);
    const summaryParts = splitTeamHostVisibilitySummary(review.visibility.summary, review.teamName);
    const summaryText = summaryParts
      ? `${summaryParts.before}${isolateTeamDisplayName(summaryParts.name)}${summaryParts.after}`
      : review.visibility.summary;
    return (
      <View className="gap-2 border-t border-border-subtle pt-3">
        <Text className="text-sm font-t3-semibold text-foreground">
          {gt("Approve additional team on this host")}
        </Text>
        <View className="gap-0.5">
          <Text className="text-xs text-foreground-muted">{gt("Team")}</Text>
          <Text className="text-sm font-t3-semibold text-foreground">
            {isolateTeamDisplayName(review.teamName)} ({shortTeamId})
          </Text>
        </View>
        <View className="gap-0.5">
          <Text className="text-xs text-foreground-muted">{gt("Profile ceiling")}</Text>
          <Text className="text-sm text-foreground">
            <ProfileLabel profile={review.profile} />
          </Text>
        </View>
        <View className="gap-0.5">
          <Text className="text-xs text-foreground-muted">{gt("Enrollment ID")}</Text>
          <Text selectable className="text-xs text-foreground">
            {review.enrollmentId}
          </Text>
        </View>
        <View className="gap-0.5">
          <Text className="text-xs text-foreground-muted">{gt("Approval ID")}</Text>
          <Text selectable className="text-xs text-foreground">
            {review.approvalId}
          </Text>
        </View>
        <Text className="text-xs text-foreground-muted">
          {gt("Challenge expires")}: {review.challengeExpiresAt}
        </Text>
        <View className="rounded-lg border border-border-subtle p-2">
          <Text className="text-xs text-foreground">{summaryText}</Text>
        </View>
        {review.approvedProofReady ? (
          <View className="gap-2">
            <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
              {review.fromThisSession
                ? gt(
                    "Approved {team} ({teamId}) on this host. Complete the link on the relay above.",
                    {
                      team: isolateTeamDisplayName(review.teamName),
                      teamId: shortTeamId,
                    },
                  )
                : gt(
                    "Approved {team} ({teamId}) on this host. Send this signed proof to the initiating team administrator to complete the link on the relay.",
                    {
                      team: isolateTeamDisplayName(review.teamName),
                      teamId: shortTeamId,
                    },
                  )}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              {!review.fromThisSession ? (
                <Button
                  size="compact"
                  disabled={busy}
                  label={copiedProof ? gt("Proof copied") : gt("Copy host approval proof")}
                  onPress={copyProof}
                />
              ) : null}
              <Button
                size="compact"
                disabled={busy}
                label={gt("Clear proof")}
                onPress={controller.clearHostLinkReview}
              />
            </View>
            {!review.fromThisSession ? (
              <Text className="text-xs text-foreground-muted">
                {gt(
                  "The challenge and proof expire at the time shown above and each work once. Closing the review clears them from the app.",
                )}
              </Text>
            ) : null}
          </View>
        ) : (
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone="primary"
              disabled={busy || blocked}
              label={gt("Approve access")}
              onPress={() =>
                void controller.approveLinkOnHost({
                  approvalId: review.approvalId,
                  challengeId: review.challengeId,
                })
              }
            />
            <Button
              size="compact"
              disabled={busy}
              label={gt("Cancel")}
              onPress={controller.clearHostLinkReview}
            />
          </View>
        )}
      </View>
    );
  }

  return (
    <View className="gap-2 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {gt("Approve an additional team")}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {gt(
          "Paste a link challenge from another team administrator to review the team name, ceiling, and shared thread visibility before approving.",
        )}
      </Text>
      <Text className="text-sm text-foreground">{gt("Team link challenge")}</Text>
      <AppTextInput
        accessibilityLabel={gt("Team link challenge")}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        className="min-h-16 rounded-xl bg-card px-3 py-2 text-base text-foreground"
        value={challengeDraft}
        onChangeText={setChallengeDraft}
        editable={!busy && canApproveViewer}
      />
      <Button
        size="compact"
        tone="primary"
        disabled={busy || !canApproveViewer || challengeDraft.trim().length === 0}
        label={gt("Review link challenge")}
        onPress={() => {
          const value = challengeDraft;
          setChallengeDraft("");
          void controller.reviewLinkChallenge(value);
        }}
      />
    </View>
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

  const summary = bothDetached
    ? gt("Detached {team} on both the relay and the host.", { team: result.teamName })
    : bothFailed
      ? gt("Could not detach {team}. Refresh the status before trying again.", {
          team: result.teamName,
        })
      : gt("Partial detach for {team}.", { team: result.teamName });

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

  const textClass = isAlert ? "text-xs text-danger-foreground" : "text-xs text-foreground-muted";

  return (
    <View className="gap-2 rounded-xl border border-border-subtle p-2">
      <View className="gap-1">
        <Text
          accessibilityRole={isAlert ? "alert" : "text"}
          accessibilityLiveRegion="polite"
          className={
            isAlert
              ? "text-xs font-t3-semibold text-danger-foreground"
              : "text-xs font-t3-semibold text-foreground-muted"
          }
        >
          {summary}
        </Text>
        <Text className={textClass}>{relayStatus}</Text>
        <Text className={textClass}>{hostStatus}</Text>
      </View>
      <View className="flex-row">
        <Button size="compact" label={gt("Dismiss")} onPress={onDismiss} />
      </View>
    </View>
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
        ? gt(
            "Could not disable {host} because its enrollment changed. The host list has been reloaded. Review the current state before trying again.",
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
    <View className="gap-2 rounded-xl border border-border-subtle p-2">
      <Text
        accessibilityRole={isAlert ? "alert" : "text"}
        accessibilityLiveRegion="polite"
        className={isAlert ? "text-xs text-danger-foreground" : "text-xs text-foreground-muted"}
      >
        {message}
      </Text>
      <View className="flex-row">
        <Button size="compact" label={gt("Dismiss")} onPress={onDismiss} />
      </View>
    </View>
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
    <View className="gap-3 rounded-xl border border-border-subtle p-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {gt("Hosts in this installation")}
      </Text>
      <AdminError reason={error} />
      {hosts !== null ? (
        hosts.length === 0 ? (
          <Text className="text-xs text-foreground-muted">
            {gt("No hosts are currently enrolled in this installation.")}
          </Text>
        ) : (
          hosts.map((item) => {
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
              <View key={item.enrollmentId} className="gap-2 border-b border-border-subtle pb-2">
                <View className="gap-0.5">
                  <Text className="text-sm font-t3-semibold text-foreground">
                    {hostLabel ?? item.environmentId} · {statusLabel}
                  </Text>
                  <Text selectable className="text-xs text-foreground-muted">
                    {showRawEnvId ? `${item.environmentId} · ` : ""}
                    {item.enrollmentId}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {gt("Primary team")}: {isolateTeamDisplayName(anchor.name)} (
                    {formatTeamHostShortTeamId(anchor.teamId)})
                    {anchor.archived ? ` · ${gt("Archived")}` : ""}
                  </Text>
                  {extraLinks.length > 0 ? (
                    <Text className="text-xs text-foreground-muted">
                      {gt("Linked teams")}:{" "}
                      {extraLinks
                        .map(
                          (link) =>
                            `${isolateTeamDisplayName(link.name)} (${formatTeamHostShortTeamId(link.teamId)})${link.archived ? ` · ${gt("Archived")}` : ""}`,
                        )
                        .join(", ")}
                    </Text>
                  ) : null}
                </View>
                {canDisable ? (
                  <View className="gap-1">
                    <Text className="text-xs text-foreground-muted">
                      {gt("Stops every team's access to this machine through the relay.")}
                    </Text>
                    <View className="flex-row flex-wrap gap-2">
                      <Button
                        size="compact"
                        tone="danger"
                        disabled={busy}
                        label={gt("Disable relay access")}
                        onPress={() => void controller.disable(item.enrollmentId, item.revision)}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })
        )
      ) : null}
      {nextCursor !== null ? (
        <View className="flex-row">
          <Button
            size="compact"
            disabled={busy}
            label={gt("Load more hosts")}
            onPress={() => void controller.loadMoreInstallationHosts()}
          />
        </View>
      ) : null}
    </View>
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
  const [origins, setOrigins] = useState("");
  const [selectedProfile, setProfile] = useState<TeamHostAdminProfile>("viewer");
  const profile = canApproveOperator ? selectedProfile : "viewer";
  return (
    <View className="gap-2">
      <Text className="text-sm text-foreground">{gt("Approved HTTPS origins")}</Text>
      <AppTextInput
        accessibilityLabel={gt("Approved HTTPS origins")}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        className="min-h-20 rounded-xl bg-card px-3 py-2 text-base text-foreground"
        value={origins}
        onChangeText={setOrigins}
        editable={!busy}
      />
      <Text className="text-xs text-foreground-muted">
        {gt(
          "Enter up to eight HTTPS origins, one per line in connection order. Use the exact origin without a trailing slash.",
        )}
      </Text>
      <Text className="text-sm text-foreground">{gt("Profile ceiling")}</Text>
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone={profile === "viewer" ? "primary" : "secondary"}
          disabled={busy}
          label={gt("Viewer")}
          onPress={() => setProfile("viewer")}
        />
        <Button
          size="compact"
          tone={profile === "trusted-operator" ? "primary" : "secondary"}
          disabled={busy || !canApproveOperator}
          label={gt("Trusted Operator")}
          onPress={() => setProfile("trusted-operator")}
        />
      </View>
      <OperatorDetail />
      <Button
        size="compact"
        tone="primary"
        disabled={busy || origins.trim().length === 0}
        label={gt("Create enrollment challenge")}
        onPress={() => void controller.begin(origins, profile)}
      />
    </View>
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
  const fields = [
    [gt("Environment ID"), review.environmentId],
    [gt("Enrollment ID"), review.enrollmentId],
    ...(!review.hostAccepted ? [[gt("Challenge expires"), review.challengeExpiresAt]] : []),
    [gt("Relay issuer"), review.relayIssuer],
    [gt("Relay key fingerprint"), review.relayKeyThumbprint],
    [gt("Host key fingerprint"), review.hostKeyThumbprint],
    [gt("Approved HTTPS origins"), review.origins.join("\n")],
    [gt("Profile ceiling"), review.profile === "viewer" ? gt("Viewer") : gt("Trusted Operator")],
  ];
  return (
    <View className="gap-2 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {review.hostAccepted ? gt("Review host acceptance") : gt("Review relay trust")}
      </Text>
      {fields.map(([label, value]) => (
        <View key={label} className="gap-0.5">
          <Text className="text-xs text-foreground-muted">{label}</Text>
          <Text selectable className="text-sm text-foreground">
            {value}
          </Text>
        </View>
      ))}
      {review.profile === "trusted-operator" ? <OperatorDetail /> : null}
      {review.hostAccepted ? (
        <View className="flex-row items-center gap-2">
          <ThemedSwitch
            accessibilityLabel={gt("I compared this fingerprint with the one shown on the host.")}
            value={fingerprintConfirmed}
            onValueChange={setFingerprintConfirmed}
          />
          <Text className="flex-1 text-sm text-foreground">
            {gt("I compared this fingerprint with the one shown on the host.")}
          </Text>
        </View>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="primary"
          disabled={busy || blocked || (review.hostAccepted && !fingerprintConfirmed)}
          label={review.hostAccepted ? gt("Complete relay enrollment") : gt("Approve on host")}
          onPress={() =>
            void (review.hostAccepted
              ? controller.complete(fingerprintConfirmed ? review.hostKeyThumbprint : "")
              : controller.accept())
          }
        />
        <Button
          size="compact"
          disabled={busy}
          label={gt("Cancel review")}
          onPress={controller.cancelReview}
        />
      </View>
    </View>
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
    <View className="gap-2 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">{gt("Member grants")}</Text>
      {ceiling === "trusted-operator" ? <OperatorDetail /> : null}
      {users === null ? (
        <Button
          size="compact"
          disabled={busy || disabled}
          label={gt("Load users")}
          onPress={onLoadUsers}
        />
      ) : (
        users.map((user) => {
          const grant = grants.find((item) => item.accountId === user.userId);
          const profile = grant?.enabled ? grant.profile : null;
          return (
            <View key={user.userId} className="gap-2 border-b border-border-subtle pb-2">
              <Text className="text-sm text-foreground">
                {user.username} · {profile ? <ProfileLabel profile={profile} /> : gt("No grant")}
                {!user.enabled ? <> · {gt("Disabled")}</> : null}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                <Button
                  size="compact"
                  disabled={busy || disabled || !user.enabled || profile === "viewer"}
                  label={gt("Grant Viewer")}
                  onPress={() =>
                    void controller.setGrant(enrollmentId, user, grant?.version ?? 0, "viewer")
                  }
                />
                {ceiling === "trusted-operator" ? (
                  <Button
                    size="compact"
                    disabled={busy || disabled || !user.enabled || profile === "trusted-operator"}
                    label={gt("Grant Trusted Operator")}
                    onPress={() =>
                      void controller.setGrant(
                        enrollmentId,
                        user,
                        grant?.version ?? 0,
                        "trusted-operator",
                      )
                    }
                  />
                ) : null}
                {profile ? (
                  <Button
                    size="compact"
                    tone="danger"
                    disabled={busy || disabled}
                    label={gt("Revoke grant")}
                    onPress={() =>
                      void controller.setGrant(enrollmentId, user, grant?.version ?? 0, null)
                    }
                  />
                ) : null}
              </View>
            </View>
          );
        })
      )}
    </View>
  );
}

function ProfileLabel({ profile }: { readonly profile: TeamHostAdminProfile }) {
  const gt = useGT();
  return <>{profile === "viewer" ? gt("Viewer") : gt("Trusted Operator")}</>;
}

function OperatorDetail() {
  const gt = useGT();
  return (
    <Text className="text-xs text-foreground-muted">
      {gt(
        "Trusted Operators can run agents with the authority of the account that runs the T3 host.",
      )}
    </Text>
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
    <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
      {messages[reason]}
    </Text>
  );
}
