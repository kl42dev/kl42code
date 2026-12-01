import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { SkillsManagerLaunchContext } from "@t3tools/client-runtime/state/skillsManager";
import { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironments } from "../../state/environments";
import { openSettings } from "../settings/settings-navigation";
import { SkillsManagerView } from "../skills/SkillsManagerView";
import { useSkillsDirtyTargetLatch } from "../skills/skillsDetailTypes";
import { useSkillsManager, type SkillsRouteParams } from "../skills/useSkillsManager";

const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("none");

/** Native sheet/card route on the root stack for Skills, opened from threads, drafts, Settings, or Command Palette. */
export function SkillsRouteScreen(props: StaticScreenProps<SkillsRouteParams | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const params = props.route.params;
  const { latchedTarget, onDraftTargetChange } = useSkillsDirtyTargetLatch();
  const liveEnvironmentId =
    params?.environmentId ?? environments[0]?.environmentId ?? FALLBACK_ENVIRONMENT_ID;

  const environmentId = latchedTarget?.environmentId ?? liveEnvironmentId;

  const connectScope =
    params?.packageTools && params?.requestedTab === "connect" && params?.teamScope !== undefined
      ? params.teamScope
      : undefined;

  const context: SkillsManagerLaunchContext = {
    environmentId,
    savedThreadId: params?.savedThreadId ?? null,
    draftProjectId: params?.draftProjectId ?? null,
    isScratch: params?.isScratch === true,
    ...(params?.requestedTab !== undefined ? { requestedTab: params.requestedTab } : {}),
    ...(params?.requestedDriver !== undefined ? { requestedDriver: params.requestedDriver } : {}),
    ...(params?.packageTools !== undefined ? { packageTools: params.packageTools } : {}),
    ...(connectScope !== undefined ? { connectScope } : {}),
  };

  const { adapter, cancelPendingPackageFilter } = useSkillsManager({
    context,
    draftInstanceId: params?.draftInstanceId,
    groupProjectIds: params?.groupProjectIds,
    localPackageFilter: params?.localPackageFilter,
    teamScope: params?.teamScope,
  });

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt("Skills")} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <SkillsManagerView
          adapter={adapter}
          onOpenLabs={() => openSettings(navigation, "SettingsLabs")}
          onDraftTargetChange={onDraftTargetChange}
          onPackageFilterTouch={cancelPendingPackageFilter}
        />
      </ScreenContent>
    </View>
  );
}
