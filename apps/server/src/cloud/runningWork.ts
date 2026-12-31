import { hasInterruptibleWork, type TerminalSummary } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as TerminalManager from "../terminal/Manager.ts";

/** Whether a restart now would cut something short. Clients list the same work from the thread and
 * terminal streams they already follow, so this answers only yes or no. */
export class RunningWork extends Context.Service<
  RunningWork,
  { readonly present: Effect.Effect<boolean, ProjectionStore.ProjectionStoreV2Error> }
>()("t3/cloud/runningWork") {}

const make = Effect.fn("cloud.running_work.make")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const terminalManager = yield* TerminalManager.TerminalManager;
  const listTerminals = Effect.gen(function* () {
    let terminals: ReadonlyArray<TerminalSummary> = [];
    const stop = yield* terminalManager.subscribeMetadata((event) =>
      Effect.sync(() => {
        if (event.type === "snapshot") terminals = event.terminals;
      }),
    );
    stop();
    return terminals;
  });
  return RunningWork.of({
    present: Effect.gen(function* () {
      const { threads } = yield* projections.getShellSnapshot();
      if (threads.some(hasInterruptibleWork)) return true;
      return (yield* listTerminals).some((terminal) => terminal.hasRunningSubprocess);
    }).pipe(Effect.withSpan("cloud.running_work.present")),
  });
});

export const layer = Layer.effect(RunningWork, make());
