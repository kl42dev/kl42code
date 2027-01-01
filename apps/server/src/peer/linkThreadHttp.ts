import {
  AuthOrchestrationReadScope,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE,
  PEER_LINK_DELEGATED_STOP_RECEIPT_V1_ROUTE,
  PEER_LINK_DELEGATED_STOP_V1_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_TASKS_READ_V1_ROUTE,
  PEER_THREAD_CHILD_STATUS_MAX_BODY_BYTES,
  PeerDelegatedStopReceiptInputV1,
  PeerDelegatedStopRequestV1,
  PeerThreadChildStatusFrameV1,
  PeerThreadChildStatusInputV1,
  type PeerThreadChildStatusV1,
  ThreadId,
  THREAD_TASKS_MAX_FRAME_BYTES,
  ThreadTasksFrameV1,
  type ThreadTaskRequestId,
  threadTasksJsonBytes,
  TurnItemId,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  framePeerChildStatuses,
  peerChildStatusFitsFrame,
  threadTasksPacingDelayMs,
} from "../orchestration-v2/ThreadTasksFraming.ts";
import * as ThreadTasksService from "../orchestration-v2/ThreadTasksService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { peerComposerStopAvailable } from "../serverRuntimeStartup.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import * as PeerComposerStopReceiver from "./PeerComposerStopReceiver.ts";

/** How soon an open stream ends after its link is revoked here or the beta is turned off. */
const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);
const NO_STORE = { "cache-control": "no-store" };

// The owner's thread types hold DateTime values; the JSON codec writes them as strings.
const encodeStreamItem = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const encodeHistoryPage = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeItem = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const encodeThreadTasksFrame = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(ThreadTasksFrameV1)),
);
const encodePeerChildStatusFrame = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerThreadChildStatusFrameV1)),
);
const decodePeerChildStatusInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PeerThreadChildStatusInputV1),
);
const decodeComposerPost = Schema.decodeUnknownOption(
  Schema.fromJsonString(PeerDelegatedStopRequestV1),
);
const decodeComposerRead = Schema.decodeUnknownOption(
  Schema.fromJsonString(PeerDelegatedStopReceiptInputV1),
);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Admits a peer link's session, as `/mcp` does: no browser origin, the link's own bearer, and the
 * Linked environments beta on here. Every access level may read, as each reads through `/mcp`.
 * Shared by both thread-scoped routes and the parent-less child-status batch route.
 */
const admitPeerLinkSession = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const linksEnabled = settings.getSettings.pipe(
    Effect.map((current) => current.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
  // Verifying renews the link's session, as each `/mcp` call does.
  const verify = auth.authenticateMcpClient(request).pipe(Effect.option);
  const client = yield* verify;
  if (client._tag === "None") return refusal(401, "unauthorized");
  if (!client.value.peerLink) return refusal(403, "not_a_link_session");
  if (!(yield* linksEnabled)) return refusal(403, "linked_environments_off");
  return {
    request,
    client: client.value,
    linkExpiresAt: client.value.linkExpiresAt,
    /** Completes once the link's session or the beta no longer admits it. */
    revoked: Effect.all([verify, linksEnabled]).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
        until: ([current, enabled]) => current._tag === "None" || !enabled,
      }),
    ),
  };
});

/** Admits a peer link session and resolves the local thread named by `?thread=`. */
const admitLink = Effect.gen(function* () {
  const admitted = yield* admitPeerLinkSession;
  if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
  const params = new URLSearchParams(admitted.request.url.split("?", 2)[1] ?? "");
  const threadId = params.get("thread");
  if (!threadId) return refusal(400, "invalid_request");
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(ThreadId.make(threadId)).pipe(Effect.option);
  if (shell._tag === "None") return refusal(500, "thread_read_failed");
  if (shell.value === null || shell.value.deletedAt !== null) {
    return refusal(404, "thread_not_found");
  }
  return {
    ...admitted,
    threadId: shell.value.id,
    params,
  };
});

const withLinkExpiry = (
  response: HttpServerResponse.HttpServerResponse,
  linkExpiresAt: DateTime.Utc | undefined,
) =>
  linkExpiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(
        response,
        McpInvocationContext.LINK_EXPIRES_AT_HEADER,
        DateTime.formatIso(linkExpiresAt),
      );

