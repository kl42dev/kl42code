import { useAtomValue } from "@effect/atom-react";
import { CommonActions, useNavigation } from "@react-navigation/native";
import {
  formatConnectRegistryTeamLabel,
  registrySpaceLockedAtom,
  type ConnectRegistryAvailability,
  type ConnectRegistryFailure,
  type ConnectRegistrySpaceDescriptor,
  type ConnectRegistryState,
  type ConnectRegistryTeamChoice,
  type ConnectRegistryTeamsStatus,
  type ConnectRegistryWorkflow,
} from "@t3tools/client-runtime/state/connectRegistry";
import type {
  ConnectRegistryRevisionSummary,
  ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type { LibraryRevisionFile } from "@t3tools/contracts/library";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Menu } from "../../../components/ui/Menu";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { isWsConnectAvailable } from "../../cloud/publicConfig";

function useAvailabilityText() {
  const gt = useGT();
  return (availability: ConnectRegistryAvailability["status"]) => {
    switch (availability) {
      case "signed-out":
        return gt("Sign in to T3 Connect to use the registry. The local Library stays available.");
      case "unknown":
        return gt("Registry not checked yet.");
      case "checking":
        return gt("Checking the Connect registry…");
      case "ready":
        return gt("Connect registry available.");
      case "unsupported":
        return gt("This Connect relay has no registry. The local Library stays available.");
      case "disabled":
        return gt("The registry is turned off on this Connect relay.");
      case "incompatible":
        return gt("This Connect relay uses a different registry version. Update T3 Code.");
      case "unauthorized":
        return gt("T3 Connect rejected this session. Sign in again.");
      case "offline":
        return gt(
          "Connect registry unreachable. The local Library stays available; try again later.",
        );
    }
  };
}

function useFailureText() {
  const gt = useGT();
  const availability = useAvailabilityText();
  return (failure: ConnectRegistryFailure) => {
    switch (failure.kind) {
      case "signed-out":
      case "unsupported":
      case "disabled":
      case "incompatible":
      case "unauthorized":
      case "offline":
        return availability(failure.kind);
      case "team-unavailable":
        return gt("That team Library is no longer available. Returned to Private Library.");
      case "space-forbidden":
        return failure.target === "private"
          ? gt("Could not open your Private Library. You do not have access to do that.")
          : gt(
              "You do not have access to do that in that team's Library. Returned to Private Library.",
            );
      case "origin-changed":
        return gt("The Connect relay changed. Check the registry again.");
      case "not-found":
        return failure.resource === "revision"
          ? gt("That revision is missing from the selected Library space.")
          : gt("That registry record no longer exists. Refresh and try again.");
      case "conflict":
        switch (failure.reason) {
          case "revision_mismatch":
            return gt(
              "This record changed elsewhere (now revision {revision}). Reload it before saving.",
              { revision: String(failure.currentRevision ?? "?") },
            );
          case "project_exists":
            return gt(
              "A different project already uses this registry ID. Cancel the registration and start again.",
            );
          case "placement_exists":
            return gt("This checkout is already linked with different settings.");
          case "revision_referenced":
            return gt(
              "Projects still select this revision: {projects}. Remove it from their desired selection first.",
              { projects: failure.referencedBy.join(", ") },
            );
        }
        return gt("Registry request failed. Refresh and try again.");
      case "limit":
        return gt("Registry limit reached: {limit}.", { limit: failure.limit });
      case "invalid-revision":
        return gt("The registry rejected this revision: {reason}.", { reason: failure.reason });
      case "invalid-input":
        return failure.field === "name"
          ? gt("Enter a project name of up to 256 characters.")
          : gt(
              "Enter an https, ssh or user@host:path Git remote without credentials. A ref or commit needs a remote.",
            );
      case "changed":
        return gt("The revision changed since you reviewed it. Review it again.");
      case "portable-unsupported":
        return gt(
          "That environment cannot export or import portable revisions. Update its server.",
        );
      case "access-denied":
        return gt("This connection lacks permission for that environment operation.");
      case "library":
        return gt("The environment rejected the revision: {reason}.", { reason: failure.reason });
      case "request-failed":
        return gt("Registry request failed. Refresh and try again.");
    }
  };
}

function useRegistryTeamLabel() {
  const gt = useGT();
  return (choice: Pick<ConnectRegistryTeamChoice, "name" | "disambiguator">) =>
    formatConnectRegistryTeamLabel(choice, { idLabel: gt("ID"), isolateName: true });
}

