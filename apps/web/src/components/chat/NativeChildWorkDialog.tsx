import { useAtomValue } from "@effect/atom-react";
import {
  resolveExactSubagentTaskAction,
  resolveThreadTaskFeedbackReceipt,
} from "@t3tools/client-runtime/state/thread-tasks";
import type {
  EnvironmentId,
  NodeId,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
  ThreadId,
  ThreadTaskGeneration,
  ThreadTaskRequestId,
  ThreadTaskRowSelectionV1,
  ThreadTasksRowV1,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import {
  useDispatchThreadTaskAction,
  useIsThreadTaskActionPending,
  useResolveThreadTaskReceiptOutcome,
  useSupportsThreadTaskActions,
  useTargetedThreadTasks,
  useThreadTaskActionFeedback,
  useThreadTaskActionPermission,
  useThreadTasksReadAccess,
} from "../../state/threadTasks";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import {
  presentThreadTaskActionLabel,
  presentThreadTaskOutcome,
  presentThreadTaskStopSummary,
} from "./agentTasks.logic";

const stepLabel = (type: string) => {
  const words = type.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Loads provider-owned work only while open. */
export function NativeChildWorkDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId?: NodeId;
  /** Same-observation generation proved by the transcript query; absent until WP1b/WP2b. */
  readonly provenGeneration?: ThreadTaskGeneration | null;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly trigger?: ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = props.open ?? uncontrolledOpen;
  const setOpen = props.onOpenChange ?? setUncontrolledOpen;
  const trigger =
    props.trigger !== undefined ? (
      props.trigger
    ) : props.open === undefined ? (
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <ListTreeIcon />
        <span className="@max-[420px]/composer-surface:sr-only">
          <T>Subagent work</T>
        </span>
      </Button>
    ) : null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {trigger}
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Subagent work</T>
          </DialogTitle>
          <DialogDescription>
            <T>Inspect the provider’s recorded work.</T>
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <NativeChildWorkContent
            key={`${props.environmentId}:${props.threadId}:${props.subagentId ?? ""}`}
            environmentId={props.environmentId}
            threadId={props.threadId}
            {...(props.subagentId === undefined ? {} : { subagentId: props.subagentId })}
            {...(props.provenGeneration === undefined
              ? {}
              : { provenGeneration: props.provenGeneration })}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function NativeChildWorkContent(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId?: NodeId;
  readonly provenGeneration?: ThreadTaskGeneration | null;
}) {
  const query = useEnvironmentQuery<OrchestrationV2GetNativeChildWorkResult, unknown>(
    orchestrationEnvironment.nativeChildWork({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        ...(props.subagentId === undefined ? {} : { subagentId: props.subagentId }),
      },
    }),
  );
  const supportsExactActions = useSupportsThreadTaskActions(props.environmentId);
  // Exact Stop requires same-observation generation proof from the transcript query.
  const useExactStop =
    supportsExactActions && props.subagentId !== undefined && props.provenGeneration != null;
  // Mounts narrow targeted Tasks only while the dialog is open with generation proof.
  const tasksState = useTargetedThreadTasks({
    environmentId: props.environmentId,
    threadId: props.threadId,
    targets: props.subagentId === undefined ? [] : [{ kind: "subagent", taskId: props.subagentId }],
    enabled: useExactStop,
  });
  const taskAction =
    useExactStop && props.subagentId !== undefined
      ? resolveExactSubagentTaskAction(tasksState, {
          environmentId: props.environmentId,
          threadId: props.threadId,
          taskId: props.subagentId,
          subtype: { kind: "native", work: "subagent" },
          provenGeneration: props.provenGeneration,
        })
      : null;
  const sourceLabel = taskAction?.row.sourceKey
    ? tasksState.cut?.sources.get(taskAction.row.sourceKey)?.label
    : undefined;
  const children = query.data?.children;
  const hasSteerableChild = children?.some((child) => child.canSteer) === true;
  return (
    <>
      <DialogPanel>
        {query.error !== null ? (
          <p className="text-sm text-destructive-foreground">{query.error}</p>
        ) : children === undefined ? (
          <p className="text-sm text-muted-foreground">
            <T>Loading…</T>
          </p>
        ) : children.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>The provider has no record of which subagents this call started.</T>
          </p>
        ) : (
          children.map((child) => <NativeChild key={child.conversationId} child={child} />)
        )}
      </DialogPanel>
      {props.subagentId !== undefined && hasSteerableChild ? (
        <NativeChildSteering
          environmentId={props.environmentId}
          threadId={props.threadId}
          subagentId={props.subagentId}
          onSent={query.refresh}
        />
      ) : null}
      {props.subagentId !== undefined ? (
        useExactStop ? (
          <NativeChildStopControl
            environmentId={props.environmentId}
            threadId={props.threadId}
            tasksState={tasksState}
            row={taskAction?.row ?? null}
            selection={taskAction?.selection ?? null}
            disposesNestedWork={taskAction?.disposesNestedWork === true}
            sourceLabel={sourceLabel}
            onStopped={query.refresh}
          />
        ) : hasSteerableChild ? (
          <LegacyNativeChildStopControl
            environmentId={props.environmentId}
            threadId={props.threadId}
            subagentId={props.subagentId}
            onStopped={query.refresh}
          />
        ) : null
      ) : null}
      <DialogFooter variant="bare">
        <Button size="sm" variant="outline" disabled={query.isPending} onClick={query.refresh}>
          <T>Refresh</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function NativeChild(props: { readonly child: OrchestrationV2NativeChildWork }) {
  const { child } = props;
  const gt = useGT();
  const role = child.role || gt("Subagent");
  return (
    <section aria-label={role} className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-medium text-foreground">{role}</h3>
      <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
        {child.prompt}
      </p>
      {child.truncated ? (
        <p className="text-xs text-muted-foreground">
          <T>Earlier steps are not shown.</T>
        </p>
      ) : null}
      {child.steps === null ? (
        <p className="text-xs text-muted-foreground">
          <T>No transcript yet.</T>
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-2 border-s ps-3">
          {child.steps.map((step) => (
            <NativeChildStep key={step.index} step={step} />
          ))}
        </ol>
      )}
    </section>
  );
}

function NativeChildStep(props: { readonly step: OrchestrationV2NativeChildStep }) {
  const { step } = props;
  return (
    <li className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">
        {stepLabel(step.type)}
        {step.status !== null && step.status !== "DONE" ? ` · ${stepLabel(step.status)}` : ""}
      </span>
      {step.toolCalls.length === 0 ? null : (
        <code className="whitespace-pre-wrap break-all text-xs text-foreground">
          {step.toolCalls.map((call) => `${call.name} ${call.input}`).join("\n")}
        </code>
      )}
      {step.text === null ? null : (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-foreground">
          {step.text}
        </pre>
      )}
    </li>
  );
}

function outcomeBadgeVariant(tone: "neutral" | "success" | "warning" | "error") {
  switch (tone) {
    case "success":
      return "success" as const;
    case "warning":
      return "warning" as const;
    case "error":
      return "error" as const;
    default:
      return "secondary" as const;
  }
}

function NativeChildSteering(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId: NodeId;
  readonly onSent: () => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(
    orchestrationEnvironment.steerNativeChild.permissionAtom(props.environmentId),
  );
  const steer = useAtomCommand(orchestrationEnvironment.steerNativeChild);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!allowed || sending || !message.trim()) return;
    setSending(true);
    setError(null);
    const result = await steer({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: props.subagentId, message: message.trim() },
    }).finally(() => setSending(false));
    if (result._tag === "Success") {
      setMessage("");
      props.onSent();
    } else if (result._tag === "Failure") setError(gt("Could not send the message."));
  };
  return (
    <DialogPanel>
      <div className="flex flex-col gap-2">
        {error ? (
          <p role="alert" className="text-sm text-destructive-foreground">
            {error}
          </p>
        ) : null}
        <Textarea
          aria-label={gt("Message subagent")}
          placeholder={gt("Message this subagent…")}
          value={message}
          maxLength={16384}
          disabled={!allowed || sending}
          onChange={(event) => setMessage(event.target.value)}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={!allowed || sending || !message.trim()}
          onClick={() => void send()}
        >
          {sending ? gt("Working…") : gt("Send message")}
        </Button>
      </div>
    </DialogPanel>
  );
}

