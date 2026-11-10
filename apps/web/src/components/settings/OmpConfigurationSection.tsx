import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  OmpModelRole,
  OmpSettingEntry,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  assignOmpModelRole,
  canResetOmpSetting,
  filterOmpSettings,
  nextLoadedOmpConfiguration,
  ompCurrentChoice,
  ompRoleStatus,
  ompSettingHasChoices,
  ompSettingsTabs,
  ompSettingText,
  parseOmpSettingText,
  withOmpSetting,
  type LoadedOmpConfiguration,
} from "@t3tools/client-runtime/omp-configuration";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

interface OmpConfigurationProject {
  readonly id: ProjectId;
  readonly title: string;
}

interface OmpConfigurationSectionProps {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly projects: ReadonlyArray<OmpConfigurationProject>;
  readonly readOnly: boolean;
}

const MACHINE = "machine";
const UNASSIGNED = "unassigned";

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : "The OMP operation failed.",
  });
}

function OmpSettingControl(props: {
  readonly entry: OmpSettingEntry;
  readonly disabled: boolean;
  readonly onChange: (value: unknown) => void;
}) {
  const { entry } = props;
  const [draft, setDraft] = useState<string | null>(null);
  if (entry.kind === "boolean") {
    return (
      <Switch
        aria-label={entry.label}
        checked={entry.value === true}
        disabled={props.disabled}
        onCheckedChange={(checked) => props.onChange(checked)}
      />
    );
  }
  if (ompSettingHasChoices(entry)) {
    const current = ompCurrentChoice(entry);
    return (
      <Select
        value={current}
        disabled={props.disabled}
        onValueChange={(value) => {
          if (value === null || value === current) return;
          props.onChange(value);
        }}
      >
        <SelectTrigger aria-label={entry.label} className="w-44" size="sm">
          <SelectValue>
            {entry.options?.find((option) => option.value === current)?.label ?? current}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {entry.options?.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );
  }
  if (entry.kind === "multiselect") {
    const selected = Array.isArray(entry.value) ? entry.value.map(String) : [];
    return (
      <div className="flex max-w-72 flex-wrap justify-end gap-1">
        {entry.options?.map((option) => {
          const on = selected.includes(option.value);
          return (
            <Button
              key={option.value}
              type="button"
              size="xs"
              variant={on ? "default" : "outline"}
              aria-pressed={on}
              disabled={props.disabled}
              onClick={() =>
                props.onChange(
                  on
                    ? selected.filter((value) => value !== option.value)
                    : [...selected, option.value],
                )
              }
            >
              {option.label}
            </Button>
          );
        })}
      </div>
    );
  }
  const stored = entry.secret === true ? "" : ompSettingText(entry.value);
  const text = draft ?? stored;
  const commit = () => {
    if (draft === null || draft === stored) return;
    const parsed = parseOmpSettingText(entry, draft);
    if (!parsed.ok) {
      toastManager.add({ type: "error", title: `${entry.label} must be valid JSON` });
      return;
    }
    setDraft(null);
    props.onChange(parsed.value);
  };
  return (
    <div className="w-56">
      <Input
        aria-label={entry.label}
        size="sm"
        type={entry.secret === true ? "password" : "text"}
        placeholder={entry.secret === true && entry.isSet ? "Stored" : undefined}
        value={text}
        disabled={props.disabled}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
      />
    </div>
  );
}

export function OmpConfigurationSection(props: OmpConfigurationSectionProps) {
  const { environmentId, instanceId } = props;
  const canReadRoles = useAtomValue(
    serverEnvironment.getOmpModelRoles.permissionAtom(environmentId),
  );
  const canManage = useAtomValue(serverEnvironment.setOmpSetting.permissionAtom(environmentId));
  const getRoles = useAtomCommand(serverEnvironment.getOmpModelRoles, { reportFailure: false });
  const setRole = useAtomCommand(serverEnvironment.setOmpModelRole, { reportFailure: false });
  const getSettings = useAtomCommand(serverEnvironment.getOmpSettings, { reportFailure: false });
  const setSetting = useAtomCommand(serverEnvironment.setOmpSetting, { reportFailure: false });

  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [loaded, setLoaded] = useState<LoadedOmpConfiguration | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [tab, setTab] = useState("model");
  const [query, setQuery] = useState("");

  // Only what was read for the selected target is shown or edited; another target's values never are.
  const current = loaded !== null && loaded.projectId === projectId ? loaded : null;
  const roles = current?.roles ?? null;
  const settings = current?.settings ?? null;
  const target = { instanceId, projectId };
  const canEdit = canManage && !props.readOnly;
  const busy = loading || saving !== null;
  // OMP reads a project's roles only once its role storage is switched to project.
  const projectRoles = projectId !== null;

  const load = async (nextProjectId: ProjectId | null) => {
    setLoading(true);
    const input = { instanceId, projectId: nextProjectId };
    const [nextRoles, nextSettings] = await Promise.all([
      getRoles({ environmentId, input }),
      canManage ? getSettings({ environmentId, input }) : Promise.resolve(null),
    ]);
    setLoading(false);
    if (nextRoles._tag !== "Success") reportFailure("Could not read OMP model roles", nextRoles);
    if (nextSettings !== null && nextSettings._tag !== "Success") {
      reportFailure("Could not read OMP settings", nextSettings);
    }
    setLoaded((previous) =>
      nextLoadedOmpConfiguration(previous, nextProjectId, nextRoles, nextSettings),
    );
  };

  const changeSetting = async (entry: OmpSettingEntry, change: { readonly value?: unknown }) => {
    setSaving(entry.path);
    const result = await setSetting({
      environmentId,
      input: { ...target, path: entry.path, ...change },
    });
    setSaving(null);
    if (result._tag !== "Success") {
      reportFailure(`Could not change ${entry.label}`, result);
      return;
    }
    setLoaded((previous) => withOmpSetting(previous, target.projectId, result.value));
  };

  const assignRole = async (role: OmpModelRole, model: string | null) => {
    setSaving(role.role);
    const { storageFailed, result } = await assignOmpModelRole({
      target,
      roles,
      role,
      model,
      setSetting: (input) => setSetting({ environmentId, input }),
      setRole: (input) => setRole({ environmentId, input }),
    });
    setSaving(null);
    if (storageFailed) {
      reportFailure("Could not turn on per-project model roles", result);
    } else if (result._tag === "Success") {
      setLoaded((previous) =>
        previous === null || previous.projectId !== target.projectId
          ? previous
          : { ...previous, roles: result.value },
      );
    } else reportFailure(`Could not change the ${role.name} model`, result);
  };

  if (!canReadRoles) return null;

  const scopeLabel = projectRoles ? "this project" : "this machine";
  const visibleTabs = settings === null ? undefined : ompSettingsTabs(settings);
  const shownSettings = settings === null ? [] : filterOmpSettings(settings, tab, query);

  return (
    <SettingsSection
      title="OMP models and settings"
      headerAction={
        <div className="flex items-center gap-2">
          <Select
            value={projectId ?? MACHINE}
            disabled={busy}
            onValueChange={(value) => {
              if (value === null) return;
              const next = value === MACHINE ? null : (value as ProjectId);
              setProjectId(next);
              if (loaded !== null) void load(next);
            }}
          >
            <SelectTrigger aria-label="Where OMP model roles apply" className="w-44" size="sm">
              <SelectValue>
                {projectId === null
                  ? "This machine"
                  : props.projects.find((project) => project.id === projectId)?.title}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={MACHINE}>This machine</SelectItem>
              {props.projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void load(projectId)}
          >
            {loading ? "Loading" : roles === null ? "Load" : "Refresh"}
          </Button>
        </div>
      }
    >
      {roles === null ? (
        <SettingsRow
          title="Model roles and OMP settings"
          description="OMP keeps a model per role (default, subtask, commit and others) and its own settings, for this machine or per project. Load them to view or change them here."
        />
      ) : (
        <>
          <SettingsRow
            title="Model roles"
            description={`Models OMP uses for each kind of work. Changes are saved for ${scopeLabel} and apply to threads that use “Omp default”.`}
            status={
              roles.active === undefined ? undefined : `OMP currently starts on ${roles.active}.`
            }
          />
          {roles.roles.map((role) => {
            const stored = projectRoles ? role.project : role.global;
            return (
              <SettingsRow
                key={role.role}
                title={role.tag === undefined ? role.name : `${role.name} (${role.role})`}
                description={role.effective ?? "OMP chooses"}
                status={ompRoleStatus(role)}
                control={
                  <Select
                    value={stored ?? UNASSIGNED}
                    disabled={!canEdit || busy}
                    onValueChange={(value) => {
                      if (value === null || value === (stored ?? UNASSIGNED)) return;
                      void assignRole(role, value === UNASSIGNED ? null : value);
                    }}
                  >
                    <SelectTrigger aria-label={`${role.name} model`} className="w-64" size="sm">
                      <SelectValue>
                        {saving === role.role ? "Saving" : (stored ?? "Not set here")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value={UNASSIGNED}>Not set here</SelectItem>
                      {stored !== undefined && !role.models.includes(stored) ? (
                        <SelectItem value={stored}>{stored}</SelectItem>
                      ) : null}
                      {role.models.map((model) => (
                        <SelectItem key={model} value={model}>
                          {model}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
            );
          })}
          {settings === null || visibleTabs === undefined ? null : (
            <>
              <SettingsRow
                title="Settings"
                description="OMP's own settings, saved in its configuration on this machine. Running threads may need a new session to pick up a change."
                control={
                  <div className="flex items-center gap-2">
                    <div className="w-44">
                      <Input
                        aria-label="Search OMP settings"
                        size="sm"
                        placeholder="Search settings"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                      />
                    </div>
                    <Select
                      value={tab}
                      disabled={query.trim().length > 0}
                      onValueChange={(value) => {
                        if (value !== null) setTab(value);
                      }}
                    >
                      <SelectTrigger aria-label="OMP settings group" className="w-36" size="sm">
                        <SelectValue>
                          {visibleTabs.find((candidate) => candidate.id === tab)?.label}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {visibleTabs.map((candidate) => (
                          <SelectItem key={candidate.id} value={candidate.id}>
                            {candidate.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                }
              />
              {shownSettings.map((entry) => (
                <SettingsRow
                  key={entry.path}
                  title={entry.label}
                  description={entry.description}
                  status={entry.warning ?? entry.group}
                  resetAction={
                    canEdit && canResetOmpSetting(entry) ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void changeSetting(entry, {})}
                      >
                        Reset
                      </Button>
                    ) : undefined
                  }
                  control={
                    <OmpSettingControl
                      key={`${entry.path}:${ompSettingText(entry.value)}`}
                      entry={entry}
                      disabled={!canEdit || busy}
                      onChange={(value) => void changeSetting(entry, { value })}
                    />
                  }
                />
              ))}
              {shownSettings.length === 0 ? (
                <SettingsRow title="No settings match" description="Try another search or group." />
              ) : null}
            </>
          )}
        </>
      )}
    </SettingsSection>
  );
}
