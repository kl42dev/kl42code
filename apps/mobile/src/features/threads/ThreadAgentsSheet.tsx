import { LegendList } from "@legendapp/list/react-native";
import {
  deriveWorkflowGroups,
  isActiveSubagentStatus,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ThreadRosterTarget } from "@t3tools/client-runtime/state/thread-roster";
import {
  selectVisibleThreadTaskLocators,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type NodeId,
  type OrchestrationV2Subagent,
  type ThreadId,
  type ThreadTaskGeneration,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useTargetedThreadTasks } from "../../state/threadTasks";
import {
  useEditThreadRoster,
  useThreadRoster,
  useThreadRosterAccess,
  type ThreadRosterEdit,
} from "../../state/threadRoster";
import { LinkThreadSheet } from "./LinkThreadSheet";
import { ThreadNoteSheet } from "./ThreadNoteSheet";
import { LaunchedFromRow, LinkedThreadRow, RosterLineRow } from "./ThreadRosterRows";
import { buildThreadAgentsRows, type ThreadAgentsRow } from "./threadAgentsRows";
import { SubagentRow } from "./SubagentRow";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { SubagentStopButton } from "./SubagentStopButton";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { subagentThreadTarget, type SubagentThreadTarget } from "./threadAgentsPresentation";
import { useLinkedThreadReach } from "../../state/linkedThread";

import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";

type AgentsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

const NO_SUBAGENTS: ReadonlyArray<OrchestrationV2Subagent> = [];

/** A linked thread placed the way an agent's thread is, so both open through the same rules. */
const asChild = (target: ThreadRosterTarget, label: string) =>
  target.isLocal
    ? { childThreadId: target.threadId }
    : {
        childThreadId: null,
        remoteChild: { environmentId: target.environmentId, threadId: target.threadId, label },
      };

