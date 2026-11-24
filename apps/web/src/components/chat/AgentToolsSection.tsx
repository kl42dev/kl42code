import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import type { TeamHostWorkspaceView } from "@t3tools/client-runtime/relay/team-host-settings";
import type { ThreadToolsReadState } from "@t3tools/client-runtime/state/thread-tools";
import type {
  ScopedThreadRef,
  ThreadId,
  ThreadToolsGroupId,
  ThreadToolsSnapshot,
} from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { useLinkedAgentTools, useWebAgentTools } from "./agentPanel.logic";
import {
  describeThreadToolsCopy,
  describeThreadToolsError,
  presentLinkedThreadTools,
  presentThreadToolsSnapshot,
  type PresentedThreadToolsGroup,
  type PresentedThreadToolsOwnerProvider,
  type PresentedThreadToolsSnapshot,
} from "./agentToolsCopy";

function choiceBadgeVariant(choice: PresentedThreadToolsGroup["choice"]) {
  switch (choice) {
    case "off":
      return "warning" as const;
    case "unknown":
      return "outline" as const;
    case "default":
      return "secondary" as const;
  }
}

function protocolListingVariant(
  listing: PresentedThreadToolsGroup["tools"][number]["protocolListing"],
) {
  switch (listing) {
    case "listed":
      return "secondary" as const;
    case "deferred":
      return "info" as const;
    case "mixed":
      return "warning" as const;
    case "hidden":
    case "unknown":
      return "outline" as const;
  }
}

function serverStateVariant(
  state: PresentedThreadToolsOwnerProvider["mcp"]["servers"][number]["state"],
) {
  switch (state) {
    case "ready":
      return "success" as const;
    case "failed":
      return "error" as const;
    case "needs_sign_in":
      return "warning" as const;
    case "configured":
      return "secondary" as const;
    case "unknown":
      return "outline" as const;
  }
}

function pluginStateVariant(
  state: PresentedThreadToolsOwnerProvider["extensions"]["plugins"][number]["state"],
) {
  switch (state) {
    case "enabled":
      return "success" as const;
    case "disabled":
      return "secondary" as const;
    case "unknown":
      return "outline" as const;
  }
}

function KeyValueRow(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
      <dt className="text-muted-foreground [overflow-wrap:anywhere]">{props.label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{props.children}</dd>
    </div>
  );
}

