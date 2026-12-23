import type { ThreadToolsGroupId, ToolkitPolicySummary } from "@t3tools/contracts";
import type { ThreadToolsReadState } from "@t3tools/client-runtime/state/thread-tools-fixtures";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform, Pressable, useWindowDimensions, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import {
  describeToolsReadAnnouncement,
  presentThreadToolsState,
  shouldStackToolsRow,
  type PresentedDirectToolsSnapshot,
  type PresentedLinkedToolsSummary,
  type PresentedProviderInventory,
  type PresentedToolGroup,
} from "./agentTools.logic";

export interface AgentToolsSectionProps {
  readonly state: ThreadToolsReadState;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onRefresh?: (() => void) | undefined;
  readonly collapsedSummary?: ToolkitPolicySummary | undefined;
  readonly environmentLabel?: string | undefined;
  readonly isNativeChild?: boolean | undefined;
  readonly attributionUnavailable?: boolean | undefined;
}

const LIVE_REGION_HIDDEN_STYLE = {
  position: "absolute",
  width: 1,
  height: 1,
  overflow: "hidden",
  opacity: 0,
} as const;

function StatusPill(props: {
  readonly label: string;
  readonly tone?: "neutral" | "warning" | "danger";
}) {
  const tone = props.tone ?? "neutral";
  return (
    <View
      className={cn(
        "self-start rounded-full px-2.5 py-0.5",
        tone === "danger" ? "bg-danger" : tone === "warning" ? "bg-subtle-strong" : "bg-subtle",
      )}
    >
      <Text
        className={cn(
          "text-xs font-t3-medium",
          tone === "danger" ? "text-danger-foreground" : "text-foreground-muted",
        )}
      >
        {props.label}
      </Text>
    </View>
  );
}

function AdaptiveDetailRow(props: {
  readonly label: string;
  readonly value: string;
  readonly stacked: boolean;
  readonly emphasis?: "normal" | "danger";
}) {
  return (
    <View className={props.stacked ? "gap-0.5" : "flex-row items-start justify-between gap-3"}>
      <Text
        className={
          props.stacked
            ? "text-xs text-foreground-muted"
            : "min-w-0 flex-[2] text-xs text-foreground-muted"
        }
      >
        {props.label}
      </Text>
      <Text
        className={cn(
          props.stacked ? "text-sm" : "min-w-0 flex-[3] text-sm",
          props.emphasis === "danger" && "text-danger-foreground",
        )}
      >
        {props.value}
      </Text>
    </View>
  );
}

