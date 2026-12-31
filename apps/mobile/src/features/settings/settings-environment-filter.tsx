import type { EnvironmentId } from "@t3tools/contracts";
import { buildProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { useLocale, useMessages } from "gt-react-native";
import {
  createContext,
  useContext,
  useMemo,
  useReducer,
  useRef,
  type Dispatch,
  type ReactNode,
} from "react";

import type { MessageResolver } from "../../i18n/messages";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import {
  EMPTY_SETTINGS_SCOPE,
  reduceSettingsScope,
  settingsProjectMembers,
  toggleSettingsEnvironment,
  type SettingsCheckout,
  type SettingsScopeAction,
  type SettingsScopeSelection,
} from "./settings-environment-filter.logic";

export type SettingsTarget = EnvironmentPresentation & {
  readonly serverConfig: NonNullable<EnvironmentPresentation["serverConfig"]>;
};

// Several mounted Settings components read the scope at once (the list, its header, a page and
// its editor), so share the derived lists across them for the same inputs.
const targetsCache = new WeakMap<readonly EnvironmentPresentation[], readonly SettingsTarget[]>();
const groupsCache = new WeakMap<
  object,
  Map<string, Map<string, ReturnType<typeof buildProjectGroups>>>
>();

function connectedSettingsTargets(environments: readonly EnvironmentPresentation[]) {
  let targets = targetsCache.get(environments);
  if (!targets) {
    targets = environments.filter(
      (entry): entry is SettingsTarget =>
        entry.connection.phase === "connected" && entry.serverConfig !== null,
    );
    targetsCache.set(environments, targets);
  }
  return targets;
}

function settingsProjectGroups(
  projects: Parameters<typeof buildProjectGroups>[0]["projects"],
  groupingMode: Parameters<typeof buildProjectGroups>[0]["settings"]["sidebarProjectGroupingMode"],
  resolve: MessageResolver,
  locale: string,
) {
  let byLocale = groupsCache.get(projects);
  if (!byLocale) groupsCache.set(projects, (byLocale = new Map()));
  let byMode = byLocale.get(locale);
  if (!byMode) byLocale.set(locale, (byMode = new Map()));
  let groups = byMode.get(groupingMode);
  if (!groups) {
    groups = buildProjectGroups(
      {
        projects,
        settings: { sidebarProjectGroupingMode: groupingMode, sidebarProjectGroupingOverrides: {} },
      },
      resolve,
    );
    byMode.set(groupingMode, groups);
  }
  return groups;
}

interface SettingsEnvironmentSelection extends SettingsScopeSelection {
  readonly dispatch: Dispatch<SettingsScopeAction>;
  readonly selectProject: (projectKey: string | null) => void;
  readonly selectProjectCheckout: (projectKey: string, checkout: SettingsCheckout) => void;
  /** The selection as of now, for async work that outlives the render it started in. */
  readonly getSelectedProjectKey: () => string | null;
}

const SettingsEnvironmentSelectionContext = createContext<SettingsEnvironmentSelection | null>(
  null,
);

/**
 * Holds the Settings scope selection across Settings pages, which are separate root routes.
 * It stays mounted for the whole app, so it keeps only the selection; the environment and
 * project data is derived in the hook, by the Settings pages that are mounted. The selection
 * resets when Settings closes.
 */
export function SettingsEnvironmentFilterProvider(props: {
  readonly open: boolean;
  readonly children: ReactNode;
}) {
  const [selection, dispatch] = useReducer(reduceSettingsScope, EMPTY_SETTINGS_SCOPE);
  // Written only by selectProject, so it can keep a key that the close reset below cleared.
  // Its one reader, a project removal that finishes after Settings closed, then clears an
  // already empty selection, which is harmless.
  const currentProjectKey = useRef<string | null>(null);
  if (!props.open && selection !== EMPTY_SETTINGS_SCOPE) dispatch({ type: "reset" });
  const selectProject = (projectKey: string | null) => {
    currentProjectKey.current = projectKey;
    dispatch({ type: "project", projectKey });
  };
  const selectProjectCheckout = (projectKey: string, checkout: SettingsCheckout) => {
    currentProjectKey.current = projectKey;
    dispatch({ type: "checkout", projectKey, checkout });
  };
  const getSelectedProjectKey = () => currentProjectKey.current;
  const value = {
    ...selection,
    dispatch,
    selectProject,
    selectProjectCheckout,
    getSelectedProjectKey,
  };
  return (
    <SettingsEnvironmentSelectionContext value={value}>
      {props.children}
    </SettingsEnvironmentSelectionContext>
  );
}

/** Narrows Settings to one environment, for a page opened from that environment. */
export function useSelectSettingsEnvironment() {
  const selection = useContext(SettingsEnvironmentSelectionContext);
  if (selection === null) throw new Error("Settings environment filter provider is missing.");
  return (environmentId: EnvironmentId) =>
    selection.dispatch({ type: "environments", update: () => new Set([environmentId]) });
}

export function useSettingsEnvironmentFilter() {
  const selection = useContext(SettingsEnvironmentSelectionContext);
  if (selection === null) throw new Error("Settings environment filter provider is missing.");
  const {
    selectedIds,
    selectedProjectKey,
    selectedCheckout,
    dispatch,
    selectProject,
    selectProjectCheckout,
    getSelectedProjectKey,
  } = selection;
  const { environments } = useEnvironments();
  const projects = useProjects();
  const groupingSettings = useMobileProjectGroupingSettings();
  const groupingMode = groupingSettings.sidebarProjectGroupingMode;
  const messages = useMessages();
  const locale = useLocale();
  const projectGroups = settingsProjectGroups(projects, groupingMode, messages, locale);
  const availableTargets = connectedSettingsTargets(environments);
  const selectedTargets = useMemo(
    () =>
      availableTargets.filter(
        (entry) => selectedIds === null || selectedIds.has(entry.environmentId),
      ),
    [availableTargets, selectedIds],
  );
  const selectableProjectGroups = useMemo(
    () =>
      projectGroups.filter((group) =>
        group.members.some((member) =>
          selectedTargets.some((target) => target.environmentId === member.project.environmentId),
        ),
      ),
    [projectGroups, selectedTargets],
  );
  const selectedProjectGroup = projectGroups.find((group) => group.key === selectedProjectKey);
  const selectedProjectMembers = useMemo(
    () =>
      settingsProjectMembers(selectedProjectGroup, selectedCheckout).map(
        (member) => member.project,
      ),
    [selectedProjectGroup, selectedCheckout],
  );
  return useMemo(
    () => ({
      availableTargets,
      selectedTargets,
      selectedIds,
      projectGroups,
      selectableProjectGroups,
      selectedProjectKey,
      selectedProjectGroup,
      selectedCheckout,
      /** The selected project's checkouts, or the one checkout a link chose; empty when it is gone. */
      selectedProjectMembers,
      selectProject,
      getSelectedProjectKey,
      selectAll: () => dispatch({ type: "environments", update: null }),
      /** The checkout a thread runs in, on its own machine. */
      selectProjectCheckout,
      toggleEnvironment: (environmentId: EnvironmentId) =>
        dispatch({
          type: "environments",
          update: (current) =>
            toggleSettingsEnvironment(current, availableTargets, environmentId, environments),
        }),
    }),
    [
      environments,
      availableTargets,
      selectedTargets,
      selectedIds,
      projectGroups,
      selectableProjectGroups,
      selectedProjectKey,
      selectedProjectGroup,
      selectedCheckout,
      selectedProjectMembers,
      dispatch,
      selectProject,
      selectProjectCheckout,
      getSelectedProjectKey,
    ],
  );
}