/** Everyone the thread works with: its agents, linked threads and origin, and its note. */
export function ThreadAgentsSheet({
  route,
  provenGenerations,
}: StaticScreenProps<AgentsTarget> & {
  readonly provenGenerations?: ReadonlyMap<NodeId, ThreadTaskGeneration>;
}) {
  const target = route.params;
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const messages = useMessages();
  const config = useEnvironmentServerConfig(target.environmentId);
  const supportsTaskActions = config?.environment.capabilities.threadTaskActionsV1 === true;
  const roster = useThreadRoster(target);
  const access = useThreadRosterAccess(target.environmentId);
  const { edit, pending } = useEditThreadRoster(target);
  const [showHidden, setShowHidden] = useState(false);
  const [open, setOpen] = useState<{ readonly kind: "note" | "link" } | null>(null);
  const editable = access === "editable";
  if (open?.kind === "link" && !editable) setOpen(null);
  const closeSheet = (instance: { readonly kind: "note" | "link" }) =>
    setOpen((current) => (current === instance ? null : current));
  const subagents = roster?.subagents ?? NO_SUBAGENTS;
  const hasLiveAgent = (roster?.activeSubagentCount ?? 0) > 0;
  const rows = useMemo(
    () => buildThreadAgentsRows({ roster, access, showHidden }),
    [roster, access, showHidden],
  );
  // One subscription for the whole list, not one per row.
  const reach = useLinkedThreadReach(target.environmentId, [
    ...subagents,
    ...[
      ...(roster?.links ?? []),
      ...(roster?.hiddenLinks ?? []),
      ...(roster?.launchedFrom ? [roster.launchedFrom] : []),
    ].map((entry) => asChild(entry.target, "")),
  ]);
  const placeThread = (thread: ThreadRosterTarget) => {
    const environmentLabel = thread.isLocal
      ? null
      : (reach.labelOf(thread.environmentId) ?? gt("a linked environment"));
    const opens = subagentThreadTarget(
      asChild(thread, environmentLabel ?? ""),
      target.environmentId,
      reach.ownConnection,
      reach.isLinked,
    ) ?? { environmentId: thread.environmentId, threadId: thread.threadId };
    return { environmentLabel, target: opens };
  };
  const [visibleSubagentIds, setVisibleSubagentIds] = useState<ReadonlySet<string> | null>(null);
  const visibleTaskLocators =
    supportsTaskActions && provenGenerations !== undefined && provenGenerations.size > 0
      ? selectVisibleThreadTaskLocators(
          rows.flatMap((row) => (row.kind === "subagent" ? [row.subagent] : [])),
          visibleSubagentIds,
          (subagent) => subagent.id,
          (subagent) =>
            isActiveSubagentStatus(subagent.status) && provenGenerations.get(subagent.id) != null
              ? { kind: "subagent", taskId: subagent.id }
              : null,
          16,
        )
      : [];
  const batchedTasks = useTargetedThreadTasks(
    visibleTaskLocators.length > 0
      ? {
          environmentId: target.environmentId,
          threadId: target.threadId,
          targets: visibleTaskLocators,
        }
      : null,
  );
  const workflowGroups = useMemo(
    () =>
      new Map(
        deriveWorkflowGroups(projectedSubagentsToRuntime(subagents), messages).map((group) => [
          group.workflow.id,
          group,
        ]),
      ),
    [messages, subagents],
  );

  const openChildThread = (child: SubagentThreadTarget, title: string | null = null) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      openLinkedRead(child, child.linked, title, { source: target, replace: true });
      return;
    }
    if (
      openInspector(target, {
        type: "thread",
        environmentId: child.environmentId,
        threadId: child.threadId,
      })
    )
      return;
    // Replace this leaf sheet so the child enters the workspace stack expected by Home's Back button.
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };

  const handleViewableItemsChanged = (info: {
    readonly viewableItems: ReadonlyArray<{ readonly item: ThreadAgentsRow }>;
  }) => {
    const next = new Set(
      info.viewableItems.flatMap(({ item }) => (item.kind === "subagent" ? [item.key] : [])),
    );
    setVisibleSubagentIds((current) => {
      if (current !== null && current.size === next.size) {
        let same = true;
        for (const id of next) {
          if (!current.has(id)) {
            same = false;
            break;
          }
        }
        if (same) return current;
      }
      return next;
    });
  };

  const editLink = (change: ThreadRosterEdit, failureTitle: string) =>
    void edit(change, failureTitle);
  const renderRosterRow = (row: Exclude<ThreadAgentsRow, { readonly kind: "subagent" }>) => {
    switch (row.kind) {
      case "launchedFrom": {
        const title = row.origin.title ?? gt("Untitled thread");
        const place = placeThread(row.origin.target);
        return (
          <LaunchedFromRow
            title={title}
            {...place}
            onOpen={() => openChildThread(place.target, title)}
          />
        );
      }
      case "note":
        return (
          <RosterLineRow
            icon="text.alignleft"
            label={row.text ?? gt("Add note…")}
            accessibilityLabel={
              row.text === null ? gt("Add note…") : gt("Thread note: {note}", { note: row.text })
            }
            trailingIcon="chevron.right"
            onPress={() => setOpen({ kind: "note" })}
          />
        );
      case "empty":
        return (
          <Text className="py-6 text-center text-sm text-foreground-muted">
            <T>No agents or linked threads yet.</T>
          </Text>
        );
      case "linksHeading":
        return (
          <Text
            accessibilityRole="header"
            className="pt-5 pb-1 font-t3-medium text-xs text-foreground-muted"
          >
            <T>Linked threads</T>
          </Text>
        );
      case "link": {
        const title = row.link.title ?? gt("Untitled thread");
        const place = placeThread(row.link.target);
        return (
          <LinkedThreadRow
            link={row.link}
            title={title}
            {...place}
            hidden={row.hidden}
            editable={editable}
            disabled={pending}
            onOpen={() => openChildThread(place.target, title)}
            onEdit={editLink}
          />
        );
      }
      case "hiddenToggle":
        return (
          <RosterLineRow
            icon="eye.slash"
            label={gt("Hidden links ({count})", { count: row.count })}
            expanded={row.expanded}
            trailingIcon={row.expanded ? "chevron.up" : "chevron.down"}
            onPress={() => setShowHidden(!row.expanded)}
          />
        );
      case "linkThread":
        return (
          <RosterLineRow
            icon="link"
            label={gt("Link thread…")}
            onPress={() => setOpen({ kind: "link" })}
          />
        );
    }
  };

  const content = (
    <View className="flex-1">
      {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; sheets sit outside workspace columns and keep their own header handling. */}
      <LegendList
        data={rows}
        keyExtractor={(row) => row.key}
        getItemType={(row) => row.kind}
        extraData={{ editable, pending, reach, workflowGroups, tasks: batchedTasks.state }}
        estimatedItemSize={72}
        nestedScrollEnabled
        style={{ flex: 1 }}
        // UIKit must inset content beneath the floating translucent iOS header.
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingBottom: Math.max(insets.bottom, 16) + 8,
        }}
        onViewableItemsChanged={handleViewableItemsChanged}
        renderItem={({ item: row }) => {
          if (row.kind !== "subagent") return renderRosterRow(row);
          const { subagent } = row;
          const group = workflowGroups.get(subagent.id);
          const provenGeneration = provenGenerations?.get(subagent.id) ?? null;
          return group === undefined ? (
            <View className="border-b border-border">
              <AgentRow
                subagent={subagent}
                environmentId={target.environmentId}
                tickSeconds={hasLiveAgent}
                provenGeneration={provenGeneration}
                batchedTasksState={batchedTasks.state}
                target={subagentThreadTarget(
                  subagent,
                  target.environmentId,
                  reach.ownConnection,
                  reach.isLinked,
                )}
                onOpen={openChildThread}
              />
            </View>
          ) : (
            <ThreadWorkflowGroup
              environmentId={target.environmentId}
              subagent={subagent}
              group={group}
              provenGeneration={provenGeneration}
              batchedTasksState={batchedTasks.state}
              onOpen={(threadId) =>
                openChildThread({ environmentId: target.environmentId, threadId })
              }
            />
          );
        }}
      />
    </View>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt("Agents")} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
      {open?.kind === "note" ? (
        <ThreadNoteSheet
          threadRef={target}
          note={roster?.note ?? null}
          editable={editable}
          onClose={() => closeSheet(open)}
        />
      ) : open?.kind === "link" ? (
        <LinkThreadSheet threadRef={target} roster={roster} onClose={() => closeSheet(open)} />
      ) : null}
    </View>
  );
}

function AgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly target: SubagentThreadTarget | null;
  readonly tickSeconds: boolean;
  readonly provenGeneration?: ThreadTaskGeneration | null;
  readonly batchedTasksState?: ThreadTasksState;
  readonly onOpen: (child: SubagentThreadTarget, title: string | null) => void;
}) {
  const { subagent, target } = props;
  const gt = useGT();

  const row = (
    <View className="py-3.5">
      <SubagentRow
        environmentId={props.environmentId}
        subagent={subagent}
        {...(subagent.origin === "provider_native" ? { nativeSubagentId: subagent.id } : {})}
        canOpenRemote={target !== null}
        elapsed={<AgentElapsed subagent={subagent} tickSeconds={props.tickSeconds} />}
      />
    </View>
  );

  const content =
    target === null ? (
      <View
        accessible
        className="min-w-0 flex-1"
        accessibilityHint={gt("Provider-managed agent. Its work appears in the transcript.")}
      >
        {row}
      </View>
    ) : (
      <Pressable
        accessibilityRole="link"
        accessibilityHint={
          target.linked === undefined
            ? gt("Opens this agent's thread")
            : gt("Opens a read-only view of this agent's thread on {label}", {
                label: target.linked.label,
              })
        }
        onPress={() => props.onOpen(target, subagent.title)}
        className="min-w-0 flex-1 active:opacity-70"
      >
        {row}
      </Pressable>
    );

  return (
    <View className="flex-row items-center">
      {content}
      <SubagentStopButton
        environmentId={props.environmentId}
        subagent={subagent}
        provenGeneration={props.provenGeneration}
        batchedTasksState={props.batchedTasksState}
      />
    </View>
  );
}

function AgentElapsed(props: {
  readonly subagent: OrchestrationV2Subagent;
  readonly tickSeconds: boolean;
}) {
  const elapsed = useSubagentElapsed(props.subagent, props.tickSeconds);
  return elapsed === null ? null : (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  );
}

function useSubagentElapsed(
  subagent: Pick<OrchestrationV2Subagent, "status" | "startedAt" | "completedAt">,
  tickSeconds: boolean,
): string | null {
  const running = isOrchestrationV2WorkActive(subagent.status);
  const nowMs = useVisibleSecondClock(tickSeconds && running);
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: subagent.status,
      startedAt: subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt),
      completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
    },
    nowMs,
  );
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, messages);
}
