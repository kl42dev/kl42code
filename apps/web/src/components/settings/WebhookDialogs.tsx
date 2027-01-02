import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  allowWebhookAddress,
  DEFAULT_WEBHOOK_EVENTS,
  WEBHOOK_EVENTS,
  webhookAllowanceForError,
  webhookAllowanceForUrl,
  type WebhookAllowance,
} from "@t3tools/client-runtime/state/outboundWebhooks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  OUTBOUND_WEBHOOK_LABEL_MAX_LENGTH,
  OUTBOUND_WEBHOOK_URL_MAX_LENGTH,
  type EnvironmentId,
  type OutboundWebhook,
  type OutboundWebhookDelivery,
  type OutboundWebhookScope,
  type SpineEventType,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { CopyIcon } from "lucide-react";
import { useState } from "react";

import {
  webhookDeliveryErrorLabels,
  webhookDeliveryStateLabels,
  webhookErrorLabel,
  webhookEventLabel,
  webhookEventLabels,
} from "../../outboundWebhookCopy";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useProjects } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { outboundWebhookEnvironment } from "../../state/outboundWebhooks";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ScheduledRelativeLabel } from "./ScheduledTasksSettings";

const CLOSED_NETWORK = { allowLoopback: false, allowed: [] };
const ENVIRONMENT_SCOPE = "environment";
const THREAD_SCOPE = "thread";

/** The message to show for a failed webhook command, in the active language. */
export function useWebhookErrorMessage() {
  const messages = useMessages();
  return (error: unknown): string => {
    const label = webhookErrorLabel(error);
    return label === undefined
      ? (thrownErrorMessage(error, messages) ?? String(error))
      : messages(label);
  };
}

/** What a webhook dialog hands back: a secret to show once, or nothing more to do. */
export interface ShownWebhookSecret {
  readonly label: string;
  readonly secret: string;
}

