import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import {
  describeConnectRegistrySpace,
  type ConnectRegistryState,
  type ConnectRegistryWorkflow,
} from "@t3tools/client-runtime/state/connectRegistry";
import { supportsLibraryPortable } from "@t3tools/client-runtime/state/libraryWorkflow";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { I18nProvider } from "../../../i18n/I18nProvider";
import { useConnectRegistryWorkflow } from "../../../state/connectRegistry";
import { useEnvironments } from "../../../state/environments";
import { library } from "../../../state/library";
import { serverEnvironment } from "../../../state/server";
import { useHasConnectRegistryPublicConfig } from "../../cloud/wsConnect";
import {
  ConnectRegistryStatus,
  RegistryManagementNotice,
  RegistryRemovalConfirm,
  RegistrySpacePicker,
  RevisionFileList,
  useRegistrySpaceText,
  useRevisionPublisherText,
} from "./ConnectRegistryParts";
import { ObservationLine, SelectionEntries } from "./ProjectRegistry";
import { SettingsSection } from "./SettingsSection";

export function ConnectRegistrySettings() {
  if (!useHasConnectRegistryPublicConfig()) return null;
  return (
    <I18nProvider>
      <TranslatedConnectRegistrySettings />
    </I18nProvider>
  );
}

/** Account-wide registry: published packages and registered projects with their placements. */
function TranslatedConnectRegistrySettings() {
  const gt = useGT();
  const [workflow, state] = useConnectRegistryWorkflow();
  const { scopeVersion, pull } = state;
  const spaceText = useRegistrySpaceText()(describeConnectRegistrySpace(state));
  const publisherText = useRevisionPublisherText();
  const { environments } = useEnvironments();
  const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
  const ready = state.availability.status === "ready";
  return (
    <SettingsSection title={gt("Connect registry")}>
      <View className="gap-4 p-4">
        <Text className="text-xs text-foreground-muted">
          {gt("Store exact Library revisions and link checkouts to registry projects.")}
        </Text>
        <ConnectRegistryStatus
          state={state}
          onRefresh={() => void workflow.refresh(scopeVersion)}
        />
        <RegistrySpacePicker
          state={state}
          onSelect={(space) => void workflow.selectSpace(scopeVersion, space)}
          onRetryTeams={() => void workflow.retryTeams(scopeVersion)}
        />
        <RegistryManagementNotice state={state} />
        <RegistryRemovalConfirm state={state} workflow={workflow} />
        {ready && state.packages ? (
          <View className="gap-3 border-t border-border-subtle pt-3">
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt("Published packages")}
            </Text>
            {state.packages.items.length === 0 ? (
              <Text className="text-xs text-foreground-muted">
                {gt(
                  "Nothing published yet. Publish an inspected revision from a project's Library.",
                )}
              </Text>
            ) : null}
            {state.packages.items.map((pkg) => (
              <View key={pkg.packageId} className="gap-2">
                <Text selectable className="text-xs text-foreground-muted">
                  {pkg.packageId} · {gt("{count} revisions", { count: String(pkg.revisionCount) })}{" "}
                  · {pkg.latestPublishedAt}
                </Text>
                <Button
                  tone="secondary"
                  disabled={state.busy}
                  onPress={() => void workflow.openPackage(scopeVersion, pkg.packageId)}
                  label={gt("Show revisions")}
                />
                {state.revisions?.packageId === pkg.packageId ? (
                  <RevisionList workflow={workflow} state={state} />
                ) : null}
              </View>
            ))}
            {state.packages.nextCursor ? (
              <Button
                tone="secondary"
                disabled={state.busy}
                onPress={() => void workflow.loadMorePackages(scopeVersion)}
                label={gt("Load more packages")}
              />
            ) : null}
          </View>
        ) : null}
        {pull ? (
          <View className="gap-3 border-t border-border-subtle pt-3">
            <Text className="text-sm font-t3-semibold text-foreground">
              {spaceText.reviewPullHeading}
            </Text>
            <Text selectable className="text-xs text-foreground-muted">
              {pull.packageId} · {pull.summary.version ?? ""} · {pull.revisionId}
            </Text>
            <Text selectable className="text-xs text-foreground-muted">
              {publisherText(pull.summary.publisher)} · {pull.summary.publishedAt}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt("Files")}: {pull.files.length} · {pull.totalBytes} B
            </Text>
            <RevisionFileList files={pull.files} />
            <Text className="text-xs text-foreground-muted">
              {gt(
                "Importing adds this exact revision to the chosen environment's Library after it verifies every file. No selection or provider changes follow.",
              )}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt(
                "Only connected environments that support portable revisions and allow settings changes are offered.",
              )}
            </Text>
            {environments.map((environment) => (
              <PullDestination
                key={environment.environmentId}
                workflow={workflow}
                scopeVersion={scopeVersion}
                review={pull}
                disabled={state.busy}
                environmentId={environment.environmentId}
                label={environment.label}
                connected={environment.connection.phase === "connected"}
              />
            ))}
            <Button
              tone="secondary"
              disabled={state.busy}
              onPress={() => workflow.cancelPull(scopeVersion)}
              label={gt("Cancel pull")}
            />
          </View>
        ) : null}
        {state.pulled ? (
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Imported into {environment}", {
              environment: labels.get(state.pulled.environmentId) ?? state.pulled.environmentId,
            })}{" "}
            · {state.pulled.view.summary.revisionId}
          </Text>
        ) : null}
        {ready && state.projects ? (
          <View className="gap-3 border-t border-border-subtle pt-3">
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt("Registered projects")}
            </Text>
            {state.projects.items.length === 0 ? (
              <Text className="text-xs text-foreground-muted">{gt("No registered projects.")}</Text>
            ) : null}
            {state.projects.items.map((project) => (
              <View
                key={project.projectId}
                className="gap-2 rounded-xl border border-border-subtle p-3"
              >
                <Text selectable className="text-sm text-foreground">
                  {project.name} · {project.projectId} ·{" "}
                  {gt("revision {revision}", { revision: String(project.revision) })}
                </Text>
                {project.gitReference ? (
                  <Text selectable className="text-xs text-foreground-muted">
                    {project.gitReference.remote}
                    {project.gitReference.ref ? ` · ${project.gitReference.ref}` : ""}
                    {project.gitReference.commit ? ` · ${project.gitReference.commit}` : ""}
                  </Text>
                ) : null}
                <Text className="text-xs font-t3-semibold text-foreground">
                  {gt("Desired selection")}
                </Text>
                <SelectionEntries state={state} entries={project.desiredSelection} />
                <Text className="text-xs font-t3-semibold text-foreground">{gt("Placements")}</Text>
                {project.placements.length === 0 ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt("No placements linked.")}
                  </Text>
                ) : null}
                {project.placements.map((placement) => (
                  <View
                    key={`${placement.environmentId}:${placement.localProjectId}`}
                    className="gap-2"
                  >
                    <Text selectable className="text-xs text-foreground-muted">
                      {labels.get(placement.environmentId as EnvironmentId) ??
                        placement.environmentId}{" "}
                      · {placement.localProjectId}
                    </Text>
                    <ObservationLine project={project} placement={placement} />
                    <Button
                      tone="danger"
                      disabled={state.busy || !state.canManage}
                      onPress={() =>
                        workflow.requestRemoval(state.scopeVersion, {
                          kind: "placement",
                          projectId: project.projectId,
                          environmentId: placement.environmentId as EnvironmentId,
                          localProjectId: placement.localProjectId,
                          expectedRevision: placement.revision,
                        })
                      }
                      label={gt("Unlink")}
                    />
                  </View>
                ))}
                <Button
                  tone="danger"
                  disabled={state.busy || !state.canManage}
                  onPress={() =>
                    workflow.requestRemoval(state.scopeVersion, {
                      kind: "project",
                      projectId: project.projectId,
                      expectedRevision: project.revision,
                    })
                  }
                  label={gt("Remove registry project")}
                />
              </View>
            ))}
            {state.projects.nextCursor ? (
              <Button
                tone="secondary"
                disabled={state.busy}
                onPress={() => void workflow.loadMoreProjects(scopeVersion)}
                label={gt("Load more projects")}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}

function RevisionList(props: {
  readonly workflow: ConnectRegistryWorkflow;
  readonly state: ConnectRegistryState;
}) {
  const gt = useGT();
  const publisherText = useRevisionPublisherText();
  const { workflow, state } = props;
  const revisions = state.revisions;
  if (!revisions) return null;
  return (
    <View className="gap-2 border-l border-border-subtle pl-3">
      {revisions.items.map((revision) => (
        <View key={revision.revisionId} className="gap-2">
          <Text selectable className="text-xs text-foreground-muted">
            {revision.version ?? ""} · {revision.name ?? ""} · {revision.fileCount} ·{" "}
            {revision.totalBytes} B · {revision.publishedAt}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {publisherText(revision.publisher)} · {revision.revisionId}
          </Text>
          <Button
            tone="secondary"
            disabled={state.busy}
            onPress={() =>
              void workflow.previewPull(state.scopeVersion, {
                packageId: revision.packageId,
                revisionId: revision.revisionId,
              })
            }
            label={gt("Review pull")}
          />
          <Button
            tone="danger"
            disabled={state.busy || !state.canManage}
            onPress={() =>
              workflow.requestRemoval(state.scopeVersion, {
                kind: "revision",
                packageId: revision.packageId as LibraryPackageId,
                revisionId: revision.revisionId,
              })
            }
            label={gt("Remove from registry")}
          />
        </View>
      ))}
      {revisions.nextCursor ? (
        <Button
          tone="secondary"
          disabled={state.busy}
          onPress={() => void workflow.loadMoreRevisions(state.scopeVersion)}
          label={gt("Load more revisions")}
        />
      ) : null}
    </View>
  );
}

/** Offered only for connected environments that report portable import and grant access. */
function PullDestination(props: {
  readonly workflow: ConnectRegistryWorkflow;
  readonly scopeVersion: number;
  readonly review: NonNullable<ConnectRegistryState["pull"]>;
  readonly disabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useAtomValue(library.importRevision.permissionAtom(props.environmentId));
  if (!props.connected || !allowed || !supportsLibraryPortable(config)) return null;
  return (
    <Button
      tone="secondary"
      disabled={props.disabled}
      onPress={() =>
        void props.workflow.confirmPull(props.scopeVersion, props.review, props.environmentId)
      }
      label={gt("Import into {environment}", { environment: props.label })}
    />
  );
}
