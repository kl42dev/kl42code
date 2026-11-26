import { useAtomValue } from "@effect/atom-react";
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  linkedAgentPanelNote,
  presentAgentPanel,
  type AgentPanel,
  selectAgentPanelCompaction,
} from "@t3tools/client-runtime/state/threads";
import {
  selectLinkedThreadToolsState,
  type ThreadToolsDirectReadRequest,
  type ThreadToolsOwnerAttribution,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools";
import type {
  CommandId,
  MessageId,
  ScopedThreadRef,
  ThreadContextPolicy,
  ThreadToolsSnapshot,
  ToolkitPolicySummary,
} from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { use, useState, type ReactNode } from "react";
import { View, useWindowDimensions } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useAppActive } from "../../lib/appState";
import { useDeadlinePassed } from "../../lib/clock";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { environmentSession } from "../../state/session";
import { useWorkspacePaneState } from "../layout/adaptive-workspace-context";
import { InspectorColumnVisibleContext } from "../layout/inspector-bar-store";
import {
  InspectorSheetContext,
  InspectorSheetOpenContext,
} from "../layout/workspace-inspector-sheet";
import {
  useDirectThreadTools,
  useLinkedAgentPanel,
  useMobileAgentPanel,
  useMobileContextPolicyActions,
  type SaveMobileContextPolicyResult,
} from "./agentPanel.logic";
import { isAgentInspectorReadActive, type UseDirectThreadToolsPort } from "./agentTools.logic";
import { AgentTasksSection } from "./AgentTasksSection";
import { AgentToolsSection } from "./AgentToolsSection";
import { MobileContextPolicySection } from "./ContextPolicySection";

function InspectorSection(props: {
  readonly title: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-3 border-b border-border py-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text accessibilityRole="header" className="font-t3-semibold text-base">
          {props.title}
        </Text>
        {props.action}
      </View>
      {props.children}
    </View>
  );
}

function CopySessionId({ value }: { readonly value: string }) {
  const gt = useGT();
  const [copiedUntil, setCopiedUntil] = useState<number | null>(null);
  const expired = useDeadlinePassed(copiedUntil);
  const copied = copiedUntil !== null && !expired;
  const copy = async () => {
    if (await tryCopyTextWithHaptic(value, { target: "native session ID" })) {
      setCopiedUntil(deadlineAfter(1_200));
    } else {
      Dialog.alert(gt("Could not copy session ID"));
    }
  };
  return (
    <IconButton
      accessibilityLabel={copied ? gt("Copied") : gt("Copy native session ID")}
      icon={copied ? "checkmark" : "doc.on.doc"}
      onPress={copy}
    />
  );
}

function InspectorRows(props: {
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly value: string;
    readonly copyable?: boolean;
  }>;
}) {
  return (
    <View className="gap-2">
      {props.rows.map((row) => (
        <View key={row.id} className="flex-row items-start gap-3">
          <Text className="min-w-0 flex-[2] text-sm text-foreground-muted">{row.label}</Text>
          <View className="min-w-0 flex-[3] flex-row items-center gap-1">
            <Text selectable={row.copyable === true} className="min-w-0 flex-1 text-sm">
              {row.value}
            </Text>
            {row.copyable ? <CopySessionId key={row.value} value={row.value} /> : null}
          </View>
        </View>
      ))}
    </View>
  );
}

const STATS_TABLE_MIN_WIDTH = 352;

function InspectorStats({
  rows,
}: {
  readonly rows: ReturnType<typeof presentAgentPanel>["statsRows"];
}) {
  const gt = useGT();
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const columns = width >= STATS_TABLE_MIN_WIDTH * Math.max(1, fontScale);
  const totalsLabel = gt("Recorded totals");
  const lastTurnLabel = gt("Last turn");
  return (
    <View
      className={columns ? "gap-2" : "gap-3"}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {columns ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="flex-row gap-2"
        >
          <View className="flex-[1.1]" />
          <Text className="min-w-0 flex-1 font-t3-medium text-xs text-foreground-muted">
            {totalsLabel}
          </Text>
          <Text className="min-w-0 flex-1 font-t3-medium text-xs text-foreground-muted">
            {lastTurnLabel}
          </Text>
        </View>
      ) : null}
      {rows.map(({ id, label, total, last }) => (
        <View
          key={id}
          accessible
          accessibilityLabel={gt("{label}. Recorded totals {total}. Last turn {last}.", {
            label,
            total,
            last,
          })}
          className={columns ? "flex-row items-start gap-2" : "gap-2 border-b border-border pb-3"}
        >
          {columns ? (
            <>
              <Text className="min-w-0 flex-[1.1] text-xs text-foreground-muted">{label}</Text>
              <Text className="min-w-0 flex-1 text-xs tabular-nums">{total}</Text>
              <Text className="min-w-0 flex-1 text-xs tabular-nums">{last}</Text>
            </>
          ) : (
            <>
              <Text className="font-t3-medium text-sm">{label}</Text>
              <View>
                <Text className="text-xs text-foreground-muted">{totalsLabel}</Text>
                <Text className="text-sm tabular-nums">{total}</Text>
              </View>
              <View>
                <Text className="text-xs text-foreground-muted">{lastTurnLabel}</Text>
                <Text className="text-sm tabular-nums">{last}</Text>
              </View>
            </>
          )}
        </View>
      ))}
    </View>
  );
}

