import { useProjectOrganization } from "../settings/useProjectOrganization";
import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_SNOOZE_PRESETS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { appAtomRegistry } from "../../state/atom-registry";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";
import { projectSnoozeEnvironmentsAtom } from "../../state/use-wake-project";
import type { HomeProjectScope } from "../home/homeThreadList";
import { ProjectSnoozeRow, useProjectGroupSnooze } from "../settings/ProjectSnoozeRow";

export function SidebarProjectSnooze({
  scope,
  shelf = false,
}: {
  readonly scope: HomeProjectScope;
  readonly shelf?: boolean;
}) {
  const gt = useGT();
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const members = scope.projects.filter((member) => connected.includes(member.environmentId));
  const snooze = useProjectGroupSnooze(members);
  const { organize, isOrganizing } = useProjectOrganization(members, (member) =>
    appAtomRegistry.get(projectSnoozeEnvironmentsAtom).has(member.environmentId),
  );
  if (!shelf && !snooze) return null;
  const server =
    configs.get(scope.representative.environmentId) ??
    (members[0] && configs.get(members[0].environmentId));
  return (
    <View>
      <AppText className="px-4 pt-2 text-sm font-medium" numberOfLines={1}>
        {shelf ? gt("Snoozed project: {name}", { name: scope.title }) : scope.title}
      </AppText>
      {snooze && (
        <ProjectSnoozeRow
          snooze={snooze}
          presets={server?.settings.snoozePresets ?? DEFAULT_SNOOZE_PRESETS}
          disabled={isOrganizing}
          onChange={(targets, snoozedUntil) => void organize({ snoozedUntil }, targets)}
        />
      )}
    </View>
  );
}
