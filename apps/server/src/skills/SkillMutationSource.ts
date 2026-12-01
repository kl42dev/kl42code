import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Inventory from "../provider/SkillInventory.ts";
import * as Target from "./SkillMutationTarget.ts";

type SourceRef = Parameters<typeof Inventory.readSkillMutationBinding>[1];
type Failure =
  | Target.SkillMutationTargetError
  | Effect.Error<ReturnType<typeof Inventory.readSkillMutationBinding>>;

/** @public Consumed by S2-C when the operation handlers land. */
export class SkillMutationSource extends Context.Service<
  SkillMutationSource,
  {
    readonly proveSource: (
      session: Target.SkillMutationSession,
      ref: SourceRef,
      checkoutIntent: Target.SkillMutationDestination,
    ) => Effect.Effect<Target.ProvedTarget, Failure>;
  }
>()("t3/skills/SkillMutationSource") {}

const make = Effect.gen(function* () {
  const inventory = yield* Inventory.SkillInventory;
  const target = yield* Target.SkillMutationTarget;

  const proveSource: SkillMutationSource["Service"]["proveSource"] = Effect.fn(
    "SkillMutationSource.proveSource",
  )(function* (session, ref, checkoutIntent) {
    yield* Target.requireSkillMutationAuthority(session);
    const binding: Target.SkillMutationSourceBinding = yield* Inventory.readSkillMutationBinding(
      session,
      ref,
    ).pipe(Effect.provideService(Inventory.SkillInventory, inventory));
    return yield* target.proveSourceBinding(session, binding, checkoutIntent);
  });

  return SkillMutationSource.of({ proveSource });
});

/** @public Consumed by S2-C when the operation handlers land. */
export const layer = Layer.effect(SkillMutationSource, make);
