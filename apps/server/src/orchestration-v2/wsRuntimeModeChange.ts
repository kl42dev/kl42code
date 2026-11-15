import { type CommandId, ThreadId } from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isActiveRun } from "./CommandPolicy.ts";
import type * as EventSink from "./EventSink.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import type * as ProviderSessionManager from "./ProviderSessionManager.ts";
import type * as RuntimePolicy from "./RuntimePolicy.ts";

export class ProviderRuntimeModeChangeError extends Schema.TaggedError<ProviderRuntimeModeChangeError>()(
  "ProviderRuntimeModeChangeError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {}

/** WS: reopens the thread's provider session in the permission mode its pending change requests. */
export const makeApplyRuntimeModeChange = (deps: {
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly runtimePolicy: RuntimePolicy.RuntimePolicyV2["Service"];
  readonly providerSessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
}) =>
  Effect.fn("ProviderTurnStartService.applyRuntimeModeChange")(
    function* (input: { readonly threadId: ThreadId; readonly requestId: CommandId }) {
      const projection = yield* deps.projectionStore.getThreadRecords(input.threadId, [
        "providerThreads",
        "providerSessions",
        "runs",
      ]);
      const change = projection.thread.runtimeModeChange;
      if (change?.requestId !== input.requestId || change.status !== "applying") return;
      if (projection.runs.some(isActiveRun))
        return yield* new ProviderRuntimeModeChangeError({
          threadId: input.threadId,
          cause: "The previous turn has not settled.",
        });
      const providerThread = projection.providerThreads.find(
        (thread) => thread.id === projection.thread.activeProviderThreadId,
      );
      if (providerThread === undefined)
        return yield* new ProviderRuntimeModeChangeError({
          threadId: input.threadId,
          cause: "The provider thread to resume is unavailable.",
        });
      const providerSessionId =
        providerThread.providerSessionId ??
        projection.providerSessions.findLast(
          (session) => session.providerInstanceId === providerThread.providerInstanceId,
        )?.id;
      if (providerSessionId === undefined)
        return yield* new ProviderRuntimeModeChangeError({
          threadId: input.threadId,
          cause: "The provider session to resume is unavailable.",
        });
      const existing = projection.providerSessions.find(
        (session) => session.id === providerSessionId,
      );
      const policy = yield* deps.runtimePolicy.resolve({
        thread: { ...projection.thread, runtimeMode: change.requestedMode },
        modelSelection: projection.thread.modelSelection,
      });
      if (policy.runtimeMode !== change.requestedMode)
        return yield* new ProviderRuntimeModeChangeError({
          threadId: input.threadId,
          cause: "The requested permission mode is not supported by this provider.",
        });
      const otherThreads = yield* deps.providerSessions.otherWorkingThreads({
        providerSessionId,
        threadId: input.threadId,
      });
      if (otherThreads.length > 0)
        return yield* new ProviderRuntimeModeChangeError({
          threadId: input.threadId,
          cause: "Another thread is using this provider session.",
        });
      const detach = Effect.fn("ProviderTurnStartService.detachForRuntimeMode")(function* () {
        yield* deps.providerSessions.detach({
          providerSessionId,
          threadId: input.threadId,
          detail: "Applying permission mode.",
        });
        const detachedAt = yield* DateTime.now;
        yield* deps.eventSink.write({
          events: [
            {
              id: yield* deps.idAllocator.allocate.event({ threadId: input.threadId }),
              type: "provider-session.detached",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: detachedAt,
              payload: { providerSessionId, detachedAt, reason: "Permission mode transition." },
            },
          ],
        });
      });
      if (existing?.capabilities.sessions.supportsRuntimeModeSwitchInSession !== true)
        yield* detach();
      const session = yield* deps.providerSessions.open({
        threadId: input.threadId,
        providerSessionId,
        modelSelection: projection.thread.modelSelection,
        runtimePolicy: policy,
        ...(existing === undefined ? {} : { resumeFromSession: existing }),
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      });
      yield* Effect.gen(function* () {
        const loaded = yield* session.ensureThread({
          threadId: input.threadId,
          title: projection.thread.title,
          modelSelection: projection.thread.modelSelection,
          runtimePolicy: policy,
          providerSessionId,
          existingProviderThread: { ...providerThread, forkedFrom: null },
        });
        const current = yield* deps.projectionStore.getThread(input.threadId);
        if (
          current.deletedAt !== null ||
          current.archivedAt !== null ||
          current.runtimeModeChange?.requestId !== input.requestId ||
          current.runtimeModeChange.status !== "applying"
        ) {
          return yield* new ProviderRuntimeModeChangeError({
            threadId: input.threadId,
            cause: "The permission mode request is no longer active.",
          });
        }
        const now = yield* DateTime.now;
        yield* deps.eventSink.write({
          events: [
            {
              id: yield* deps.idAllocator.allocate.event({ threadId: input.threadId }),
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: session.driver,
              providerInstanceId: projection.thread.providerInstanceId,
              occurredAt: now,
              payload: loaded,
            },
          ],
        });
      }).pipe(Effect.onError(() => detach().pipe(Effect.ignore)));
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new ProviderRuntimeModeChangeError({ threadId: input.threadId, cause }),
        ),
      ),
  );
