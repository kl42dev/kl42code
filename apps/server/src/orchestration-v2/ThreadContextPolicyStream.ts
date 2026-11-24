import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

import { rpcInitialItems } from "../rpcInitialItems.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { resolveEffectiveContextPolicy } from "./EffectiveContextPolicy.ts";
import { coalesceThreadLiveStream, type ThreadLiveInput } from "./ThreadLiveEventCoalescer.ts";
import type { LiveStreamBufferError } from "./LiveStreamBudget.ts";

type PolicyThread = Pick<
  OrchestrationV2AppThread,
  "projectId" | "contextPolicy" | "contextPolicyRevision"
>;
type EffectivePolicy = NonNullable<OrchestrationV2ThreadProjection["effectiveContextPolicy"]>;
type ThreadEvent = Extract<OrchestrationV2ThreadStreamItem, { kind: "event" }>;
type Snapshot = Extract<OrchestrationV2ThreadStreamItem, { kind: "snapshot" }>;
type InitialThreadItems =
  | { readonly snapshot: Snapshot }
  | {
      readonly replay: ReadonlyArray<ThreadEvent>;
      readonly thread: Effect.Effect<PolicyThread | null>;
    };

type ContextState = {
  readonly thread: PolicyThread | null;
  readonly effectivePolicy: EffectivePolicy | undefined;
};

function policyUpdate({
  thread,
  effectivePolicy,
}: ContextState): Extract<ThreadLiveInput, { kind: "synchronized" }> {
  return thread === null || effectivePolicy === undefined
    ? { kind: "synchronized" }
    : {
        kind: "synchronized",
        contextPolicyUpdate: {
          projectId: thread.projectId,
          effectiveContextPolicy: effectivePolicy,
        },
      };
}

export function streamThreadWithContextPolicy<E>(
  initial: InitialThreadItems,
  live: Stream.Stream<ThreadEvent, E>,
  completionMarker: boolean,
  settings: ServerSettingsService["Service"],
): Stream.Stream<OrchestrationV2ThreadStreamItem, E | LiveStreamBufferError> {
  let pending: InitialThreadItems | undefined = initial;
  return Stream.unwrap(
    Effect.gen(function* () {
      const initial = pending;
      // Release the startup records once the stream has handed them off.
      pending = undefined;
      if (initial === undefined) return Stream.empty;

      if (!completionMarker) {
        if ("replay" in initial) {
          return rpcInitialItems<OrchestrationV2ThreadStreamItem>(initial.replay).pipe(
            Stream.concat(coalesceThreadLiveStream(live)),
          );
        }
        const { effectiveContextPolicy: _effectivePolicy, ...projection } =
          initial.snapshot.projection;
        return rpcInitialItems<OrchestrationV2ThreadStreamItem>([
          { ...initial.snapshot, projection },
        ]).pipe(Stream.concat(coalesceThreadLiveStream(live)));
      }

      const settingsChanges = yield* settings.subscribeChanges;
      const readSettings = settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      const thread =
        "snapshot" in initial ? initial.snapshot.projection.thread : yield* initial.thread;
      const committed = thread === null ? undefined : yield* readSettings;
      const effectivePolicy =
        thread === null || committed === undefined
          ? undefined
          : resolveEffectiveContextPolicy(thread, committed);

      const state: ContextState = { thread, effectivePolicy };
      const startup: ReadonlyArray<OrchestrationV2ThreadStreamItem> =
        "snapshot" in initial
          ? [
              effectivePolicy === undefined
                ? initial.snapshot
                : {
                    ...initial.snapshot,
                    projection: {
                      ...initial.snapshot.projection,
                      effectiveContextPolicy: effectivePolicy,
                    },
                  },
            ]
          : initial.replay;
      const replayPolicy = "replay" in initial && effectivePolicy !== undefined;
      const marker = Stream.make(
        replayPolicy ? policyUpdate(state) : { kind: "synchronized" as const },
      );

      const tail = live.pipe(
        Stream.merge(settingsChanges.pipe(Stream.as({ kind: "settings-changed" } as const)), {
          haltStrategy: "left",
        }),
        Stream.mapAccumArrayEffect(
          () => state,
          (
            state,
            items,
          ): Effect.Effect<readonly [ContextState, ReadonlyArray<ThreadLiveInput>]> => {
            if (
              items.every(
                (item): item is ThreadEvent =>
                  item.kind === "event" &&
                  item.event.type !== "thread.metadata-updated" &&
                  item.event.type !== "thread.deleted",
              )
            ) {
              return Effect.succeed([state, items]);
            }
            return readSettings.pipe(
              Effect.map((committed) => {
                let { thread, effectivePolicy } = state;
                const output: ThreadLiveInput[] = [];
                for (const item of items) {
                  if (item.kind === "event") {
                    if (item.event.type === "thread.deleted") thread = null;
                    if (item.event.type === "thread.metadata-updated") {
                      thread = item.event.payload;
                      effectivePolicy =
                        committed === undefined
                          ? undefined
                          : resolveEffectiveContextPolicy(thread, committed);
                      output.push(
                        effectivePolicy === undefined
                          ? item
                          : { ...item, effectiveContextPolicy: effectivePolicy },
                      );
                    } else {
                      output.push(item);
                    }
                  } else if (thread !== null && committed !== undefined) {
                    const refreshed = resolveEffectiveContextPolicy(thread, committed);
                    if (!Equal.equals(effectivePolicy, refreshed)) {
                      effectivePolicy = refreshed;
                      output.push(policyUpdate({ thread, effectivePolicy }));
                    }
                  }
                }
                return [{ thread, effectivePolicy }, output] as const;
              }),
            );
          },
        ),
        coalesceThreadLiveStream,
      );
      return rpcInitialItems(startup).pipe(Stream.concat(marker), Stream.concat(tail));
    }),
  );
}