function sameThreadToolsSnapshot(
  left: ThreadToolsSnapshot | undefined,
  right: ThreadToolsSnapshot | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.threadId === right.threadId &&
    left.sampledAt === right.sampledAt &&
    left.attachmentGeneration === right.attachmentGeneration &&
    left.attachment.state === right.attachment.state &&
    left.policy.revision === right.policy.revision &&
    left.policy.edit === right.policy.edit &&
    left.policy.restrictedWork === right.policy.restrictedWork &&
    left.policy.off.length === right.policy.off.length &&
    left.policy.unknownOffCount === right.policy.unknownOffCount &&
    left.deviceReadiness === right.deviceReadiness &&
    left.provider.visibility === right.provider.visibility &&
    left.groups.length === right.groups.length
  );
}

function sameToolkitPolicySummary(
  left: ToolkitPolicySummary | undefined,
  right: ToolkitPolicySummary | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.version === right.version &&
    left.revision === right.revision &&
    left.unknownOffCount === right.unknownOffCount &&
    left.restrictedWork === right.restrictedWork &&
    left.off.length === right.off.length &&
    left.off.every((id, index) => id === right.off[index])
  );
}

function sameThreadToolsAttribution(
  left: ThreadToolsOwnerAttribution | undefined,
  right: ThreadToolsOwnerAttribution | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return left.ownerThreadId === right.ownerThreadId && left.ownerTitle === right.ownerTitle;
}

function sameThreadToolsReadState(
  left: ThreadToolsReadState,
  right: ThreadToolsReadState,
): boolean {
  if (left === right) return true;
  if (left.status !== right.status) return false;
  switch (left.status) {
    case "collapsed":
    case "unsupported":
    case "forbidden":
    case "unattributable":
      return true;
    case "loading":
      return (
        sameThreadToolsSnapshot(left.previous, (right as typeof left).previous) &&
        sameThreadToolsAttribution(left.attribution, (right as typeof left).attribution)
      );
    case "ready":
    case "stale":
      return (
        sameThreadToolsSnapshot(left.snapshot, (right as typeof left).snapshot) &&
        sameThreadToolsAttribution(left.attribution, (right as typeof left).attribution)
      );
    case "error":
      return (
        left.reason === (right as typeof left).reason &&
        sameThreadToolsSnapshot(left.previous, (right as typeof left).previous) &&
        sameThreadToolsAttribution(left.attribution, (right as typeof left).attribution)
      );
    case "linked":
      return sameToolkitPolicySummary(left.summary, (right as typeof left).summary);
  }
}

