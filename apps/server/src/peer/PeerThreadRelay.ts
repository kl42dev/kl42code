import {
  type EnvironmentId,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_TASKS_READ_V1_ROUTE,
  type PeerLinkError,
  type PeerLinkThreadHistoryInput,
  type PeerLinkThreadInput,
  type PeerLinkThreadItemInput,
  PeerLinkThreadReadError,
  PeerThreadChildStatusFrameV1,
  PeerThreadChildStatusInputV1,
  type PeerThreadChildStatusV1,
  type ThreadId,
  type ThreadTasksAvailability,
  type ThreadTasksError,
  ThreadTasksFrameV1,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  type RemotePeerChildBatchObservation,
  ThreadTasksRemoteChildObserver,
} from "../orchestration-v2/ThreadTasksService.ts";
import * as PeerLinks from "./PeerLinks.ts";

/**
 * The linked environment sends a heartbeat every 20 seconds, so a stream this quiet has lost its
 * connection without closing it.
 */
const SILENT_STREAM_TIMEOUT = Duration.seconds(75);

/**
 * Relays a linked environment's thread to a client of this environment, over the link this
 * environment already holds. The stream is the linked environment's own thread subscription,
 * passed on item by item; nothing is held here once the client stops listening.
 */
export class PeerThreadRelay extends Context.Service<
  PeerThreadRelay,
  {
    /** A snapshot of the thread, then its live items, until the client or the peer ends it. */
    readonly subscribe: (
      input: PeerLinkThreadInput,
    ) => Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>;
    /** Read-only Tasks stream for a linked thread, gated on `linkThreadTasksReadV1`. */
    readonly subscribeTasks: (
      input: PeerLinkThreadInput,
    ) => Stream.Stream<ThreadTasksFrameV1, ThreadTasksError | PeerLinkThreadReadError>;
    /** Bounded POST SSE stream of delegated child active statuses on a linked environment. */
    readonly subscribeChildStatuses: (input: {
      readonly environmentId: EnvironmentId;
      readonly request: PeerThreadChildStatusInputV1;
    }) => Stream.Stream<PeerThreadChildStatusFrameV1, PeerLinkThreadReadError>;
    /** The turns before a snapshot's window, as the owner's client pages them. */
    readonly historyPage: (
      input: PeerLinkThreadHistoryInput,
    ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, PeerLinkThreadReadError>;
    /** One item in full, for a row the reader opens. */
    readonly item: (
      input: PeerLinkThreadItemInput,
    ) => Effect.Effect<OrchestrationV2GetTurnItemResult, PeerLinkThreadReadError>;
  }
>()("t3/peer/PeerThreadRelay") {}

const decodeStreamItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const decodeTasksFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(ThreadTasksFrameV1)),
);
const decodeChildStatusFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(PeerThreadChildStatusFrameV1)),
);
const encodeChildStatusInput = Schema.encodeEffect(
  Schema.fromJsonString(PeerThreadChildStatusInputV1),
);
const decodeHistoryPage = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
const decodeItem = Schema.decodeUnknownEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

const unreachable = (label: string, cause?: unknown) =>
  new PeerLinkThreadReadError({
    reason: "unreachable",
    label,
    message: `${label} did not answer.`,
    ...(cause === undefined ? {} : { cause }),
  });

/** A link that cannot be used, as the client that asked hears it. */
const fromLinkError = (error: PeerLinkError, label: string) =>
  new PeerLinkThreadReadError({
    reason:
      error.reason === "unknown_link" ||
      error.reason === "expired" ||
      error.reason === "incompatible"
        ? error.reason
        : "unreachable",
    label,
    message: error.message,
    cause: error,
  });

