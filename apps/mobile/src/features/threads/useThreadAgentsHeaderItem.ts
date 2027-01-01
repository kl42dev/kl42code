import { useNavigation } from "@react-navigation/native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";

import type { AppBarAction } from "../../components/ui/AppBar.types";
import { useThreadRoster, useThreadRosterAccess } from "../../state/threadRoster";

/**
 * The ways into the thread's agents and linked threads from its bar. The button shows once there
 * is something to open, since the iPhone bar is short on room; the title menu always has it.
 */
export function useThreadAgentsHeaderItem(thread: EnvironmentThreadShell | undefined): {
  readonly action: AppBarAction | null;
  readonly open: (() => void) | null;
} {
  const gt = useGT();
  const navigation = useNavigation();
  const roster = useThreadRoster(
    thread ? { environmentId: thread.environmentId, threadId: thread.id } : null,
  );
  const access = useThreadRosterAccess(thread?.environmentId ?? null);
  const listed =
    roster !== null &&
    (roster.launchedFrom !== null ||
      roster.note !== null ||
      roster.subagents.length + roster.links.length + roster.hiddenLinks.length > 0);
  if (!thread || (!listed && access !== "editable")) return { action: null, open: null };
  const open = () =>
    navigation.navigate("ThreadAgents", {
      environmentId: thread.environmentId,
      threadId: thread.id,
    });
  return {
    open,
    action: listed
      ? {
          accessibilityLabel: gt("Agents and linked threads"),
          icon: "person.2",
          overflowOnly: true,
          separateBackground: false,
          onPress: open,
        }
      : null,
  };
}