function ToolkitGroupCard(props: {
  readonly group: PresentedToolGroup;
  readonly expanded: boolean;
  readonly stacked: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const { group, expanded, stacked } = props;
  const countLabel = gt("{count, plural, one {{count} tool} other {{count} tools}}", {
    count: group.toolCount,
  });
  return (
    <View className="rounded-xl border border-border bg-card-alt">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={gt("{group}, {choice}, {count}", {
          group: group.label,
          choice: group.choiceLabel,
          count: countLabel,
        })}
        accessibilityHint={
          expanded ? gt("Hides tools in this group") : gt("Shows tools in this group")
        }
        onPress={props.onToggle}
        className="min-h-[44px] px-3 py-2.5 active:opacity-70 android:min-h-[48px]"
      >
        <View
          className={stacked ? "gap-1.5" : "flex-row flex-wrap items-center justify-between gap-2"}
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <SymbolView
              name={expanded ? "chevron.down" : "chevron.right"}
              size={12}
              tintColorClassName="accent-icon-muted"
            />
            <Text className="min-w-0 shrink font-t3-medium text-sm">{group.label}</Text>
          </View>
          <View className="flex-row flex-wrap items-center gap-1.5">
            <StatusPill
              label={group.choiceLabel}
              tone={group.choice === "off" ? "warning" : "neutral"}
            />
            <Text className="text-xs text-foreground-muted">
              {gt("{control} · {count}", { control: group.controlLabel, count: countLabel })}
            </Text>
          </View>
        </View>
      </Pressable>

      {expanded ? (
        <View className="border-t border-border">
          {group.tools.length === 0 ? (
            <Text className="px-3 py-2.5 text-xs text-foreground-muted">
              {gt("No tools reported in this group.")}
            </Text>
          ) : (
            group.tools.map((tool, index) => (
              <View
                key={tool.name}
                className={cn("gap-1 px-3 py-2.5", index > 0 && "border-t border-border")}
              >
                <View
                  className={
                    stacked ? "gap-1" : "flex-row flex-wrap items-start justify-between gap-2"
                  }
                >
                  <Text selectable className="min-w-0 shrink font-mono text-xs text-foreground">
                    {tool.name}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {tool.destructiveLabel
                      ? gt("{access} · {effect} · {hint}", {
                          access: tool.accessLabel,
                          effect: tool.effectLabel,
                          hint: tool.destructiveLabel,
                        })
                      : gt("{access} · {effect}", {
                          access: tool.accessLabel,
                          effect: tool.effectLabel,
                        })}
                  </Text>
                </View>
                <Text className="text-xs text-foreground-muted">
                  {gt("{listing} · {evidence}", {
                    listing: tool.listingLabel,
                    evidence: tool.serverEvidenceLabel,
                  })}
                </Text>
                {tool.callGateLabel ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt("Call gate: {reason}", { reason: tool.callGateLabel })}
                  </Text>
                ) : null}
                {tool.hiddenReasonLabel ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt("Hidden: {reason}", { reason: tool.hiddenReasonLabel })}
                  </Text>
                ) : null}
                {tool.requirementsLabel ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt("Requires: {requirements}", { requirements: tool.requirementsLabel })}
                  </Text>
                ) : null}
              </View>
            ))
          )}
        </View>
      ) : null}
    </View>
  );
}

