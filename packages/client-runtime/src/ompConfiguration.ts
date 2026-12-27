import type {
  OmpModelRole,
  OmpModelRolesState,
  OmpSettingEntry,
  OmpSettingsState,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { AtomCommandResult } from "./state/runtime.ts";

// Terminal rendering and input settings change nothing in T3.
const TERMINAL_ONLY_TABS: ReadonlySet<string> = new Set(["appearance"]);

export interface OmpConfigurationTarget {
  readonly instanceId: ProviderInstanceId;
  readonly projectId: ProjectId | null;
}

export interface LoadedOmpConfiguration {
  readonly projectId: ProjectId | null;
  readonly roles: OmpModelRolesState;
  readonly settings: OmpSettingsState | null;
}

// OMP lists -1 as "default" among numeric choices and accepts either spelling back.
function choiceMatches(option: string, value: unknown): boolean {
  return (option === "default" ? -1 : Number(option)) === value;
}

export function ompSettingText(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** The option value a choice setting currently shows, in OMP's own spelling. */
export function ompCurrentChoice(entry: OmpSettingEntry): string {
  return entry.valueType === "number"
    ? (entry.options?.find((option) => choiceMatches(option.value, entry.value))?.value ??
        ompSettingText(entry.value))
    : ompSettingText(entry.value);
}

export function ompSettingHasChoices(entry: OmpSettingEntry): boolean {
  return (entry.kind === "enum" || entry.kind === "submenu") && (entry.options?.length ?? 0) > 0;
}

/** Text controls carry JSON for list and map settings; everything else is sent as typed. */
export function parseOmpSettingText(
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

export function canResetOmpSetting(entry: OmpSettingEntry): boolean {
  // OMP withholds a stored credential's value, so it never matches a default.
  return (
    entry.isSet &&
    (entry.secret === true || ompSettingText(entry.value) !== ompSettingText(entry.defaultValue))
  );
}

export function ompRoleStatus(
  role: OmpModelRole,
  resolve: MFunctionType = mFallback,
): string | undefined {
  const { effective: model, provenance } = role;
  if (model === undefined) return resolve(msg("Not assigned. OMP picks a model itself."));
  if (role.resolved === undefined) {
    if (provenance === "project")
      return resolve(msg("{model} from this project is unavailable.", { model }));
    if (provenance === "global")
      return resolve(msg("{model} from this machine is unavailable.", { model }));
    return resolve(msg("{model} from {source} is unavailable.", { model, source: provenance }));
  }
  if (provenance === "project") return resolve(msg("Set for this project."));
  if (provenance === "global") return resolve(msg("Set for this machine."));
  return resolve(msg("Set for {source}.", { source: provenance }));
}

export function ompSettingsTabs(settings: OmpSettingsState): OmpSettingsState["tabs"] {
  return settings.tabs.filter((tab) => !TERMINAL_ONLY_TABS.has(tab.id));
}

/** The visible settings in `tab`, or across every tab while `query` is non-empty. */
export function filterOmpSettings(
  settings: OmpSettingsState,
  tab: string,
  query: string,
): ReadonlyArray<OmpSettingEntry> {
  const needle = query.trim().toLowerCase();
  return settings.settings.filter(
    (entry) =>
      entry.visible &&
      !TERMINAL_ONLY_TABS.has(entry.tab) &&
      (needle.length === 0
        ? entry.tab === tab
        : `${entry.label} ${entry.description} ${entry.path}`.toLowerCase().includes(needle)),
  );
}

/**
 * Keeps values only for the target they were read from: a failed read after switching targets
 * clears the screen rather than leaving the previous target's values editable.
 */
export function nextLoadedOmpConfiguration(
  previous: LoadedOmpConfiguration | null,
  projectId: ProjectId | null,
  roles: AtomCommandResult<OmpModelRolesState, unknown>,
  settings: AtomCommandResult<OmpSettingsState, unknown> | null,
): LoadedOmpConfiguration | null {
  const same = previous !== null && previous.projectId === projectId ? previous : null;
  const nextRoles = roles._tag === "Success" ? roles.value : same?.roles;
  if (nextRoles === undefined) return null;
  return {
    projectId,
    roles: nextRoles,
    settings: settings?._tag === "Success" ? settings.value : (same?.settings ?? null),
  };
}

export function withOmpSetting(
  previous: LoadedOmpConfiguration | null,
  projectId: ProjectId | null,
  entry: OmpSettingEntry,
): LoadedOmpConfiguration | null {
  return previous === null || previous.projectId !== projectId || previous.settings === null
    ? previous
    : {
        ...previous,
        settings: {
          ...previous.settings,
          settings: previous.settings.settings.map((candidate) =>
            candidate.path === entry.path ? entry : candidate,
          ),
        },
      };
}

type SetOmpSetting = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly projectId: ProjectId | null;
  readonly path: string;
  readonly value: unknown;
}) => Promise<AtomCommandResult<unknown, unknown>>;

type SetOmpModelRole = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly projectId: ProjectId | null;
  readonly role: string;
  readonly model: string | null;
  readonly scope: "global" | "project";
}) => Promise<AtomCommandResult<OmpModelRolesState, unknown>>;

/**
 * OMP reads a project's roles only once its role storage is switched to project, so a project
 * assignment switches storage first. `storageFailed` marks a failure of that first step.
 */
export async function assignOmpModelRole(input: {
  readonly target: OmpConfigurationTarget;
  readonly roles: OmpModelRolesState | null;
  readonly role: OmpModelRole;
  readonly model: string | null;
  readonly setSetting: SetOmpSetting;
  readonly setRole: SetOmpModelRole;
}): Promise<
  | { readonly storageFailed: true; readonly result: AtomCommandResult<unknown, unknown> }
  | {
      readonly storageFailed: false;
      readonly result: AtomCommandResult<OmpModelRolesState, unknown>;
    }
> {
  const project = input.target.projectId !== null;
  if (project && input.roles?.storage !== "project") {
    const storage = await input.setSetting({
      ...input.target,
      path: "modelRoleStorage",
      value: "project",
    });
    if (storage._tag !== "Success") return { storageFailed: true, result: storage };
  }
  const result = await input.setRole({
    ...input.target,
    role: input.role.role,
    model: input.model,
    scope: project ? "project" : "global",
  });
  return { storageFailed: false, result };
}
