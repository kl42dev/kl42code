import type { ScopedProjectRef } from "@t3tools/contracts";
import { fileDisplayName } from "@t3tools/shared/path";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { useEnvironments } from "../../state/environments";
import { settingsProjectSelectionFor } from "../settings/settings-environment-filter.logic";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { openSettings } from "../settings/settings-navigation";

/** The thread's own project, opening Project settings on it and its machine. */
export function useThreadProjectMenu(projectRef: ScopedProjectRef | null): AppBarMenu | null {
  const gt = useGT();
  const navigation = useNavigation();
  const { projectGroups } = useSettingsEnvironmentFilter();
  const { environments } = useEnvironments();
  const selection = projectRef ? settingsProjectSelectionFor(projectGroups, projectRef) : null;
  const group = selection
    ? projectGroups.find((entry) => entry.key === selection.projectKey)
    : null;
  const member = group?.members.find(
    (entry) =>
      entry.project.environmentId === projectRef?.environmentId &&
      entry.project.id === projectRef.projectId,
  );
  if (!selection || !group || !member) return null;
  // Grouped checkouts read alike, so name the machine and, when it holds several, the folder.
  const sharesEnvironment = group.members.some(
    (entry) => entry !== member && entry.project.environmentId === member.project.environmentId,
  );
  const checkout =
    group.members.length > 1
      ? [
          environments.find((entry) => entry.environmentId === member.project.environmentId)?.label,
          sharesEnvironment ? fileDisplayName(member.project.workspaceRoot) : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  return {
    title: gt("Project"),
    status: group.label,
    icon: "folder.badge.gearshape",
    separateBackground: false,
    items: [
      {
        id: "project-name",
        title: group.label,
        subtitle: checkout || undefined,
        icon: "folder",
        disabled: true,
        onPress: () => {},
      },
      {
        id: "project-settings",
        title: gt("Project settings"),
        icon: "gearshape",
        onPress: () =>
          openSettings(navigation, "SettingsProjectOverview", {
            project: selection.projectKey,
            environment: selection.environmentId,
          }),
      },
    ],
  };
}