function OwnerProviderBlock(props: {
  readonly provider: PresentedProviderInventory;
  readonly stacked: boolean;
}) {
  const gt = useGT();
  const { provider, stacked } = props;
  return (
    <View className="gap-3 border-t border-border pt-3">
      <Text accessibilityRole="header" className="font-t3-semibold text-sm">
        {gt("Provider")}
      </Text>
      <View className="gap-2">
        <AdaptiveDetailRow label={gt("Driver")} value={provider.driverLabel} stacked={stacked} />
        <AdaptiveDetailRow
          label={gt("T3 delivery")}
          value={provider.deliveryLabel}
          stacked={stacked}
        />
      </View>

      <View className="gap-1.5">
        <View
          className={stacked ? "gap-0.5" : "flex-row flex-wrap items-center justify-between gap-2"}
        >
          <Text className="font-t3-medium text-xs text-foreground-muted">{gt("Native tools")}</Text>
          <Text className="text-xs text-foreground-muted">{provider.native.coverageNote}</Text>
        </View>
        {provider.native.emptyLabel ? (
          <Text className="text-xs text-foreground-muted">{provider.native.emptyLabel}</Text>
        ) : (
          <View className="gap-1">
            {provider.native.countLabel ? (
              <Text className="text-xs text-foreground">{provider.native.countLabel}</Text>
            ) : null}
            {provider.native.knownNames.length > 0 ? (
              <Text className="text-xs text-foreground-muted">
                {gt("Reported familiar names: {names}", {
                  names: provider.native.knownNames.join(", "),
                })}
              </Text>
            ) : null}
          </View>
        )}
        {provider.native.truncatedNote ? (
          <Text className="text-xs text-foreground-muted">{provider.native.truncatedNote}</Text>
        ) : null}
      </View>

      <View className="gap-1.5">
        <View
          className={stacked ? "gap-0.5" : "flex-row flex-wrap items-center justify-between gap-2"}
        >
          <Text className="font-t3-medium text-xs text-foreground-muted">
            {gt("Provider MCP servers")}
          </Text>
          <Text className="text-xs text-foreground-muted">{provider.mcp.coverageNote}</Text>
        </View>
        {provider.mcp.emptyLabel ? (
          <Text className="text-xs text-foreground-muted">{provider.mcp.emptyLabel}</Text>
        ) : (
          <View className="gap-1.5">
            {provider.mcp.rows.map((server) => (
              <View
                key={server.id}
                className={
                  stacked
                    ? "gap-0.5 rounded-lg bg-subtle px-2.5 py-2"
                    : "flex-row flex-wrap items-start justify-between gap-2 rounded-lg bg-subtle px-2.5 py-2"
                }
              >
                <Text selectable className="min-w-0 shrink font-t3-medium text-xs text-foreground">
                  {server.label}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {[server.stateLabel, server.sourceLabel, server.toolCountLabel]
                    .filter((part): part is string => part !== null)
                    .join(" · ")}
                </Text>
              </View>
            ))}
          </View>
        )}
        {provider.mcp.truncatedNote ? (
          <Text className="text-xs text-foreground-muted">{provider.mcp.truncatedNote}</Text>
        ) : null}
      </View>

      <View className="gap-1.5">
        <View
          className={stacked ? "gap-0.5" : "flex-row flex-wrap items-center justify-between gap-2"}
        >
          <Text className="font-t3-medium text-xs text-foreground-muted">
            {gt("Extensions & plugins")}
          </Text>
          <Text className="text-xs text-foreground-muted">{provider.extensions.coverageNote}</Text>
        </View>
        {provider.extensions.emptyLabel ? (
          <Text className="text-xs text-foreground-muted">{provider.extensions.emptyLabel}</Text>
        ) : (
          <View className="gap-1.5">
            {provider.extensions.rows.map((plugin) => (
              <View
                key={plugin.id}
                className={
                  stacked
                    ? "gap-0.5 rounded-lg bg-subtle px-2.5 py-2"
                    : "flex-row flex-wrap items-start justify-between gap-2 rounded-lg bg-subtle px-2.5 py-2"
                }
              >
                <Text selectable className="min-w-0 shrink font-t3-medium text-xs text-foreground">
                  {plugin.label}
                </Text>
                <Text className="text-xs text-foreground-muted">{plugin.stateLabel}</Text>
              </View>
            ))}
            {provider.extensions.activityLabel ? (
              <Text className="text-xs text-foreground-muted">
                {provider.extensions.activityLabel}
              </Text>
            ) : null}
          </View>
        )}
        {provider.extensions.truncatedNote ? (
          <Text className="text-xs text-foreground-muted">{provider.extensions.truncatedNote}</Text>
        ) : null}
      </View>
    </View>
  );
}

