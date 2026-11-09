import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  OmpModelRole,
  OmpModelRolesState,
  OmpSettingEntry,
  OmpSettingsState,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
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
// Terminal rendering and input settings change nothing in T3.
const TERMINAL_ONLY_TABS: ReadonlySet<string> = new Set(["appearance"]);

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : "The OMP operation failed.",
  });
}

interface LoadedConfiguration {
  readonly projectId: ProjectId | null;
  readonly roles: OmpModelRolesState;
  readonly settings: OmpSettingsState | null;
}

// OMP lists -1 as "default" among numeric choices and accepts either spelling back.
function choiceMatches(option: string, value: unknown): boolean {
  return (option === "default" ? -1 : Number(option)) === value;
}

function settingText(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** Text controls carry JSON for list and map settings; everything else is sent as typed. */
function parseSettingText(
  entry: OmpSettingEntry,
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (entry.valueType !== "array" && entry.valueType !== "record") return { ok: true, value: text };
  try {
    return { ok: true, value: JSON.parse(text || (entry.valueType === "array" ? "[]" : "{}")) };
  } catch {
    return { ok: false };
  }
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
  if ((entry.kind === "enum" || entry.kind === "submenu") && (entry.options?.length ?? 0) > 0) {
    const current =
      entry.valueType === "number"
        ? (entry.options?.find((option) => choiceMatches(option.value, entry.value))?.value ??
          settingText(entry.value))
        : settingText(entry.value);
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
  const stored = entry.secret === true ? "" : settingText(entry.value);
  const text = draft ?? stored;
  const commit = () => {
    if (draft === null || draft === stored) return;
    const parsed = parseSettingText(entry, draft);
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

function roleStatus(role: OmpModelRole): string | undefined {
  if (role.effective === undefined) return "Not assigned. OMP picks a model itself.";
  const source =
    role.provenance === "project"
      ? "this project"
      : role.provenance === "global"
        ? "this machine"
        : role.provenance;
  return role.resolved === undefined
    ? `${role.effective} from ${source} is unavailable.`
    : `Set for ${source}.`;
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
  const [loaded, setLoaded] = useState<LoadedConfiguration | null>(null);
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
    setLoaded((previous) => {
      const same = previous !== null && previous.projectId === nextProjectId ? previous : null;
      const nextRoleState = nextRoles._tag === "Success" ? nextRoles.value : same?.roles;
      if (nextRoleState === undefined) return null;
      return {
        projectId: nextProjectId,
        roles: nextRoleState,
        settings: nextSettings?._tag === "Success" ? nextSettings.value : (same?.settings ?? null),
      };
    });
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
    setLoaded((previous) =>
      previous === null || previous.projectId !== target.projectId || previous.settings === null
        ? previous
        : {
            ...previous,
            settings: {
              ...previous.settings,
              settings: previous.settings.settings.map((candidate) =>
                candidate.path === entry.path ? result.value : candidate,
              ),
            },
          },
    );
  };

  const assignRole = async (role: OmpModelRole, model: string | null) => {
    setSaving(role.role);
    if (projectRoles && roles?.storage !== "project") {
      const storage = await setSetting({
        environmentId,
        input: { ...target, path: "modelRoleStorage", value: "project" },
      });
      if (storage._tag !== "Success") {
        setSaving(null);
        reportFailure("Could not turn on per-project model roles", storage);
        return;
      }
    }
    const result = await setRole({
      environmentId,
      input: { ...target, role: role.role, model, scope: projectRoles ? "project" : "global" },
    });
    setSaving(null);
    if (result._tag === "Success") {
      setLoaded((previous) =>
        previous === null || previous.projectId !== target.projectId
          ? previous
          : { ...previous, roles: result.value },
      );
    } else reportFailure(`Could not change the ${role.name} model`, result);
  };

  if (!canReadRoles) return null;

  const scopeLabel = projectRoles ? "this project" : "this machine";
  const visibleTabs = settings?.tabs.filter((candidate) => !TERMINAL_ONLY_TABS.has(candidate.id));
  const needle = query.trim().toLowerCase();
  const shownSettings =
    settings?.settings.filter(
      (entry) =>
        entry.visible &&
        !TERMINAL_ONLY_TABS.has(entry.tab) &&
        (needle.length === 0
          ? entry.tab === tab
          : `${entry.label} ${entry.description} ${entry.path}`.toLowerCase().includes(needle)),
    ) ?? [];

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
                status={roleStatus(role)}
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
                      disabled={needle.length > 0}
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
                    entry.isSet &&
                    canEdit &&
                    // OMP withholds a stored credential's value, so it never matches a default.
                    (entry.secret === true ||
                      settingText(entry.value) !== settingText(entry.defaultValue)) ? (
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
                      key={`${entry.path}:${settingText(entry.value)}`}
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
