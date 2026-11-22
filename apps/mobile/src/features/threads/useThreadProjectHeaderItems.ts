import type { ScopedProjectRef } from "@t3tools/contracts";
import { fileDisplayName } from "@t3tools/shared/path";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Platform } from "react-native";

import { useEnvironments } from "../../state/environments";
import { settingsProjectSelectionFor } from "../settings/settings-environment-filter.logic";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { openSettings } from "../settings/settings-navigation";
import { threadProjectHeaderItems } from "./thread-project-header";

/** The thread's own project, opening Project settings on exactly its checkout. */
export function useThreadProjectHeaderItems(projectRef: ScopedProjectRef | null) {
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
  if (!selection || !group || !member) return { menu: null, action: null };
  // Grouped checkouts read alike, so name the machine and, when it holds several, the folder.
  const sharesEnvironment = group.members.some(
    (entry) => entry !== member && entry.project.environmentId === member.project.environmentId,
  );
  const checkoutLabel =
    group.members.length > 1
      ? [
          environments.find((entry) => entry.environmentId === member.project.environmentId)?.label,
          sharesEnvironment ? fileDisplayName(member.project.workspaceRoot) : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  return threadProjectHeaderItems(Platform.OS, {
    title: gt("Project"),
    settingsLabel: gt("Project settings"),
    projectLabel: group.label,
    checkoutLabel,
    onOpenSettings: () =>
      openSettings(navigation, "SettingsProjectOverview", {
        project: selection.projectKey,
        environment: selection.checkout.environmentId,
        checkout: selection.checkout.projectId,
      }),
  });
}
