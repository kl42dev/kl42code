import {
  ThreadInstructionsReadError,
  type ThreadId,
  type ThreadInstructionsReadResult,
} from "@t3tools/contracts";
import {
  isT3InstructionDriver,
  t3InstructionSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

export class ThreadInstructions extends Context.Service<
  ThreadInstructions,
  {
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadInstructionsReadResult, ThreadInstructionsReadError>;
  }
>()("t3/orchestration-v2/ThreadInstructions") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providers = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const policy = yield* RuntimePolicy.RuntimePolicyV2;

  const read = Effect.fn("ThreadInstructions.read")(function* (threadId: ThreadId) {
    const thread = yield* projections
      .getThread(threadId)
      .pipe(Effect.mapError(() => new ThreadInstructionsReadError({ threadId, reason: "thread" })));
    if (thread.deletedAt !== null) {
      return yield* new ThreadInstructionsReadError({ threadId, reason: "thread" });
    }
    const { modelSelection } = thread;
    const adapter = yield* providers
      .get(modelSelection.instanceId)
      .pipe(
        Effect.mapError(() => new ThreadInstructionsReadError({ threadId, reason: "provider" })),
      );
    const runtimePolicy = yield* policy
      .resolveWorkspace({ thread, modelSelection })
      .pipe(
        Effect.mapError(() => new ThreadInstructionsReadError({ threadId, reason: "workspace" })),
      );
    const { activeProviderThreadId } = thread;
    const providerSessionId =
      activeProviderThreadId === null
        ? undefined
        : yield* projections
            .getThreadRecords(threadId, ["providerThreads"], {
              providerThreadIds: [activeProviderThreadId],
            })
            .pipe(
              Effect.map(
                ({ providerThreads }) => providerThreads[0]?.providerSessionId ?? undefined,
              ),
              Effect.mapError(
                () => new ThreadInstructionsReadError({ threadId, reason: "thread" }),
              ),
            );
    const {
      source,
      overrides,
      captain = thread.captain != null,
      ...availability
    } = yield* sessions.readInstructionSessionContext(threadId, modelSelection, providerSessionId);
    const driver = adapter.driver;
    if (!isT3InstructionDriver(driver)) return { driver, source, sections: [] };
    const providerOverrides =
      overrides ??
      (yield* adapter.readInstructionOverrides?.(modelSelection, threadId) ?? Effect.undefined);
    const sections = t3InstructionSections({
      driver,
      ...availability,
      captain,
      model: modelSelection.model,
      interactionMode: thread.interactionMode,
      runtimePolicy,
      ...providerOverrides,
    }).map((section) => ({ ...section, utf8Bytes: Buffer.byteLength(section.text, "utf8") }));
    return { driver, source, sections };
  });

  return ThreadInstructions.of({ read });
});

export const layer = Layer.effect(ThreadInstructions, make);
