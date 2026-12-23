import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import type { TeamHostListItem, TeamHostProjectGroup } from "./teamHostProjects";

// The platform minimum touch target, matching SegmentedControl's touch size.
const ROW_MIN_HEIGHT = Platform.OS === "android" ? "min-h-[48px]" : "min-h-[44px]";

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
        <View className="pt-3">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt(
              "{project}, {count, plural, one {{count} thread} other {{count} threads}}",
              { project: title, count: item.total },
            )}
            onPress={() => onOpenProject(item.group)}
            className={cn(
              ROW_MIN_HEIGHT,
              "flex-row items-center gap-2 rounded-xl px-3 py-2 active:bg-subtle",
            )}
          >
            <SymbolView name="folder.fill" size={14} tintColorClassName="accent-foreground-muted" />
            <Text
              numberOfLines={1}
              className="min-w-0 flex-1 text-sm font-t3-semibold text-foreground"
            >
              {title}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {String(item.total)}
            </Text>
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
          </Pressable>
        </View>
      );
    }
    case "more":
      return (
        <Pressable
          accessibilityRole="button"
          onPress={() => onOpenProject(item.group)}
          className={cn(
            ROW_MIN_HEIGHT,
            "flex-row items-center gap-2 rounded-xl px-3 py-2 active:bg-subtle",
          )}
        >
          <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground-muted">
            {gt("Show {count} more", { count: item.hidden })}
          </Text>
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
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
          className={cn(
            ROW_MIN_HEIGHT,
            "flex-row items-center gap-3 rounded-xl px-3 py-2.5 active:bg-subtle",
          )}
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
