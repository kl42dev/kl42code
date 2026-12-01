import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import {
  describePlacementObservation,
  type ConnectRegistryState,
  type ConnectRegistryWorkflow,
} from "@t3tools/client-runtime/state/connectRegistry";
import { supportsLibraryPortable } from "@t3tools/client-runtime/state/libraryWorkflow";
import { useGT } from "gt-react";

import { useConnectRegistryWorkflow } from "../../state/connectRegistry";
import { useEnvironments } from "../../state/environments";
import { library } from "../../state/library";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import {
  ConnectRegistryStatus,
  RegistryManagementNotice,
  RegistryRemovalConfirm,
  RegistrySpacePicker,
  RevisionFileList,
  useRegistrySpaceText,
  useRevisionPublisherText,
  useTeamAdminReason,
} from "./ConnectRegistryParts";
import { SelectionEntries } from "./ProjectRegistry";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** Account-wide registry: published packages and registered projects with their placements. */
export function ConnectRegistrySettings({
  scope = null,
  enabled = true,
}: {
  readonly scope?: ConnectRegistryScope | null;
  readonly enabled?: boolean;
} = {}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const [workflow, state] = useConnectRegistryWorkflow({ scope, enabled });
  const { scopeVersion, pull } = state;
  const spaceText = useRegistrySpaceText()(state.spaceDescriptor);
  const publisherText = useRevisionPublisherText();
  const adminReason = useTeamAdminReason();
  const manageReason = state.canManage ? undefined : adminReason(state.spaceDescriptor);
  const { environments } = useEnvironments();
  const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
  const ready = state.availability.status === "ready";
  if (scope !== null && state.space !== scope)
    return enabled ? <p role="status">{gt("Loading…")}</p> : null;
  return (
    <SettingsSection {...searchableSetting("connect-registry")}>
      <div className="min-w-0 space-y-4 px-4 py-4">
        <p className="break-words text-xs text-muted-foreground">
          {gt("Store exact Library revisions and link checkouts to registry projects.")}
        </p>
        <ConnectRegistryStatus
          state={state}
          onRefresh={() => void workflow.refresh(scopeVersion)}
        />
        {scope === null ? (
          <RegistrySpacePicker
            space={state.space}
            teamAvailable={state.teamAvailable}
            teamScopes={state.teamScopes}
            teamChoices={state.teamChoices}
            activeTeamChoice={state.activeTeamChoice}
            teamsStatus={state.teamsStatus}
            onSelect={(space) => void workflow.selectSpace(scopeVersion, space)}
            onRetryTeams={() => void workflow.retryTeams(scopeVersion)}
          />
        ) : null}
        <RegistryManagementNotice
          ready={ready}
          canManage={state.canManage}
          spaceDescriptor={state.spaceDescriptor}
        />
        <RegistryRemovalConfirm
          removal={state.removal}
          spaceDescriptor={state.spaceDescriptor}
          busy={state.busy}
          ready={ready}
          canManage={state.canManage}
          scopeVersion={scopeVersion}
          workflow={workflow}
        />
        {ready && state.packages ? (
          <PublishedPackagesList
            packages={state.packages}
            revisions={state.revisions}
            busy={state.busy}
            canManage={state.canManage}
            manageReason={manageReason}
            scopeVersion={scopeVersion}
            workflow={workflow}
          />
        ) : null}
        {pull ? (
          <div className="min-w-0 space-y-3 border-t border-border pt-3">
            <p className="min-w-0 wrap-anywhere text-sm font-medium">
              {spaceText.reviewPullHeading}
            </p>
            <p className="break-all text-xs text-muted-foreground">
              {pull.packageId} · {pull.summary.version ?? ""} · {pull.revisionId}
            </p>
            <p className="break-all text-xs text-muted-foreground">
              {publisherText(pull.summary.publisher)} ·{" "}
              <time dateTime={pull.summary.publishedAt}>{pull.summary.publishedAt}</time>
            </p>
            <p className="text-xs text-muted-foreground">
              {gt("Files")}: {pull.files.length} · {pull.totalBytes} B
            </p>
            <RevisionFileList files={pull.files} />
            <p className="text-xs text-muted-foreground">
              {gt(
                "Importing adds this exact revision to the chosen environment's Library after it verifies every file. No selection or provider changes follow.",
              )}
            </p>
            <p className="text-xs text-muted-foreground">
              {gt(
                "Only connected environments that support portable revisions and allow settings changes are offered.",
              )}
            </p>
            <div className="flex flex-wrap gap-2">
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
                size="sm"
                variant="outline"
                disabled={state.busy}
                onClick={() => workflow.cancelPull(scopeVersion)}
              >
                {gt("Cancel pull")}
              </Button>
            </div>
          </div>
        ) : null}
        {state.pulled ? (
          <p className="break-all text-xs text-muted-foreground">
            {gt("Imported into {environment}", {
              environment: labels.get(state.pulled.environmentId) ?? state.pulled.environmentId,
            })}{" "}
            · {state.pulled.view.summary.revisionId}
          </p>
        ) : null}
        {ready && state.projects ? (
          <RegisteredProjectsList
            projects={state.projects}
            packages={state.packages}
            revisions={state.revisions}
            labels={labels}
            busy={state.busy}
            canManage={state.canManage}
            manageReason={manageReason}
            scopeVersion={scopeVersion}
            workflow={workflow}
          />
        ) : null}
      </div>
    </SettingsSection>
  );
}

