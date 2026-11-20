import {
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { AsyncResult, Atom } from "effect/reactivity";

import { subscribe } from "../rpc/client.ts";
import { startThreadTurn } from "../operations/commands.ts";
import { applyOrchestrationV2ProjectionEvent } from "../state/orchestrationV2Projection.ts";
import { applyShellStreamEvent } from "../state/shellReducer.ts";

export interface TeamHostWorkspaceView {
  readonly label: string;
  readonly shell: Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ShellSnapshot | null, unknown>>;
  readonly thread: (
    id: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadProjection | null, unknown>>;
  readonly send:
    | ((thread: OrchestrationV2ThreadProjection["thread"], message: string) => Promise<boolean>)
    | null;
}

export const sendTeamHostMessage = Effect.fn("teamHostWorkspace.sendMessage")(function* (input: {
  readonly thread: OrchestrationV2ThreadProjection["thread"];
  readonly text: string;
  readonly creationSource: "web" | "mobile";
}) {
  const { thread } = input;
  const random = yield* SecureRandom.SecureRandom;
  return yield* startThreadTurn({
    threadId: thread.id,
    message: {
      messageId: MessageId.make(yield* random.uuidV4()),
      role: "user",
      text: input.text,
      attachments: [],
    },
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    creationSource: input.creationSource,
    resendAfterSocketLoss: false,
  });
});

export const teamHostShell = subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {}).pipe(
  Stream.scan(
    (): OrchestrationV2ShellSnapshot | null => null,
    (snapshot, item) =>
      item.kind === "snapshot"
        ? item.snapshot
        : snapshot && "sequence" in item
          ? applyShellStreamEvent(snapshot, item)
          : snapshot,
  ),
  Stream.changes,
);

export const teamHostThread = (threadId: ThreadId) =>
  subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
    threadId,
    acceptBoundedSnapshot: true,
  }).pipe(
    Stream.scan(
      (): OrchestrationV2ThreadProjection | null => null,
      (projection, item) =>
        item.kind === "snapshot"
          ? item.projection
          : item.kind === "event"
            ? applyOrchestrationV2ProjectionEvent(projection, item.event, { partialTimeline: true })
            : projection,
    ),
    Stream.changes,
  );
