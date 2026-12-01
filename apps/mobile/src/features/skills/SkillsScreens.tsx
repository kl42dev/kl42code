import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { SkillsManagerLaunchContext } from "@t3tools/client-runtime/state/skillsManager";
import { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Alert } from "react-native";

import type { AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { useEnvironments } from "../../state/environments";
import { useSettingsEnvironmentMenu } from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { toggleSettingsEnvironment } from "../settings/settings-environment-filter.logic";
import { openSettings } from "../settings/settings-navigation";
import { SkillsManagerView } from "./SkillsManagerView";
import { useSkillsDirtyDraftLatch, type SkillsDirtyDraft } from "./skillsDetailTypes";
import { useSkillsManager, type SkillsRouteParams } from "./useSkillsManager";

const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("none");

function guardMenuForDirtyDraft(options: {
  readonly menu: AppBarMenu | null | undefined;
  readonly dirtyDraft: SkillsDirtyDraft | null;
  readonly latchedEnvId: EnvironmentId;
  readonly latchedEnvLabel: string;
  readonly latchedEnvConnected: boolean;
  readonly availableTargets: readonly { readonly environmentId: EnvironmentId }[];
  readonly selectedIds: ReadonlySet<EnvironmentId> | null;
  readonly environments: readonly { readonly environmentId: EnvironmentId }[];
  readonly selectAll: () => void;
  readonly keepLabel: string;
  readonly discardLabel: string;
}): AppBarMenu | null | undefined {
  const { menu, dirtyDraft } = options;
  if (!menu || !dirtyDraft) return menu;

  const confirmBefore = (apply: () => void) => () => {
    Alert.alert(dirtyDraft.title, dirtyDraft.message, [
      { text: options.keepLabel, style: "cancel" },
      {
        text: options.discardLabel,
        style: "destructive",
        onPress: () => {
          dirtyDraft.discard();
          apply();
        },
      },
    ]);
  };

  const guardEnvItem = (item: AppBarMenuItem): AppBarMenuItem => {
    if ("items" in item) return item;
    if (!options.latchedEnvConnected) {
      if (item.id === "all") {
        return { ...item, selected: false, onPress: confirmBefore(item.onPress) };
      }
      if (item.id.startsWith("environment:")) {
        const clickedId = EnvironmentId.make(item.id.slice("environment:".length));
        const nextSelected = toggleSettingsEnvironment(
          options.selectedIds,
          options.availableTargets,
          clickedId,
          options.environments,
        );
        const nextTargets = options.availableTargets.filter(
          (entry) => nextSelected === null || nextSelected.has(entry.environmentId),
        );
        const apply = nextTargets.some((entry) => entry.environmentId === clickedId)
          ? item.onPress
          : options.selectAll;
        return { ...item, selected: false, onPress: confirmBefore(apply) };
      }
      return item;
    }

    let nextEnvId: EnvironmentId | null = null;
    if (item.id === "all") {
      nextEnvId = options.availableTargets[0]?.environmentId ?? null;
    } else if (item.id.startsWith("environment:")) {
      const clickedId = EnvironmentId.make(item.id.slice("environment:".length));
      const nextSelected = toggleSettingsEnvironment(
        options.selectedIds,
        options.availableTargets,
        clickedId,
        options.environments,
      );
      const nextTargets = options.availableTargets.filter(
        (entry) => nextSelected === null || nextSelected.has(entry.environmentId),
      );
      nextEnvId =
        nextTargets[0]?.environmentId ?? options.availableTargets[0]?.environmentId ?? null;
    }
    if (nextEnvId !== null && nextEnvId !== options.latchedEnvId) {
      return { ...item, onPress: confirmBefore(item.onPress) };
    }
    return item;
  };

  const guardProjectItem = (item: AppBarMenuItem): AppBarMenuItem => {
    if ("items" in item || item.selected) return item;
    return { ...item, onPress: confirmBefore(item.onPress) };
  };

  return {
    ...menu,
    items: menu.items.map((group) => {
      if (!("items" in group)) return group;
      if (group.id === "environments") {
        return {
          ...group,
          ...(!options.latchedEnvConnected ? { title: options.latchedEnvLabel } : {}),
          items: group.items.map(guardEnvItem),
        };
      }
      if (group.id === "projects") {
        return { ...group, items: group.items.map(guardProjectItem) };
      }
      return group;
    }),
  };
}

/** Settings page route (`Settings → Skills` and deep-linked `Settings → Library`). */
export function SettingsSkillsRouteScreen(props: StaticScreenProps<SkillsRouteParams | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { environments } = useEnvironments();
  const {
    availableTargets,
    selectedTargets,
    selectedIds,
    selectAll,
    selectedProjectKey,
    selectedProjectMembers,
  } = useSettingsEnvironmentFilter();
  const params = props.route.params;

  const { dirtyDraft, onDirtyDraftChange } = useSkillsDirtyDraftLatch();

  const liveEnvironmentId =
    params?.environmentId ??
    selectedTargets[0]?.environmentId ??
    availableTargets[0]?.environmentId ??
    environments[0]?.environmentId ??
    FALLBACK_ENVIRONMENT_ID;

  const activeEnvironmentId = dirtyDraft?.target.environmentId ?? liveEnvironmentId;

  const envProjectMembers =
    selectedProjectKey !== null
      ? selectedProjectMembers.filter((member) => member.environmentId === activeEnvironmentId)
      : [];

  const activeDraftProjectId =
    params?.draftProjectId !== undefined
      ? params.draftProjectId
      : envProjectMembers.length === 1
        ? envProjectMembers[0]!.id
        : envProjectMembers.length === 0 &&
            selectedProjectKey !== null &&
            dirtyDraft?.target.project
          ? dirtyDraft.target.project.projectId
          : null;

  const activeGroupProjectIds =
    params?.groupProjectIds !== undefined
      ? params.groupProjectIds
      : activeDraftProjectId === null && envProjectMembers.length > 1
        ? envProjectMembers.map((member) => member.id)
        : undefined;

  const activeRequestedTab =
    params?.requestedTab ??
    (activeDraftProjectId !== null || (activeGroupProjectIds && activeGroupProjectIds.length > 1)
      ? "project"
      : "environment");

  const connectScope =
    params?.packageTools && activeRequestedTab === "connect" && params?.teamScope !== undefined
      ? params.teamScope
      : undefined;

  const context: SkillsManagerLaunchContext = {
    environmentId: activeEnvironmentId,
    savedThreadId: params?.savedThreadId ?? null,
    draftProjectId: activeDraftProjectId,
    isScratch: params?.isScratch === true,
    requestedTab: activeRequestedTab,
    ...(params?.requestedDriver !== undefined ? { requestedDriver: params.requestedDriver } : {}),
    ...(params?.packageTools !== undefined ? { packageTools: params.packageTools } : {}),
    ...(connectScope !== undefined ? { connectScope } : {}),
  };

  const { adapter } = useSkillsManager({
    context,
    draftInstanceId: params?.draftInstanceId,
    groupProjectIds: activeGroupProjectIds,
    localPackageFilter: params?.localPackageFilter,
    teamScope: params?.teamScope,
  });

  const latchedEnvConnected = availableTargets.some(
    (entry) => entry.environmentId === activeEnvironmentId,
  );
  const latchedEnvLabel =
    environments.find((entry) => entry.environmentId === activeEnvironmentId)?.label ??
    activeEnvironmentId;

  const guardedMenu = guardMenuForDirtyDraft({
    menu: environmentMenu,
    dirtyDraft,
    latchedEnvId: activeEnvironmentId,
    latchedEnvLabel,
    latchedEnvConnected,
    availableTargets,
    selectedIds,
    environments,
    selectAll,
    keepLabel: gt("Keep editing"),
    discardLabel: gt("Discard"),
  });

  return (
    <SettingsScreen title={gt("Skills")} menus={guardedMenu ? [guardedMenu] : []}>
      <SkillsManagerView
        adapter={adapter}
        onOpenLabs={() => openSettings(navigation, "SettingsLabs")}
        onDirtyDraftChange={onDirtyDraftChange}
      />
    </SettingsScreen>
  );
}
