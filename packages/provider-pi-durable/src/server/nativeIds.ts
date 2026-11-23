// @effect-diagnostics nodeBuiltinImport:off -- native identifiers use synchronous stable hashes.
import * as NodeCrypto from "node:crypto";
import {
  ProviderDriverKind,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type ProviderInstanceId,
  type RunAttemptId,
  type RunId,
} from "@t3tools/contracts";
import { PiDurableBinding } from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";

import type { IdAllocatorV2Derive } from "../../../provider-core/src/server/IdAllocator.ts";

export const PI_DURABLE_DRIVER = ProviderDriverKind.make("piDurable");
export const isPiDurableDriver = (driver: ProviderDriverKind | undefined) =>
  driver === PI_DURABLE_DRIVER || driver === "pi-durable";

export const nativeBindingId = ({ storageId, conversationId }: PiDurableBinding) =>
  `${storageId}#${conversationId}`;

const isBinding = Schema.is(PiDurableBinding);
/** @public */
export function parseNativeBindingId(nativeId: string): PiDurableBinding | undefined {
  const [storageId, conversation, extra] = nativeId.split("#");
  const binding = { storageId, conversationId: Number(conversation) };
  return extra === undefined &&
    conversation === String(binding.conversationId) &&
    Number.isSafeInteger(binding.conversationId) &&
    isBinding(binding)
    ? binding
    : undefined;
}

export function nativeRef(nativeId: string): OrchestrationV2ProviderRef {
  return { driver: PI_DURABLE_DRIVER, nativeId, strength: "strong" };
}

export function nativeTurn(
  input: {
    readonly instanceId: ProviderInstanceId;
    readonly binding: PiDurableBinding;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly deliveryId: string;
  },
  derive: Pick<IdAllocatorV2Derive, "providerTurn">,
) {
  const digest = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        input.instanceId,
        nativeBindingId(input.binding),
        input.runId,
        input.attemptId,
        input.deliveryId,
      ]),
    )
    .digest("base64url");
  const nativeTurnId = `turn:${digest}`;
  return {
    id: derive.providerTurn({ driver: PI_DURABLE_DRIVER, nativeTurnId }),
    nativeTurnId,
  };
}

export const nativeItemKey = (
  nativeTurnId: string,
  conversationId: number,
  ...parts: ReadonlyArray<number | string>
) => `${nativeTurnId}:${conversationId}:${JSON.stringify(parts)}`;

export function runUsesPiDurable(
  run: Pick<OrchestrationV2Run, "providerThreadId" | "providerInstanceId">,
  threads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "id" | "driver" | "providerInstanceId">
  > = [],
  configuredDriver?: ProviderDriverKind,
) {
  const bound = threads.find((thread) => thread.id === run.providerThreadId);
  if (bound !== undefined) return bound.driver === PI_DURABLE_DRIVER;
  return (
    isPiDurableDriver(configuredDriver) ||
    threads.some(
      (thread) =>
        thread.providerInstanceId === run.providerInstanceId && thread.driver === PI_DURABLE_DRIVER,
    )
  );
}
