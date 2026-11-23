import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type {
  ConnectRegistryPlacement,
  ConnectRegistryPlacementKind,
  ConnectRegistryProject,
} from "@t3tools/contracts/connectRegistry";
import type { LibraryRevisionSummary, LibrarySelectionEntry } from "@t3tools/contracts/library";
import {
  describePlacementObservation,
  findRegistryPlacement,
  registryEntryPublication,
  type ConnectRegistryGitDraft,
  type ConnectRegistryState,
  type ConnectRegistryWorkflow,
} from "@t3tools/client-runtime/state/connectRegistry";
import { useGT } from "gt-react";
import { useState } from "react";

import { useConnectRegistryWorkflow } from "../../state/connectRegistry";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  ConnectRegistryStatus,
  RegistryManagementNotice,
  RegistryRemovalConfirm,
  RegistrySpacePicker,
  useRegistrySpaceText,
  useTeamAdminReason,
} from "./ConnectRegistryParts";

const EMPTY_GIT: ConnectRegistryGitDraft = { remote: "", ref: "", commit: "" };

interface ProjectRegistryProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly connected: boolean;
  readonly savedEntries: ReadonlyArray<LibrarySelectionEntry> | null;
  readonly inspected: LibraryRevisionSummary | null;
}

export function ProjectRegistry(props: ProjectRegistryProps) {
  const gt = useGT();
  const [workflow, state] = useConnectRegistryWorkflow();
  const { scopeVersion } = state;
  const ready = state.availability.status === "ready";
  const spaceText = useRegistrySpaceText()(state.spaceDescriptor);
  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-3">
      <p className="min-w-0 wrap-anywhere text-sm font-medium">{spaceText.projectSectionHeading}</p>
      <p className="break-words text-xs text-muted-foreground">
        {gt(
          "A registry project records the desired exact selection and where it is placed. Nothing is applied, synced or activated automatically.",
        )}
      </p>
      <ConnectRegistryStatus state={state} onRefresh={() => void workflow.refresh(scopeVersion)} />
      <RegistrySpacePicker
        space={state.space}
        teamAvailable={state.teamAvailable}
        teamScopes={state.teamScopes}
        teamChoices={state.teamChoices}
        activeTeamChoice={state.activeTeamChoice}
        teamsStatus={state.teamsStatus}
        onSelect={(nextSpace) => void workflow.selectSpace(scopeVersion, nextSpace)}
        onRetryTeams={() => void workflow.retryTeams(scopeVersion)}
      />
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
      <ProjectRegistryForm
        key={scopeVersion}
        {...props}
        workflow={workflow}
        state={state}
        spaceText={spaceText}
      />
    </div>
  );
}

