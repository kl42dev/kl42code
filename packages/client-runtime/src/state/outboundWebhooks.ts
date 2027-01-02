import {
  OutboundWebhookError,
  type OutboundWebhookNetwork,
  SpineEventType,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createOutboundWebhookEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:outbound-webhooks:live",
      tag: WS_METHODS.outboundWebhooksSubscribe,
    }),
    deliveries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:outbound-webhooks:deliveries",
      tag: WS_METHODS.outboundWebhooksListDeliveries,
    }),
    upsert: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:outbound-webhooks:upsert",
      tag: WS_METHODS.outboundWebhooksUpsert,
    }),
    setEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:outbound-webhooks:set-enabled",
      tag: WS_METHODS.outboundWebhooksSetEnabled,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:outbound-webhooks:delete",
      tag: WS_METHODS.outboundWebhooksDelete,
    }),
    rotateSecret: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:outbound-webhooks:rotate-secret",
      tag: WS_METHODS.outboundWebhooksRotateSecret,
    }),
    test: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:outbound-webhooks:test",
      tag: WS_METHODS.outboundWebhooksTest,
    }),
  };
}

export const WEBHOOK_EVENTS = SpineEventType.literals;
export const DEFAULT_WEBHOOK_EVENTS: ReadonlyArray<SpineEventType> = [
  "thread.idle",
  "thread.needs_input",
];

const isOutboundWebhookError = Schema.is(OutboundWebhookError);

/** What a person has to allow before the environment may send to a URL. */
export type WebhookAllowance =
  | { readonly type: "loopback" }
  | { readonly type: "host"; readonly host: string };

const webhookHost = (value: string): string | undefined =>
  URL.parse(value.trim())
    ?.hostname.replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "")
    .toLowerCase();

/**
 * Guesses from the URL's text, so a form can ask before it sends. Names that look public can still
 * lead to a private network: the server finds those, and `webhookAllowanceForError` reads them.
 */
export function webhookAllowanceForUrl(
  value: string,
  network: OutboundWebhookNetwork,
): WebhookAllowance | undefined {
  const host = webhookHost(value);
  if (host === undefined || host === "") return undefined;
  if (host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "::1")
    return network.allowLoopback ? undefined : { type: "loopback" };
  const isPrivate =
    /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(
      host,
    ) ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    /\.(?:local|internal|lan)$/.test(host) ||
    (!host.includes(".") && !host.includes(":"));
  // A listed range may already cover an address. Only the server can tell, so let it answer.
  const mayBeListed = network.allowed.some((entry) => entry === host || entry.includes("/"));
  return isPrivate && !mayBeListed ? { type: "host", host } : undefined;
}

export function webhookAllowanceForError(
  error: unknown,
  url: string,
): WebhookAllowance | undefined {
  if (!isOutboundWebhookError(error)) return undefined;
  if (error.reason === "loopback_blocked") return { type: "loopback" };
  const host = webhookHost(url);
  return error.reason === "address_blocked" && host !== undefined
    ? { type: "host", host }
    : undefined;
}

export const allowWebhookAddress = (
  network: OutboundWebhookNetwork,
  allowance: WebhookAllowance,
): OutboundWebhookNetwork =>
  allowance.type === "loopback"
    ? { ...network, allowLoopback: true }
    : { ...network, allowed: [...new Set([...network.allowed, allowance.host])] };
