import type {
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as EventSink from "./EventSink.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

interface IdleSessionEntry {
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
}

/**
 * WS: persists a native identity change (such as a native review choice replacing the session)
 * that arrives while no run subscribes. True when the event is handled here.
 */
export const makePersistIdleNativeIdentity = <Entry extends IdleSessionEntry>(deps: {
  readonly current: (providerSessionId: ProviderSessionId) => Effect.Effect<Entry | undefined>;
  readonly hasBusyTurn: (entry: Entry, providerThreadId: ProviderThreadId) => boolean;
  readonly runtimeKey: (providerThread: OrchestrationV2ProviderThread) => string;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly onClearCommitted: (
    entry: Entry,
    threadId: ThreadId,
    previousNativeThreadId: string,
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<void>;
}) =>
  Effect.fn("ProviderSessionManager.persistIdleNativeIdentity")(
    function* (
      entry: Entry,
      event: Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { readonly type: "provider_thread.updated" }
      >,
    ) {
      const incoming = event.providerThread;
      const threadId = incoming.appThreadId;
      const clearedFrom = event.clearedFromNativeThreadId;
      if (
        threadId === null ||
        incoming.nativeThreadRef === null ||
        incoming.nativeThreadRef.driver !== entry.runtime.driver ||
        event.driver !== entry.runtime.driver ||
        incoming.driver !== entry.runtime.driver ||
        incoming.providerSessionId !== entry.runtime.providerSessionId ||
        incoming.providerInstanceId !== entry.runtime.instanceId ||
        (clearedFrom !== undefined && incoming.driver !== "claudeAgent")
      )
        return false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = yield* deps.current(entry.runtime.providerSessionId);
        if (
          current?.runtime !== entry.runtime ||
          !current.attachedThreadIds.has(threadId) ||
          (clearedFrom === undefined && deps.hasBusyTurn(current, incoming.id))
        )
          return false;
        const stored: OrchestrationV2ProviderThread | undefined = yield* deps.projectionStore
          .getThreadRecords(threadId, ["providerThreads"])
          .pipe(
            Effect.map((projection) =>
              projection.providerThreads.find((thread) => thread.id === incoming.id),
            ),
          );
        if (
          stored === undefined ||
          stored.driver !== incoming.driver ||
          stored.providerSessionId !== incoming.providerSessionId ||
          stored.providerInstanceId !== incoming.providerInstanceId ||
          stored.appThreadId !== threadId ||
          (clearedFrom !== undefined && stored.nativeThreadRef?.nativeId !== clearedFrom) ||
          deps.runtimeKey(stored) === deps.runtimeKey(incoming)
        )
          return false;
        const providerThread = {
          ...stored,
          nativeThreadRef: incoming.nativeThreadRef,
          nativeConversationHeadRef: incoming.nativeConversationHeadRef,
          nativeMetadata:
            clearedFrom === undefined ? incoming.nativeMetadata : stored.nativeMetadata,
          updatedAt: incoming.updatedAt,
        };
        const { committed } = yield* deps.eventSink.writeIfProviderThreadUnchanged({
          expected: stored,
          events: [
            {
              id: yield* deps.idAllocator.allocate.event({
                threadId,
                providerSessionId: entry.runtime.providerSessionId,
              }),
              type: "provider-thread.updated",
              threadId,
              driver: incoming.driver,
              providerInstanceId: incoming.providerInstanceId,
              occurredAt: yield* DateTime.now,
              payload: providerThread,
            },
          ],
        });
        if (committed) {
          if (clearedFrom !== undefined)
            yield* deps.onClearCommitted(entry, threadId, clearedFrom, providerThread);
          return true;
        }
      }
      yield* Effect.logWarning("orchestration-v2.driver-session.identity-change-raced", {
        providerSessionId: entry.runtime.providerSessionId,
      });
      return true;
    },
    (effect, entry) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterEventStreamError({
              driver: entry.runtime.driver,
              providerSessionId: entry.runtime.providerSessionId,
              cause,
            }),
        ),
      ),
  );