const utf8Decoder = new TextDecoder();

/**
 * Reads a raw HTTP request body enforcing `maxBytes` BEFORE UTF-8 decoding or JSON parsing.
 */
const readBoundedBody = Effect.fn("LinkThreadHttp.readBoundedBody")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.fn.Return<string, "payload_too_large" | "read_failed"> {
  const contentLengthHeader = request.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return yield* Effect.fail("payload_too_large" as const);
    }
  }
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  let exceeded = false;
  yield* request.stream.pipe(
    Stream.takeUntil((chunk) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        exceeded = true;
        return true;
      }
      chunks.push(chunk);
      return false;
    }),
    Stream.runDrain,
    Effect.mapError(() => "read_failed" as const),
  );
  if (exceeded) return yield* Effect.fail("payload_too_large" as const);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8Decoder.decode(merged);
});

const composerStopStatus = {
  not_available: 404,
  forbidden: 403,
  invalid_window: 400,
  expired_window: 400,
  request_conflict: 409,
  receipt_expired: 410,
  receipt_not_found: 404,
  receiver_timeout: 503,
  receiver_unavailable: 503,
} as const;

const composerStopRoute = (
  receiver: PeerComposerStopReceiver.PeerComposerStopReceiver["Service"],
  route: HttpRouter.PathInput,
  receiptOnly: boolean,
) =>
  HttpRouter.add(
    "POST",
    route,
    Effect.scoped(
      Effect.gen(function* () {
        const timeout = PeerComposerStopReceiver.PEER_COMPOSER_STOP_RECEIVE_TIMEOUT_MS;
        const deadlineNanos = (yield* Clock.monotonicTimeNanos) + BigInt(timeout) * 1_000_000n;
        if (!(yield* peerComposerStopAvailable)) return refusal(404, "not_available");
        const gate = Option.getOrUndefined(
          yield* Effect.serviceOption(ServerEnvironment.PeerComposerStopGate),
        );
        if (gate?.enter !== undefined) {
          const leave = yield* Effect.acquireRelease(Effect.sync(gate.enter), (release) =>
            Effect.sync(() => release?.()),
          );
          if (leave === undefined) return refusal(404, "not_available");
        }
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const verify = auth.verifyPeerBearer(request);
        const session = yield* verify.pipe(Effect.option);
        if (Option.isNone(session)) return refusal(401, "unauthorized");
        const header = request.headers[McpInvocationContext.MODE_LIMIT_HEADER];
        const headerMode =
          header === undefined ? Option.none() : McpInvocationContext.parseModeLimit(header);
        if (header !== undefined && Option.isNone(headerMode))
          return refusal(400, "invalid_mode_limit");
        const body = yield* readBoundedBody(request, THREAD_TASKS_MAX_FRAME_BYTES).pipe(
          Effect.result,
        );
        if (body._tag === "Failure") {
          return body.failure === "payload_too_large"
            ? refusal(413, "payload_too_large")
            : refusal(400, "invalid_request");
        }
        const decoded = (receiptOnly ? decodeComposerRead : decodeComposerPost)(body.success);
        if (Option.isNone(decoded)) return refusal(400, "invalid_request");
        if (decoded.value.kind !== "composer") return refusal(400, "unsupported_kind");
        const result = yield* receiver
          .receive({
            request: decoded.value,
            receiptOnly,
            admitted: session.value,
            verify,
            headerLimit: Option.getOrUndefined(headerMode),
            deadlineNanos,
          })
          .pipe(Effect.result);
        if (result._tag === "Failure") {
          const { reason } = result.failure;
          return refusal(composerStopStatus[reason], reason);
        }
        if (threadTasksJsonBytes(result.success) > THREAD_TASKS_MAX_FRAME_BYTES)
          return refusal(503, "receiver_unavailable");
        return HttpServerResponse.jsonUnsafe(result.success, { headers: NO_STORE });
      }),
    ).pipe(
      Effect.timeoutOption(PeerComposerStopReceiver.PEER_COMPOSER_STOP_RECEIVE_TIMEOUT_MS),
      Effect.map(Option.getOrElse(() => refusal(503, "receiver_timeout"))),
    ),
  );

