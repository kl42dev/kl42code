import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  linkedAgentPanelNote,
  presentAgentPanel,
  selectAgentPanelCompaction,
  type AgentPanel as AgentPanelData,
  type AgentPanelConfig,
} from "@t3tools/client-runtime/state/threads";
import type {
  CommandId,
  EnvironmentId,
  ModelSelection,
  RuntimeRequestId,
  ScopedThreadRef,
  ThreadContextPolicy,
  ThreadId,
} from "@t3tools/contracts";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import { Check, Copy } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { useSupportsThreadTaskReads } from "../../state/threadTasks";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { toastManager } from "../ui/toast";
import {
  restoreAgentPanelOpener,
  useLinkedAgentPanel,
  useWebAgentPanel,
  useWebContextPolicyActions,
  type SaveThreadContextPolicyResult,
} from "./agentPanel.logic";
import {
  DirectAgentTasksSection,
  LinkedAgentTasksSection,
  type WatchNavigationTarget,
} from "./AgentTasksSection";
import { DirectAgentToolsSection, LinkedAgentToolsSection } from "./AgentToolsSection";
import { ContextPolicySection } from "./ContextPolicyControls";
import { ThreadMcpServersSection } from "./ThreadMcpServersSection";
import { UsageMeter } from "./UsageMeter";

export interface AgentPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly config: AgentPanelConfig | null;
  readonly projectPath: string | null;
  readonly environmentLabel: string;
  readonly compactDisabled: boolean;
  readonly compactTarget: ModelSelection | null | undefined;
  readonly onCompact: (selection: ModelSelection) => void;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId: EnvironmentId) => void) | undefined;
  readonly onOpenPullRequest?: ((target: WatchNavigationTarget) => void) | undefined;
  readonly onFocusRequest?:
    | ((requestId: RuntimeRequestId, kind?: "approval" | "question" | "link") => void)
    | undefined;
}

function AgentPanelSection(props: {
  readonly title: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-3 border-b border-border px-4 py-4 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{props.title}</h2>
        {props.action}
      </div>
      {props.children}
    </section>
  );
}

function CopySessionId({ value }: { readonly value: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => toastManager.add({ type: "error", title: gt("Could not copy session ID") }),
  });
  const label = isCopied ? gt("Copied") : gt("Copy native session ID");
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      title={label}
      onClick={() => copyToClipboard(value)}
    >
      {isCopied ? <Check /> : <Copy />}
    </Button>
  );
}

