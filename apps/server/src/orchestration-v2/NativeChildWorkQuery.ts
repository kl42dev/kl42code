import {
  isProviderNativeSubagentThread,
  OrchestrationV2GetNativeChildWorkError,
  OrchestrationV2SteerNativeChildError,
  type OrchestrationV2SteerNativeChildInput,
  isOrchestrationV2WorkActive,
  type OrchestrationV2GetNativeChildWorkInput,
  type OrchestrationV2GetNativeChildWorkResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

import * as ServerConfig from "../config.ts";
import { readAntigravityChildWork } from "../provider/acp/AntigravityChildWork.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Reads provider-owned transcripts on demand without creating app-owned child threads. */
export class NativeChildWorkQuery extends Context.Service<
  NativeChildWorkQuery,
  {
    readonly steerNativeChild: (
      input: OrchestrationV2SteerNativeChildInput,
    ) => Effect.Effect<void, OrchestrationV2SteerNativeChildError>;
    readonly getNativeChildWork: (
      input: OrchestrationV2GetNativeChildWorkInput,
    ) => Effect.Effect<
      OrchestrationV2GetNativeChildWorkResult,
      OrchestrationV2GetNativeChildWorkError
    >;
  }
>()("t3/orchestration-v2/NativeChildWorkQuery") {}

const NO_CHILDREN: OrchestrationV2GetNativeChildWorkResult = { children: [] };

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const loadNativeChild = Effect.fn("NativeChildWorkQuery.loadNativeChild")(function* (
    input:
      | OrchestrationV2SteerNativeChildInput
      | (OrchestrationV2GetNativeChildWorkInput & {
          subagentId: NonNullable<OrchestrationV2GetNativeChildWorkInput["subagentId"]>;
        }),
  ) {
    const records = yield* threads.getThreadRecords(input.threadId, [
      "subagents",
      "runs",
      "providerThreads",
    ]);
    const subagent = records.subagents.find(
      (candidate) => candidate.id === input.subagentId && candidate.threadId === input.threadId,
    );
    const run = records.runs.find((candidate) => candidate.id === subagent?.runId);
    const providerThread = records.providerThreads.find(
      (candidate) => candidate.id === run?.providerThreadId,
    );
    if (
      subagent?.origin !== "provider_native" ||
      subagent.driver !== "omp" ||
      !subagent.nativeTaskRef?.nativeId ||
      providerThread?.appThreadId !== input.threadId ||
      providerThread.providerInstanceId !== subagent.providerInstanceId ||
      providerThread.driver !== subagent.driver ||
      providerThread.providerSessionId === null
    ) {
      return yield* new OrchestrationV2GetNativeChildWorkError({
        threadId: input.threadId,
        cause: "Native child does not belong to this provider thread",
      });
    }
    const session = yield* sessions.get(providerThread.providerSessionId);
    if (
      Option.isNone(session) ||
      session.value.driver !== subagent.driver ||
      session.value.instanceId !== subagent.providerInstanceId ||
      session.value.providerSessionId !== providerThread.providerSessionId
    ) {
      return yield* new OrchestrationV2GetNativeChildWorkError({
        threadId: input.threadId,
        cause: "Native child provider session is not live",
      });
    }
    return {
      subagent,
      providerThread,
      session: session.value,
      nativeTaskId: subagent.nativeTaskRef.nativeId,
    };
  });

  const steerNativeChild = Effect.fn("NativeChildWorkQuery.steerNativeChild")(
    function* (input: OrchestrationV2SteerNativeChildInput) {
      const child = yield* loadNativeChild(input);
      if (
        !isOrchestrationV2WorkActive(child.subagent.status) ||
        child.session.steerSubagent === undefined
      ) {
        return yield* new OrchestrationV2SteerNativeChildError({
          threadId: input.threadId,
          cause: "Native child cannot receive messages",
        });
      }
      yield* child.session.steerSubagent({
        providerThread: child.providerThread,
        nativeTaskId: child.nativeTaskId,
        message: input.message,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "OrchestrationV2SteerNativeChildError"
            ? cause
            : new OrchestrationV2SteerNativeChildError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  const getNativeChildWork = Effect.fn("NativeChildWorkQuery.getNativeChildWork")(
    function* (input: OrchestrationV2GetNativeChildWorkInput) {
      if (input.subagentId !== undefined) {
        const child = yield* loadNativeChild({ ...input, subagentId: input.subagentId });
        if (child.session.readSubagentWork === undefined) return NO_CHILDREN;
        const work = yield* child.session.readSubagentWork({
          providerThread: child.providerThread,
          nativeTaskId: child.nativeTaskId,
        });
        return {
          children: [
            {
              ...work,
              canSteer:
                work.canSteer === true &&
                isOrchestrationV2WorkActive(child.subagent.status) &&
                child.session.steerSubagent !== undefined,
            },
          ],
        };
      }
      const { thread } = yield* threads.getThreadRecords(input.threadId, []);
      const parentThreadId = thread.lineage.parentThreadId;
      if (
        !isProviderNativeSubagentThread(thread) ||
        parentThreadId === null ||
        thread.forkedFrom?.type !== "node"
      ) {
        return NO_CHILDREN;
      }
      const subagentId = thread.forkedFrom.nodeId;
      const { subagents } = yield* threads.getThreadRecords(parentThreadId, ["subagents"]);
      const subagent = subagents.find(
        (candidate) => candidate.id === subagentId && candidate.childThreadId === thread.id,
      );
      const nativeTaskId = subagent?.nativeTaskRef?.nativeId;
      if (
        subagent?.driver !== "antigravity" ||
        subagent.origin !== "provider_native" ||
        subagent.runId === null ||
        !nativeTaskId
      ) {
        return NO_CHILDREN;
      }
      const others = subagents.filter(
        (candidate) =>
          candidate.id !== subagent.id &&
          candidate.driver === "antigravity" &&
          candidate.origin === "provider_native" &&
          candidate.providerInstanceId === subagent.providerInstanceId,
      );
      const { runs, providerThreads } = yield* threads.getThreadRecords(
        parentThreadId,
        ["runs", "providerThreads"],
        { runIds: [subagent.runId, ...others.flatMap((other) => other.runId ?? [])] },
      );
      const { attempts } = yield* threads.getThreadRecords(parentThreadId, ["attempts"], {
        attemptIds: runs.flatMap((run) => run.activeAttemptId ?? []),
      });
      const providerThreadOf = (runId: string | null) => {
        const providerThreadId = runs.find((run) => run.id === runId)?.providerThreadId;
        return providerThreads.find((candidate) => candidate.id === providerThreadId);
      };
      // Rollback moves the provider thread to a fresh session; a batch's records stay where it ran.
      const sessionOf = (runId: string | null) => {
        const attemptId = runs.find((run) => run.id === runId)?.activeAttemptId;
        return (
          attempts.find((attempt) => attempt.id === attemptId)?.nativeThreadId ??
          providerThreadOf(runId)?.nativeThreadRef?.nativeId
        );
      };
      const providerThread = providerThreadOf(subagent.runId);
      const rootSessionId = sessionOf(subagent.runId);
      if (!rootSessionId || providerThread?.providerInstanceId !== subagent.providerInstanceId) {
        return NO_CHILDREN;
      }
      const directories = yield* resolveAntigravityInstanceDirectories(
        stateDir,
        subagent.providerInstanceId,
      ).pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Path.Path, path));
      const children = yield* readAntigravityChildWork({
        profileDirectory: directories.profile,
        rootSessionId,
        nativeTaskId,
        launch: { title: subagent.title, prompt: subagent.prompt },
        // Only batches from the same agent session can share its records.
        siblings: others.flatMap((other) => {
          const id = other.nativeTaskRef?.nativeId;
          return id && sessionOf(other.runId) === rootSessionId
            ? [{ nativeTaskId: id, title: other.title, prompt: other.prompt }]
            : [];
        }),
      });
      return { children };
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "OrchestrationV2GetNativeChildWorkError"
            ? cause
            : new OrchestrationV2GetNativeChildWorkError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  return NativeChildWorkQuery.of({ getNativeChildWork, steerNativeChild });
});

export const layer = Layer.effect(NativeChildWorkQuery, make);
