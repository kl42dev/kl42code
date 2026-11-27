import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { rpcInitialItems } from "../rpcInitialItems.ts";
import type { ProjectContextPolicySettings, ServerSettingsService } from "../serverSettings.ts";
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
      readonly thread: PolicyThread | null;
    };

type ContextState = {
  readonly thread: PolicyThread | null;
  readonly effectivePolicy: EffectivePolicy | undefined;
};

function samePolicyBasis(thread: PolicyThread | null, incoming: PolicyThread): boolean {
  return (
    thread !== null &&
    thread.projectId === incoming.projectId &&
    thread.contextPolicyRevision === incoming.contextPolicyRevision &&
    Equal.equals(thread.contextPolicy, incoming.contextPolicy)
  );
}

function inheritedPolicyChanged(
  thread: PolicyThread,
  effectivePolicy: EffectivePolicy | undefined,
  settings: ProjectContextPolicySettings,
): boolean {
  if (thread.contextPolicy !== undefined && thread.contextPolicyRevision !== undefined) {
    return false;
  }
  const entry = settings.projectSettingsOverrides[thread.projectId];
  if (entry?.contextPolicy === undefined || entry.contextPolicyRevision === undefined) {
    return effectivePolicy?.key.source !== "baseline";
  }
  return (
    effectivePolicy?.key.source !== "project" ||
    effectivePolicy.key.revision !== entry.contextPolicyRevision ||
    !Equal.equals(effectivePolicy.policy, entry.contextPolicy)
  );
}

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

      const projectPolicies = yield* settings.subscribeProjectContextPolicies;
      const readSettings = Effect.option(projectPolicies.current);
      const thread = "snapshot" in initial ? initial.snapshot.projection.thread : initial.thread;
      const committed = thread === null ? Option.none() : yield* readSettings;
      const effectivePolicy =
        thread === null || Option.isNone(committed)
          ? undefined
          : resolveEffectiveContextPolicy(thread, committed.value);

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
        Stream.merge(
          projectPolicies.changes.pipe(
            Stream.map((settings) => ({ kind: "settings-changed" as const, settings })),
          ),
          { haltStrategy: "left" },
        ),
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
            return Effect.gen(function* () {
              let { thread, effectivePolicy } = state;
              let committed: Option.Option<ProjectContextPolicySettings> | undefined;
              const output: ThreadLiveInput[] = [];
              for (const item of items) {
                if (item.kind === "event") {
                  if (item.event.type === "thread.deleted") thread = null;
                  if (
                    item.event.type !== "thread.metadata-updated" ||
                    (effectivePolicy !== undefined && samePolicyBasis(thread, item.event.payload))
                  ) {
                    output.push(item);
                    continue;
                  }
                  thread = item.event.payload;
                  committed ??= yield* readSettings;
                  effectivePolicy = Option.isSome(committed)
                    ? resolveEffectiveContextPolicy(thread, committed.value)
                    : undefined;
                  output.push(
                    effectivePolicy === undefined
                      ? item
                      : { ...item, effectiveContextPolicy: effectivePolicy },
                  );
                  continue;
                }
                if (
                  thread === null ||
                  !inheritedPolicyChanged(thread, effectivePolicy, item.settings)
                ) {
                  continue;
                }
                // A queued Settings notice may predate a policy sent with newer thread metadata.
                committed ??= yield* readSettings;
                if (
                  Option.isSome(committed) &&
                  inheritedPolicyChanged(thread, effectivePolicy, committed.value)
                ) {
                  effectivePolicy = resolveEffectiveContextPolicy(thread, committed.value);
                  output.push(policyUpdate({ thread, effectivePolicy }));
                }
              }
              return [{ thread, effectivePolicy }, output] as const;
            });
          },
        ),
        coalesceThreadLiveStream,
      );
      return rpcInitialItems(startup).pipe(Stream.concat(marker), Stream.concat(tail));
    }),
  );
}
