import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  NodeId,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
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

const stepLabel = (type: string) => {
  const words = type.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Loads provider-owned work only while open. */
export function NativeChildWorkDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId?: NodeId;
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
  const children = query.data?.children;
  const hasSteerableChild = children?.some((child) => child.canSteer) === true;
  // getNativeChildWork carries no generation stamp, so exact Tasks Stop is never offered beside it.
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
      {props.subagentId !== undefined && hasSteerableChild ? (
        <LegacyNativeChildStopControl
          environmentId={props.environmentId}
          threadId={props.threadId}
          subagentId={props.subagentId}
          onStopped={query.refresh}
        />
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
