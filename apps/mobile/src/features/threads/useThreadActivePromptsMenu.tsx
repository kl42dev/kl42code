import { useNavigation } from "@react-navigation/native";
import { resolveSkillsPins } from "@t3tools/client-runtime/skillsManager";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";

import type { AppBarAction } from "../../components/ui/AppBar.types";
import { useServerConfigs } from "../../state/entities";
import type { SkillsRouteParams } from "../skills/useSkillsManager";

/** Opens the shared Skills surface on the navigation stack from a saved thread or draft header. */
export function useThreadActivePromptsControl(input: {
  readonly thread?: EnvironmentThreadShell | undefined;
  readonly skillsLaunch?: SkillsRouteParams | undefined;
}): {
  readonly action: AppBarAction | null;
  readonly sheet: ReactNode;
} {
  const { thread, skillsLaunch } = input;
  const gt = useGT();
  const navigation = useNavigation();
  const configs = useServerConfigs();

  const launch: SkillsRouteParams | null = skillsLaunch
    ? skillsLaunch
    : thread
      ? {
          environmentId: thread.environmentId,
          savedThreadId: thread.id,
          draftProjectId: null,
          isScratch: false,
          requestedTab: "thread",
        }
      : null;

  if (!launch?.environmentId) return { action: null, sheet: null };

  const config = configs.get(launch.environmentId);
  const instanceId = launch.draftInstanceId ?? thread?.providerInstanceId;
  const driver =
    launch.requestedDriver ??
    config?.providers.find((provider) => provider.instanceId === instanceId)?.driver;
  const projectId = launch.isScratch ? null : (launch.draftProjectId ?? thread?.projectId ?? null);
  const pins = resolveSkillsPins(
    config?.settings,
    projectId,
    driver,
    launch.savedThreadId ? thread?.source.activePromptSkills : undefined,
  );
  const paused = config?.settings.activePromptsEnabled === false;
  const activeCount = pins.effective.length;
  const configuredCount = pins.configured.length;

  return {
    action: {
      accessibilityLabel:
        paused && configuredCount > 0
          ? gt("Skills ({count} paused)", { count: configuredCount })
          : activeCount > 0
            ? gt("Skills ({count} on)", { count: activeCount })
            : gt("Skills"),
      icon: "pin",
      selected: activeCount > 0,
      separateBackground: false,
      onPress: () => navigation.navigate("Skills", launch),
    },
    sheet: null,
  };
}
