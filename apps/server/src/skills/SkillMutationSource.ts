import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Inventory from "../provider/SkillInventory.ts";
import * as Target from "./SkillMutationTarget.ts";
import type { SkillReviewGenerationBinding } from "./SkillOperationReviews.ts";

export type SkillMutationSourceRef = Parameters<typeof Inventory.readSkillMutationBinding>[1];
type Failure =
  | Target.SkillMutationTargetError
  | Effect.Error<ReturnType<typeof Inventory.readSkillMutationBinding>>;

export interface ProvedSkillSourceWithGeneration {
  readonly proved: Target.ProvedTarget;
  readonly generation: SkillReviewGenerationBinding;
}

/** @public Consumed by S2-C when the operation handlers land. */
export class SkillMutationSource extends Context.Service<
  SkillMutationSource,
  {
    readonly proveSource: (
      session: Target.SkillMutationSession,
      ref: SkillMutationSourceRef,
      checkoutIntent: Target.SkillMutationDestination,
    ) => Effect.Effect<Target.ProvedTarget, Failure>;
    readonly proveSourceWithGeneration: (
      session: Target.SkillMutationSession,
      ref: SkillMutationSourceRef,
      checkoutIntent: Target.SkillMutationDestination,
    ) => Effect.Effect<ProvedSkillSourceWithGeneration, Failure>;
  }
>()("t3/skills/SkillMutationSource") {}

const make = Effect.gen(function* () {
  const inventory = yield* Inventory.SkillInventory;
  const target = yield* Target.SkillMutationTarget;

  const proveSourceWithGeneration: SkillMutationSource["Service"]["proveSourceWithGeneration"] =
    Effect.fn("SkillMutationSource.proveSourceWithGeneration")(
      function* (session, ref, checkoutIntent) {
        yield* Target.requireSkillMutationAuthority(session);
        const binding = yield* Inventory.readSkillMutationBinding(session, ref).pipe(
          Effect.provideService(Inventory.SkillInventory, inventory),
        );
        const proved = yield* target.proveSourceBinding(session, binding, checkoutIntent);
        return {
          proved,
          generation: {
            generationId: binding.generationId,
            expiresAt: binding.expiresAt,
            isCurrent: binding.isCurrent,
            privateBinding: binding.privateBinding,
          },
        };
      },
    );

  const proveSource: SkillMutationSource["Service"]["proveSource"] = Effect.fn(
    "SkillMutationTarget.proveSource",
  )(function* (session, ref, checkoutIntent) {
    return (yield* proveSourceWithGeneration(session, ref, checkoutIntent)).proved;
  });

  return SkillMutationSource.of({ proveSource, proveSourceWithGeneration });
});

/** @public Consumed by S2-C when the operation handlers land. */
export const layer = Layer.effect(SkillMutationSource, make);
