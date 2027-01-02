import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { SpineEventType } from "./orchestrationEvents.ts";

export const OUTBOUND_WEBHOOK_MAX_COUNT = 50;
export const OUTBOUND_WEBHOOK_LABEL_MAX_LENGTH = 80;
export const OUTBOUND_WEBHOOK_URL_MAX_LENGTH = 2_048;

export const OutboundWebhookId = TrimmedNonEmptyString.pipe(Schema.brand("OutboundWebhookId"));
export type OutboundWebhookId = typeof OutboundWebhookId.Type;

/** Which threads a webhook hears. Every webhook that matches an event gets it. */
export const OutboundWebhookScope = Schema.Union([
  Schema.Struct({ type: Schema.Literal("environment") }),
  Schema.Struct({ type: Schema.Literal("project"), projectId: ProjectId }),
  Schema.Struct({ type: Schema.Literal("thread"), threadId: ThreadId }),
]);
export type OutboundWebhookScope = typeof OutboundWebhookScope.Type;

/**
 * `expired` was never sent: it happened more than an hour before the server could send it.
 * `failed` was sent and never accepted.
 */
export const OutboundWebhookDeliveryState = Schema.Literals([
  "pending",
  "delivered",
  "failed",
  "expired",
]);
export type OutboundWebhookDeliveryState = typeof OutboundWebhookDeliveryState.Type;

export const OutboundWebhookDeliveryError = Schema.Literals([
  "http_status",
  "redirect",
  "blocked_address",
  "unresolved_host",
  "timeout",
  "network",
  "secret_unavailable",
]);
export type OutboundWebhookDeliveryError = typeof OutboundWebhookDeliveryError.Type;

export const OutboundWebhookDelivery = Schema.Struct({
  eventId: TrimmedNonEmptyString,
  event: TrimmedNonEmptyString,
  state: OutboundWebhookDeliveryState,
  attempts: NonNegativeInt,
  nextAttemptAt: Schema.NullOr(IsoDateTime),
  statusCode: Schema.NullOr(Schema.Int),
  error: Schema.NullOr(OutboundWebhookDeliveryError),
  createdAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
});
export type OutboundWebhookDelivery = typeof OutboundWebhookDelivery.Type;

export const OutboundWebhookDisabledReason = Schema.Literals([
  "user",
  /** The receiver answered 410. */
  "gone",
  "failing",
  "secret_missing",
  "restored",
  "thread_archived",
]);
export type OutboundWebhookDisabledReason = typeof OutboundWebhookDisabledReason.Type;

export const OutboundWebhook = Schema.Struct({
  id: OutboundWebhookId,
  label: TrimmedNonEmptyString,
  /** `scheme://host/…last4`. The URL often carries the receiver's credential, so it stays on the server. */
  maskedUrl: Schema.String,
  scope: OutboundWebhookScope,
  events: ForwardCompatibleArray(SpineEventType),
  includeSubagents: Schema.Boolean,
  includeSnippet: Schema.Boolean,
  enabled: Schema.Boolean,
  disabledReason: Schema.NullOr(OutboundWebhookDisabledReason),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  lastDelivery: Schema.NullOr(OutboundWebhookDelivery),
});
export type OutboundWebhook = typeof OutboundWebhook.Type;

export const OutboundWebhookListResult = Schema.Struct({
  webhooks: Schema.Array(OutboundWebhook),
});
export type OutboundWebhookListResult = typeof OutboundWebhookListResult.Type;

export const OutboundWebhookUpsertInput = Schema.Struct({
  /** Absent to create one. */
  id: Schema.optionalKey(OutboundWebhookId),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(OUTBOUND_WEBHOOK_LABEL_MAX_LENGTH)),
  /** Absent on an edit to keep the stored URL, which clients never get back. */
  url: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(OUTBOUND_WEBHOOK_URL_MAX_LENGTH)),
  ),
  scope: OutboundWebhookScope,
  events: Schema.Array(SpineEventType).check(Schema.isMinLength(1), Schema.isUnique()),
  includeSubagents: Schema.Boolean,
  includeSnippet: Schema.Boolean,
});
export type OutboundWebhookUpsertInput = typeof OutboundWebhookUpsertInput.Type;

export const OutboundWebhookIdInput = Schema.Struct({ id: OutboundWebhookId });
export type OutboundWebhookIdInput = typeof OutboundWebhookIdInput.Type;

export const OutboundWebhookSetEnabledInput = Schema.Struct({
  id: OutboundWebhookId,
  enabled: Schema.Boolean,
});
export type OutboundWebhookSetEnabledInput = typeof OutboundWebhookSetEnabledInput.Type;

export const OutboundWebhookMutationResult = Schema.Struct({ webhook: OutboundWebhook });
export type OutboundWebhookMutationResult = typeof OutboundWebhookMutationResult.Type;

export const OutboundWebhookSecretResult = Schema.Struct({
  webhook: OutboundWebhook,
  /** `whsec_…`, sent only when it was just made. */
  secret: Schema.NullOr(Schema.String),
});
export type OutboundWebhookSecretResult = typeof OutboundWebhookSecretResult.Type;

export const OutboundWebhookDeleteResult = Schema.Struct({ id: OutboundWebhookId });
export type OutboundWebhookDeleteResult = typeof OutboundWebhookDeleteResult.Type;

export const OutboundWebhookListDeliveriesResult = Schema.Struct({
  deliveries: Schema.Array(OutboundWebhookDelivery),
});
export type OutboundWebhookListDeliveriesResult = typeof OutboundWebhookListDeliveriesResult.Type;

export const OutboundWebhookTestResult = Schema.Struct({
  delivered: Schema.Boolean,
  statusCode: Schema.NullOr(Schema.Int),
  error: Schema.NullOr(OutboundWebhookDeliveryError),
  durationMs: NonNegativeInt,
});
export type OutboundWebhookTestResult = typeof OutboundWebhookTestResult.Type;

export class OutboundWebhookError extends Schema.TaggedError<OutboundWebhookError>()(
  "OutboundWebhookError",
  {
    reason: Schema.Literals([
      "not_found",
      "invalid_url",
      "plaintext_not_allowed",
      "loopback_blocked",
      "address_blocked",
      "unresolved_host",
      "scope_missing",
      "limit_reached",
      "secret_missing",
      "secret_store",
      "storage",
    ]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