function ProjectRegistryForm(
  props: ProjectRegistryProps & {
    readonly workflow: ConnectRegistryWorkflow;
    readonly state: ConnectRegistryState;
    readonly spaceText: ReturnType<ReturnType<typeof useRegistrySpaceText>>;
  },
) {
  const gt = useGT();
  const { workflow, state, spaceText } = props;
  const { scopeVersion } = state;
  const adminReason = useTeamAdminReason();
  const manageReason = state.canManage ? undefined : adminReason(state.spaceDescriptor);
  const manageDisabled = state.busy || !state.canManage;
  const [name, setName] = useState("");
  const [git, setGit] = useState(EMPTY_GIT);
  const [kind, setKind] = useState<ConnectRegistryPlacementKind>("checkout");
  const ready = state.availability.status === "ready";
  const linked = state.projects
    ? findRegistryPlacement(state.projects.items, props.environmentId, props.projectId)
    : null;
  const editingLinked =
    ready &&
    state.projects !== null &&
    linked !== null &&
    state.canManage &&
    state.draft?.projectId === linked.project.projectId;
  const placement = { environmentId: props.environmentId, localProjectId: props.projectId };
  return (
    <>
      {ready && state.projects && linked ? (
        <div className="min-w-0 space-y-3">
          <LinkedProjectSummary
            project={linked.project}
            placement={linked.placement}
            environmentId={props.environmentId}
            localProjectId={props.projectId}
            packages={state.packages}
            revisions={state.revisions}
            busy={state.busy}
            canManage={state.canManage}
            manageReason={manageReason}
            hasDraft={state.draft !== null}
            savedEntries={props.savedEntries}
            scopeVersion={scopeVersion}
            workflow={workflow}
          />
          {editingLinked ? (
            <ProjectDraftEditor
              state={state}
              workflow={workflow}
              savedEntries={props.savedEntries}
              inspected={props.inspected}
            />
          ) : null}
        </div>
      ) : null}
      {ready && state.projects && !linked ? (
        <div className="min-w-0 space-y-3">
          <p className="text-xs text-muted-foreground">
            {state.projects.nextCursor
              ? gt("Not linked in the loaded registry projects. Load more to check the rest.")
              : gt("This checkout is not linked to a registry project.")}
          </p>
          {state.projects.nextCursor ? (
            <Button
              size="sm"
              variant="outline"
              disabled={state.busy}
              onClick={() => void workflow.loadMoreProjects(scopeVersion)}
            >
              {gt("Load more projects")}
            </Button>
          ) : null}
          <div className="w-full sm:w-64">
            <Select<ConnectRegistryPlacementKind>
              disabled={manageDisabled}
              value={kind}
              onValueChange={(value) => value && setKind(value)}
            >
              <SelectTrigger aria-label={gt("Placement kind")} title={manageReason}>
                <SelectValue>{kind === "checkout" ? gt("Checkout") : gt("Worktree")}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="checkout">{gt("Checkout")}</SelectItem>
                <SelectItem value="worktree">{gt("Worktree")}</SelectItem>
              </SelectPopup>
            </Select>
          </div>
          {state.projects.items.map((project) => (
            <Button
              key={project.projectId}
              size="sm-multiline"
              variant="outline"
              className="max-w-full shrink text-left"
              disabled={manageDisabled}
              title={manageReason}
              onClick={() =>
                void workflow.link(scopeVersion, {
                  projectId: project.projectId,
                  ...placement,
                  kind,
                })
              }
            >
              <span className="min-w-0 wrap-anywhere">
                {spaceText.linkCheckoutButton(project.name)}
              </span>
            </Button>
          ))}
          <p className="min-w-0 wrap-anywhere text-xs font-medium">{spaceText.registerHeading}</p>
          <Input
            aria-label={gt("Project name")}
            placeholder={gt("Project name")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={manageDisabled}
          />
          <GitFields git={git} onChange={setGit} disabled={manageDisabled} />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm-multiline"
              variant="outline"
              className="max-w-full shrink text-left"
              disabled={manageDisabled || !name.trim()}
              title={manageReason}
              onClick={() =>
                void workflow.register(scopeVersion, {
                  name,
                  git,
                  desiredSelection: [],
                  placement: { ...placement, kind },
                })
              }
            >
              <span className="min-w-0 wrap-anywhere">{spaceText.registerButton}</span>
            </Button>
            {state.canManage && state.registrationId ? (
              <Button
                size="sm"
                variant="outline"
                disabled={state.busy}
                onClick={() => workflow.cancelRegistration(scopeVersion)}
              >
                {gt("Start a new registration")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

function LinkedProjectSummary(props: {
  readonly project: ConnectRegistryProject;
  readonly placement: ConnectRegistryPlacement;
  readonly environmentId: EnvironmentId;
  readonly localProjectId: ProjectId;
  readonly packages: ConnectRegistryState["packages"];
  readonly revisions: ConnectRegistryState["revisions"];
  readonly busy: boolean;
  readonly canManage: boolean;
  readonly manageReason: string | undefined;
  readonly hasDraft: boolean;
  readonly savedEntries: ReadonlyArray<LibrarySelectionEntry> | null;
  readonly scopeVersion: number;
  readonly workflow: ConnectRegistryWorkflow;
}) {
  const gt = useGT();
  const {
    project,
    placement,
    environmentId,
    localProjectId,
    packages,
    revisions,
    busy,
    canManage,
    manageReason,
    hasDraft,
    savedEntries,
    scopeVersion,
    workflow,
  } = props;
  const manageDisabled = busy || !canManage;
  return (
    <>
      <p className="break-all text-sm">
        {project.name} · {project.projectId} ·{" "}
        {gt("revision {revision}", { revision: String(project.revision) })} ·{" "}
        <time dateTime={project.updatedAt}>{project.updatedAt}</time>
      </p>
      <ObservationLine project={project} placement={placement} />
      <p className="text-xs font-medium">{gt("Desired selection")}</p>
      <SelectionEntries
        packages={packages}
        revisions={revisions}
        entries={project.desiredSelection}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={manageDisabled || savedEntries === null}
          title={manageReason}
          onClick={() =>
            savedEntries &&
            void workflow.reportObservation(scopeVersion, {
              projectId: project.projectId,
              environmentId,
              localProjectId,
              savedEntries,
            })
          }
        >
          {gt("Report saved selection")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={manageDisabled || hasDraft}
          title={manageReason}
          onClick={() => workflow.beginEdit(scopeVersion, project.projectId)}
        >
          {gt("Edit registry project")}
        </Button>
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={manageDisabled}
          title={manageReason}
          onClick={() =>
            workflow.requestRemoval(scopeVersion, {
              kind: "placement",
              projectId: project.projectId,
              environmentId,
              localProjectId,
              expectedRevision: placement.revision,
            })
          }
        >
          {gt("Unlink this checkout")}
        </Button>
      </div>
      {canManage && savedEntries === null ? (
        <p className="text-xs text-muted-foreground">
          {gt("Refresh the local Library to report this checkout's saved selection.")}
        </p>
      ) : null}
    </>
  );
}

function ObservationLine(props: {
  readonly project: Parameters<typeof describePlacementObservation>[0];
  readonly placement: Parameters<typeof describePlacementObservation>[1];
}) {
  const gt = useGT();
  const observed = describePlacementObservation(props.project, props.placement);
  if (observed.status === "unreported") {
    return (
      <p className="text-xs text-muted-foreground">
        {props.placement.kind} · {gt("No observation reported yet.")}
      </p>
    );
  }
  return (
    <p className="break-words text-xs text-muted-foreground">
      {props.placement.kind} · {gt("Observed")}: {observed.status} ·{" "}
      <time dateTime={observed.observedAt ?? undefined}>{observed.observedAt}</time> ·{" "}
      {observed.current
        ? gt("matches desired revision {revision}", { revision: String(props.project.revision) })
        : gt("reported for revision {observed}; desired is revision {desired}", {
            observed: String(observed.appliedProjectRevision ?? "?"),
            desired: String(props.project.revision),
          })}
    </p>
  );
}

export function SelectionEntries(props: {
  readonly packages: ConnectRegistryState["packages"];
  readonly revisions: ConnectRegistryState["revisions"];
  readonly busy?: boolean;
  readonly entries: ReadonlyArray<LibrarySelectionEntry>;
  readonly onRemove?: (index: number) => void;
}) {
  const gt = useGT();
  if (props.entries.length === 0) {
    return <p className="text-xs text-muted-foreground">{gt("No revisions selected.")}</p>;
  }
  const listing = { packages: props.packages, revisions: props.revisions };
  return (
    <ul className="min-w-0 space-y-2">
      {props.entries.map((entry, index) => (
        <li
          key={`${entry.packageId}:${entry.revisionId}:${entry.componentIds?.join(",") ?? "*"}`}
          className="flex min-w-0 flex-wrap items-center gap-2"
        >
          <span className="min-w-0 break-all text-xs text-muted-foreground">
            {entry.packageId} · {entry.revisionId} ·{" "}
            {entry.componentIds?.join(", ") ?? gt("Whole package")}
            {registryEntryPublication(listing, entry) === "unpublished"
              ? ` · ${gt("not in registry")}`
              : ""}
          </span>
          {props.onRemove ? (
            <Button
              size="sm"
              variant="outline"
              disabled={props.busy}
              onClick={() => props.onRemove?.(index)}
            >
              {gt("Remove")}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function GitFields(props: {
  readonly git: ConnectRegistryGitDraft;
  readonly onChange: (git: ConnectRegistryGitDraft) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  return (
    <div className="grid min-w-0 gap-2 sm:grid-cols-3">
      <Input
        aria-label={gt("Git remote (optional)")}
        placeholder={gt("Git remote (optional)")}
        value={props.git.remote}
        onChange={(event) => props.onChange({ ...props.git, remote: event.target.value })}
        disabled={props.disabled}
      />
      <Input
        aria-label={gt("Git ref (optional)")}
        placeholder={gt("Git ref (optional)")}
        value={props.git.ref}
        onChange={(event) => props.onChange({ ...props.git, ref: event.target.value })}
        disabled={props.disabled}
      />
      <Input
        aria-label={gt("Git commit (optional)")}
        placeholder={gt("Git commit (optional)")}
        value={props.git.commit}
        onChange={(event) => props.onChange({ ...props.git, commit: event.target.value })}
        disabled={props.disabled}
      />
    </div>
  );
}

function ProjectDraftEditor(props: {
  readonly state: ConnectRegistryState;
  readonly workflow: ConnectRegistryWorkflow;
  readonly savedEntries: ReadonlyArray<LibrarySelectionEntry> | null;
  readonly inspected: LibraryRevisionSummary | null;
}) {
  const gt = useGT();
  const { state, workflow } = props;
  const { scopeVersion } = state;
  const draft = state.draft;
  if (!draft) return null;
  const stale = state.error?.kind === "conflict" && state.error.reason === "revision_mismatch";
  return (
    <div className="min-w-0 space-y-3 rounded-lg border border-border p-3">
      <p className="text-xs font-medium">
        {gt("Editing from revision {revision}", { revision: String(draft.baseRevision) })}
      </p>
      <Input
        aria-label={gt("Project name")}
        value={draft.name}
        onChange={(event) => workflow.editDraft(scopeVersion, { name: event.target.value })}
        disabled={state.busy}
      />
      <GitFields
        git={draft.git}
        onChange={(git) => workflow.editDraft(scopeVersion, { git })}
        disabled={state.busy}
      />
      <SelectionEntries
        packages={state.packages}
        revisions={state.revisions}
        busy={state.busy}
        entries={draft.entries}
        onRemove={(index) => workflow.removeDraftEntry(scopeVersion, index)}
      />
      <div className="flex flex-wrap gap-2">
        {props.savedEntries ? (
          <Button
            size="sm"
            variant="outline"
            disabled={state.busy}
            onClick={() =>
              props.savedEntries &&
              workflow.editDraft(scopeVersion, { entries: props.savedEntries })
            }
          >
            {gt("Use this checkout's saved selection")}
          </Button>
        ) : null}
        {props.inspected ? (
          <Button
            size="sm"
            variant="outline"
            disabled={state.busy}
            onClick={() =>
              props.inspected &&
              workflow.addDraftEntry(scopeVersion, {
                packageId: props.inspected.packageId,
                revisionId: props.inspected.revisionId,
              })
            }
          >
            {gt("Add inspected revision")}
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={state.busy || stale}
          onClick={() => void workflow.saveDraft(scopeVersion, draft)}
        >
          {gt("Save if unchanged elsewhere")}
        </Button>
        {stale ? (
          <Button
            size="sm"
            variant="outline"
            disabled={state.busy}
            onClick={() => void workflow.reloadDraft(scopeVersion, draft)}
          >
            {gt("Discard edits and reload")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          disabled={state.busy}
          onClick={() => workflow.cancelEdit(scopeVersion)}
        >
          {gt("Cancel editing")}
        </Button>
      </div>
    </div>
  );
}
