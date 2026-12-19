import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { relativeTime } from "../../lib/time";
import type { TeamHostListItem, TeamHostProjectGroup } from "./teamHostProjects";

/** One row of a team host's project-grouped thread list, shared by the Code page and Settings. */
export function TeamHostListRow({
  item,
  onOpenProject,
  onOpenThread,
}: {
  readonly item: TeamHostListItem;
  readonly onOpenProject: (group: TeamHostProjectGroup) => void;
  readonly onOpenThread: (thread: OrchestrationV2ThreadShell) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  switch (item.type) {
    case "project": {
      const title = item.group.title ?? gt("Other project");
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt(
            "{project}, {count, plural, one {{count} thread} other {{count} threads}}",
            { project: title, count: item.total },
          )}
          onPress={() => onOpenProject(item.group)}
          className="flex-row items-center gap-2 px-2 pb-1 pt-4"
        >
          <SymbolView name="folder.fill" size={14} tintColorClassName="accent-foreground-muted" />
          <Text
            textRole="footnote"
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-semibold text-foreground-muted"
          >
            {title}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {String(item.total)}
          </Text>
        </Pressable>
      );
    }
    case "more":
      return (
        <Pressable
          accessibilityRole="button"
          onPress={() => onOpenProject(item.group)}
          className="px-3 py-2"
        >
          <Text className="text-sm text-foreground-muted">
            {gt("Show {count} more", { count: item.hidden })}
          </Text>
        </Pressable>
      );
    case "thread": {
      const { thread } = item;
      const title = thread.title || gt("Untitled thread");
      const updated = relativeTime(DateTime.formatIso(thread.updatedAt), undefined, m);
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={title}
          onPress={() => onOpenThread(thread)}
          className="flex-row items-center gap-3 rounded-xl px-3 py-2.5 active:bg-subtle"
        >
          <View className="min-w-0 flex-1 gap-0.5">
            <Text numberOfLines={2} className="text-base text-foreground">
              {title}
            </Text>
            {thread.branch ? (
              <Text numberOfLines={1} className="text-xs text-foreground-muted">
                {thread.branch}
              </Text>
            ) : null}
          </View>
          <Text className="text-xs text-foreground-muted">{updated}</Text>
        </Pressable>
      );
    }
  }
}