export function WebhookEditorDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly webhook: OutboundWebhook | null;
  /** The scope of a new webhook. Without one, the form asks. */
  readonly scope?: OutboundWebhookScope;
  readonly onClose: () => void;
  readonly onSecret: (shown: ShownWebhookSecret) => void;
}) {
  const { environmentId, webhook } = props;
  const gt = useGT();
  const messages = useMessages();
  const errorMessage = useWebhookErrorMessage();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const settings = useEnvironment(environmentId)?.serverConfig?.settings;
  const network = settings?.outboundWebhookNetwork ?? CLOSED_NETWORK;
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canWrite = useAtomValue(outboundWebhookEnvironment.upsert.permissionAtom(environmentId));
  const upsert = useAtomCommand(outboundWebhookEnvironment.upsert, {
    label: "webhook save",
    reportFailure: false,
  });

  const [label, setLabel] = useState(webhook?.label ?? "");
  const [url, setUrl] = useState("");
  const [scope, setScope] = useState<OutboundWebhookScope>(
    webhook?.scope ?? props.scope ?? { type: "environment" },
  );
  const [events, setEvents] = useState<ReadonlySet<SpineEventType>>(
    new Set(webhook?.events ?? DEFAULT_WEBHOOK_EVENTS),
  );
  const [includeSubagents, setIncludeSubagents] = useState(webhook?.includeSubagents ?? false);
  const [includeSnippet, setIncludeSnippet] = useState(webhook?.includeSnippet ?? false);
  const [refused, setRefused] = useState<WebhookAllowance | undefined>();
  const [allowed, setAllowed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const allowance = refused ?? webhookAllowanceForUrl(url, network);
  const ready =
    canWrite &&
    label.trim() !== "" &&
    (webhook !== null || url.trim() !== "") &&
    events.size > 0 &&
    (allowance === undefined || allowed);

  const allow = (address: WebhookAllowance) =>
    new Promise<boolean>((resolve) =>
      updateSettings(
        { outboundWebhookNetwork: allowWebhookAddress(network, address) },
        { onSaved: () => resolve(true), onFailed: () => resolve(false) },
      ),
    );

  const save = async () => {
    if (!ready || saving) return;
    setSaving(true);
    setError(null);
    if (allowance !== undefined && !(await allow(allowance))) {
      setSaving(false);
      return;
    }
    const result = await upsert({
      environmentId,
      input: {
        ...(webhook === null ? {} : { id: webhook.id }),
        ...(url.trim() === "" ? {} : { url: url.trim() }),
        label: label.trim(),
        scope,
        events: WEBHOOK_EVENTS.filter((event) => events.has(event)),
        includeSubagents,
        includeSnippet,
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      const { secret } = result.value;
      if (secret !== null) props.onSecret({ label: label.trim(), secret });
      props.onClose();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setRefused(webhookAllowanceForError(failure, url));
    setAllowed(false);
    setError(errorMessage(failure));
  };

  const scopeValue =
    scope.type === "project"
      ? scope.projectId
      : scope.type === "thread"
        ? THREAD_SCOPE
        : ENVIRONMENT_SCOPE;
  const scopeLabel =
    scope.type === "environment"
      ? gt("Every thread in this environment")
      : scope.type === "thread"
        ? gt("Only this thread")
        : (projects.find((project) => project.id === scope.projectId)?.title ??
          gt("A deleted project"));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{webhook === null ? gt("New webhook") : gt("Edit webhook")}</DialogTitle>
            <DialogDescription>
              <T>Sends a signed request to your URL when something happens in a thread.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="webhook-label">
                  <T>Name</T>
                </Label>
                <Input
                  id="webhook-label"
                  value={label}
                  maxLength={OUTBOUND_WEBHOOK_LABEL_MAX_LENGTH}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="webhook-url">
                  <T>URL</T>
                </Label>
                <Input
                  id="webhook-url"
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={url}
                  maxLength={OUTBOUND_WEBHOOK_URL_MAX_LENGTH}
                  placeholder={webhook?.maskedUrl ?? "https://"}
                  aria-describedby={webhook === null ? undefined : "webhook-url-hint"}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setRefused(undefined);
                    setAllowed(false);
                    setError(null);
                  }}
                />
                {webhook === null ? null : (
                  <p id="webhook-url-hint" className="text-xs text-muted-foreground">
                    <T>Leave empty to keep the current URL.</T>
                  </p>
                )}
              </div>
              {allowance === undefined ? null : (
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={allowed}
                    onCheckedChange={(checked) => setAllowed(checked === true)}
                  />
                  <span>
                    {allowance.type === "loopback"
                      ? gt("Allow webhooks to reach services on the environment's own machine")
                      : gt("Allow webhooks to reach {host} on a private network", {
                          host: allowance.host,
                        })}
                  </span>
                </label>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="webhook-scope">
                  <T>Threads</T>
                </Label>
                <Select
                  value={scopeValue}
                  onValueChange={(value) => {
                    const project = projects.find((candidate) => candidate.id === value);
                    if (project !== undefined) setScope({ type: "project", projectId: project.id });
                    else if (value === ENVIRONMENT_SCOPE) setScope({ type: "environment" });
                    else {
                      const original = webhook?.scope ?? props.scope;
                      if (original?.type === "thread") setScope(original);
                    }
                  }}
                >
                  <SelectTrigger size="sm" id="webhook-scope">
                    <SelectValue>{scopeLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {(webhook?.scope ?? props.scope)?.type === "thread" ? (
                      <SelectItem value={THREAD_SCOPE}>
                        <T>Only this thread</T>
                      </SelectItem>
                    ) : null}
                    <SelectItem value={ENVIRONMENT_SCOPE}>
                      <T>Every thread in this environment</T>
                    </SelectItem>
                    {projects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">
                  <T>Events</T>
                </legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {WEBHOOK_EVENTS.map((event) => (
                    <label key={event} className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={events.has(event)}
                        onCheckedChange={(checked) =>
                          setEvents((current) => {
                            const next = new Set(current);
                            if (checked === true) next.add(event);
                            else next.delete(event);
                            return next;
                          })
                        }
                      />
                      {messages(webhookEventLabels[event])}
                    </label>
                  ))}
                </div>
              </fieldset>
              <div className="space-y-2">
                {scope.type === "thread" ? null : (
                  <label className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={includeSubagents}
                      onCheckedChange={(checked) => setIncludeSubagents(checked === true)}
                    />
                    <T>Include subagent threads</T>
                  </label>
                )}
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={includeSnippet}
                    onCheckedChange={(checked) => setIncludeSnippet(checked === true)}
                  />
                  <T>
                    Send the start of the agent's last reply, which can contain code or private text
                  </T>
                </label>
              </div>
              {error === null ? null : (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" size="sm" disabled={!ready || saving}>
              {webhook === null ? gt("Create") : gt("Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function WebhookSecretDialog({
  shown,
  onClose,
}: {
  readonly shown: ShownWebhookSecret;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const errorMessage = useWebhookErrorMessage();
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not copy the secret"),
          description: errorMessage(error),
        }),
      ),
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>
              Signing secret · <Var>{shown.label}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Your receiver uses this to check that a request came from here. You cannot see it
              again after you close this.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex items-center gap-2">
            <Input readOnly aria-label={gt("Signing secret")} value={shown.secret} />
            <Button variant="outline" size="sm" onClick={() => copyToClipboard(shown.secret)}>
              <CopyIcon />
              {isCopied ? gt("Copied") : gt("Copy")}
            </Button>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button size="sm" />}>
            <T>Done</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function webhookDeliveryVariant(state: OutboundWebhookDelivery["state"]) {
  if (state === "delivered") return "success";
  if (state === "failed") return "error";
  return "outline";
}

export function WebhookDeliveriesDialog({
  environmentId,
  webhook,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly webhook: OutboundWebhook;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    outboundWebhookEnvironment.deliveries({ environmentId, input: { id: webhook.id } }),
    messages,
  );
  const deliveries = query.data?.deliveries;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              Deliveries · <Var>{webhook.label}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>Events sent to this webhook, newest first.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {query.error ? <p className="text-sm text-destructive">{query.error}</p> : null}
          {deliveries === undefined ? (
            query.error ? null : (
              <p className="text-sm text-muted-foreground" role="status">
                <T>Loading deliveries…</T>
              </p>
            )
          ) : deliveries.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>Nothing was sent yet.</T>
            </p>
          ) : (
            <ul className="divide-y divide-border/50">
              {deliveries.map((delivery) => (
                <li key={delivery.eventId} className="space-y-1 py-2 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">
                      {messages(webhookEventLabel(delivery.event))}
                    </span>
                    <Badge variant={webhookDeliveryVariant(delivery.state)}>
                      {messages(webhookDeliveryStateLabels[delivery.state])}
                    </Badge>
                    {delivery.statusCode === null ? null : (
                      <span className="text-xs text-muted-foreground">
                        HTTP {delivery.statusCode}
                      </span>
                    )}
                    <span className="ms-auto text-xs text-muted-foreground">
                      <ScheduledRelativeLabel value={delivery.createdAt} />
                    </span>
                  </div>
                  {delivery.error === null ? null : (
                    <p className="text-xs text-muted-foreground">
                      {messages(webhookDeliveryErrorLabels[delivery.error])}{" "}
                      {gt(
                        "{count, plural, one {Tried {count} time.} other {Tried {count} times.}}",
                        {
                          count: delivery.attempts,
                        },
                      )}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={query.isPending} onClick={query.refresh}>
            <T>Refresh</T>
          </Button>
          <DialogClose render={<Button size="sm" />}>
            <T>Done</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