function DirectSnapshotBody(props: {
  readonly view: PresentedDirectToolsSnapshot;
  readonly stacked: boolean;
  readonly expandedGroups: ReadonlySet<ThreadToolsGroupId>;
  readonly onToggleGroup: (id: ThreadToolsGroupId) => void;
}) {
  const gt = useGT();
  const { view, stacked, expandedGroups, onToggleGroup } = props;
  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="text-xs text-foreground-muted">{view.policyReadOnlyNote}</Text>
        {view.nativeChildNote ? (
          <Text className="text-xs text-foreground-muted">{view.nativeChildNote}</Text>
        ) : null}
        <Text className="text-xs text-foreground-muted">{view.catalogCaution}</Text>
      </View>

      <View className="gap-2">
        <AdaptiveDetailRow
          label={gt("Connection")}
          value={view.attachmentLabel}
          stacked={stacked}
        />
        {view.offSummaryLabel ? (
          <AdaptiveDetailRow
            label={gt("Toolkits off")}
            value={view.offSummaryLabel}
            stacked={stacked}
          />
        ) : null}
        <AdaptiveDetailRow
          label={gt("Restricted work")}
          value={view.restrictedWorkLabel}
          stacked={stacked}
        />
        <AdaptiveDetailRow label={gt("Forge")} value={view.forgeLabel} stacked={stacked} />
        <AdaptiveDetailRow
          label={gt("Device host")}
          value={view.deviceReadinessLabel}
          stacked={stacked}
          emphasis={view.deviceUnavailable ? "danger" : "normal"}
        />
        <AdaptiveDetailRow
          label={gt("Catalog")}
          value={
            view.catalogListTimeLabel
              ? gt("{mode} · {provenance} · {time}", {
                  mode: view.catalogModeLabel,
                  provenance: view.catalogProvenanceLabel,
                  time: view.catalogListTimeLabel,
                })
              : gt("{mode} · {provenance}", {
                  mode: view.catalogModeLabel,
                  provenance: view.catalogProvenanceLabel,
                })
          }
          stacked={stacked}
        />
        <AdaptiveDetailRow label={gt("Sample")} value={view.sampledAtLabel} stacked={stacked} />
      </View>

      <View className="gap-2 border-t border-border pt-3">
        <Text accessibilityRole="header" className="font-t3-semibold text-sm">
          {gt("Capabilities")}
        </Text>
        <View className="gap-1.5">
          {view.capabilities.map((capability) => (
            <AdaptiveDetailRow
              key={capability.id}
              label={capability.label}
              value={
                capability.differs
                  ? gt("Current: {issued} · Next: {next} (changes on next attachment)", {
                      issued: capability.issuedLabel,
                      next: capability.nextLabel,
                    })
                  : gt("Current: {issued} · Next: {next}", {
                      issued: capability.issuedLabel,
                      next: capability.nextLabel,
                    })
              }
              stacked={stacked}
            />
          ))}
        </View>
      </View>

      <View className="gap-2 border-t border-border pt-3">
        <Text accessibilityRole="header" className="font-t3-semibold text-sm">
          {gt("T3 toolkits")}
        </Text>
        <View className="gap-2">
          {view.groups.map((group) => (
            <ToolkitGroupCard
              key={group.id}
              group={group}
              expanded={expandedGroups.has(group.id)}
              stacked={stacked}
              onToggle={() => onToggleGroup(group.id)}
            />
          ))}
        </View>
        {view.unknownDescriptorNote ? (
          <Text className="text-xs text-foreground-muted">{view.unknownDescriptorNote}</Text>
        ) : null}
      </View>

      {view.provider ? <OwnerProviderBlock provider={view.provider} stacked={stacked} /> : null}
    </View>
  );
}