/**
 * Legacy confirmation-free Stop control used when exact Tasks actions or same-observation generation
 * proof are absent. Keeps independent authorization and pending state from steering.
 */
function LegacyNativeChildStopControl(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId: NodeId;
  readonly onStopped: () => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(
    orchestrationEnvironment.steerNativeChild.permissionAtom(props.environmentId),
  );
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!allowed && error === null) return null;

  const stop = async () => {
    if (!allowed || stopping) return;
    setStopping(true);
    setError(null);
    const result = await interrupt({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: props.subagentId },
    }).finally(() => setStopping(false));
    if (result._tag === "Failure") {
      setError(gt("Could not stop the subagent."));
    } else {
      props.onStopped();
    }
  };

  return (
    <DialogPanel>
      <div className="flex flex-col gap-2">
        {error ? (
          <p role="alert" className="text-sm text-destructive-foreground">
            {error}
          </p>
        ) : null}
        {allowed ? (
          <Button
            type="button"
            size="sm"
            variant="destructive-outline"
            disabled={stopping}
            onClick={() => void stop()}
          >
            {stopping ? gt("Stopping…") : gt("Stop subagent")}
          </Button>
        ) : null}
      </div>
    </DialogPanel>
  );
}

/** Independent exact Stop control bound to the rendered Tasks selection; never asks for confirmation. */
function NativeChildStopControl(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasksState: ReturnType<typeof useTargetedThreadTasks>;
  readonly row: ThreadTasksRowV1 | null;
  readonly selection: ThreadTaskRowSelectionV1 | null;
  readonly disposesNestedWork: boolean;
  readonly sourceLabel: string | undefined;
  readonly onStopped: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const readAccess = useThreadTasksReadAccess(props.environmentId);
  const authorityKey = readAccess.readable ? readAccess.accessKey : null;
  const allowed = useThreadTaskActionPermission(props.environmentId, props.selection);
  const pending = useIsThreadTaskActionPending(
    props.environmentId,
    props.threadId,
    props.selection,
    authorityKey,
  );
  const storeFeedback = useThreadTaskActionFeedback(
    props.environmentId,
    props.threadId,
    props.selection,
    authorityKey,
  );
  const dispatchAction = useDispatchThreadTaskAction();
  const resolveReceiptOutcome = useResolveThreadTaskReceiptOutcome();
  const [resolvedOutcome, setResolvedOutcome] = useState<{
    readonly authorityKey: string | null;
    readonly operationId: ThreadTaskRequestId;
    readonly outcome: ReturnType<typeof presentThreadTaskOutcome>;
  } | null>(null);

  const selection = props.selection;
  const effectiveReceipt =
    readAccess.readable && authorityKey !== null
      ? resolveThreadTaskFeedbackReceipt(props.tasksState, storeFeedback)
      : null;
  const effectiveError =
    effectiveReceipt !== null || !readAccess.readable
      ? null
      : storeFeedback?.kind === "ambiguous" || storeFeedback?.kind === "error"
        ? (storeFeedback.errorMessage ?? gt("Could not stop the subagent."))
        : null;
  const canStop = selection !== null && allowed;
  const scopedResolvedOutcome =
    readAccess.readable &&
    authorityKey !== null &&
    resolvedOutcome !== null &&
    resolvedOutcome.authorityKey === authorityKey &&
    effectiveReceipt !== null &&
    resolvedOutcome.operationId === effectiveReceipt.operationId
      ? resolvedOutcome.outcome
      : null;
  const outcomeView = props.row?.stop
    ? presentThreadTaskOutcome(props.row.stop.outcome, resolve, props.sourceLabel)
    : effectiveError !== null
      ? null
      : scopedResolvedOutcome;

  if (
    !canStop &&
    !props.disposesNestedWork &&
    outcomeView === null &&
    effectiveReceipt === null &&
    effectiveError === null
  ) {
    return null;
  }

  const handleStop = async (capturedSelection: ThreadTaskRowSelectionV1) => {
    setResolvedOutcome(null);
    const result = await dispatchAction({
      environmentId: props.environmentId,
      threadId: props.threadId,
      selection: capturedSelection,
    });
    if (result.kind !== "receipt") return;
    const resolved = await resolveReceiptOutcome({
      environmentId: props.environmentId,
      threadId: props.threadId,
      receipt: result.receipt,
      row: props.row,
      selection: capturedSelection,
      expectedAccessKey: result.authorityKey,
      sourceLabel: props.sourceLabel,
      resolve,
    });
    if (resolved.kind === "discarded") return;
    if (resolved.kind === "outcome") {
      setResolvedOutcome({
        authorityKey: result.authorityKey,
        operationId: result.receipt.operationId,
        outcome: resolved.outcome,
      });
    }
    props.onStopped();
  };

  return (
    <DialogPanel>
      <div className="flex flex-col gap-2">
        {props.disposesNestedWork ? (
          <p className="text-xs text-muted-foreground">
            {gt("Stopping this subagent also disposes nested subagents it started.")}
          </p>
        ) : null}
        {outcomeView ? (
          <div role="status">
            <Badge variant={outcomeBadgeVariant(outcomeView.tone)} size="sm">
              {outcomeView.text}
            </Badge>
          </div>
        ) : null}
        {effectiveReceipt && outcomeView === null ? (
          <p role="status" className="text-xs text-muted-foreground">
            {presentThreadTaskStopSummary(effectiveReceipt, resolve).counts}
          </p>
        ) : null}
        {effectiveError ? (
          <p role="alert" className="text-sm text-destructive-foreground">
            {effectiveError}
          </p>
        ) : null}
        {canStop && selection !== null ? (
          <Button
            type="button"
            size="sm"
            variant="destructive-outline"
            disabled={pending}
            onClick={() => void handleStop(selection)}
          >
            {pending
              ? gt("Stopping…")
              : selection.action === "stopWorkflow"
                ? presentThreadTaskActionLabel(selection.action, resolve)
                : gt("Stop subagent")}
          </Button>
        ) : null}
      </div>
    </DialogPanel>
  );
}