function PublishedPackagesList(props: {
  readonly packages: NonNullable<ConnectRegistryState["packages"]>;
  readonly revisions: ConnectRegistryState["revisions"];
  readonly busy: boolean;
  readonly canManage: boolean;
  readonly manageReason: string | undefined;
  readonly scopeVersion: number;
  readonly workflow: ConnectRegistryWorkflow;
}) {
  const gt = useGT();
  const { packages, revisions, busy, canManage, manageReason, scopeVersion, workflow } = props;
  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-3">
      <p className="text-sm font-medium">{gt("Published packages")}</p>
      {packages.items.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {gt("Nothing published yet. Publish an inspected revision from a project's Library.")}
        </p>
      ) : null}
      {packages.items.map((pkg) => (
        <div key={pkg.packageId} className="min-w-0 space-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="min-w-0 break-all text-xs text-muted-foreground">
              {pkg.packageId} · {gt("{count} revisions", { count: String(pkg.revisionCount) })} ·{" "}
              <time dateTime={pkg.latestPublishedAt}>{pkg.latestPublishedAt}</time>
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void workflow.openPackage(scopeVersion, pkg.packageId)}
            >
              {gt("Show revisions")}
            </Button>
          </div>
          {revisions?.packageId === pkg.packageId ? (
            <RevisionList
              revisions={revisions}
              busy={busy}
              canManage={canManage}
              manageReason={manageReason}
              scopeVersion={scopeVersion}
              workflow={workflow}
            />
          ) : null}
        </div>
      ))}
      {packages.nextCursor ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void workflow.loadMorePackages(scopeVersion)}
        >
          {gt("Load more packages")}
        </Button>
      ) : null}
    </div>
  );
}

