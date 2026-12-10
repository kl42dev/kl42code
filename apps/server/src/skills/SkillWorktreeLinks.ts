import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

type Checkout = { readonly sourceCwd: string; readonly worktreePath: string };
type Handler = (input: Checkout) => Effect.Effect<void>;

const make = Effect.sync(() => {
  let handler: Handler | undefined;
  return {
    register: (next: Handler) =>
      Effect.sync(() => {
        handler = next;
      }),
    onCheckoutReady: Effect.fn("SkillWorktreeLinks.onCheckoutReady")(
      function* (input: Checkout) {
        const run = handler;
        if (!run) return;
        const result = yield* Effect.suspend(() => run(input)).pipe(
          Effect.timeoutOption("15 seconds"),
        );
        if (Option.isNone(result))
          yield* Effect.logWarning("Worktree Link hook timed out", {
            worktreePath: input.worktreePath,
          });
      },
      Effect.catchCause(() => Effect.logWarning("Worktree Link hook failed")),
    ),
  };
});

export class SkillWorktreeLinks extends Context.Service<
  SkillWorktreeLinks,
  {
    readonly onCheckoutReady: Handler;
    readonly register: (handler: Handler) => Effect.Effect<void>;
  }
>()("t3/skills/SkillWorktreeLinks") {
  static readonly layer = Layer.effect(SkillWorktreeLinks, make);
}