function LinkedSummaryBody(props: {
  readonly view: PresentedLinkedToolsSummary;
  readonly stacked: boolean;
}) {
  const gt = useGT();
  const { view, stacked } = props;
  return (
    <View className="gap-2">
      <Text className="text-xs text-foreground-muted">{view.destinationNote}</Text>
      <Text className="text-xs text-foreground-muted">{view.statusNote}</Text>
      {view.hasSummary ? (
        <View className="gap-2 pt-1">
          {view.offLabels.length > 0 ? (
            <AdaptiveDetailRow
              label={gt("Toolkits off")}
              value={view.offLabels.join(", ")}
              stacked={stacked}
            />
          ) : null}
          {view.unknownOffNote ? (
            <Text className="text-xs text-foreground-muted">{view.unknownOffNote}</Text>
          ) : null}
          {view.restrictedWorkLabel ? (
            <AdaptiveDetailRow
              label={gt("Restricted work")}
              value={view.restrictedWorkLabel}
              stacked={stacked}
            />
          ) : null}
          {view.revisionLabel ? (
            <AdaptiveDetailRow label={gt("Policy")} value={view.revisionLabel} stacked={stacked} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function AgentToolsSection(props: AgentToolsSectionProps) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<ThreadToolsGroupId>>(
    () => new Set(),
  );
  const stacked = shouldStackToolsRow(width, fontScale);

  const presented = presentThreadToolsState(props.state, {
    locale,
    resolve,
    expanded: props.expanded,
    collapsedSummary: props.collapsedSummary,
    environmentLabel: props.environmentLabel,
    isNativeChild: props.isNativeChild,
    attributionUnavailable: props.attributionUnavailable,
  });

  const announcement = props.expanded
    ? describeToolsReadAnnouncement(props.state, resolve, {
        attributionUnavailable: props.attributionUnavailable,
      })
    : null;
  const announcementKey =
    announcement === null
      ? null
      : props.state.status === "ready" || props.state.status === "stale"
        ? `${props.state.status}:${props.state.snapshot.sampledAt}:${props.state.snapshot.policy.revision}:${announcement}`
        : `${props.state.status}:${announcement}`;
  const lastAnnouncedRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces Tools read and retry outcomes to VoiceOver through AccessibilityInfo
  useEffect(() => {
    if (announcement === null || announcementKey === null) {
      lastAnnouncedRef.current = null;
      return;
    }
    if (lastAnnouncedRef.current === announcementKey) return;
    lastAnnouncedRef.current = announcementKey;
    if (Platform.OS === "ios") {
      AccessibilityInfo.announceForAccessibility(announcement);
    }
  }, [announcement, announcementKey]);

  const toggleGroup = (id: ThreadToolsGroupId) => {
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const showAction =
    props.expanded &&
    props.onRefresh !== undefined &&
    (presented.canRefresh || presented.canRetry || presented.isLoading);

  const disclosureLabel =
    presented.badgeLabel === null
      ? gt("Tools")
      : gt("Tools, {status}", { status: presented.badgeLabel });

  return (
    <View
      testID={stacked ? "agent-tools-stacked" : "agent-tools-wide"}
      className="gap-3 border-b border-border py-4"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <View className={stacked ? "gap-2" : "flex-row flex-wrap items-center justify-between gap-2"}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.expanded }}
          accessibilityLabel={disclosureLabel}
          accessibilityHint={
            props.expanded ? gt("Collapses tools details") : gt("Expands tools details")
          }
          onPress={props.onToggleExpanded}
          className={cn(
            "min-h-[44px] flex-row flex-wrap items-center gap-2 py-1 active:opacity-70 android:min-h-[48px]",
            !stacked && "grow",
          )}
        >
          <SymbolView
            name={props.expanded ? "chevron.down" : "chevron.right"}
            size={14}
            tintColorClassName="accent-icon-muted"
          />
          <Text className="font-t3-semibold text-base">{gt("Tools")}</Text>
          {presented.badgeLabel ? <StatusPill label={presented.badgeLabel} /> : null}
        </Pressable>

        {showAction && props.onRefresh ? (
          <Button
            key="tools-action"
            tone={presented.canRetry ? "secondary" : "text"}
            label={presented.canRetry ? gt("Retry") : gt("Refresh")}
            accessibilityLabel={
              presented.canRetry ? gt("Retry loading tools") : gt("Refresh tools")
            }
            disabled={presented.isLoading}
            onPress={props.onRefresh}
          />
        ) : null}
      </View>

      {props.expanded ? (
        <View className="gap-3">
          <View
            testID="agent-tools-live-region"
            accessibilityLiveRegion="polite"
            accessibilityElementsHidden={Platform.OS === "ios" && presented.banner === null}
            className={
              presented.banner
                ? cn(
                    "rounded-xl border px-3 py-2.5",
                    presented.banner.tone === "danger"
                      ? "border-danger-border bg-danger"
                      : "border-border bg-card-alt",
                  )
                : undefined
            }
            style={presented.banner ? undefined : LIVE_REGION_HIDDEN_STYLE}
          >
            {presented.banner ? (
              <Text
                className={cn(
                  "text-xs",
                  presented.banner.tone === "danger"
                    ? "text-danger-foreground"
                    : "text-foreground-muted",
                )}
              >
                {presented.banner.text}
              </Text>
            ) : announcement ? (
              <Text className="text-xs">{announcement}</Text>
            ) : null}
          </View>

          {presented.retainedSampleNotice ? (
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {presented.retainedSampleNotice}
            </Text>
          ) : null}

          {presented.snapshotView ? (
            <DirectSnapshotBody
              view={presented.snapshotView}
              stacked={stacked}
              expandedGroups={expandedGroups}
              onToggleGroup={toggleGroup}
            />
          ) : null}

          {presented.linkedView ? (
            <LinkedSummaryBody view={presented.linkedView} stacked={stacked} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