function RegisteredProjectsList(props: {
  readonly projects: NonNullable<ConnectRegistryState["projects"]>;
  readonly packages: ConnectRegistryState["packages"];
  readonly revisions: ConnectRegistryState["revisions"];
  readonly labels: ReadonlyMap<EnvironmentId, string>;
  readonly busy: boolean;
  readonly canManage: boolean;
  readonly manageReason: string | undefined;
  readonly scopeVersion: number;
  readonly workflow: ConnectRegistryWorkflow;
}) {
  const gt = useGT();
  const {
    projects,
    packages,
    revisions,
    labels,
    busy,
    canManage,
    manageReason,
    scopeVersion,
    workflow,
  } = props;
  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-3">
      <p className="text-sm font-medium">{gt("Registered projects")}</p>
      {projects.items.length === 0 ? (
        <p className="text-xs text-muted-foreground">{gt("No registered projects.")}</p>
      ) : null}
      {projects.items.map((project) => (
        <div
          key={project.projectId}
          className="min-w-0 space-y-2 rounded-lg border border-border p-3"
        >
          <p className="break-all text-sm">
            {project.name} · {project.projectId} ·{" "}
            {gt("revision {revision}", { revision: String(project.revision) })}
          </p>
          {project.gitReference ? (
            <p className="break-all text-xs text-muted-foreground">
              {project.gitReference.remote}
              {project.gitReference.ref ? ` · ${project.gitReference.ref}` : ""}
              {project.gitReference.commit ? ` · ${project.gitReference.commit}` : ""}
            </p>
          ) : null}
          <p className="text-xs font-medium">{gt("Desired selection")}</p>
          <SelectionEntries
            packages={packages}
            revisions={revisions}
            entries={project.desiredSelection}
          />
          <p className="text-xs font-medium">{gt("Placements")}</p>
          {project.placements.length === 0 ? (
            <p className="text-xs text-muted-foreground">{gt("No placements linked.")}</p>
          ) : null}
          {project.placements.map((placement) => {
            const observed = describePlacementObservation(project, placement);
            return (
              <div
                key={`${placement.environmentId}:${placement.localProjectId}`}
                className="flex min-w-0 flex-wrap items-center gap-2"
              >
                <span className="min-w-0 break-all text-xs text-muted-foreground">
                  {labels.get(placement.environmentId as EnvironmentId) ?? placement.environmentId}{" "}
                  · {placement.localProjectId} · {placement.kind} ·{" "}
                  {observed.status === "unreported"
                    ? gt("No observation reported yet.")
                    : `${observed.status} · ${observed.observedAt} · ${
                        observed.current ? gt("current") : gt("desired changed since")
                      }`}
                </span>
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={busy || !canManage}
                  title={manageReason}
                  onClick={() =>
                    workflow.requestRemoval(scopeVersion, {
                      kind: "placement",
                      projectId: project.projectId,
                      environmentId: placement.environmentId as EnvironmentId,
                      localProjectId: placement.localProjectId,
                      expectedRevision: placement.revision,
                    })
                  }
                >
                  {gt("Unlink")}
                </Button>
              </div>
            );
          })}
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={busy || !canManage}
            title={manageReason}
            onClick={() =>
              workflow.requestRemoval(scopeVersion, {
                kind: "project",
                projectId: project.projectId,
                expectedRevision: project.revision,
              })
            }
          >
            {gt("Remove registry project")}
          </Button>
        </div>
      ))}
      {projects.nextCursor ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void workflow.loadMoreProjects(scopeVersion)}
        >
          {gt("Load more projects")}
        </Button>
      ) : null}
    </div>
  );
}

function RevisionList(props: {
  readonly revisions: NonNullable<ConnectRegistryState["revisions"]>;
  readonly busy: boolean;
  readonly canManage: boolean;
  readonly manageReason: string | undefined;
  readonly scopeVersion: number;
  readonly workflow: ConnectRegistryWorkflow;
}) {
  const gt = useGT();
  const publisherText = useRevisionPublisherText();
  const { revisions, busy, canManage, manageReason, scopeVersion, workflow } = props;
  return (
    <ul className="min-w-0 space-y-2 border-l border-border pl-3">
      {revisions.items.map((revision) => (
        <li key={revision.revisionId} className="min-w-0 space-y-1">
          <p className="break-all text-xs text-muted-foreground">
            {revision.version ?? ""} · {revision.name ?? ""} · {revision.fileCount} ·{" "}
            {revision.totalBytes} B ·{" "}
            <time dateTime={revision.publishedAt}>{revision.publishedAt}</time>
          </p>
          <p className="break-all text-xs text-muted-foreground">
            {publisherText(revision.publisher)} · {revision.revisionId}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void workflow.previewPull(scopeVersion, {
                  packageId: revision.packageId,
                  revisionId: revision.revisionId,
                })
              }
            >
              {gt("Review pull")}
            </Button>
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={busy || !canManage}
              title={manageReason}
              onClick={() =>
                workflow.requestRemoval(scopeVersion, {
                  kind: "revision",
                  packageId: revision.packageId as LibraryPackageId,
                  revisionId: revision.revisionId,
                })
              }
            >
              {gt("Remove from registry")}
            </Button>
          </div>
        </li>
      ))}
      {revisions.nextCursor ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void workflow.loadMoreRevisions(scopeVersion)}
        >
          {gt("Load more revisions")}
        </Button>
      ) : null}
    </ul>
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
      size="sm"
      variant="outline"
      disabled={props.disabled}
      onClick={() =>
        void props.workflow.confirmPull(props.scopeVersion, props.review, props.environmentId)
      }
    >
      {gt("Import into {environment}", { environment: props.label })}
    </Button>
  );
}
