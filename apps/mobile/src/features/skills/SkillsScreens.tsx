import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { SkillsManagerLaunchContext } from "@t3tools/client-runtime/state/skillsManager";
import { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import { useEnvironments } from "../../state/environments";
import { useSettingsEnvironmentMenu } from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { openSettings } from "../settings/settings-navigation";
import { SkillsManagerView } from "./SkillsManagerView";
import { useSkillsDirtyTargetLatch } from "./skillsDetailTypes";
import { useSkillsManager, type SkillsRouteParams } from "./useSkillsManager";

const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("none");

/** Settings page route (`Settings → Skills` and deep-linked `Settings → Library`). */
export function SettingsSkillsRouteScreen(props: StaticScreenProps<SkillsRouteParams | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { environments } = useEnvironments();
  const { availableTargets, selectedTargets, selectedProjectKey, selectedProjectMembers } =
    useSettingsEnvironmentFilter();
  const params = props.route.params;
  const { latchedTarget, onDraftTargetChange } = useSkillsDirtyTargetLatch();

  const liveEnvironmentId =
    params?.environmentId ??
    selectedTargets[0]?.environmentId ??
    availableTargets[0]?.environmentId ??
    environments[0]?.environmentId ??
    FALLBACK_ENVIRONMENT_ID;

  const activeEnvironmentId = latchedTarget?.environmentId ?? liveEnvironmentId;

  const envProjectMembers =
    selectedProjectKey !== null
      ? selectedProjectMembers.filter((member) => member.environmentId === activeEnvironmentId)
      : [];

  const activeDraftProjectId =
    params?.draftProjectId !== undefined
      ? params.draftProjectId
      : envProjectMembers.length === 1
        ? envProjectMembers[0]!.id
        : envProjectMembers.length === 0 && selectedProjectKey !== null && latchedTarget?.project
          ? latchedTarget.project.projectId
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

  const { adapter, cancelPendingPackageFilter } = useSkillsManager({
    context,
    draftInstanceId: params?.draftInstanceId,
    groupProjectIds: activeGroupProjectIds,
    localPackageFilter: params?.localPackageFilter,
    teamScope: params?.teamScope,
  });

  // Ruling 7: no environment/project menu while a file or Create draft is dirty.
  const menus = latchedTarget === null && environmentMenu ? [environmentMenu] : [];

  return (
    <SettingsScreen title={gt("Skills")} menus={menus}>
      <SkillsManagerView
        adapter={adapter}
        onOpenLabs={() => openSettings(navigation, "SettingsLabs")}
        onDraftTargetChange={onDraftTargetChange}
        onPackageFilterTouch={cancelPendingPackageFilter}
      />
    </SettingsScreen>
  );
}
