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
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { Button } from "../../../components/ui/Button";
import { Menu } from "../../../components/ui/Menu";
import { useConnectRegistryWorkflow } from "../../../state/connectRegistry";
import {
  ConnectRegistryStatus,
  RegistryManagementNotice,
  RegistryRemovalConfirm,
  RegistrySpacePicker,
  useRegistrySpaceText,
} from "./ConnectRegistryParts";

const EMPTY_GIT: ConnectRegistryGitDraft = { remote: "", ref: "", commit: "" };
const INPUT_CLASS = "min-h-11 rounded-xl bg-card px-3 text-base text-foreground";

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
    <View className="gap-3 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {spaceText.projectSectionHeading}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {gt(
          "A registry project records the desired exact selection and where it is placed. Nothing is applied, synced or activated automatically.",
        )}
      </Text>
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
    </View>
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
  const kindLabel = (value: ConnectRegistryPlacementKind) =>
    value === "checkout" ? gt("Checkout") : gt("Worktree");
  return (
    <>
      {ready && state.projects && linked ? (
        <View className="gap-3">
          <LinkedProjectSummary
            project={linked.project}
            placement={linked.placement}
            environmentId={props.environmentId}
            localProjectId={props.projectId}
            packages={state.packages}
            revisions={state.revisions}
            busy={state.busy}
            canManage={state.canManage}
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
        </View>
      ) : null}
      {ready && state.projects && !linked ? (
        <View className="gap-3">
          <Text className="text-xs text-foreground-muted">
            {state.projects.nextCursor
              ? gt("Not linked in the loaded registry projects. Load more to check the rest.")
              : gt("This checkout is not linked to a registry project.")}
          </Text>
          {state.projects.nextCursor ? (
            <Button
              tone="secondary"
              disabled={state.busy}
              onPress={() => void workflow.loadMoreProjects(scopeVersion)}
              label={gt("Load more projects")}
            />
          ) : null}
          <View pointerEvents={manageDisabled ? "none" : "auto"}>
            <Menu
              accessibilityLabel={gt("Placement kind")}
              actions={(["checkout", "worktree"] as const).map((value) => ({
                id: value,
                title: kindLabel(value),
                state: value === kind ? ("on" as const) : ("off" as const),
              }))}
              onPressAction={({ nativeEvent }) =>
                setKind(nativeEvent.event === "worktree" ? "worktree" : "checkout")
              }
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Placement kind")}
                accessibilityState={{ disabled: manageDisabled }}
                disabled={manageDisabled}
                className="min-h-11 flex-row items-center justify-between gap-3 rounded-xl bg-card px-3 active:opacity-70"
              >
                <Text className="shrink text-sm text-foreground">{kindLabel(kind)}</Text>
                <SymbolView name="chevron.down" size={14} tintColorClassName="accent-chevron" />
              </Pressable>
            </Menu>
          </View>
          {state.projects.items.map((project) => (
            <Button
              key={project.projectId}
              tone="secondary"
              disabled={manageDisabled}
              onPress={() =>
                void workflow.link(scopeVersion, {
                  projectId: project.projectId,
                  ...placement,
                  kind,
                })
              }
              label={spaceText.linkCheckoutButton(project.name)}
            />
          ))}
          <Text className="text-xs font-t3-semibold text-foreground">
            {spaceText.registerHeading}
          </Text>
          <AppTextInput
            accessibilityLabel={gt("Project name")}
            placeholder={gt("Project name")}
            value={name}
            onChangeText={setName}
            editable={!manageDisabled}
            className={INPUT_CLASS}
          />
          <GitFields git={git} onChange={setGit} disabled={manageDisabled} />
          <Button
            tone="secondary"
            disabled={manageDisabled || !name.trim()}
            onPress={() =>
              void workflow.register(scopeVersion, {
                name,
                git,
                desiredSelection: [],
                placement: { ...placement, kind },
              })
            }
            label={spaceText.registerButton}
          />
          {state.canManage && state.registrationId ? (
            <Button
              tone="secondary"
              disabled={state.busy}
              onPress={() => workflow.cancelRegistration(scopeVersion)}
              label={gt("Start a new registration")}
            />
          ) : null}
        </View>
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
    hasDraft,
    savedEntries,
    scopeVersion,
    workflow,
  } = props;
  const manageDisabled = busy || !canManage;
  return (
    <>
      <Text selectable className="text-sm text-foreground">
        {project.name} · {project.projectId} ·{" "}
        {gt("revision {revision}", { revision: String(project.revision) })} · {project.updatedAt}
      </Text>
      <ObservationLine project={project} placement={placement} />
      <Text className="text-xs font-t3-semibold text-foreground">{gt("Desired selection")}</Text>
      <SelectionEntries
        packages={packages}
        revisions={revisions}
        entries={project.desiredSelection}
      />
      <Button
        tone="secondary"
        disabled={manageDisabled || savedEntries === null}
        onPress={() =>
          savedEntries &&
          void workflow.reportObservation(scopeVersion, {
            projectId: project.projectId,
            environmentId,
            localProjectId,
            savedEntries,
          })
        }
        label={gt("Report saved selection")}
      />
      <Button
        tone="secondary"
        disabled={manageDisabled || hasDraft}
        onPress={() => workflow.beginEdit(scopeVersion, project.projectId)}
        label={gt("Edit registry project")}
      />
      <Button
        tone="danger"
        disabled={manageDisabled}
        onPress={() =>
          workflow.requestRemoval(scopeVersion, {
            kind: "placement",
            projectId: project.projectId,
            environmentId,
            localProjectId,
            expectedRevision: placement.revision,
          })
        }
        label={gt("Unlink this checkout")}
      />
      {canManage && savedEntries === null ? (
        <Text className="text-xs text-foreground-muted">
          {gt("Refresh the local Library to report this checkout's saved selection.")}
        </Text>
      ) : null}
    </>
  );
}

export function ObservationLine(props: {
  readonly project: ConnectRegistryProject;
  readonly placement: ConnectRegistryPlacement;
}) {
  const gt = useGT();
  const observed = describePlacementObservation(props.project, props.placement);
  if (observed.status === "unreported") {
    return (
      <Text className="text-xs text-foreground-muted">
        {props.placement.kind} · {gt("No observation reported yet.")}
      </Text>
    );
  }
  return (
    <Text selectable className="text-xs text-foreground-muted">
      {props.placement.kind} · {gt("Observed")}: {observed.status} · {observed.observedAt} ·{" "}
      {observed.current
        ? gt("matches desired revision {revision}", { revision: String(props.project.revision) })
        : gt("reported for revision {observed}; desired is revision {desired}", {
            observed: String(observed.appliedProjectRevision ?? "?"),
            desired: String(props.project.revision),
          })}
    </Text>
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
    return <Text className="text-xs text-foreground-muted">{gt("No revisions selected.")}</Text>;
  }
  const listing = { packages: props.packages, revisions: props.revisions };
  return (
    <View className="gap-2">
      {props.entries.map((entry, index) => (
        <View
          key={`${entry.packageId}:${entry.revisionId}:${entry.componentIds?.join(",") ?? "*"}`}
          className="gap-2"
        >
          <Text selectable className="text-xs text-foreground-muted">
            {entry.packageId} · {entry.revisionId} ·{" "}
            {entry.componentIds?.join(", ") ?? gt("Whole package")}
            {registryEntryPublication(listing, entry) === "unpublished"
              ? ` · ${gt("not in registry")}`
              : ""}
          </Text>
          {props.onRemove ? (
            <Button
              tone="secondary"
              disabled={props.busy}
              onPress={() => props.onRemove?.(index)}
              label={gt("Remove")}
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}

function GitFields(props: {
  readonly git: ConnectRegistryGitDraft;
  readonly onChange: (git: ConnectRegistryGitDraft) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  return (
    <View className="gap-2">
      <AppTextInput
        accessibilityLabel={gt("Git remote (optional)")}
        placeholder={gt("Git remote (optional)")}
        value={props.git.remote}
        onChangeText={(remote) => props.onChange({ ...props.git, remote })}
        editable={!props.disabled}
        autoCapitalize="none"
        autoCorrect={false}
        className={INPUT_CLASS}
      />
      <AppTextInput
        accessibilityLabel={gt("Git ref (optional)")}
        placeholder={gt("Git ref (optional)")}
        value={props.git.ref}
        onChangeText={(ref) => props.onChange({ ...props.git, ref })}
        editable={!props.disabled}
        autoCapitalize="none"
        autoCorrect={false}
        className={INPUT_CLASS}
      />
      <AppTextInput
        accessibilityLabel={gt("Git commit (optional)")}
        placeholder={gt("Git commit (optional)")}
        value={props.git.commit}
        onChangeText={(commit) => props.onChange({ ...props.git, commit })}
        editable={!props.disabled}
        autoCapitalize="none"
        autoCorrect={false}
        className={INPUT_CLASS}
      />
    </View>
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
    <View className="gap-3 rounded-xl border border-border-subtle p-3">
      <Text className="text-xs font-t3-semibold text-foreground">
        {gt("Editing from revision {revision}", { revision: String(draft.baseRevision) })}
      </Text>
      <AppTextInput
        accessibilityLabel={gt("Project name")}
        value={draft.name}
        onChangeText={(value) => workflow.editDraft(scopeVersion, { name: value })}
        editable={!state.busy}
        className={INPUT_CLASS}
      />
      <GitFields
        git={draft.git}
        onChange={(value) => workflow.editDraft(scopeVersion, { git: value })}
        disabled={state.busy}
      />
      <SelectionEntries
        packages={state.packages}
        revisions={state.revisions}
        busy={state.busy}
        entries={draft.entries}
        onRemove={(index) => workflow.removeDraftEntry(scopeVersion, index)}
      />
      {props.savedEntries ? (
        <Button
          tone="secondary"
          disabled={state.busy}
          onPress={() =>
            props.savedEntries && workflow.editDraft(scopeVersion, { entries: props.savedEntries })
          }
          label={gt("Use this checkout's saved selection")}
        />
      ) : null}
      {props.inspected ? (
        <Button
          tone="secondary"
          disabled={state.busy}
          onPress={() =>
            props.inspected &&
            workflow.addDraftEntry(scopeVersion, {
              packageId: props.inspected.packageId,
              revisionId: props.inspected.revisionId,
            })
          }
          label={gt("Add inspected revision")}
        />
      ) : null}
      <Button
        tone="secondary"
        disabled={state.busy || stale}
        onPress={() => void workflow.saveDraft(scopeVersion, draft)}
        label={gt("Save if unchanged elsewhere")}
      />
      {stale ? (
        <Button
          tone="secondary"
          disabled={state.busy}
          onPress={() => void workflow.reloadDraft(scopeVersion, draft)}
          label={gt("Discard edits and reload")}
        />
      ) : null}
      <Button
        tone="secondary"
        disabled={state.busy}
        onPress={() => workflow.cancelEdit(scopeVersion)}
        label={gt("Cancel editing")}
      />
    </View>
  );
}