export const layerDelegatedStop = Layer.unwrap(
  PeerComposerStopReceiver.PeerComposerStopReceiver.pipe(
    Effect.map((receiver) =>
      Layer.merge(
        composerStopRoute(receiver, PEER_LINK_DELEGATED_STOP_V1_ROUTE, false),
        composerStopRoute(receiver, PEER_LINK_DELEGATED_STOP_RECEIPT_V1_ROUTE, true),
      ),
    ),
  ),
);

function childStatusSignature(statuses: ReadonlyArray<PeerThreadChildStatusV1>): string {
  return statuses
    .map((entry) =>
      entry.status === "active"
        ? `${entry.threadId}:active:${entry.activity.join(",")}`
        : `${entry.threadId}:${entry.status}`,
    )
    .join("|");
}

// The owner's thread subscription with a bounded snapshot: the same items, in the same order.
const streamRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_STREAM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const items = yield* subscribeOrchestrationV2Thread({
      threadId: admitted.threadId,
      acceptBoundedSnapshot: true,
      acceptCompactTurnItems: admitted.params.get("compactTurnItems") === "1",
      requestCompletionMarker: admitted.params.get("requestCompletionMarker") === "1",
      acceptTextDeltas: admitted.params.get("textDeltas") === "1",
    }).pipe(Effect.option);
    if (items._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      eventStreamResponse(
        items.value.pipe(
          // A failed read closes the response; the linking environment reports it and reconnects.
          Stream.catchCause(() => Stream.empty),
          Stream.interruptWhen(admitted.revoked),
        ),
        encodeStreamItem,
      ),
      admitted.linkExpiresAt,
    );
  }),
);

const historyRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_HISTORY_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const cursor = admitted.params.get("cursor");
    if (!cursor) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const body = yield* threads
      .getThreadHistoryPage(admitted.threadId, cursor)
      .pipe(Effect.flatMap(encodeHistoryPage), Effect.option);
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const itemRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_ITEM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const itemId = admitted.params.get("item");
    if (!itemId) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const body = yield* threads
      .getTurnItem({ threadId: admitted.threadId, itemId: TurnItemId.make(itemId) })
      .pipe(Effect.flatMap(encodeItem), Effect.option);
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const makeTasksReadRoute = (
  environment: ServerEnvironment.ServerEnvironment["Service"],
  threadTasks: ThreadTasksService.ThreadTasksService["Service"],
) =>
  HttpRouter.add(
    "GET",
    PEER_LINK_THREAD_TASKS_READ_V1_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const environmentId = yield* environment.getEnvironmentId;
      const frames = threadTasks.subscribe({
        owner: { environmentId, threadId: admitted.threadId },
        authority: {
          audience: "linked",
          sessionId: admitted.client.sessionId,
          principal: admitted.client.label,
          scopes: [AuthOrchestrationReadScope],
        },
      });
      return withLinkExpiry(
        eventStreamResponse(
          frames.pipe(
            Stream.catchCause(() => Stream.empty),
            Stream.interruptWhen(admitted.revoked),
          ),
          encodeThreadTasksFrame,
        ),
        admitted.linkExpiresAt,
      );
    }),
  );

/**
 * Private POST SSE route returning delegated child active statuses for a parent thread on the
 * linking environment. Intentionally uses `admitPeerLinkSession` only (never looks up
 * `parentThreadId` locally on this peer) and enforces the 12 KiB raw body limit before JSON parse.
 */
