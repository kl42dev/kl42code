import { useAtomValue } from "@effect/atom-react";
import { CommonActions, useNavigation } from "@react-navigation/native";
import {
  registrySpaceLockedAtom,
  type ConnectRegistryAvailability,
  type ConnectRegistryFailure,
  type ConnectRegistryState,
  type ConnectRegistryWorkflow,
} from "@t3tools/client-runtime/state/connectRegistry";
import type { ConnectRegistrySpace } from "@t3tools/contracts/connectRegistry";
import type { LibraryRevisionFile } from "@t3tools/contracts/library";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { hasWsConnectPublicConfig } from "../../cloud/publicConfig";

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
        return gt("This relay no longer offers Team Library. Check Private Library to continue.");
      case "space-forbidden":
        return gt("This account cannot perform that action in the selected Library space.");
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

export function useRegistrySpaceLabel() {
  const gt = useGT();
  return (space: ConnectRegistrySpace) =>
    space === "team" ? gt("Team Library") : gt("Private Library");
}

export function RegistrySpacePicker(props: {
  readonly state: ConnectRegistryState;
  readonly onSelect: (space: ConnectRegistrySpace) => void;
}) {
  const gt = useGT();
  const label = useRegistrySpaceLabel();
  const spaceLocked = useAtomValue(registrySpaceLockedAtom);
  if (!props.state.teamAvailable) return null;
  return (
    <View className="gap-2">
      <Text className="text-xs text-foreground-muted">{gt("Library space")}</Text>
      <View
        pointerEvents={spaceLocked ? "none" : "auto"}
        accessible={spaceLocked}
        accessibilityLabel={spaceLocked ? label(props.state.space) : undefined}
        accessibilityState={{ disabled: spaceLocked }}
      >
        <SegmentedControl
          options={[
            { value: "private", label: label("private") },
            { value: "team", label: label("team") },
          ]}
          selected={props.state.space}
          onSelect={props.onSelect}
        />
      </View>
    </View>
  );
}

export function RegistryManagementNotice({ state }: { readonly state: ConnectRegistryState }) {
  const gt = useGT();
  if (state.space !== "team" || state.canManage || state.availability.status !== "ready")
    return null;
  return (
    <Text className="text-xs text-foreground-muted">
      {gt(
        "Only team administrators can change registry projects and placements or remove published revisions.",
      )}
    </Text>
  );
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
    props.state.error === props.state.refreshError;
  const openSignIn = () =>
    navigation.dispatch(
      CommonActions.navigate(
        hasWsConnectPublicConfig() ? "SettingsWsConnect" : "SettingsEnvironments",
      ),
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
  readonly state: ConnectRegistryState;
  readonly workflow: ConnectRegistryWorkflow;
}) {
  const gt = useGT();
  const spaceLabel = useRegistrySpaceLabel();
  const removal = props.state.removal;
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
      <Text className="text-xs text-foreground-muted">{spaceLabel(props.state.space)}</Text>
      <Text selectable className="text-sm text-foreground">
        {description}
      </Text>
      <Button
        tone="danger"
        disabled={
          props.state.busy || props.state.availability.status !== "ready" || !props.state.canManage
        }
        onPress={() => void props.workflow.confirmRemoval(props.state.scopeVersion, removal)}
        label={removal.kind === "placement" ? gt("Unlink") : gt("Remove")}
      />
      <Button
        tone="secondary"
        disabled={props.state.busy}
        onPress={() => props.workflow.cancelRemoval(props.state.scopeVersion)}
        label={gt("Keep")}
      />
    </View>
  );
}