function AgentPanelRows(props: {
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly value: string;
    readonly copyable?: boolean;
  }>;
}) {
  return (
    <dl className="space-y-1.5 text-xs">
      {props.rows.map((row) => (
        <div key={row.id} className="grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
          <dt className="text-muted-foreground [overflow-wrap:anywhere]">{row.label}</dt>
          <dd className="flex min-w-0 items-start justify-between gap-1">
            <span className="min-w-0 whitespace-pre-line [overflow-wrap:anywhere]">
              {row.value}
            </span>
            {row.copyable ? (
              <span className="-my-1 shrink-0">
                <CopySessionId value={row.value} />
              </span>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function AgentPanelBody({
  panel,
  compactAction,
  canEditContextPolicy = false,
  onSaveContextPolicy,
  connectionNote,
  toolsSection,
}: {
  readonly panel: AgentPanelData | null;
  readonly compactAction?: ReactNode;
  readonly canEditContextPolicy?: boolean;
  readonly onSaveContextPolicy?: (
    contextPolicy: ThreadContextPolicy | null,
    commandId: CommandId,
  ) => Promise<SaveThreadContextPolicyResult>;
  readonly connectionNote?: string;
  readonly toolsSection?: ReactNode;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  if (panel === null) {
    return (
      <p className="p-4 text-sm text-muted-foreground">{gt("Agent details are unavailable.")}</p>
    );
  }

  const rows = presentAgentPanel(panel, locale, resolve);

  return (
    <>
      <AgentPanelSection title={gt("Session")}>
        {connectionNote ? <p className="text-xs text-muted-foreground">{connectionNote}</p> : null}
        <AgentPanelRows rows={rows.sessionRows} />
      </AgentPanelSection>
      <AgentPanelSection title={gt("Context")} action={compactAction}>
        {rows.contextMeter.used === null ? null : (
          <div className="space-y-1.5 py-1">
            <UsageMeter fill={rows.contextMeter.used} ticks={rows.contextMeter.ticks} muted />
            {rows.contextMeter.markers.length > 0 ? (
              <ul
                aria-label={gt("Context meter markers")}
                className="space-y-0.5 text-2xs text-muted-foreground tabular-nums"
              >
                {rows.contextMeter.markers.map((marker) => (
                  <li key={`${marker.kind}:${marker.tokens}`}>{marker.label}</li>
                ))}
              </ul>
            ) : null}
          </div>
        )}
        <AgentPanelRows rows={rows.contextRows} />
        {panel.context.policy !== null && rows.contextPolicy !== null ? (
          <ContextPolicySection
            policy={panel.context.policy}
            presented={rows.contextPolicy}
            usedPercent={rows.contextMeter.used}
            canEdit={canEditContextPolicy}
            {...(onSaveContextPolicy === undefined ? {} : { onSave: onSaveContextPolicy })}
          />
        ) : null}
      </AgentPanelSection>
      <AgentPanelSection title={gt("Stats")}>
        <table className="w-full table-fixed text-xs">
          <thead>
            <tr className="text-muted-foreground">
              <th scope="col" className="w-[34%] p-0.5 text-start font-medium">
                {gt("Usage")}
              </th>
              <th scope="col" className="p-0.5 text-start font-medium">
                {gt("Recorded totals")}
              </th>
              <th scope="col" className="p-0.5 text-start font-medium">
                {gt("Last turn")}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.statsRows.map(({ id, label, total, last }) => (
              <tr key={id} className="align-top [overflow-wrap:anywhere]">
                <th scope="row" className="p-0.5 text-start font-normal text-muted-foreground">
                  {label}
                </th>
                <td className="whitespace-pre-line p-0.5 tabular-nums">{total}</td>
                <td className="whitespace-pre-line p-0.5 tabular-nums">{last}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.statsNotes.map((note) => (
          <p key={note} className="text-xs text-muted-foreground">
            {note}
          </p>
        ))}
      </AgentPanelSection>
      {toolsSection}
    </>
  );
}

function DirectAgentMetaSection(
  props: Pick<
    AgentPanelProps,
    | "threadRef"
    | "config"
    | "projectPath"
    | "environmentLabel"
    | "compactDisabled"
    | "compactTarget"
    | "onCompact"
  >,
) {
  const gt = useGT();
  const panel = useWebAgentPanel({
    threadRef: props.threadRef,
    config: props.config,
    projectPath: props.projectPath,
    environmentLabel: props.environmentLabel,
  });
  const selection = panel?.session.selection;
  const compaction = selectAgentPanelCompaction(panel, props.compactTarget, props.compactDisabled);
  const contextPolicyActions = useWebContextPolicyActions(
    props.threadRef,
    panel?.context.policy?.editable.canWriteAnyAction === true,
  );
  return (
    <AgentPanelBody
      panel={panel}
      canEditContextPolicy={contextPolicyActions.canEdit}
      onSaveContextPolicy={contextPolicyActions.savePolicy}
      toolsSection={
        <>
          <ThreadMcpServersSection threadRef={props.threadRef} />
          <DirectAgentToolsSection threadRef={props.threadRef} />
        </>
      }
      compactAction={
        compaction === "hidden" ? null : (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={compaction === "disabled"}
            onClick={() => {
              if (selection) props.onCompact(selection);
            }}
          >
            {gt("Compact now")}
          </Button>
        )
      }
    />
  );
}

function LinkedAgentMetaSection({ target }: { readonly target: LinkedThreadTarget }) {
  const resolve = useMessages();
  const panel = useLinkedAgentPanel(target);
  return (
    <AgentPanelBody
      panel={panel}
      connectionNote={linkedAgentPanelNote(target.label, resolve)}
      toolsSection={<LinkedAgentToolsSection target={target} />}
    />
  );
}

export function AgentPanel({
  threadRef,
  config,
  projectPath,
  environmentLabel,
  compactDisabled,
  compactTarget,
  onCompact,
  onOpenThread,
  onOpenPullRequest,
  onFocusRequest,
}: AgentPanelProps) {
  const resolve = useMessages();
  const supportsTasks = useSupportsThreadTaskReads(threadRef.environmentId, "threadTasksV1");
  const containerRef = useRef<HTMLDivElement>(null);
  const hadFocusRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores focus to the Agent opener when the panel closes while focused
  useEffect(() => {
    const ref = threadRef;
    return () => {
      const hostKey = scopedThreadKey(rightPanelHostRef(ref));
      const panelOpen = useRightPanelStore.getState().byThreadKey[hostKey]?.isOpen === true;
      if (!panelOpen && (hadFocusRef.current || document.activeElement === document.body)) {
        restoreAgentPanelOpener(ref);
      }
    };
  }, [threadRef]);

  return (
    <div
      ref={containerRef}
      className="flex h-full min-h-0 flex-col"
      onFocusCapture={() => {
        hadFocusRef.current = true;
      }}
      onBlurCapture={(event) => {
        const next = event.relatedTarget;
        if (
          next instanceof Node &&
          containerRef.current !== null &&
          !containerRef.current.contains(next)
        ) {
          hadFocusRef.current = false;
        }
      }}
    >
      <ScrollArea viewportTabIndex={0} aria-label={resolve(msg("Agent"))}>
        {supportsTasks ? (
          <DirectAgentTasksSection
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            onOpenThread={onOpenThread}
            onOpenPullRequest={onOpenPullRequest}
            onFocusRequest={onFocusRequest}
          />
        ) : null}
        <DirectAgentMetaSection
          threadRef={threadRef}
          config={config}
          projectPath={projectPath}
          environmentLabel={environmentLabel}
          compactDisabled={compactDisabled}
          compactTarget={compactTarget}
          onCompact={onCompact}
        />
      </ScrollArea>
    </div>
  );
}

export function LinkedAgentPanel({
  target,
  panelRef,
  visible,
  onConnect,
  focusOnMount,
}: {
  readonly target: LinkedThreadTarget;
  readonly panelRef?: ScopedThreadRef | null | undefined;
  readonly visible?: boolean | undefined;
  readonly onConnect?: (() => void) | undefined;
  readonly focusOnMount?: boolean | undefined;
}) {
  const resolve = useMessages();
  const supportsTasks = useSupportsThreadTaskReads(
    target.viaEnvironmentId,
    "peerThreadTasksRelayV1",
  );
  const targetKey = `${target.viaEnvironmentId}:${target.environmentId}:${target.threadId}`;
  return (
    <ScrollArea viewportTabIndex={0} aria-label={resolve(msg("Agent"))}>
      {supportsTasks ? (
        <LinkedAgentTasksSection
          key={`tasks:${targetKey}`}
          viaEnvironmentId={target.viaEnvironmentId}
          environmentId={target.environmentId}
          threadId={target.threadId}
          environmentLabel={target.label}
          panelRef={panelRef ?? null}
          visible={visible}
          onConnect={onConnect}
          focusOnMount={focusOnMount}
        />
      ) : null}
      <LinkedAgentMetaSection key={`meta:${targetKey}`} target={target} />
    </ScrollArea>
  );
}