function useRegistrySpaceLabel() {
  const gt = useGT();
  const teamLabel = useRegistryTeamLabel();
  return (descriptor: ConnectRegistrySpaceDescriptor) => {
    switch (descriptor.kind) {
      case "private":
        return gt("Private Library");
      case "legacy-team":
        return gt("Team Library");
      case "team":
        return gt("Team: {team}", { team: teamLabel(descriptor) });
    }
  };
}

export function useRegistrySpaceText() {
  const gt = useGT();
  const teamLabel = useRegistryTeamLabel();
  return (descriptor: ConnectRegistrySpaceDescriptor) => {
    const team = descriptor.kind === "team" ? teamLabel(descriptor) : "";
    return {
      publishHeading:
        descriptor.kind === "private"
          ? gt("Publish to Private Library")
          : descriptor.kind === "legacy-team"
            ? gt("Publish to Team Library")
            : gt("Publish to team {team}", { team }),
      publishReviewNotice:
        descriptor.kind === "private"
          ? gt(
              "Publishing uploads exactly these files to your Private Library. Only you will be able to use it. Review their contents for accidental secrets.",
            )
          : descriptor.kind === "legacy-team"
            ? gt(
                "Publishing uploads exactly these files to Team Library. Members of your team will be able to use it. Review their contents for accidental secrets.",
              )
            : gt(
                "Publishing uploads exactly these files to team {team}. Members of team {team} will be able to use it. Review their contents for accidental secrets.",
                { team },
              ),
      publishedCreated:
        descriptor.kind === "private"
          ? gt("Published to Private Library")
          : descriptor.kind === "legacy-team"
            ? gt("Published to Team Library")
            : gt("Published to team {team}", { team }),
      publishedExisting:
        descriptor.kind === "private"
          ? gt("Already in Private Library")
          : descriptor.kind === "legacy-team"
            ? gt("Already in Team Library")
            : gt("Already in team {team}", { team }),
      reviewPullHeading:
        descriptor.kind === "private"
          ? gt("Review revision from Private Library")
          : descriptor.kind === "legacy-team"
            ? gt("Review revision from Team Library")
            : gt("Review revision from team {team}", { team }),
      projectSectionHeading:
        descriptor.kind === "private"
          ? gt("Connect registry project in Private Library")
          : descriptor.kind === "legacy-team"
            ? gt("Connect registry project in Team Library")
            : gt("Connect registry project in team {team}", { team }),
      linkCheckoutButton: (name: string) =>
        descriptor.kind === "private"
          ? gt("Link this checkout to {name} in Private Library", { name })
          : descriptor.kind === "legacy-team"
            ? gt("Link this checkout to {name} in Team Library", { name })
            : gt("Link this checkout to {name} in team {team}", { name, team }),
      registerHeading:
        descriptor.kind === "private"
          ? gt("Register a new registry project in Private Library")
          : descriptor.kind === "legacy-team"
            ? gt("Register a new registry project in Team Library")
            : gt("Register a new registry project in team {team}", { team }),
      registerButton:
        descriptor.kind === "private"
          ? gt("Register and link in Private Library")
          : descriptor.kind === "legacy-team"
            ? gt("Register and link in Team Library")
            : gt("Register and link in team {team}", { team }),
    };
  };
}

export function useRevisionPublisherText() {
  const gt = useGT();
  return (publisher: ConnectRegistryRevisionSummary["publisher"]) =>
    gt("Published by {publisher}", { publisher: publisher?.username ?? gt("unknown") });
}

export function useTeamAdminReason() {
  const gt = useGT();
  const teamLabel = useRegistryTeamLabel();
  return (descriptor: ConnectRegistrySpaceDescriptor) => {
    if (descriptor.kind === "private") return undefined;
    if (descriptor.kind === "team") {
      return gt(
        "You are a member of team {team}. Only team administrators can change projects and placements or remove published revisions.",
        { team: teamLabel(descriptor) },
      );
    }
    return gt(
      "Only team administrators can change registry projects and placements or remove published revisions.",
    );
  };
}

