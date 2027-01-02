import {
  type OutboundWebhook,
  type OutboundWebhookDeliveryError,
  type OutboundWebhookDeliveryState,
  type OutboundWebhookDisabledReason,
  OutboundWebhookError,
  type SpineEventType,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

export const webhookEventLabels: Readonly<Record<SpineEventType, string>> = {
  "thread.idle": msg("Thread is done"),
  "thread.needs_input": msg("Thread needs your input"),
  "thread.input_resolved": msg("Input was given"),
  "run.completed": msg("Turn completed"),
  "run.failed": msg("Turn failed"),
  "run.stopped": msg("Turn stopped"),
  "thread.wakes_paused": msg("Automatic turns were paused"),
};

/** Also names events from a newer server and `webhook.test`, by their wire name. */
export const webhookEventLabel = (event: string): string =>
  (webhookEventLabels as Readonly<Record<string, string>>)[event] ?? event;

export const webhookDeliveryStateLabels: Readonly<Record<OutboundWebhookDeliveryState, string>> = {
  pending: msg("Waiting"),
  delivered: msg("Delivered"),
  failed: msg("Not accepted"),
  expired: msg("Too old to send"),
};

export const webhookDeliveryErrorLabels: Readonly<Record<OutboundWebhookDeliveryError, string>> = {
  http_status: msg("The receiver answered with an error."),
  redirect: msg("The receiver redirected. Use its final URL."),
  blocked_address: msg("The URL leads to an address that webhooks may not reach."),
  unresolved_host: msg("The host name could not be resolved."),
  timeout: msg("The receiver did not answer in time."),
  network: msg("The receiver could not be reached."),
  secret_unavailable: msg("The signing secret could not be read."),
};

/** Why a webhook is off. Nothing to say when someone turned it off. */
const webhookDisabledReasonLabels: Readonly<
  Record<Exclude<OutboundWebhookDisabledReason, "user">, string>
> = {
  gone: msg("Turned off: the receiver said this address no longer exists."),
  failing: msg("Turned off after 10 events in a row were not accepted."),
  secret_missing: msg("Turned off: its signing secret is missing. Create a new secret."),
  restored: msg("Turned off: this environment was restored from a backup."),
  thread_archived: msg("Off while the thread is archived."),
};

export const webhookDisabledReasonLabel = (webhook: OutboundWebhook): string | null =>
  webhook.enabled || webhook.disabledReason === null || webhook.disabledReason === "user"
    ? null
    : webhookDisabledReasonLabels[webhook.disabledReason];

const webhookErrorLabels: Readonly<Record<OutboundWebhookError["reason"], string>> = {
  not_found: msg("This webhook no longer exists."),
  invalid_url: msg("Enter an http or https URL without a user name or password."),
  plaintext_not_allowed: msg("A URL on the internet must use https."),
  loopback_blocked: msg("This URL leads to the environment's own machine."),
  address_blocked: msg("This URL leads to a private network."),
  unresolved_host: msg("The host name could not be resolved."),
  scope_missing: msg("This project or thread no longer exists, or it is archived."),
  limit_reached: msg("This environment has reached its limit of 50 webhooks."),
  secret_missing: msg("This webhook has no signing secret. Create a new secret first."),
  secret_store: msg("The signing secret could not be saved."),
  storage: msg("Webhooks could not be read or saved."),
};
const isOutboundWebhookError = Schema.is(OutboundWebhookError);

/** Undefined for other failures, such as a lost connection. */
export const webhookErrorLabel = (error: unknown): string | undefined =>
  isOutboundWebhookError(error) ? webhookErrorLabels[error.reason] : undefined;
