import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  type EnvironmentId,
  type OutboundWebhook,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon, Settings2Icon, WebhookIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { webhookDeliveryStateLabels, webhookDisabledReasonLabel } from "../../outboundWebhookCopy";
import { useEnvironment } from "../../state/environments";
import { outboundWebhookEnvironment } from "../../state/outboundWebhooks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  useWebhookErrorMessage,
  WebhookEditorDialog,
  WebhookSecretDialog,
  type ShownWebhookSecret,
} from "../settings/WebhookDialogs";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

interface ThreadProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/** The webhooks of this thread only. Webhooks for its project or environment are in Settings. */
export function ThreadWebhooksSection(props: ThreadProps) {
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const supported =
    useEnvironment(props.environmentId)?.serverConfig?.environment.capabilities.outboundWebhooks ===
    true;
  return canRead && supported ? <ThreadWebhooks {...props} /> : null;
}

function ThreadWebhooks({ environmentId, threadId }: ThreadProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const canWrite = useAtomValue(outboundWebhookEnvironment.upsert.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    outboundWebhookEnvironment.live({ environmentId, input: {} }),
    useMessages(),
  );
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<ShownWebhookSecret | null>(null);
  const webhooks = (query.data?.webhooks ?? []).filter(
    ({ scope }) => scope.type === "thread" && scope.threadId === threadId,
  );
  if (webhooks.length === 0 && query.error === null && !canWrite) return null;
  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-webhooks-heading"
        title={gt("Webhooks")}
        data-thread-webhooks-panel
        actions={
          <>
            {canWrite ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      aria-label={gt("Add webhook")}
                      onClick={() => setCreating(true)}
                    >
                      <PlusIcon className="size-3.5" />
                    </ThreadDetailsControl>
                  }
                />
                <TooltipPopup>
                  <T>Add webhook</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={gt("Manage webhooks")}
                    onClick={() => void navigate({ to: "/settings/webhooks" })}
                  >
                    <Settings2Icon className="size-3.5" />
                  </ThreadDetailsControl>
                }
              />
              <TooltipPopup>
                <T>Manage webhooks</T>
              </TooltipPopup>
            </Tooltip>
          </>
        }
      >
        {webhooks.length === 0 ? (
          <p className="px-2.5 py-1.5 text-2xs text-muted-foreground">
            {query.error === null ? (
              <T>Tell another app when this thread is done or needs you.</T>
            ) : (
              <T>
                Could not load webhooks: <Var>{query.error}</Var>
              </T>
            )}
          </p>
        ) : (
          <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
            {webhooks.map((webhook) => (
              <ThreadWebhookRow
                key={webhook.id}
                environmentId={environmentId}
                webhook={webhook}
                canWrite={canWrite}
              />
            ))}
          </ul>
        )}
      </ThreadDetailsSection>
      {creating ? (
        <WebhookEditorDialog
          environmentId={environmentId}
          webhook={null}
          scope={{ type: "thread", threadId }}
          onClose={() => setCreating(false)}
          onSecret={setSecret}
        />
      ) : null}
      {secret === null ? null : (
        <WebhookSecretDialog shown={secret} onClose={() => setSecret(null)} />
      )}
    </>
  );
}

function ThreadWebhookRow({
  environmentId,
  webhook,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly webhook: OutboundWebhook;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const errorMessage = useWebhookErrorMessage();
  const [busy, setBusy] = useState(false);
  const setEnabled = useAtomCommand(outboundWebhookEnvironment.setEnabled, {
    label: "thread webhook toggle",
    reportFailure: false,
  });
  const toggle = async (enabled: boolean) => {
    if (busy) return;
    setBusy(true);
    const result = await setEnabled({ environmentId, input: { id: webhook.id, enabled } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not update webhook"),
          description: errorMessage(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  const disabledReason = webhookDisabledReasonLabel(webhook);
  const detail =
    disabledReason === null
      ? webhook.lastDelivery === null
        ? webhook.maskedUrl
        : `${webhook.maskedUrl} · ${messages(webhookDeliveryStateLabels[webhook.lastDelivery.state])}`
      : messages(disabledReason);
  return (
    <li
      className={cn("flex items-center rounded-lg py-1.5", THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS)}
    >
      <WebhookIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <Tooltip>
        <TooltipTrigger render={<div className="min-w-0 flex-1" />}>
          <span className="block truncate text-sm font-medium text-foreground/80">
            {webhook.label}
          </span>
          <p className="truncate text-2xs text-muted-foreground">{detail}</p>
        </TooltipTrigger>
        <TooltipPopup side="left">
          <p className="font-medium">{webhook.label}</p>
          <p className="text-muted-foreground">{detail}</p>
        </TooltipPopup>
      </Tooltip>
      <Switch
        checked={webhook.enabled}
        disabled={!canWrite || busy}
        aria-label={gt("Enable {title}", { title: webhook.label })}
        onCheckedChange={(enabled) => void toggle(enabled)}
      />
    </li>
  );
}