/** The linked environment's refusal, as the client that asked hears it. */
const fromStatus = (status: number, code: string | undefined, label: string) => {
  if (status === 404 && code === "thread_not_found") {
    return new PeerLinkThreadReadError({
      reason: "thread_not_found",
      label,
      message: `That thread is no longer on ${label}.`,
    });
  }
  // An address that stopped serving the route, as after a downgrade there.
  if (status === 404) {
    return new PeerLinkThreadReadError({
      reason: "incompatible",
      label,
      message: `${label} runs a T3 Code version that does not share its threads over a link. Update it to read its threads from here.`,
    });
  }
  if (status === 401 || status === 403) {
    return new PeerLinkThreadReadError({
      reason: "rejected",
      label,
      message:
        code === "linked_environments_off"
          ? `${label} has Linked environments turned off. Turn it on in its Settings → Labs.`
          : `${label} refused the read. Its link may have been revoked there; link it again.`,
    });
  }
  return unreachable(label, `HTTP ${status}`);
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;

  const resolveLinkedPeer = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    requiredCapability: "linkThreadStream" | "linkThreadTasksReadV1",
  ): Effect.fn.Return<
    {
      readonly label: string;
      readonly url: string;
      readonly token: string;
      readonly timeout: Duration.Duration;
    },
    PeerLinkThreadReadError
  > {
    if (!(yield* links.enabled)) {
      return yield* new PeerLinkThreadReadError({
        reason: "disabled",
        label: null,
        message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
      });
    }
    const link = yield* links.get(environmentId).pipe(
      Effect.mapError(
        (error) =>
          new PeerLinkThreadReadError({
            reason: "unreachable",
            label: null,
            message: "This environment could not read its links.",
            cause: error,
          }),
      ),
    );
    if (Option.isNone(link)) {
      return yield* new PeerLinkThreadReadError({
        reason: "unknown_link",
        label: null,
        message: "This environment is no longer linked to the one this thread is on.",
      });
    }
    const { label } = link.value;
    const resolved = yield* links
      .resolve(environmentId)
      .pipe(Effect.mapError((error) => fromLinkError(error, label)));
    if (resolved.capabilities[requiredCapability] !== true) {
      return yield* fromStatus(404, undefined, label);
    }
    return {
      label,
      url: resolved.url,
      token: resolved.token,
      timeout: PeerLinks.probeTimeout(resolved.url),
    };
  });

  const executeLinkedRequest = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    peer: {
      readonly label: string;
      readonly timeout: Duration.Duration;
    },
    request: HttpClientRequest.HttpClientRequest,
  ): Effect.fn.Return<
    {
      readonly label: string;
      readonly response: HttpClientResponse.HttpClientResponse;
      readonly timeout: Duration.Duration;
    },
    PeerLinkThreadReadError,
    Scope.Scope
  > {
    const response = yield* HttpClient.withScope(httpClient)
      .execute(request)
      .pipe(
        // Bounds the headers only: an open stream stays quiet for as long as the thread does.
        Effect.timeout(peer.timeout),
        Effect.mapError((error) => unreachable(peer.label, error)),
        Effect.tapError((error) => links.recordOutcome(environmentId, { error: error.message })),
      );
    if (response.status !== 200) {
      // A refusal whose body never arrives is still the refusal its status names.
      const refusal = yield* response.json.pipe(
        Effect.timeout(peer.timeout),
        Effect.map(decodeRefusal),
        Effect.orElseSucceed(() => Option.none()),
      );
      const failure = fromStatus(
        response.status,
        Option.getOrUndefined(refusal)?.error,
        peer.label,
      );
      // A refusal is still an answer: the link reached the peer, except where it was turned away.
      yield* links.recordOutcome(environmentId, {
        error: failure.reason === "thread_not_found" ? null : failure.message,
      });
      return yield* failure;
    }
    yield* links.recordOutcome(environmentId, { error: null });
    // A peer renews a link each time it is used, and says when it now ends.
    const renewed = Option.flatMap(
      Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
      DateTime.make,
    );
    if (Option.isSome(renewed)) yield* links.recordExpiry(environmentId, renewed.value);
    return { label: peer.label, response, timeout: peer.timeout };
  });

  /**
   * Asks the linked environment for `route` of the thread. The response stays open until the
   * scope closes, which is what ends a stream the client stopped listening to.
   */
  const open = Effect.fn("PeerThreadRelay.open")(function* (
    input: PeerLinkThreadInput,
    route: string,
    params: Record<string, string>,
    requiredCapability: "linkThreadStream" | "linkThreadTasksReadV1" = "linkThreadStream",
  ): Effect.fn.Return<
    {
      readonly label: string;
      readonly response: HttpClientResponse.HttpClientResponse;
      /** How long the peer may take over the rest of an answer that is not a stream. */
      readonly timeout: Duration.Duration;
    },
    PeerLinkThreadReadError,
    Scope.Scope
  > {
    const peer = yield* resolveLinkedPeer(input.environmentId, requiredCapability);
    const query = new URLSearchParams({ thread: input.threadId, ...params });
    const request = HttpClientRequest.get(`${peer.url}${route}?${query}`).pipe(
      HttpClientRequest.setHeaders({ authorization: `Bearer ${peer.token}` }),
    );
    return yield* executeLinkedRequest(input.environmentId, peer, request);
  });

  const openChildStatus = Effect.fn("PeerThreadRelay.openChildStatus")(function* (
    environmentId: EnvironmentId,
    requestBody: PeerThreadChildStatusInputV1,
  ): Effect.fn.Return<
    {
      readonly label: string;
      readonly response: HttpClientResponse.HttpClientResponse;
      readonly timeout: Duration.Duration;
    },
    PeerLinkThreadReadError,
    Scope.Scope
  > {
    const peer = yield* resolveLinkedPeer(environmentId, "linkThreadTasksReadV1");
    const bodyText = yield* encodeChildStatusInput(requestBody).pipe(
      Effect.mapError((error) => unreachable(peer.label, error)),
    );
    const request = HttpClientRequest.post(
      `${peer.url}${PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE}`,
    ).pipe(
      HttpClientRequest.setHeaders({
        authorization: `Bearer ${peer.token}`,
        "content-type": "application/json",
      }),
      HttpClientRequest.bodyText(bodyText, "application/json"),
    );
    return yield* executeLinkedRequest(environmentId, peer, request);
  });

  const readJson = <A>(
    opened: ReturnType<typeof open>,
    decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>,
  ) =>
    opened.pipe(
      Effect.flatMap(({ label, response, timeout }) =>
        response.json.pipe(
          // A peer that sends headers and then stalls must not leave the read waiting.
          Effect.timeout(timeout),
          Effect.flatMap(decode),
          Effect.mapError((error) => unreachable(label, error)),
        ),
      ),
      Effect.scoped,
    );

  const subscribe: PeerThreadRelay["Service"]["subscribe"] = (input) =>
    Stream.unwrap(
      open(input, PEER_LINK_THREAD_STREAM_ROUTE, {}, "linkThreadStream").pipe(
        Effect.map(({ label, response }) =>
          response.stream.pipe(
            Stream.timeoutOrElse({
              duration: SILENT_STREAM_TIMEOUT,
              orElse: () => Stream.fail(unreachable(label)),
            }),
            Stream.decodeText,
            Stream.pipeThroughChannel(Sse.decode()),
            // An item this version cannot read is skipped, as the owner's own client skips it.
            // That includes an event type from a newer peer, which cannot be encoded again.
            Stream.filterMap((event) => {
              const item = decodeStreamItem(event.data);
              return Option.isSome(item) && item.value.kind !== "unknown-event"
                ? Result.succeed(item.value)
                : Result.failVoid;
            }),
            Stream.mapError((error) =>
              error._tag === "PeerLinkThreadReadError" ? error : unreachable(label, error),
            ),
            // The peer closed the stream: the client hears it and asks again.
            Stream.concat(Stream.fail(unreachable(label))),
          ),
        ),
      ),
    ).pipe(Stream.withSpan("PeerThreadRelay.subscribe"));

  const subscribeTasks: PeerThreadRelay["Service"]["subscribeTasks"] = (input) =>
    Stream.unwrap(
      open(input, PEER_LINK_THREAD_TASKS_READ_V1_ROUTE, {}, "linkThreadTasksReadV1").pipe(
        Effect.map(({ label, response }) =>
          response.stream.pipe(
            Stream.timeoutOrElse({
              duration: SILENT_STREAM_TIMEOUT,
              orElse: () => Stream.fail(unreachable(label)),
            }),
            Stream.decodeText,
            Stream.pipeThroughChannel(Sse.decode()),
            Stream.filterMap((event) => {
              const frame = decodeTasksFrame(event.data);
              return Option.isSome(frame) ? Result.succeed(frame.value) : Result.failVoid;
            }),
            Stream.mapError((error) =>
              error._tag === "PeerLinkThreadReadError" ? error : unreachable(label, error),
            ),
            // The peer closed the stream: the client hears it and reconnects with a fresh epoch.
            Stream.concat(Stream.fail(unreachable(label))),
          ),
        ),
      ),
    ).pipe(Stream.withSpan("PeerThreadRelay.subscribeTasks"));

  const subscribeChildStatuses: PeerThreadRelay["Service"]["subscribeChildStatuses"] = (input) =>
    Stream.unwrap(
      openChildStatus(input.environmentId, input.request).pipe(
        Effect.map(({ label, response }) =>
          response.stream.pipe(
            Stream.timeoutOrElse({
              duration: SILENT_STREAM_TIMEOUT,
              orElse: () => Stream.fail(unreachable(label)),
            }),
            Stream.decodeText,
            Stream.pipeThroughChannel(Sse.decode()),
            Stream.filterMap((event) => {
              const frame = decodeChildStatusFrame(event.data);
              return Option.isSome(frame) ? Result.succeed(frame.value) : Result.failVoid;
            }),
            Stream.mapError((error) =>
              error._tag === "PeerLinkThreadReadError" ? error : unreachable(label, error),
            ),
            Stream.concat(Stream.fail(unreachable(label))),
          ),
        ),
      ),
    ).pipe(Stream.withSpan("PeerThreadRelay.subscribeChildStatuses"));

  return PeerThreadRelay.of({
    subscribe,
    subscribeTasks,
    subscribeChildStatuses,
    historyPage: Effect.fn("PeerThreadRelay.historyPage")((input) =>
      readJson(
        open(input, PEER_LINK_THREAD_HISTORY_ROUTE, { cursor: input.cursor }, "linkThreadStream"),
        decodeHistoryPage,
      ),
    ),
    item: Effect.fn("PeerThreadRelay.item")((input) =>
      readJson(
        open(input, PEER_LINK_THREAD_ITEM_ROUTE, { item: input.itemId }, "linkThreadStream"),
        decodeItem,
      ),
    ),
  });
});

