import { ThreadPingError, type ThreadPingSourceKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { webhookEventLabel } from "./outboundWebhookCopy";

const threadPingSourceLabels: Readonly<Record<ThreadPingSourceKind, string>> = {
  thread: msg("Thread"),
  hook: msg("Webhook"),
  watch: msg("Watch"),
  resolution: msg("Answer to a ping"),
};

/** A source a newer server added is shown by its wire name. */
export const threadPingSourceLabel = (kind: string): string =>
  (threadPingSourceLabels as Readonly<Record<string, string>>)[kind] ?? kind;

/** A watch names the same events a webhook does. */
export const watchEventLabel = webhookEventLabel;

const threadPingErrorLabels: Readonly<Record<ThreadPingError["reason"], string>> = {
  not_found: msg("This ping or watch no longer exists."),
  thread_missing: msg("This thread no longer exists, or it is archived."),
  invalid_target: msg("This thread cannot take a ping."),
  limit_reached: msg("This thread has reached its limit. Resolve or dismiss some pings first."),
  already_closed: msg("This ping was already closed."),
  storage: msg("Pings could not be read or saved."),
};
const isThreadPingError = Schema.is(ThreadPingError);

/** Undefined for other failures, such as a lost connection. */
export const threadPingErrorLabel = (error: unknown): string | undefined =>
  isThreadPingError(error) ? threadPingErrorLabels[error.reason] : undefined;
