import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { SkillsLaunchContext } from "@t3tools/client-runtime/skillsManager";
import type { SkillsManagerLaunchContext } from "@t3tools/client-runtime/state/skillsManager";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Alert } from "react-native";

import type { AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { useEnvironments } from "../../state/environments";
import { useSettingsEnvironmentMenu } from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { toggleSettingsEnvironment } from "../settings/settings-environment-filter.logic";
import { openSettings } from "../settings/settings-navigation";
import { SkillsManagerView } from "./SkillsManagerView";
import type { SkillsDirtyDraft } from "./skillsDetailTypes";
import { useSkillsManager, type SkillsRouteParams } from "./useSkillsManager";

const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("none");

interface ResolvedSkillsTarget {
  readonly environmentId: EnvironmentId;
  readonly draftProjectId: ProjectId | null;
  readonly groupProjectIds: readonly ProjectId[] | undefined;
  readonly requestedTab: SkillsLaunchContext["requestedTab"];
}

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

  const liveEnvironmentId =
    params?.environmentId ??
    selectedTargets[0]?.environmentId ??
    availableTargets[0]?.environmentId ??
    environments[0]?.environmentId ??
    FALLBACK_ENVIRONMENT_ID;

  const liveEnvProjectMembers =
    selectedProjectKey !== null
      ? selectedProjectMembers.filter((member) => member.environmentId === liveEnvironmentId)
      : [];

  const liveDraftProjectId =
    params?.draftProjectId !== undefined
      ? params.draftProjectId
      : liveEnvProjectMembers.length === 1
        ? liveEnvProjectMembers[0]!.id
        : null;

  const liveGroupProjectIds =
    params?.groupProjectIds !== undefined
      ? params.groupProjectIds
      : liveDraftProjectId === null && liveEnvProjectMembers.length > 1
        ? liveEnvProjectMembers.map((member) => member.id)
        : undefined;

  const liveRequestedTab =
    params?.requestedTab ??
    (liveDraftProjectId !== null || (liveGroupProjectIds && liveGroupProjectIds.length > 1)
      ? "project"
      : "environment");

  const liveTarget: ResolvedSkillsTarget = {
    environmentId: liveEnvironmentId,
    draftProjectId: liveDraftProjectId,
    groupProjectIds: liveGroupProjectIds,
    requestedTab: liveRequestedTab,
  };

  // Latch the draft's target ONLY while a file or Create draft is dirty (Ruling 4).
  const [dirtyDraft, setDirtyDraft] = useState<SkillsDirtyDraft | null>(null);
  const [latchedTarget, setLatchedTarget] = useState<ResolvedSkillsTarget | null>(null);
  if (dirtyDraft !== null && latchedTarget === null) setLatchedTarget(liveTarget);
  else if (dirtyDraft === null && latchedTarget !== null) setLatchedTarget(null);

  const activeTarget = dirtyDraft !== null ? (latchedTarget ?? liveTarget) : liveTarget;

  const connectScope =
    params?.packageTools &&
    activeTarget.requestedTab === "connect" &&
    params?.teamScope !== undefined
      ? params.teamScope
      : undefined;

  const context: SkillsManagerLaunchContext = {
    environmentId: activeTarget.environmentId,
    savedThreadId: params?.savedThreadId ?? null,
    draftProjectId: activeTarget.draftProjectId,
    isScratch: params?.isScratch === true,
    requestedTab: activeTarget.requestedTab,
    ...(params?.requestedDriver !== undefined ? { requestedDriver: params.requestedDriver } : {}),
    ...(params?.packageTools !== undefined ? { packageTools: params.packageTools } : {}),
    ...(connectScope !== undefined ? { connectScope } : {}),
  };

  const { adapter } = useSkillsManager({
    context,
    draftInstanceId: params?.draftInstanceId,
    groupProjectIds: activeTarget.groupProjectIds,
    localPackageFilter: params?.localPackageFilter,
    teamScope: params?.teamScope,
  });

  const latchedEnvConnected = availableTargets.some(
    (entry) => entry.environmentId === activeTarget.environmentId,
  );
  const latchedEnvLabel =
    environments.find((entry) => entry.environmentId === activeTarget.environmentId)?.label ??
    activeTarget.environmentId;

  const guardedMenu = guardMenuForDirtyDraft({
    menu: environmentMenu,
    dirtyDraft,
    latchedEnvId: activeTarget.environmentId,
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
        onDirtyDraftChange={setDirtyDraft}
      />
    </SettingsScreen>
  );
}