const makeChildStatusRoute = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  eventSink: EventSink.EventSinkV2["Service"],
) =>
  HttpRouter.add(
    "POST",
    PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitPeerLinkSession;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

      const rawBody = yield* readBoundedBody(
        admitted.request,
        PEER_THREAD_CHILD_STATUS_MAX_BODY_BYTES,
      ).pipe(
        Effect.match({
          onFailure: (reason) =>
            reason === "payload_too_large"
              ? refusal(413, "payload_too_large")
              : refusal(400, "invalid_request"),
          onSuccess: (text) => text,
        }),
      );
      if (HttpServerResponse.isHttpServerResponse(rawBody)) return rawBody;

      const parsed = yield* decodePeerChildStatusInput(rawBody).pipe(Effect.option);
      if (parsed._tag === "None") return refusal(400, "invalid_request");
      const requestInput = parsed.value;
      if (requestInput.childThreadIds.some((id) => !peerChildStatusFitsFrame(id))) {
        return refusal(413, "payload_too_large");
      }

      const random = yield* SecureRandom.SecureRandom;

      const frameStream: Stream.Stream<PeerThreadChildStatusFrameV1> = Stream.unwrap(
        Effect.gen(function* () {
          const epoch = (yield* random.uuidV4()) as ThreadTaskRequestId;
          const outQueue = yield* Queue.bounded<PeerThreadChildStatusFrameV1, Cause.Done>(32);

          // Register this reader's interest set BEFORE the initial read; position checks close
          // the registration race without locks or writer-side caches.
          const tasksReader = yield* eventSink.openTasksInvalidationReader({
            threadIds: requestInput.childThreadIds,
          });

          const readStatuses = Effect.gen(function* () {
            const posBefore = tasksReader.position();
            const cut = yield* projections.getDelegatedChildActiveStatus({
              parentEnvironmentId: requestInput.parentEnvironmentId,
              parentThreadId: requestInput.parentThreadId,
              callerSessionId: admitted.client.sessionId,
              childThreadIds: requestInput.childThreadIds,
            });
            const raced = yield* tasksReader.setInterest(
              {
                threadIds: requestInput.childThreadIds,
                providerThreadIds: cut.referencedProviderThreadIds,
              },
              posBefore,
            );
            return { statuses: cut.statuses, raced };
          });

          const cutBytes = (frames: ReadonlyArray<PeerThreadChildStatusFrameV1>) =>
            frames.reduce((total, frame) => total + threadTasksJsonBytes(frame), 0);

          yield* Effect.forkScoped(
            Effect.gen(function* () {
              let revision = 1;
              let initialCut = yield* readStatuses;
              if (initialCut.raced) {
                yield* tasksReader.clearDirty;
                initialCut = yield* readStatuses;
              }
              let lastSignature = childStatusSignature(initialCut.statuses);
              const initialFrames = framePeerChildStatuses({
                epoch,
                revision,
                statuses: initialCut.statuses,
              });
              let lastEncodedBytes = cutBytes(initialFrames);
              for (const frame of initialFrames) {
                yield* Queue.offer(outQueue, frame);
              }

              while (true) {
                yield* tasksReader.takeDirty;
                yield* Effect.sleep(Duration.millis(threadTasksPacingDelayMs(lastEncodedBytes)));
                yield* tasksReader.clearDirty;
                const { statuses: nextStatuses } = yield* readStatuses;
                const nextSignature = childStatusSignature(nextStatuses);
                if (nextSignature === lastSignature) continue;
                revision += 1;
                lastSignature = nextSignature;
                const frames = framePeerChildStatuses({
                  epoch,
                  revision,
                  statuses: nextStatuses,
                });
                lastEncodedBytes = cutBytes(frames);
                for (const frame of frames) {
                  yield* Queue.offer(outQueue, frame);
                }
              }
            }).pipe(Effect.ignoreCause, Effect.ensuring(Queue.end(outQueue).pipe(Effect.ignore))),
            { startImmediately: true },
          );

          return Stream.fromQueue(outQueue);
        }),
      );

      return withLinkExpiry(
        eventStreamResponse(
          frameStream.pipe(
            Stream.catchCause(() => Stream.empty),
            Stream.interruptWhen(admitted.revoked),
          ),
          encodePeerChildStatusFrame,
        ),
        admitted.linkExpiresAt,
      );
    }),
  );

/** What an environment serves of its threads to the environments linked to it. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const threadTasks = yield* ThreadTasksService.ThreadTasksService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    return Layer.mergeAll(
      streamRoute,
      historyRoute,
      itemRoute,
      makeTasksReadRoute(environment, threadTasks),
      makeChildStatusRoute(projections, eventSink),
    );
  }),
);
