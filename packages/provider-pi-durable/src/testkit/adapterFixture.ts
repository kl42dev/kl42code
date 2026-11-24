import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "../../../provider-core/src/server/failure.ts";
import { derive } from "../../../provider-core/src/server/IdAllocator.ts";
import * as Core from "../../../provider-core/src/server/ProviderAdapter.ts";
import { makeSubagentChildThread } from "../../../provider-core/src/server/subagentProjection.ts";
import { makePiDurableSessionRuntime } from "../server/adapter.ts";
import { nativeFixtureInstanceId } from "./nativeFixture.ts";

export const openFixtureSession = Effect.fn("PiDurableTest.openSession")(function* (
  peer: Parameters<typeof makePiDurableSessionRuntime>[1]["peer"],
  overrides: Partial<Core.ProviderAdapterV2OpenSessionInput> = {},
  services: Partial<
    Pick<Parameters<typeof makePiDurableSessionRuntime>[1], "coding" | "resolveModel">
  > = {},
) {
  const input: Core.ProviderAdapterV2OpenSessionInput = {
    threadId: ThreadId.make("fixture-thread"),
    providerSessionId: ProviderSessionId.make("fixture-session"),
    modelSelection: { instanceId: nativeFixtureInstanceId, model: "offline" },
    runtimePolicy: { cwd: "/fixture", runtimeMode: "full-access", interactionMode: "default" },
    ...overrides,
  };
  const { threadId, modelSelection, runtimePolicy } = input;
  const runtime = yield* makePiDurableSessionRuntime(input, {
    core: Core,
    projection: { derive, makeProviderFailure, makeProviderRetryTurnItem, makeSubagentChildThread },
    instanceId: modelSelection.instanceId,
    peer,
    resolveModel: () => ({ provider: "faux", modelId: "faux-1" }),
    ...services,
  });
  function turn(
    providerThread: OrchestrationV2ProviderThread,
    ordinal = 1,
    prompt = "An offline fixture prompt.",
  ): Core.ProviderAdapterV2TurnInput {
    const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
    const appThread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("fixture-project"),
      title: "Fixture",
      createdBy: "user",
      creationSource: "server",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: runtimePolicy.runtimeMode,
      interactionMode: runtimePolicy.interactionMode,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    return {
      appThread,
      threadId,
      runId: RunId.make(`fixture-run-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      deliveryRequestId: `fixture-delivery-${ordinal}`,
      attemptId: RunAttemptId.make(`fixture-attempt-${ordinal}`),
      rootNodeId: NodeId.make(`fixture-node-${ordinal}`),
      providerThread,
      message: {
        messageId: MessageId.make(`fixture-message-${ordinal}`),
        text: prompt,
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
      modelSelection,
      runtimePolicy,
    };
  }
  const terminal = (runOrdinal: number) =>
    runtime.events.pipe(
      Stream.filter((event) => event.type === "turn.terminal" && event.runOrdinal === runOrdinal),
      Stream.runHead,
    );
  return { runtime, input, turn, terminal };
});
