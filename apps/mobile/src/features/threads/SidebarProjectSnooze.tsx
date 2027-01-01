import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_SNOOZE_PRESETS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
  const update = useAtomCommand(projectEnvironment.update);
  const [saving, setSaving] = useState(false);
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
          disabled={saving}
          onChange={async (targets, snoozedUntil) => {
            setSaving(true);
            try {
              for (const member of targets) {
                if (!appAtomRegistry.get(projectSnoozeEnvironmentsAtom).has(member.environmentId)) {
                  Dialog.alert(
                    gt("Failed to update project"),
                    gt("This connection can no longer change it."),
                  );
                  break;
                }
                const result = await update({
                  environmentId: member.environmentId,
                  input: { projectId: member.id, snoozedUntil },
                });
                if (result._tag === "Failure") break;
              }
            } finally {
              setSaving(false);
            }
          }}
        />
      )}
    </View>
  );
}
