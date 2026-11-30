import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { SkillsLaunchContext } from "@t3tools/client-runtime/skillsManager";
import { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import { useEnvironments } from "../../state/environments";
import { useSettingsEnvironmentMenu } from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { openSettings } from "../settings/settings-navigation";
import { SkillsManagerView } from "./SkillsManagerView";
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

  const environmentId =
    params?.environmentId ??
    selectedTargets[0]?.environmentId ??
    availableTargets[0]?.environmentId ??
    environments[0]?.environmentId ??
    FALLBACK_ENVIRONMENT_ID;

  const envProjectMembers =
    selectedProjectKey !== null
      ? selectedProjectMembers.filter((member) => member.environmentId === environmentId)
      : [];

  const draftProjectId =
    params?.draftProjectId !== undefined
      ? params.draftProjectId
      : envProjectMembers.length === 1
        ? envProjectMembers[0]!.id
        : null;

  const groupProjectIds =
    params?.groupProjectIds !== undefined
      ? params.groupProjectIds
      : draftProjectId === null && envProjectMembers.length > 1
        ? envProjectMembers.map((member) => member.id)
        : undefined;

  const requestedTab =
    params?.requestedTab ??
    (draftProjectId !== null || (groupProjectIds && groupProjectIds.length > 1)
      ? "project"
      : "environment");

  const context: SkillsLaunchContext = {
    environmentId,
    savedThreadId: params?.savedThreadId ?? null,
    draftProjectId,
    isScratch: params?.isScratch === true,
    requestedTab,
    ...(params?.requestedDriver !== undefined ? { requestedDriver: params.requestedDriver } : {}),
    ...(params?.packageTools !== undefined ? { packageTools: params.packageTools } : {}),
  };

  const { adapter, setCreateSheetOpen } = useSkillsManager({
    context,
    draftInstanceId: params?.draftInstanceId,
    groupProjectIds,
    localPackageFilter: params?.localPackageFilter,
    teamScope: params?.teamScope,
  });

  return (
    <SettingsScreen title={gt("Skills")} menus={[environmentMenu]}>
      <SkillsManagerView
        adapter={adapter}
        onOpenLabs={() => openSettings(navigation, "SettingsLabs")}
        onCreateSheetOpenChange={setCreateSheetOpen}
      />
    </SettingsScreen>
  );
}
