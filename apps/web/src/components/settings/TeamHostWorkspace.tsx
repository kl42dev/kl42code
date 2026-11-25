import { useAtomValue } from "@effect/atom-react";
import type { TeamHostWorkspaceView } from "@t3tools/client-runtime/relay/team-host-settings";
import {
  presentAgentPanel,
  selectAgentPanel,
  type AgentPanelConfig,
} from "@t3tools/client-runtime/state/threads";
import type { OrchestrationV2ThreadProjection, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useLocale, useMessages } from "gt-react";
import { useId, useState } from "react";

import { TeamHostAgentToolsSection } from "../chat/AgentToolsSection";
import { ContextPolicySection } from "../chat/ContextPolicyControls";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

const EMPTY_TEAM_HOST_CONFIG_ATOM = Atom.make(
  AsyncResult.success<AgentPanelConfig | null>(null),
).pipe(Atom.withLabel("team-host-workspace:empty-config"));
const DEFAULT_TEAM_HOST_SYNC_ATOM = Atom.make(true).pipe(
  Atom.withLabel("team-host-workspace:default-sync"),
);

export function TeamHostWorkspace({
  workspace,
  close,
}: {
  readonly workspace: TeamHostWorkspaceView;
  readonly close: () => void;
}) {
  const gt = useGT();
  const [threadId, setThreadId] = useState<ThreadId | null>(null);
  const state = useAtomValue(workspace.shell);
  const shell = state._tag === "Success" ? state.value : null;
  const connected = workspace.phase === "connected";
  const status = {
    available: gt("Disconnected"),
    connecting: gt("Connecting…"),
    offline: gt("This device is offline."),
    retrying: gt("Cannot reach the host. Check your LAN or NetBird connection."),
    denied: gt("Team access was denied. Refresh your grants or contact an administrator."),
    "proof-invalid": gt(
      "Device proof was rejected. Refresh team servers and reconnect to try again.",
    ),
    "relay-internal": gt(
      "The relay reported an internal error. Refresh team servers and try again.",
    ),
    unavailable: gt("The host could not be verified or reached. Check the approved HTTPS route."),
  };

  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="break-all text-sm font-medium">
          {workspace.teamLabel ? `${workspace.label} · ${workspace.teamLabel}` : workspace.label}
        </h3>
        <Button size="sm" variant="outline" onClick={close}>
          {gt("Back to team servers")}
        </Button>
      </div>
      {workspace.send === null ? (
        <p className="text-xs text-muted-foreground">{gt("Viewer · Read only")}</p>
      ) : null}
      {!connected ? (
        <p role="status" className="text-sm text-muted-foreground">
          {status[workspace.phase]}
        </p>
      ) : null}
      {threadId ? (
        <>
          <Button size="sm" variant="outline" onClick={() => setThreadId(null)}>
            {gt("Back to threads")}
          </Button>
          <ThreadConversation key={threadId} threadId={threadId} workspace={workspace} />
        </>
      ) : !connected ? null : shell ? (
        shell.threads.length > 0 ? (
          <ul className="max-h-64 divide-y divide-border overflow-auto">
            {shell.threads.map((thread) => (
              <li key={thread.id} className="py-1">
                <Button size="sm-multiline" variant="ghost" onClick={() => setThreadId(thread.id)}>
                  {thread.title || gt("Untitled thread")}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            {gt("This team server has no active threads.")}
          </p>
        )
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          {state._tag === "Failure"
            ? gt("Could not load the workspace. Reopen it to try again.")
            : gt("Loading threads…")}
        </p>
      )}
    </div>
  );
}

function ThreadConversation({
  workspace,
  threadId,
}: {
  readonly workspace: TeamHostWorkspaceView;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const result = useAtomValue(workspace.thread(threadId));
  const configResult = useAtomValue(workspace.serverConfig ?? EMPTY_TEAM_HOST_CONFIG_ATOM);
  const threadSynchronized = useAtomValue(
    workspace.threadSynchronized?.(threadId) ?? DEFAULT_TEAM_HOST_SYNC_ATOM,
  );
  const connected = workspace.phase === "connected";
  const projection = connected && result._tag === "Success" ? result.value : null;
  const serverConfig = connected && configResult._tag === "Success" ? configResult.value : null;
  const supportsContextPolicy = serverConfig?.environment.capabilities.threadContextPolicy === true;
  const agentPanel =
    connected && projection !== null && supportsContextPolicy
      ? selectAgentPanel({
          projection,
          shell: null,
          config: serverConfig,
          projectPath: null,
          environmentLabel: workspace.label,
          evidenceCurrent: connected && threadSynchronized,
        })
      : null;
  const presentedPanel =
    agentPanel !== null && agentPanel.context.policy !== null
      ? presentAgentPanel(agentPanel, locale, resolve)
      : null;
  const setContextPolicy = workspace.setContextPolicy ?? null;
  const canEditContextPolicy =
    connected && threadSynchronized && workspace.canSend && setContextPolicy !== null;
  return (
    <div className="space-y-3">
      {projection ? (
        <h4 className="break-all text-sm font-medium">{projection.thread.title}</h4>
      ) : null}
      {connected && agentPanel?.context.policy != null && presentedPanel?.contextPolicy != null ? (
        <ContextPolicySection
          policy={agentPanel.context.policy}
          presented={presentedPanel.contextPolicy}
          usedPercent={presentedPanel.contextMeter.used}
          canEdit={canEditContextPolicy}
          {...(setContextPolicy === null
            ? {}
            : {
                onSave: async (contextPolicy, commandId) => {
                  const saveResult = await setContextPolicy(threadId, contextPolicy, commandId);
                  if (saveResult.ok) return saveResult;
                  return {
                    ...saveResult,
                    message: saveResult.message || gt("Could not save context policy."),
                  };
                },
              })}
        />
      ) : null}
      {connected ? <TeamHostAgentToolsSection workspace={workspace} threadId={threadId} /> : null}
      {projection ? (
        projection.messages.length > 0 ? (
          <ol className="max-h-96 space-y-3 overflow-auto">
            {projection.messages.map((message) => (
              <li key={message.id} className="space-y-1 rounded-lg border border-border p-2">
                <p className="text-xs text-muted-foreground">
                  {message.role === "assistant"
                    ? gt("Assistant")
                    : message.role === "user"
                      ? gt("User")
                      : gt("System")}
                </p>
                <p className="text-sm wrap-anywhere whitespace-pre-wrap">{message.text}</p>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-sm text-muted-foreground">{gt("No messages yet.")}</p>
        )
      ) : connected ? (
        <p role="status" className="text-sm text-muted-foreground">
          {result._tag === "Failure"
            ? gt("Could not load the thread. Reopen it to try again.")
            : gt("Loading thread…")}
        </p>
      ) : null}
      {workspace.send ? (
        <Reply
          send={workspace.send}
          thread={workspace.canSend ? (projection?.thread ?? null) : null}
        />
      ) : null}
    </div>
  );
}

function Reply({
  send,
  thread,
}: {
  readonly send: NonNullable<TeamHostWorkspaceView["send"]>;
  readonly thread: OrchestrationV2ThreadProjection["thread"] | null;
}) {
  const gt = useGT();
  const id = useId();
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof send>> | null>(null);
  const submit = async () => {
    if (!thread || sending || !message.trim()) return;
    setSending(true);
    setResult(null);
    const outcome = await send(thread, message.trim());
    if (outcome === "sent") setMessage("");
    setResult(outcome);
    setSending(false);
  };
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label htmlFor={id} className="block text-sm">
        {gt("Message")}
      </label>
      <Textarea
        id={id}
        value={message}
        onChange={(event) => setMessage(event.currentTarget.value)}
        disabled={sending}
        rows={2}
      />
      {result === "unconfirmed" ? (
        <p role="alert" className="text-sm text-destructive">
          {gt("Could not confirm the message. Check the thread before retrying.")}
        </p>
      ) : result === "unavailable" && thread ? (
        <p role="status" className="text-sm text-muted-foreground">
          {gt("Try again")}
        </p>
      ) : null}
      <Button type="submit" size="sm" disabled={!thread || sending || !message.trim()}>
        {gt("Send")}
      </Button>
    </form>
  );
}
