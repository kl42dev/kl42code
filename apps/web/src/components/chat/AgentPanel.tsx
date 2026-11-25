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
  ModelSelection,
  ScopedThreadRef,
  ThreadContextPolicy,
} from "@t3tools/contracts";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import { Check, Copy } from "lucide-react";
import type { ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { toastManager } from "../ui/toast";
import {
  useLinkedAgentPanel,
  useWebAgentPanel,
  useWebContextPolicyActions,
  type SaveThreadContextPolicyResult,
} from "./agentPanel.logic";
import { DirectAgentToolsSection, LinkedAgentToolsSection } from "./AgentToolsSection";
import { ContextPolicySection } from "./ContextPolicyControls";
import { UsageMeter } from "./UsageMeter";

export interface AgentPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly config: AgentPanelConfig | null;
  readonly projectPath: string | null;
  readonly environmentLabel: string;
  readonly compactDisabled: boolean;
  readonly compactTarget: ModelSelection | null | undefined;
  readonly onCompact: (selection: ModelSelection) => void;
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

export function AgentPanel({
  threadRef,
  config,
  projectPath,
  environmentLabel,
  compactDisabled,
  compactTarget,
  onCompact,
}: AgentPanelProps) {
  const gt = useGT();
  const panel = useWebAgentPanel({ threadRef, config, projectPath, environmentLabel });
  const selection = panel?.session.selection;
  const compaction = selectAgentPanelCompaction(panel, compactTarget, compactDisabled);
  const contextPolicyActions = useWebContextPolicyActions(
    threadRef,
    panel?.context.policy?.editable.canWriteAnyAction === true,
  );
  return (
    <AgentPanelDetails
      panel={panel}
      canEditContextPolicy={contextPolicyActions.canEdit}
      onSaveContextPolicy={contextPolicyActions.savePolicy}
      compactAction={
        compaction === "hidden" ? null : (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={compaction === "disabled"}
            onClick={() => {
              if (selection) onCompact(selection);
            }}
          >
            {gt("Compact now")}
          </Button>
        )
      }
      toolsSection={<DirectAgentToolsSection threadRef={threadRef} />}
    />
  );
}

export function LinkedAgentPanel({ target }: { readonly target: LinkedThreadTarget }) {
  const resolve = useMessages();
  const panel = useLinkedAgentPanel(target);
  return (
    <AgentPanelDetails
      panel={panel}
      connectionNote={linkedAgentPanelNote(target.label, resolve)}
      toolsSection={
        <LinkedAgentToolsSection
          key={`${target.viaEnvironmentId}:${target.environmentId}:${target.threadId}`}
          target={target}
        />
      }
    />
  );
}

function AgentPanelDetails({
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
    <ScrollArea viewportTabIndex={0} aria-label={resolve(msg("Agent"))}>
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
    </ScrollArea>
  );
}