export function AgentInspector({
  threadRef,
  projectPath,
  compactDisabled,
  onSendCommand,
  active = true,
  directToolsPort,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectPath: string | null;
  readonly compactDisabled: boolean;
  readonly onSendCommand: (text: string) => Promise<MessageId | null>;
  readonly active?: boolean;
  readonly directToolsPort?: UseDirectThreadToolsPort;
}) {
  const gt = useGT();
  const { panel, compactTarget, environmentLabel, collapsedToolsSummary, toolsTarget } =
    useMobileAgentPanel(threadRef, projectPath);
  const [submitting, setSubmitting] = useState(false);
  const attributionUnavailable = toolsTarget.kind === "unattributable";
  const isNativeChild = toolsTarget.kind !== "self";
  const targetThreadId =
    toolsTarget.kind === "unattributable" ? threadRef.threadId : toolsTarget.targetThreadId;
  const toolsTargetKey = `${threadRef.environmentId}:${threadRef.threadId}:${attributionUnavailable ? "unknown" : targetThreadId}`;
  const [expandedTargetKey, setExpandedTargetKey] = useState<string | null>(null);
  const toolsExpanded = expandedTargetKey === toolsTargetKey;
  const mayReadTools = active && !attributionUnavailable && toolsExpanded;
  // Pass the selected thread ID so the shared controller resolves native-child lineage
  // without opening a cold owning-thread detail subscription.
  const toolsRequest: ThreadToolsDirectReadRequest = {
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    expanded: mayReadTools,
  };
  const defaultTools = useDirectThreadTools(
    directToolsPort === undefined ? toolsRequest : { ...toolsRequest, expanded: false },
  );
  const tools = directToolsPort === undefined ? defaultTools : directToolsPort(toolsRequest);
  const [retainedToolsDisplay, setRetainedToolsDisplay] = useState<{
    readonly key: string;
    readonly expanded: boolean;
    readonly state: ThreadToolsReadState;
    readonly collapsedSummary: ToolkitPolicySummary | undefined;
  } | null>(null);
  if (
    active &&
    (retainedToolsDisplay === null ||
      retainedToolsDisplay.key !== toolsTargetKey ||
      retainedToolsDisplay.expanded !== toolsExpanded ||
      !sameThreadToolsReadState(retainedToolsDisplay.state, tools.state) ||
      !sameToolkitPolicySummary(retainedToolsDisplay.collapsedSummary, collapsedToolsSummary))
  ) {
    setRetainedToolsDisplay({
      key: toolsTargetKey,
      expanded: toolsExpanded,
      state: tools.state,
      collapsedSummary: collapsedToolsSummary,
    });
  }
  const retainedForTarget =
    retainedToolsDisplay !== null && retainedToolsDisplay.key === toolsTargetKey
      ? retainedToolsDisplay
      : null;
  const displayedToolsExpanded = active ? toolsExpanded : (retainedForTarget?.expanded ?? false);
  const displayedToolsState: ThreadToolsReadState = active
    ? tools.state
    : (retainedForTarget?.state ?? { status: "collapsed" });
  const displayedCollapsedSummary = active
    ? collapsedToolsSummary
    : (retainedForTarget?.collapsedSummary ?? collapsedToolsSummary);
  const compaction = selectAgentPanelCompaction(
    panel,
    compactTarget,
    compactDisabled || submitting,
  );
  const contextPolicyActions = useMobileContextPolicyActions(
    threadRef,
    active && panel?.context.policy?.editable.canWriteAnyAction === true,
  );
  const compact = async () => {
    if (compaction !== "enabled") return;
    setSubmitting(true);
    try {
      await onSendCommand("/compact");
    } catch {
      Dialog.alert(gt("Failed to compact context."));
    }
    setSubmitting(false);
  };

  const config = useAtomValue(environmentSession.initialConfigValueAtom(threadRef.environmentId));
  const tasks =
    active && config?.environment.capabilities.threadTasksV1 === true ? (
      <AgentTasksSection
        mode="direct"
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
      />
    ) : null;

  return (
    <>
      <AppBar title={gt("Agent")} />
      <AgentInspectorDetails
        tasks={tasks}
        panel={panel}
        canEditContextPolicy={contextPolicyActions.canEdit}
        onSaveContextPolicy={contextPolicyActions.savePolicy}
        compactAction={
          compaction === "hidden" ? null : (
            <Button
              label={gt("Compact now")}
              disabled={compaction === "disabled"}
              loading={submitting}
              size="compact"
              onPress={compact}
            />
          )
        }
        toolsSection={
          <AgentToolsSection
            key={toolsTargetKey}
            state={displayedToolsState}
            expanded={displayedToolsExpanded}
            onToggleExpanded={() => {
              if (!active) return;
              setExpandedTargetKey((current) =>
                current === toolsTargetKey ? null : toolsTargetKey,
              );
            }}
            onRefresh={!active || attributionUnavailable ? undefined : tools.refresh}
            collapsedSummary={displayedCollapsedSummary}
            environmentLabel={environmentLabel}
            isNativeChild={isNativeChild}
            attributionUnavailable={attributionUnavailable}
          />
        }
      />
    </>
  );
}

/** Keeps inspector reads scoped to the active sheet or column without blanking the mounted surface. */
export function AgentInspectorWhileVisible({
  routeFocused,
  ...props
}: Parameters<typeof AgentInspector>[0] & { readonly routeFocused: boolean }) {
  const { panes, fileInspector } = useWorkspacePaneState();
  const inSheet = use(InspectorSheetContext) !== null;
  const sheetOpen = use(InspectorSheetOpenContext);
  const nativeColumnVisible = use(InspectorColumnVisibleContext);
  const appActive = useAppActive();
  const active =
    routeFocused &&
    appActive &&
    isAgentInspectorReadActive({
      inSheet,
      sheetOpen,
      columnSupported: fileInspector.supported,
      auxiliaryPaneVisible: panes.auxiliaryPaneVisible,
      nativeColumnVisible,
    });
  return <AgentInspector {...props} active={active} />;
}

