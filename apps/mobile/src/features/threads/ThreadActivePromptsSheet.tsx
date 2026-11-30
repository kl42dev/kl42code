import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { SkillsLaunchContext, SkillsTab } from "@t3tools/client-runtime/skillsManager";
import {
  EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ScreenContent } from "../../components/ui/ScreenContent";
import { Sheet } from "../../components/ui/Sheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironments } from "../../state/environments";
import { openSettings } from "../settings/settings-navigation";
import { SkillsManagerView } from "../skills/SkillsManagerView";
import { useSkillsManager, type SkillsRouteParams } from "../skills/useSkillsManager";

const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("none");

export type MobileActivePromptsScope = "thread" | "project" | "environment";

export interface ThreadActivePromptsSheetProps {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly isScratch?: boolean | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly defaultInstanceId?: ProviderInstanceId | undefined;
  readonly initialScope?: MobileActivePromptsScope | undefined;
  readonly groupProjectIds?: readonly ProjectId[] | undefined;
  readonly onClose: () => void;
}

/** Native sheet/card route on the root stack for Skills, opened from threads, drafts, Settings, or Command Palette. */
export function SkillsRouteScreen(props: StaticScreenProps<SkillsRouteParams | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const params = props.route.params;
  const environmentId =
    params?.environmentId ?? environments[0]?.environmentId ?? FALLBACK_ENVIRONMENT_ID;

  const context: SkillsLaunchContext = {
    environmentId,
    savedThreadId: params?.savedThreadId ?? null,
    draftProjectId: params?.draftProjectId ?? null,
    isScratch: params?.isScratch === true,
    ...(params?.requestedTab !== undefined ? { requestedTab: params.requestedTab } : {}),
    ...(params?.requestedDriver !== undefined ? { requestedDriver: params.requestedDriver } : {}),
    ...(params?.packageTools !== undefined ? { packageTools: params.packageTools } : {}),
  };

  const { adapter, setCreateSheetOpen } = useSkillsManager({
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
          onCreateSheetOpenChange={setCreateSheetOpen}
        />
      </ScreenContent>
    </View>
  );
}

/** Thin modal-sheet wrapper delegating to the shared WP5 Skills surface. */
export function ThreadActivePromptsSheet(props: ThreadActivePromptsSheetProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const requestedTab: SkillsTab | undefined = props.initialScope;
  const context: SkillsLaunchContext = {
    environmentId: props.environmentId,
    savedThreadId: props.threadId ?? null,
    draftProjectId: props.threadId ? null : (props.projectId ?? null),
    isScratch: props.isScratch === true,
    ...(requestedTab !== undefined ? { requestedTab } : {}),
  };
  const { adapter, setCreateSheetOpen } = useSkillsManager({
    context,
    draftInstanceId: props.instanceId ?? props.defaultInstanceId,
    groupProjectIds: props.groupProjectIds,
  });

  return (
    <Sheet title={gt("Skills")} onClose={props.onClose}>
      <SkillsManagerView
        adapter={adapter}
        onOpenLabs={() => {
          props.onClose();
          openSettings(navigation, "SettingsLabs");
        }}
        onCreateSheetOpenChange={setCreateSheetOpen}
      />
    </Sheet>
  );
}
