import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type OutboundWebhook,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  InboxIcon,
  KeyRoundIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SendIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import {
  webhookDeliveryErrorLabels,
  webhookDeliveryStateLabels,
  webhookDisabledReasonLabel,
} from "../../outboundWebhookCopy";
import { useProjects } from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { outboundWebhookEnvironment } from "../../state/outboundWebhooks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ScheduledTaskThreadLink } from "./ScheduledTasksSettings";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useWebhookErrorMessage,
  WebhookDeliveriesDialog,
  webhookDeliveryVariant,
  WebhookEditorDialog,
  WebhookSecretDialog,
  type ShownWebhookSecret,
} from "./WebhookDialogs";

export function WebhooksSettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { scope, environments } = useSettingsScope();
  return (
    <SettingsPageContainer>
      <SettingsSection {...setting("webhooks")} variant="plain">
        {scope.kind === "unavailable" ? (
          <SettingsRow title={scope.message} />
        ) : environments.length === 0 ? (
          <SettingsRow
            title={gt("No environments available")}
            description={gt("Connect an environment to manage webhooks.")}
          />
        ) : (
          <div className="space-y-8">
            {environments.map((environment) => (
              <WebhookEnvironmentSection
                key={environment.environmentId}
                environment={environment}
                hideTitle={environments.length === 1}
              />
            ))}
          </div>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function WebhookEnvironmentSection({
  environment,
  hideTitle,
}: {
  readonly environment: EnvironmentPresentation;
  readonly hideTitle: boolean;
}) {
  const { environmentId, serverConfig } = environment;
  const gt = useGT();
  const connected = environment.connection.phase === "connected" && serverConfig !== null;
  const supported = serverConfig?.environment.capabilities.outboundWebhooks === true;
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const section = {
    title: environment.label,
    hideTitle,
    icon: (
      <EnvironmentMachineIcon
        kind={resolveEnvironmentMachineKind(serverConfig)}
        className="size-3.5"
      />
    ),
  };
  if (!connected || !supported || !canRead) {
    return (
      <SettingsSection {...section}>
        <SettingsRow
          title={
            !connected
              ? gt("Environment disconnected")
              : !supported
                ? gt("Update this environment to use webhooks.")
                : gt("Only the host's owner can manage webhooks")
          }
        />
      </SettingsSection>
    );
  }
  return <WebhookList environment={environment} section={section} />;
}

function WebhookList({
  environment,
  section,
}: {
  readonly environment: EnvironmentPresentation;
  readonly section: Pick<Parameters<typeof SettingsSection>[0], "title" | "hideTitle" | "icon">;
}) {
  const { environmentId } = environment;
  const gt = useGT();
  const { scope } = useSettingsScope();
  const canWrite = useAtomValue(outboundWebhookEnvironment.upsert.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    outboundWebhookEnvironment.live({ environmentId, input: {} }),
    useMessages(),
  );
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<ShownWebhookSecret | null>(null);
  const webhooks = query.data?.webhooks.filter(
    ({ scope: hears }) =>
      hears.type !== "project" ||
      (scope.kind !== "project" && scope.kind !== "checkout") ||
      scope.members.some(
        (member) => member.environmentId === environmentId && member.id === hears.projectId,
      ),
  );
  return (
    <>
      <SettingsSection {...section}>
        {query.error ? (
          <SettingsRow title={gt("Could not load webhooks")} description={query.error} />
        ) : webhooks === undefined ? (
          <SettingsRow title={gt("Loading webhooks…")} role="status" />
        ) : (
          webhooks.map((webhook) => (
            <WebhookRow
              key={webhook.id}
              environmentId={environmentId}
              webhook={webhook}
              onSecret={setSecret}
            />
          ))
        )}
        <SettingsRow
          title={gt("New webhook")}
          description={gt(
            "Tell another app when a thread is done, needs you, or a turn ends. Each request is signed.",
          )}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!canWrite}
              onClick={() => setCreating(true)}
            >
              <PlusIcon />
              <T>Add webhook</T>
            </Button>
          }
        />
        <WebhookNetworkRows environment={environment} canWrite={canWrite} />
      </SettingsSection>
      {creating ? (
        <WebhookEditorDialog
          environmentId={environmentId}
          webhook={null}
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

function WebhookRow({
  environmentId,
  webhook,
  onSecret,
}: {
  readonly environmentId: EnvironmentId;
  readonly webhook: OutboundWebhook;
  readonly onSecret: (shown: ShownWebhookSecret) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const errorMessage = useWebhookErrorMessage();
  const projects = useProjects();
  const canWrite = useAtomValue(outboundWebhookEnvironment.upsert.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<"edit" | "deliveries" | null>(null);
  const setEnabled = useAtomCommand(outboundWebhookEnvironment.setEnabled, {
    label: "webhook toggle",
    reportFailure: false,
  });
  const remove = useAtomCommand(outboundWebhookEnvironment.remove, {
    label: "webhook delete",
    reportFailure: false,
  });
  const rotateSecret = useAtomCommand(outboundWebhookEnvironment.rotateSecret, {
    label: "webhook new secret",
    reportFailure: false,
  });
  const test = useAtomCommand(outboundWebhookEnvironment.test, {
    label: "webhook test",
    reportFailure: false,
  });

  const run = async (action: "toggle" | "test" | "rotate" | "delete") => {
    if (busy) return;
    const question =
      action === "delete"
        ? `${gt('Delete "{title}"?', { title: webhook.label })}\n${gt("This cannot be undone.")}`
        : action === "rotate"
          ? `${gt('Create a new secret for "{title}"?', { title: webhook.label })}\n${gt("The receiver rejects requests until it has the new secret.")}`
          : null;
    if (question !== null) {
      const options = action === "delete" ? { variant: "destructive" as const } : undefined;
      if (!((await requestConfirmDialog(question, options)) ?? window.confirm(question))) return;
    }
    setBusy(true);
    const input = { id: webhook.id };
    let result;
    switch (action) {
      case "toggle":
        result = await setEnabled({
          environmentId,
          input: { ...input, enabled: !webhook.enabled },
        });
        break;
      case "delete":
        result = await remove({ environmentId, input });
        break;
      case "rotate": {
        const rotated = await rotateSecret({ environmentId, input });
        if (rotated._tag === "Success" && rotated.value.secret !== null) {
          onSecret({ label: webhook.label, secret: rotated.value.secret });
        }
        result = rotated;
        break;
      }
      case "test": {
        const tested = await test({ environmentId, input });
        if (tested._tag === "Success") {
          const { delivered, error, statusCode } = tested.value;
          toastManager.add(
            stackedThreadToast({
              type: delivered ? "success" : "error",
              title: delivered ? gt("Test delivered") : gt("Test was not accepted"),
              description: [
                ...(error === null ? [] : [messages(webhookDeliveryErrorLabels[error])]),
                ...(statusCode === null ? [] : [`HTTP ${statusCode}`]),
              ].join(" "),
            }),
          );
        }
        result = tested;
        break;
      }
    }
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

  const { scope, lastDelivery } = webhook;
  const disabledReason = webhookDisabledReasonLabel(webhook);
  return (
    <SettingsRow
      title={webhook.label}
      description={webhook.maskedUrl}
      status={
        <div className="flex flex-wrap items-center gap-2">
          {scope.type === "thread" ? (
            <ScheduledTaskThreadLink environmentId={environmentId} threadId={scope.threadId} />
          ) : (
            <span>
              {scope.type === "environment"
                ? gt("Every thread in this environment")
                : (projects.find(
                    (project) =>
                      project.environmentId === environmentId && project.id === scope.projectId,
                  )?.title ?? gt("A deleted project"))}
            </span>
          )}
          {lastDelivery === null ? null : (
            <Badge variant={webhookDeliveryVariant(lastDelivery.state)}>
              {messages(webhookDeliveryStateLabels[lastDelivery.state])}
            </Badge>
          )}
          {disabledReason === null ? null : (
            <span className="text-warning">{messages(disabledReason)}</span>
          )}
        </div>
      }
      control={
        <div className="flex items-center gap-2">
          <Switch
            checked={webhook.enabled}
            disabled={busy || !canWrite}
            aria-label={gt("Enable {title}", { title: webhook.label })}
            onCheckedChange={() => void run("toggle")}
          />
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={gt("Actions for {title}", { title: webhook.label })}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem disabled={!canWrite} onClick={() => void run("test")}>
                <SendIcon />
                <T>Send test</T>
              </MenuItem>
              <MenuItem disabled={!canWrite} onClick={() => setDialog("edit")}>
                <PencilIcon />
                <T>Edit</T>
              </MenuItem>
              <MenuItem onClick={() => setDialog("deliveries")}>
                <InboxIcon />
                <T>Deliveries</T>
              </MenuItem>
              <MenuItem disabled={!canWrite} onClick={() => void run("rotate")}>
                <KeyRoundIcon />
                <T>New secret</T>
              </MenuItem>
              <MenuSeparator />
              <MenuItem disabled={!canWrite} onClick={() => void run("delete")}>
                <Trash2Icon />
                <T>Delete</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
          {dialog === "edit" ? (
            <WebhookEditorDialog
              environmentId={environmentId}
              webhook={webhook}
              onClose={() => setDialog(null)}
              onSecret={onSecret}
            />
          ) : null}
          {dialog === "deliveries" ? (
            <WebhookDeliveriesDialog
              environmentId={environmentId}
              webhook={webhook}
              onClose={() => setDialog(null)}
            />
          ) : null}
        </div>
      }
    />
  );
}

/** What the create form allowed, with the way to take it back. */
function WebhookNetworkRows({
  environment,
  canWrite,
}: {
  readonly environment: EnvironmentPresentation;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environment.environmentId);
  const network = environment.serverConfig?.settings.outboundWebhookNetwork;
  if (network === undefined) return null;
  return (
    <>
      <SettingsRow
        title={gt("Reach this machine")}
        description={gt("Let webhooks send to services on the environment's own machine.")}
        control={
          <Switch
            checked={network.allowLoopback}
            disabled={!canWrite}
            aria-label={gt("Reach this machine")}
            onCheckedChange={(allowLoopback) =>
              updateSettings({ outboundWebhookNetwork: { ...network, allowLoopback } })
            }
          />
        }
      />
      {network.allowed.map((entry) => (
        <SettingsRow
          key={entry}
          title={entry}
          description={gt("Webhooks may reach this private address.")}
          control={
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={!canWrite}
              aria-label={gt("Stop allowing {host}", { host: entry })}
              onClick={() =>
                updateSettings({
                  outboundWebhookNetwork: {
                    ...network,
                    allowed: network.allowed.filter((other) => other !== entry),
                  },
                })
              }
            >
              <XIcon />
            </Button>
          }
        />
      ))}
    </>
  );
}