export const layer = Layer.effect(PeerThreadRelay, make);

function mapPeerErrorToAvailability(
  reason: PeerLinkThreadReadError["reason"],
): ThreadTasksAvailability {
  switch (reason) {
    case "incompatible":
      return "unsupported";
    case "expired":
      return "expired";
    case "rejected":
      return "permission_denied";
    case "thread_not_found":
      return "not_found";
    case "disabled":
    case "unknown_link":
    case "unreachable":
      return "offline";
  }
}

/**
 * Wires `ThreadTasksRemoteChildObserver` to `PeerThreadRelay.subscribeChildStatuses`, assembling
 * per-epoch `reset -> rows -> ready` cuts into batch observations for `ThreadTasksService`.
 */
export const layerThreadTasksRemoteChildObserver = Layer.effect(
  ThreadTasksRemoteChildObserver,
  Effect.gen(function* () {
    const relay = yield* PeerThreadRelay;
    const links = yield* PeerLinks.PeerLinks;

    return {
      observeBatch: ({ peerEnvironmentId, parentEnvironmentId, parentThreadId, childThreadIds }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const linkRecord = yield* links
              .get(peerEnvironmentId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            const initialLabel = Option.getOrUndefined(linkRecord)?.label;

            let currentEpoch: string | undefined;
            let currentRevision = -1;
            let expectedTotal = 0;
            let buffer = new Map<ThreadId, PeerThreadChildStatusV1>();

            return relay
              .subscribeChildStatuses({
                environmentId: peerEnvironmentId,
                request: {
                  version: 1,
                  parentEnvironmentId,
                  parentThreadId,
                  childThreadIds,
                },
              })
              .pipe(
                Stream.map((frame): ReadonlyArray<RemotePeerChildBatchObservation> => {
                  if (frame.kind === "reset") {
                    currentEpoch = frame.epoch;
                    currentRevision = frame.revision;
                    expectedTotal = frame.totalCount;
                    buffer = new Map();
                    return [];
                  }
                  if (frame.epoch !== currentEpoch || frame.revision !== currentRevision) {
                    return [];
                  }
                  if (frame.kind === "rows") {
                    for (const child of frame.children) {
                      buffer.set(child.threadId, child);
                    }
                    return [];
                  }
                  // ready frame commits the batch cut
                  const complete =
                    frame.totalCount === expectedTotal && buffer.size === frame.totalCount;
                  const observation: RemotePeerChildBatchObservation = {
                    availability: complete ? "complete" : "incomplete",
                    ...(initialLabel === undefined ? {} : { label: initialLabel }),
                    statuses: new Map(buffer),
                  };
                  return [observation];
                }),
                Stream.flattenIterable,
                Stream.catch((error: PeerLinkThreadReadError) =>
                  Stream.succeed<RemotePeerChildBatchObservation>({
                    availability: mapPeerErrorToAvailability(error.reason),
                    ...(error.label !== null
                      ? { label: error.label }
                      : initialLabel !== undefined
                        ? { label: initialLabel }
                        : {}),
                  }),
                ),
              );
          }),
        ),
    };
  }),
);
