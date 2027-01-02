import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";

export function useProjectOrganization(
  allMembers: readonly EnvironmentProject[],
  canChange: (member: EnvironmentProject) => boolean,
) {
  const gt = useGT();
  const organizeProject = useAtomCommand(projectEnvironment.update, {
    label: "project update",
    reportFailure: true,
  });
  const [isOrganizing, setIsOrganizing] = useState(false);
  // One machine at a time, stopping at the first failure, as web does.
  const organize = async (
    input: {
      readonly pinned?: boolean;
      readonly archived?: boolean;
      readonly snoozedUntil?: string | null;
    },
    members: ReadonlyArray<EnvironmentProject> = allMembers,
  ) => {
    setIsOrganizing(true);
    for (const member of members) {
      if (!canChange(member)) {
        Dialog.alert(
          gt("Failed to update project"),
          gt("This connection can no longer change it."),
        );
        break;
      }
      const result = await organizeProject({
        environmentId: member.environmentId,
        input: { projectId: member.id, ...input },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          Dialog.alert(
            gt('Failed to update "{project}"', { project: member.title }),
            error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : gt("An error occurred."),
          );
        }
        break;
      }
    }
    setIsOrganizing(false);
  };

  return { organize, isOrganizing };
}
