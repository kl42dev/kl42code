import type {
  RetryProviderHostRecoveryError,
  RetryProviderHostRecoveryInput,
} from "@t3tools/contracts";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class PiDurableInstanceRetirementBlocked extends Schema.TaggedError<PiDurableInstanceRetirementBlocked>()(
  "PiDurableInstanceRetirementBlocked",
  { instanceId: ProviderInstanceId },
) {
  override get message(): string {
    return "The Pi Durable instance has work to reconcile.";
  }
}

export const isPiDurableInstanceRetirementBlocked = Schema.is(PiDurableInstanceRetirementBlocked);

export class PiDurableRecovery extends Context.Service<
  PiDurableRecovery,
  {
    readonly retry: (
      input: RetryProviderHostRecoveryInput,
    ) => Effect.Effect<void, RetryProviderHostRecoveryError>;
    /** Hold the instance ownership guard through the settings write, including rollback. */
    readonly withInstanceRetirementGuard: <A, E, R>(
      instanceId: ProviderInstanceId,
      write: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | PiDurableInstanceRetirementBlocked, R>;
  }
>()("t3/provider/PiDurableRecovery") {}