export function RegistrySpacePicker(props: {
  readonly space: ConnectRegistryScope;
  readonly teamAvailable: boolean;
  readonly teamScopes: boolean;
  readonly teamChoices: ReadonlyArray<ConnectRegistryTeamChoice>;
  readonly activeTeamChoice: ConnectRegistryTeamChoice | null;
  readonly teamsStatus: ConnectRegistryTeamsStatus;
  readonly onSelect: (space: ConnectRegistryScope) => void;
  readonly onRetryTeams?: () => void;
}) {
  const gt = useGT();
  const teamLabel = useRegistryTeamLabel();
  const spaceLocked = useAtomValue(registrySpaceLockedAtom);
  const teamsFailed = props.teamsStatus === "error";
  const teamsLoading = props.teamsStatus === "loading";
  if (!props.teamAvailable && !teamsFailed) return null;

  const teamsRetryNotice = teamsFailed ? (
    <View className="gap-2">
      <Text className="text-xs text-foreground-muted">{gt("Could not load your teams")}</Text>
      {props.onRetryTeams ? (
        <Button
          tone="secondary"
          disabled={spaceLocked || teamsLoading}
          onPress={props.onRetryTeams}
          label={gt("Retry teams")}
        />
      ) : null}
    </View>
  ) : null;

  if (!props.teamAvailable) {
    return teamsRetryNotice;
  }

  if (!props.teamScopes || props.teamChoices.length <= 1) {
    const onlyChoice = props.teamChoices[0];
    const teamValue: ConnectRegistryScope = onlyChoice ? onlyChoice.scope : "team";
    const teamOptionLabel =
      onlyChoice && !onlyChoice.isUntouchedLegacyDefault
        ? gt("Team: {team}", { team: teamLabel(onlyChoice) })
        : gt("Team Library");
    const lockedLabel = props.space === "private" ? gt("Private Library") : teamOptionLabel;
    return (
      <View className="gap-2">
        <Text className="text-xs text-foreground-muted">{gt("Library space")}</Text>
        <View
          pointerEvents={spaceLocked ? "none" : "auto"}
          accessible={spaceLocked}
          accessibilityLabel={spaceLocked ? lockedLabel : undefined}
          accessibilityState={{ disabled: spaceLocked }}
        >
          <SegmentedControl
            options={[
              { value: "private", label: gt("Private Library") },
              { value: teamValue, label: teamOptionLabel },
            ]}
            selected={props.space}
            onSelect={props.onSelect}
          />
        </View>
        {teamsRetryNotice}
      </View>
    );
  }

  const formatTeamOption = (choice: ConnectRegistryTeamChoice) =>
    choice.team.role === "admin"
      ? gt("Team: {team} · Team admin", { team: teamLabel(choice) })
      : gt("Team: {team} · Member", { team: teamLabel(choice) });
  const privateOptionLabel = gt("Private Library · Only you");
  const selectedDisplay = props.activeTeamChoice
    ? formatTeamOption(props.activeTeamChoice)
    : privateOptionLabel;
  const actions = [
    {
      id: "private",
      title: privateOptionLabel,
      state: props.space === "private" ? ("on" as const) : ("off" as const),
    },
    ...props.teamChoices.map((choice) => ({
      id: choice.scope,
      title: formatTeamOption(choice),
      state: props.space === choice.scope ? ("on" as const) : ("off" as const),
    })),
  ];

  const triggerAccessibilityLabel = gt("Library space: {selected}", {
    selected: selectedDisplay,
  });

  return (
    <View className="gap-2">
      <Text className="text-xs text-foreground-muted">{gt("Library space")}</Text>
      <View pointerEvents={spaceLocked ? "none" : "auto"}>
        <Menu
          accessibilityLabel={triggerAccessibilityLabel}
          actions={actions}
          onPressAction={({ nativeEvent }) => {
            const next = nativeEvent.event as ConnectRegistryScope;
            if (next === "private" || next.startsWith("team:")) props.onSelect(next);
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={triggerAccessibilityLabel}
            accessibilityState={{ disabled: spaceLocked }}
            disabled={spaceLocked}
            className="min-h-11 flex-row items-center justify-between gap-3 rounded-xl bg-card px-3 active:opacity-70"
          >
            <Text className="shrink text-sm text-foreground" numberOfLines={1}>
              {selectedDisplay}
            </Text>
            <SymbolView name="chevron.down" size={14} tintColorClassName="accent-chevron" />
          </Pressable>
        </Menu>
      </View>
      {teamsRetryNotice}
    </View>
  );
}

export function RegistryManagementNotice(props: {
  readonly ready: boolean;
  readonly canManage: boolean;
  readonly spaceDescriptor: ConnectRegistrySpaceDescriptor;
}) {
  const adminReason = useTeamAdminReason();
  if (props.spaceDescriptor.kind === "private" || props.canManage || !props.ready) return null;
  const message = adminReason(props.spaceDescriptor);
  if (!message) return null;
  return <Text className="text-xs text-foreground-muted">{message}</Text>;
}

export function ConnectRegistryStatus(props: {
  readonly state: ConnectRegistryState;
  readonly onRefresh: () => void;
  readonly capabilitiesOnly?: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const availability = useAvailabilityText();
  const failure = useFailureText();
  const status = props.state.availability.status;
  const loading = status === "checking" || props.state.refreshing;
  const failed =
    status === "offline" ||
    status === "unsupported" ||
    status === "disabled" ||
    status === "incompatible" ||
    status === "unauthorized" ||
    props.state.refreshError !== null;
  const repeatsAvailability = props.state.error !== null && props.state.error.kind === status;
  const hasLoadedLists = props.state.packages !== null || props.state.projects !== null;
  const waitingForLists =
    status === "ready" &&
    !props.capabilitiesOnly &&
    (props.state.packages === null || props.state.projects === null);
  const statusText =
    status === "ready" && props.state.refreshing
      ? gt("Refreshing the Connect registry…")
      : waitingForLists && props.state.refreshError !== null
        ? null
        : availability(waitingForLists ? "unknown" : status);
  const refreshFailedWhileReady =
    status === "ready" &&
    hasLoadedLists &&
    props.state.refreshError !== null &&
    props.state.refreshError.kind !== "team-unavailable" &&
    props.state.refreshError.kind !== "space-forbidden" &&
    props.state.error === props.state.refreshError;
  const openSignIn = () =>
    navigation.dispatch(
      CommonActions.navigate(isWsConnectAvailable() ? "SettingsWsConnect" : "SettingsEnvironments"),
    );
  return (
    <View className="gap-2">
      {statusText ? <Text className="text-xs text-foreground-muted">{statusText}</Text> : null}
      {props.state.error && !repeatsAvailability ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {refreshFailedWhileReady
            ? gt("Could not refresh the Connect registry. Showing the last loaded data.")
            : failure(props.state.error)}
        </Text>
      ) : null}
      {status === "signed-out" ? (
        <Button tone="secondary" onPress={openSignIn} label={gt("Sign in")} />
      ) : (
        <>
          <Button
            tone="secondary"
            disabled={props.state.busy || loading}
            onPress={props.onRefresh}
            label={failed ? gt("Retry") : gt("Refresh")}
          />
          {status === "unauthorized" ? (
            <Button tone="secondary" onPress={openSignIn} label={gt("Sign in")} />
          ) : null}
        </>
      )}
    </View>
  );
}

export function RevisionFileList(props: { readonly files: ReadonlyArray<LibraryRevisionFile> }) {
  return (
    <Text selectable className="text-xs text-foreground-muted">
      {props.files
        .map(
          (file) =>
            `${file.path} · ${file.size} B · ${file.executable ? "x" : "-"} · ${file.sha256}`,
        )
        .join("\n")}
    </Text>
  );
}

/** The second step of every irreversible registry action. */
export function RegistryRemovalConfirm(props: {
  readonly removal: ConnectRegistryState["removal"];
  readonly spaceDescriptor: ConnectRegistrySpaceDescriptor;
  readonly busy: boolean;
  readonly ready: boolean;
  readonly canManage: boolean;
  readonly scopeVersion: number;
  readonly workflow: ConnectRegistryWorkflow;
}) {
  const gt = useGT();
  const spaceLabel = useRegistrySpaceLabel();
  const removal = props.removal;
  if (!removal) return null;
  const description =
    removal.kind === "revision"
      ? gt(
          "Remove {packageId} {revision} from the registry? Environment Libraries keep their copies.",
          { packageId: removal.packageId, revision: removal.revisionId },
        )
      : removal.kind === "project"
        ? gt(
            "Remove registry project {projectId} and all its placements? Local projects and files are not changed.",
            { projectId: removal.projectId },
          )
        : gt(
            "Unlink {environment} / {project} from registry project {projectId}? The local project is not changed.",
            {
              environment: removal.environmentId,
              project: removal.localProjectId,
              projectId: removal.projectId,
            },
          );
  return (
    <View className="gap-2 rounded-xl border border-border-subtle p-3">
      <Text className="text-xs text-foreground-muted">{spaceLabel(props.spaceDescriptor)}</Text>
      <Text selectable className="text-sm text-foreground">
        {description}
      </Text>
      <Button
        tone="danger"
        disabled={props.busy || !props.ready || !props.canManage}
        onPress={() => void props.workflow.confirmRemoval(props.scopeVersion, removal)}
        label={removal.kind === "placement" ? gt("Unlink") : gt("Remove")}
      />
      <Button
        tone="secondary"
        disabled={props.busy}
        onPress={() => props.workflow.cancelRemoval(props.scopeVersion)}
        label={gt("Keep")}
      />
    </View>
  );
}