export function LinkedAgentInspector({ target }: { readonly target: LinkedThreadTarget }) {
  const resolve = useMessages();
  const { panel, toolkitPolicySummary } = useLinkedAgentPanel(target);
  const linkedKey = `${target.viaEnvironmentId}:${target.environmentId}:${target.threadId}`;
  const [expandedLinkedKey, setExpandedLinkedKey] = useState<string | null>(null);
  const toolsExpanded = expandedLinkedKey === linkedKey;
  const toolsState = selectLinkedThreadToolsState({
    expanded: toolsExpanded,
    summary: toolkitPolicySummary,
  });
  const config = useAtomValue(environmentSession.initialConfigValueAtom(target.viaEnvironmentId));
  const tasks =
    config?.environment.capabilities.peerThreadTasksRelayV1 === true ? (
      <AgentTasksSection
        mode="linked"
        viaEnvironmentId={target.viaEnvironmentId}
        environmentId={target.environmentId}
        threadId={target.threadId}
        environmentLabel={target.label}
      />
    ) : null;
  return (
    <AgentInspectorDetails
      tasks={tasks}
      panel={panel}
      connectionNote={linkedAgentPanelNote(target.label, resolve)}
      toolsSection={
        <AgentToolsSection
          key={linkedKey}
          state={toolsState}
          expanded={toolsExpanded}
          onToggleExpanded={() =>
            setExpandedLinkedKey((current) => (current === linkedKey ? null : linkedKey))
          }
          collapsedSummary={toolkitPolicySummary}
          environmentLabel={target.label}
        />
      }
    />
  );
}

function AgentInspectorDetails({
  tasks,
  panel,
  compactAction,
  canEditContextPolicy = false,
  onSaveContextPolicy,
  connectionNote,
  toolsSection,
}: {
  readonly tasks?: ReactNode;
  readonly panel: AgentPanel | null;
  readonly compactAction?: ReactNode;
  readonly canEditContextPolicy?: boolean;
  readonly onSaveContextPolicy?: (
    contextPolicy: ThreadContextPolicy | null,
    commandId: CommandId,
  ) => Promise<SaveMobileContextPolicyResult>;
  readonly connectionNote?: string;
  readonly toolsSection?: ReactNode;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const rows = panel === null ? null : presentAgentPanel(panel, locale, resolve);
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-4 pb-8"
      className="flex-1 bg-screen"
    >
      {tasks}
      {rows === null ? (
        <Text className="py-4 text-sm text-foreground-muted">
          {gt("Agent details are unavailable.")}
        </Text>
      ) : (
        <>
          <InspectorSection title={gt("Session")}>
            {connectionNote ? (
              <Text className="text-sm text-foreground-muted">{connectionNote}</Text>
            ) : null}
            <InspectorRows rows={rows.sessionRows} />
          </InspectorSection>
          <InspectorSection title={gt("Context")} action={compactAction}>
            {rows.contextMeter.used === null ? null : (
              <View className="gap-1.5">
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  className="relative h-1 rounded-full bg-subtle-strong"
                >
                  <View
                    className="h-full rounded-full bg-foreground/65"
                    style={{ width: `${rows.contextMeter.used}%` }}
                  />
                  {rows.contextMeter.ticks.map((tick) => (
                    <View
                      key={tick}
                      className="absolute -top-0.5 h-2 w-px bg-foreground"
                      style={{ left: `${tick}%` }}
                    />
                  ))}
                </View>
                {rows.contextMeter.markers.length > 0 ? (
                  <View className="gap-0.5">
                    {rows.contextMeter.markers.map((marker) => (
                      <Text
                        key={`${marker.kind}:${marker.tokens}`}
                        className="text-xs text-foreground-muted tabular-nums"
                      >
                        {marker.label}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            )}
            <InspectorRows rows={rows.contextRows} />
            {panel !== null && panel.context.policy !== null && rows.contextPolicy !== null ? (
              <MobileContextPolicySection
                policy={panel.context.policy}
                presented={rows.contextPolicy}
                canEdit={canEditContextPolicy}
                {...(onSaveContextPolicy === undefined ? {} : { onSave: onSaveContextPolicy })}
              />
            ) : null}
          </InspectorSection>
          <InspectorSection title={gt("Stats")}>
            <InspectorStats rows={rows.statsRows} />
            {rows.statsNotes.map((note) => (
              <Text key={note} className="text-xs text-foreground-muted">
                {note}
              </Text>
            ))}
          </InspectorSection>
          {toolsSection}
        </>
      )}
    </ScreenScrollView>
  );
}