function ToolGroupDisclosure(props: {
  readonly group: PresentedThreadToolsGroup;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const contentId = useId();
  const { group, open, onToggle } = props;

  return (
    <div className="rounded-md border border-border">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={onToggle}
        className="flex w-full min-w-0 cursor-pointer flex-wrap items-center justify-between gap-2 px-2.5 py-2 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform",
              !open && "-rotate-90",
            )}
          />
          <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{group.label}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">({group.toolCount})</span>
        </span>
        <span className="flex shrink-0 flex-wrap items-center gap-1">
          <Badge variant={choiceBadgeVariant(group.choice)} size="sm">
            {group.choiceLabel}
          </Badge>
          <Badge variant="outline" size="sm">
            {group.controlLabel}
          </Badge>
        </span>
      </button>
      {open ? (
        <ul id={contentId} className="divide-y divide-border border-t border-border">
          {group.tools.length === 0 ? (
            <li className="px-2.5 py-2 text-xs text-muted-foreground">
              {gt("No tools in this group.")}
            </li>
          ) : (
            group.tools.map((tool) => (
              <li key={tool.name} className="space-y-1 px-2.5 py-2 text-xs">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
                  <code className="min-w-0 font-mono text-2xs font-medium [overflow-wrap:anywhere]">
                    {tool.name}
                  </code>
                  <span className="flex shrink-0 flex-wrap items-center gap-1">
                    <Badge variant={protocolListingVariant(tool.protocolListing)} size="sm">
                      {tool.protocolListingLabel}
                    </Badge>
                    {tool.destructiveLabel !== null ? (
                      <Badge variant="warning" size="sm">
                        {tool.destructiveLabel}
                      </Badge>
                    ) : null}
                  </span>
                </div>
                <p className="text-muted-foreground [overflow-wrap:anywhere]">
                  {gt("{access} · {effect} · {evidence}", {
                    access: tool.accessLabel,
                    effect: tool.effectLabel,
                    evidence: tool.serverListEvidenceLabel,
                  })}
                </p>
                {tool.callGateLabel !== null ? (
                  <p className="text-muted-foreground [overflow-wrap:anywhere]">
                    {gt("Call gate: {reason}", { reason: tool.callGateLabel })}
                  </p>
                ) : null}
                {tool.hiddenReasonLabel !== null ? (
                  <p className="text-muted-foreground [overflow-wrap:anywhere]">
                    {gt("Hidden: {reason}", { reason: tool.hiddenReasonLabel })}
                  </p>
                ) : null}
                {tool.requires.length > 0 ? (
                  <p className="text-muted-foreground [overflow-wrap:anywhere]">
                    {gt("Requires: {requirements}", {
                      requirements: tool.requires.map((item) => item.label).join(", "),
                    })}
                  </p>
                ) : null}
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  );
}

function OwnerProviderDetails(props: { readonly provider: PresentedThreadToolsOwnerProvider }) {
  const gt = useGT();
  const { provider } = props;

  return (
    <div className="space-y-2.5 border-t border-border pt-3">
      <h3 className="text-xs font-semibold">{gt("Provider tools")}</h3>
      <dl className="space-y-1.5 text-xs">
        <KeyValueRow label={gt("Driver")}>{provider.driverLabel}</KeyValueRow>
        <KeyValueRow label={gt("Delivery")}>{provider.deliveryLabel}</KeyValueRow>
      </dl>

      <div className="space-y-1">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
          <h4 className="text-xs font-medium">{gt("Native tools")}</h4>
          <span className="flex shrink-0 flex-wrap items-center gap-1.5">
            {provider.native.observedAtLabel !== null ? (
              <span className="text-2xs tabular-nums text-muted-foreground">
                {gt("Observed {time}", { time: provider.native.observedAtLabel })}
              </span>
            ) : null}
            <Badge variant="outline" size="sm">
              {provider.native.coverageLabel}
            </Badge>
          </span>
        </div>
        {provider.native.emptyNotice !== null ? (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {provider.native.emptyNotice}
          </p>
        ) : (
          <div className="space-y-1 text-xs text-muted-foreground">
            {provider.native.countNote !== null ? (
              <p className="[overflow-wrap:anywhere]">{provider.native.countNote}</p>
            ) : null}
            {provider.native.knownNames.length > 0 ? (
              <p className="[overflow-wrap:anywhere]">
                {gt("{label}: {names}", {
                  label: provider.native.knownNamesLabel,
                  names: provider.native.knownNames.join(", "),
                })}
              </p>
            ) : null}
            {provider.native.truncatedNote !== null ? (
              <p className="[overflow-wrap:anywhere]">{provider.native.truncatedNote}</p>
            ) : null}
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
          <h4 className="text-xs font-medium">{gt("Provider MCP servers")}</h4>
          <span className="flex shrink-0 flex-wrap items-center gap-1.5">
            {provider.mcp.observedAtLabel !== null ? (
              <span className="text-2xs tabular-nums text-muted-foreground">
                {gt("Observed {time}", { time: provider.mcp.observedAtLabel })}
              </span>
            ) : null}
            <Badge variant="outline" size="sm">
              {provider.mcp.coverageLabel}
            </Badge>
          </span>
        </div>
        {provider.mcp.emptyNotice !== null ? (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {provider.mcp.emptyNotice}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {provider.mcp.servers.map((server) => (
              <li
                key={server.ordinal}
                className="space-y-0.5 rounded-md border border-border px-2.5 py-1.5 text-xs"
              >
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
                  <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                    {server.displayName}
                  </span>
                  <Badge variant={serverStateVariant(server.state)} size="sm">
                    {server.stateLabel}
                  </Badge>
                </div>
                {server.sourceLabel !== null || server.toolCountLabel !== null ? (
                  <p className="text-muted-foreground [overflow-wrap:anywhere]">
                    {[server.sourceLabel, server.toolCountLabel]
                      .filter((value): value is string => value !== null)
                      .join(" · ")}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {provider.mcp.truncatedNote !== null ? (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {provider.mcp.truncatedNote}
          </p>
        ) : null}
      </div>

      <div className="space-y-1.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
          <h4 className="text-xs font-medium">{gt("Extensions & plugins")}</h4>
          <span className="flex shrink-0 flex-wrap items-center gap-1.5">
            {provider.extensions.observedAtLabel !== null ? (
              <span className="text-2xs tabular-nums text-muted-foreground">
                {gt("Observed {time}", { time: provider.extensions.observedAtLabel })}
              </span>
            ) : null}
            <Badge variant="outline" size="sm">
              {provider.extensions.coverageLabel}
            </Badge>
          </span>
        </div>
        {provider.extensions.emptyNotice !== null ? (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {provider.extensions.emptyNotice}
          </p>
        ) : (
          <div className="space-y-1.5">
            {provider.extensions.plugins.length > 0 ? (
              <ul className="space-y-1.5">
                {provider.extensions.plugins.map((plugin) => (
                  <li
                    key={plugin.ordinal}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs"
                  >
                    <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                      {plugin.displayName}
                    </span>
                    <Badge variant={pluginStateVariant(plugin.state)} size="sm">
                      {plugin.stateLabel}
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : null}
            {provider.extensions.activityLineCountLabel !== null ? (
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {provider.extensions.activityLineCountLabel}
              </p>
            ) : null}
          </div>
        )}
        {provider.extensions.truncatedNote !== null ? (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {provider.extensions.truncatedNote}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function DirectToolsSnapshotView(props: {
  readonly presented: PresentedThreadToolsSnapshot;
  readonly muted: boolean;
}) {
  const gt = useGT();
  const [openGroups, setOpenGroups] = useState<ReadonlySet<ThreadToolsGroupId>>(() => new Set());
  const { presented, muted } = props;

  const toggleGroup = (groupId: ThreadToolsGroupId) => {
    setOpenGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  };

  const savedOffContent =
    presented.policy.edit === "unavailable" ? (
      <span className="text-muted-foreground">{gt("Unknown")}</span>
    ) : presented.policy.offGroups.length === 0 ? (
      <span>{gt("None")}</span>
    ) : (
      <span className="flex flex-wrap gap-1">
        {presented.policy.offGroups.map((group) => (
          <Badge key={group.id} variant="warning" size="sm">
            {group.label}
          </Badge>
        ))}
      </span>
    );

  const capabilitiesToShow =
    presented.attachment.state === "unattached"
      ? presented.attachment.nextAttachment
      : presented.attachment.issued;
  const capabilitiesLabel =
    presented.attachment.state === "unattached" ? gt("Next connection") : gt("Issued access");

  return (
    <div className={cn("space-y-3", muted && "opacity-70")}>
      {presented.policy.edit === "unavailable" ? (
        <Alert variant="warning">
          <AlertTitle>{gt("Tool settings unavailable")}</AlertTitle>
          <AlertDescription>{presented.policy.editNotice}</AlertDescription>
        </Alert>
      ) : (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {presented.policy.editNotice}
        </p>
      )}

      {presented.unknownDescriptorNotice !== null ? (
        <Alert variant="info">
          <AlertDescription>{presented.unknownDescriptorNotice}</AlertDescription>
        </Alert>
      ) : null}

      <dl className="space-y-1.5 text-xs">
        <KeyValueRow label={gt("Saved off")}>{savedOffContent}</KeyValueRow>
        {presented.policy.unknownOffNotice !== null ? (
          <KeyValueRow label={gt("Other saved off")}>
            {presented.policy.unknownOffNotice}
          </KeyValueRow>
        ) : null}
        <KeyValueRow label={gt("Restricted work")}>
          {presented.policy.restrictedWorkLabel}
        </KeyValueRow>
        <KeyValueRow label={gt("Policy revision")}>
          <span className="tabular-nums">{presented.policy.revision}</span>
        </KeyValueRow>
        <KeyValueRow label={gt("T3 tools")}>{presented.attachment.label}</KeyValueRow>
        <KeyValueRow label={capabilitiesLabel}>
          <span className="flex flex-wrap gap-1">
            {capabilitiesToShow.map((cap) => (
              <Badge
                key={cap.key}
                variant={
                  cap.state === "granted"
                    ? "secondary"
                    : cap.state === "withheld"
                      ? "warning"
                      : "outline"
                }
                size="sm"
              >
                {gt("{name}: {state}", { name: cap.label, state: cap.stateLabel })}
              </Badge>
            ))}
          </span>
        </KeyValueRow>
        {presented.attachment.nextAttachmentDiffs.length > 0 ? (
          <KeyValueRow label={gt("Next connection changes")}>
            <ul className="space-y-0.5">
              {presented.attachment.nextAttachmentDiffs.map((diff) => (
                <li key={diff.key} className="[overflow-wrap:anywhere]">
                  {gt("{name}: {issued} → {next}", {
                    name: diff.label,
                    issued: diff.issuedLabel,
                    next: diff.nextAttachmentLabel,
                  })}
                </li>
              ))}
            </ul>
          </KeyValueRow>
        ) : null}
        <KeyValueRow label={gt("Forge")}>
          {presented.forge.observedAtLabel !== null
            ? gt("{state} ({time})", {
                state: presented.forge.label,
                time: presented.forge.observedAtLabel,
              })
            : presented.forge.label}
        </KeyValueRow>
        <KeyValueRow label={gt("Device host")}>{presented.deviceReadiness.label}</KeyValueRow>
        <KeyValueRow label={gt("Catalog")}>
          {presented.catalog.listReturnedAtLabel !== null
            ? gt("{mode} · {provenance} ({time})", {
                mode: presented.catalog.modeLabel,
                provenance: presented.catalog.provenanceLabel,
                time: presented.catalog.listReturnedAtLabel,
              })
            : gt("{mode} · {provenance}", {
                mode: presented.catalog.modeLabel,
                provenance: presented.catalog.provenanceLabel,
              })}
        </KeyValueRow>
      </dl>

      {presented.deviceReadiness.notice !== null ? (
        <Alert variant="warning">
          <AlertDescription>{presented.deviceReadiness.notice}</AlertDescription>
        </Alert>
      ) : null}

      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {presented.catalog.caution}
      </p>

      <div className="space-y-2 border-t border-border pt-3">
        <h3 className="text-xs font-semibold">{gt("T3 tool groups")}</h3>
        <div className="space-y-1.5">
          {presented.groups.map((group) => (
            <ToolGroupDisclosure
              key={group.id}
              group={group}
              open={openGroups.has(group.id)}
              onToggle={() => toggleGroup(group.id)}
            />
          ))}
        </div>
      </div>

      {presented.provider !== null ? <OwnerProviderDetails provider={presented.provider} /> : null}
    </div>
  );
}

function getSnapshotFromState(state: ThreadToolsReadState): ThreadToolsSnapshot | undefined {
  if (state.status === "ready" || state.status === "stale") return state.snapshot;
  if (state.status === "loading" || state.status === "error") return state.previous;
  return undefined;
}

function DirectToolsDisclosure(props: {
  readonly state: ThreadToolsReadState;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly refresh: () => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const contentId = useId();
  const [retryInFlight, setRetryInFlight] = useState(false);
  const { state, expanded, onToggleExpanded, refresh, className } = props;

  const snapshot = expanded ? getSnapshotFromState(state) : undefined;
  const presented =
    snapshot === undefined ? null : presentThreadToolsSnapshot(snapshot, locale, resolve);
  const isRefreshing = state.status === "loading";
  const isRetryAction =
    state.status === "error" ||
    (retryInFlight && state.status === "loading" && state.previous === undefined);
  const showActionButton =
    expanded &&
    (state.status === "ready" ||
      state.status === "stale" ||
      state.status === "error" ||
      (state.status === "loading" && (state.previous !== undefined || retryInFlight)));
  const showRetryAlert =
    expanded &&
    (state.status === "error" ||
      (retryInFlight && state.status === "loading" && state.previous === undefined));

  const handleAction = () => {
    if (isRefreshing) return;
    setRetryInFlight(state.status === "error");
    refresh();
  };

  let statusAnnouncement: string | null = null;
  if (expanded) {
    switch (state.status) {
      case "collapsed":
        statusAnnouncement = null;
        break;
      case "loading":
        statusAnnouncement =
          state.previous !== undefined
            ? gt("Refreshing tools…")
            : describeThreadToolsCopy("loading", resolve);
        break;
      case "unsupported":
        statusAnnouncement = describeThreadToolsCopy("unsupported", resolve);
        break;
      case "forbidden":
        statusAnnouncement = describeThreadToolsCopy("forbidden", resolve);
        break;
      case "unattributable":
        statusAnnouncement = describeThreadToolsCopy("unattributable", resolve);
        break;
      case "ready":
        statusAnnouncement =
          presented === null || presented.sampledAtLabel === null
            ? gt("Tools loaded.")
            : gt("Tools updated · {time}", { time: presented.sampledAtLabel });
        break;
      case "stale":
        statusAnnouncement = describeThreadToolsCopy("stale", resolve);
        break;
      case "error":
        statusAnnouncement =
          state.reason === "permission_check_failed"
            ? describeThreadToolsError(state.reason, resolve)
            : describeThreadToolsCopy("read_error", resolve);
        break;
      case "linked":
        statusAnnouncement = null;
        break;
    }
  }

  const ownerAttribution =
    state.status === "loading" ||
    state.status === "ready" ||
    state.status === "stale" ||
    state.status === "error"
      ? state.attribution
      : undefined;

  return (
    <section
      className={cn("space-y-3 border-b border-border px-4 py-4 last:border-b-0", className)}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h2 className="min-w-0 flex-1 text-sm font-semibold">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={contentId}
            onClick={() => {
              setRetryInFlight(false);
              onToggleExpanded();
            }}
            className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                !expanded && "-rotate-90",
              )}
            />
            <span className="truncate">{gt("Tools")}</span>
          </button>
        </h2>
        {showActionButton ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-disabled={isRefreshing || undefined}
            onClick={handleAction}
          >
            {isRetryAction ? gt("Retry") : gt("Refresh")}
          </Button>
        ) : null}
      </div>

      {expanded ? (
        <div id={contentId} className="space-y-3">
          {statusAnnouncement !== null ? (
            <p
              role="status"
              aria-live="polite"
              className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
            >
              {statusAnnouncement}
            </p>
          ) : null}

          {ownerAttribution !== undefined ? (
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {ownerAttribution.ownerTitle !== undefined
                ? gt("Showing tool connection and policy from owning thread: {title}", {
                    title: ownerAttribution.ownerTitle,
                  })
                : gt("Showing tool connection and policy from the owning thread.")}
            </p>
          ) : null}

          {showRetryAlert ? (
            <Alert variant="error">
              <AlertTitle>{gt("Could not read tools")}</AlertTitle>
              <AlertDescription>
                {state.status === "error"
                  ? describeThreadToolsError(state.reason, resolve)
                  : gt("Retrying…")}
              </AlertDescription>
            </Alert>
          ) : null}

          {state.status === "stale" ? (
            <Alert variant="warning">
              <AlertDescription>
                {gt(
                  "This sample may be behind the latest thread policy or tool connection. Refresh to update.",
                )}
              </AlertDescription>
            </Alert>
          ) : null}

          {presented !== null && state.status !== "ready" ? (
            <p className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">
              {presented.sampledAtLabel !== null
                ? gt("Earlier sample from {time} (connection #{generation}). Not live.", {
                    time: presented.sampledAtLabel,
                    generation: presented.attachmentGeneration,
                  })
                : gt("Earlier sample (sample time unknown, connection #{generation}). Not live.", {
                    generation: presented.attachmentGeneration,
                  })}
            </p>
          ) : null}

          {presented !== null ? (
            <DirectToolsSnapshotView presented={presented} muted={state.status !== "ready"} />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function DirectAgentToolsSection({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const [expanded, setExpanded] = useState(false);
  const { state, refresh } = useWebAgentTools(threadRef, expanded);

  return (
    <DirectToolsDisclosure
      state={state}
      expanded={expanded}
      onToggleExpanded={() => setExpanded((open) => !open)}
      refresh={refresh}
    />
  );
}

export function TeamHostAgentToolsSection({
  workspace,
  threadId,
}: {
  readonly workspace: TeamHostWorkspaceView;
  readonly threadId: ThreadId;
}) {
  const [expanded, setExpanded] = useState(false);
  const atom = workspace.tools(threadId, expanded);
  const state = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);

  return (
    <DirectToolsDisclosure
      state={state}
      expanded={expanded}
      onToggleExpanded={() => setExpanded((open) => !open)}
      refresh={refresh}
      className="rounded-lg border border-border px-3 py-3"
    />
  );
}

export function LinkedAgentToolsSection({ target }: { readonly target: LinkedThreadTarget }) {
  const gt = useGT();
  const resolve = useMessages();
  const contentId = useId();
  const [expanded, setExpanded] = useState(false);
  const state = useLinkedAgentTools(target, expanded);

  const presented =
    expanded && state.status === "linked"
      ? presentLinkedThreadTools(state.summary, target.label, resolve)
      : null;

  return (
    <section className="space-y-3 border-b border-border px-4 py-4 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h2 className="min-w-0 flex-1 text-sm font-semibold">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={contentId}
            onClick={() => setExpanded((open) => !open)}
            className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                !expanded && "-rotate-90",
              )}
            />
            <span className="truncate">{gt("Tools")}</span>
          </button>
        </h2>
      </div>

      {expanded && presented !== null ? (
        <div id={contentId} className="space-y-3">
          <p
            role="status"
            aria-live="polite"
            className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
          >
            {presented.notice}
          </p>

          {presented.summary !== null ? (
            <dl className="space-y-1.5 text-xs">
              <KeyValueRow label={gt("Saved off")}>
                {presented.summary.offGroups.length === 0 ? (
                  <span>{gt("No saved groups turned off")}</span>
                ) : (
                  <span className="flex flex-wrap gap-1">
                    {presented.summary.offGroups.map((group) => (
                      <Badge key={group.id} variant="warning" size="sm">
                        {group.label}
                      </Badge>
                    ))}
                  </span>
                )}
              </KeyValueRow>
              {presented.summary.unknownOffNotice !== null ? (
                <KeyValueRow label={gt("Other saved off")}>
                  {presented.summary.unknownOffNotice}
                </KeyValueRow>
              ) : null}
              <KeyValueRow label={gt("Restricted work")}>
                {presented.summary.restrictedWorkLabel}
              </KeyValueRow>
              <KeyValueRow label={gt("Policy revision")}>
                <span className="tabular-nums">{presented.summary.revision}</span>
              </KeyValueRow>
            </dl>
          ) : null}

          {presented.destinationNote !== null ? (
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {presented.destinationNote}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
