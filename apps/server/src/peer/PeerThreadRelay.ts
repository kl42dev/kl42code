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
  type PeerLink,
  type PeerLinkError,
  type PeerLinkThreadHistoryInput,
  type PeerLinkThreadInput,
  type PeerLinkThreadItemInput,
  PeerLinkThreadReadError,
  type PeerLinkThreadSubscribeInput,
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
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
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
      input: PeerLinkThreadSubscribeInput,
    ) => Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>;
    /** Read-only Tasks stream for a linked thread, gated on `linkThreadTasksReadV1`. */
    readonly subscribeTasks: (
      input: PeerLinkThreadInput,
    ) => Stream.Stream<ThreadTasksFrameV1, ThreadTasksError | PeerLinkThreadReadError>;
    /** Bounded POST SSE stream of delegated child active statuses on a linked environment. */
    readonly subscribeChildStatuses: (input: {
      readonly environmentId: EnvironmentId;
      readonly request: PeerThreadChildStatusInputV1;
      readonly onGrantRead?: (generation: string) => void;
      readonly onOpen?: Effect.Effect<void>;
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
      ...(code === "linked_environments_off" ? { cause: "linked_environments_off" } : {}),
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
    onGrantRead?: (generation: string) => void,
  ): Effect.fn.Return<
    {
      readonly link: PeerLink;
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
      .resolve(environmentId, onGrantRead)
      .pipe(Effect.mapError((error) => fromLinkError(error, label)));
    if (resolved.capabilities[requiredCapability] !== true) {
      return yield* fromStatus(404, undefined, label);
    }
    return {
      link: resolved.link,
      label,
      url: resolved.url,
      token: resolved.token,
      timeout: PeerLinks.probeTimeout(resolved.url),
    };
  });

  const checkIntermediaryGrant = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    openedLink: PeerLink,
  ): Effect.fn.Return<Option.Option<PeerLinkThreadReadError>> {
    if (!(yield* links.enabled)) {
      return Option.some(
        new PeerLinkThreadReadError({
          reason: "disabled",
          label: openedLink.label,
          message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
        }),
      );
    }
    const current = yield* links.get(environmentId).pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(current)) {
      return Option.some(
        new PeerLinkThreadReadError({
          reason: "unknown_link",
          label: openedLink.label,
          message: "This environment is no longer linked to the one this thread is on.",
        }),
      );
    }
    if (
      DateTime.toEpochMillis(current.value.linkedAt) !== DateTime.toEpochMillis(openedLink.linkedAt)
    ) {
      return Option.some(unreachable(openedLink.label, "Peer link replaced"));
    }
    return Option.none();
  });

  const watchIntermediaryGrant = (
    environmentId: EnvironmentId,
    openedLink: PeerLink,
  ): Effect.Effect<PeerLinkThreadReadError> =>
    Stream.merge(
      Stream.succeed(undefined),
      links.watchGrantChanges?.(environmentId) ?? Stream.empty,
    ).pipe(
      Stream.mapEffect(() => checkIntermediaryGrant(environmentId, openedLink)),
      Stream.filterMap((opt) => (Option.isSome(opt) ? Result.succeed(opt.value) : Result.failVoid)),
      Stream.runHead,
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.never,
          onSome: Effect.succeed,
        }),
      ),
    );

  const executeLinkedRequest = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    peer: {
      readonly link: PeerLink;
      readonly label: string;
      readonly timeout: Duration.Duration;
    },
    request: HttpClientRequest.HttpClientRequest,
  ): Effect.fn.Return<
    {
      readonly link: PeerLink;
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
    return { link: peer.link, label: peer.label, response, timeout: peer.timeout };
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
      readonly link: PeerLink;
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
    onGrantRead?: (generation: string) => void,
  ): Effect.fn.Return<
    {
      readonly link: PeerLink;
      readonly label: string;
      readonly response: HttpClientResponse.HttpClientResponse;
      readonly timeout: Duration.Duration;
    },
    PeerLinkThreadReadError,
    Scope.Scope
  > {
    const peer = yield* resolveLinkedPeer(environmentId, "linkThreadTasksReadV1", onGrantRead);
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
      open(
        input,
        PEER_LINK_THREAD_STREAM_ROUTE,
        {
          ...(input.requestCompletionMarker === true ? { requestCompletionMarker: "1" } : {}),
          ...(input.acceptTextDeltas === true ? { textDeltas: "1" } : {}),
          ...(input.acceptCompactTurnItems === true ? { compactTurnItems: "1" } : {}),
        },
        "linkThreadStream",
      ).pipe(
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
              return Option.isSome(item) &&
                item.value.kind !== "unknown-event" &&
                (item.value.kind !== "synchronized" || input.requestCompletionMarker === true)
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

  const withIntermediaryGrantWatch = Effect.fnUntraced(function* <A>(
    environmentId: EnvironmentId,
    opened: {
      readonly link: PeerLink;
      readonly label: string;
    },
    inner: Stream.Stream<A, PeerLinkThreadReadError>,
  ): Effect.fn.Return<Stream.Stream<A, PeerLinkThreadReadError>, never, Scope.Scope> {
    const grantLost = yield* Deferred.make<PeerLinkThreadReadError>();
    yield* Effect.forkScoped(
      watchIntermediaryGrant(environmentId, opened.link).pipe(
        Effect.flatMap((err) => Deferred.succeed(grantLost, err)),
        Effect.asVoid,
      ),
      { startImmediately: true },
    );
    return inner.pipe(
      Stream.interruptWhen(Deferred.await(grantLost).pipe(Effect.asVoid)),
      Stream.concat(
        Stream.unwrap(
          Deferred.isDone(grantLost).pipe(
            Effect.flatMap((done) =>
              done
                ? Deferred.await(grantLost).pipe(Effect.map((err) => Stream.fail(err)))
                : Effect.succeed(Stream.fail(unreachable(opened.label))),
            ),
          ),
        ),
      ),
    );
  });

  const subscribeTasks: PeerThreadRelay["Service"]["subscribeTasks"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const opened = yield* open(
          input,
          PEER_LINK_THREAD_TASKS_READ_V1_ROUTE,
          {},
          "linkThreadTasksReadV1",
        );
        const sse = opened.response.stream.pipe(
          Stream.timeoutOrElse({
            duration: SILENT_STREAM_TIMEOUT,
            orElse: () => Stream.fail(unreachable(opened.label)),
          }),
          Stream.decodeText,
          Stream.pipeThroughChannel(Sse.decode()),
          Stream.filterMap((event) => {
            const frame = decodeTasksFrame(event.data);
            return Option.isSome(frame) ? Result.succeed(frame.value) : Result.failVoid;
          }),
          Stream.mapError((error) =>
            error._tag === "PeerLinkThreadReadError" ? error : unreachable(opened.label, error),
          ),
        );
        return yield* withIntermediaryGrantWatch(input.environmentId, opened, sse);
      }),
    ).pipe(Stream.withSpan("PeerThreadRelay.subscribeTasks"));

  const subscribeChildStatuses: PeerThreadRelay["Service"]["subscribeChildStatuses"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const opened = yield* openChildStatus(
          input.environmentId,
          input.request,
          input.onGrantRead,
        );
        yield* input.onOpen ?? Effect.void;
        const sse = opened.response.stream.pipe(
          Stream.timeoutOrElse({
            duration: SILENT_STREAM_TIMEOUT,
            orElse: () => Stream.fail(unreachable(opened.label)),
          }),
          Stream.decodeText,
          Stream.pipeThroughChannel(Sse.decode()),
          Stream.mapEffect((event) =>
            Effect.fromOption(decodeChildStatusFrame(event.data)).pipe(
              Effect.mapError(() => unreachable(opened.label, "Malformed peer child status frame")),
            ),
          ),
          Stream.mapError((error) =>
            error._tag === "PeerLinkThreadReadError" ? error : unreachable(opened.label, error),
          ),
        );
        return yield* withIntermediaryGrantWatch(input.environmentId, opened, sse);
      }),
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

const REMOTE_CHILD_RETRY_BASE_MS = 1_000;
const REMOTE_CHILD_RETRY_MAX_MS = 30_000;
/** Maximum wait for progress from open through the first complete cut or during a new cut. */
const CHILD_CUT_PROGRESS_TIMEOUT = Duration.seconds(15);

const remoteChildRetryDelay = (retries: number): Duration.Duration =>
  Duration.millis(
    Math.min(REMOTE_CHILD_RETRY_BASE_MS * 2 ** Math.min(retries, 6), REMOTE_CHILD_RETRY_MAX_MS),
  );

/**
 * Wires `ThreadTasksRemoteChildObserver` to `PeerThreadRelay.subscribeChildStatuses`, assembling
 * per-epoch `reset -> rows -> ready` cuts into batch observations and recovering across transient
 * outages, link changes, and settings toggles under the open parent scope.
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
            const requestedSet = new Set<ThreadId>(childThreadIds);
            let lastCommittedStatuses: ReadonlyMap<ThreadId, PeerThreadChildStatusV1> | undefined;
            let lastEmittedAvailability: ThreadTasksAvailability | undefined;
            let grantVersion = 0;
            const grantWake = yield* Queue.dropping<void>(1);
            yield* Effect.forkScoped(
              (links.watchGrantChanges?.(peerEnvironmentId) ?? Stream.empty).pipe(
                Stream.runForEach(() =>
                  Effect.sync(() => {
                    grantVersion += 1;
                  }).pipe(Effect.andThen(Queue.offer(grantWake, undefined))),
                ),
              ),
              { startImmediately: true },
            );

            const snapshotLinkState = Effect.gen(function* () {
              const version = grantVersion;
              const enabled = yield* links.enabled;
              const generation = yield* links
                .grantGeneration(peerEnvironmentId)
                .pipe(Effect.orElseSucceed(() => undefined));
              return { version, enabled, generation };
            });

            const waitForLinkStateChange = Effect.fnUntraced(function* (
              baseline: Effect.Success<typeof snapshotLinkState>,
            ) {
              for (;;) {
                const current = yield* snapshotLinkState;
                if (
                  current.version !== baseline.version ||
                  current.enabled !== baseline.enabled ||
                  current.generation !== baseline.generation
                )
                  return;
                yield* Queue.take(grantWake);
              }
            });

            const runAttempt = (retries: number): Stream.Stream<RemotePeerChildBatchObservation> =>
              Stream.unwrap(
                Effect.gen(function* () {
                  const linkRecord = yield* links
                    .get(peerEnvironmentId)
                    .pipe(Effect.orElseSucceed(() => Option.none()));
                  const initialLabel = Option.getOrUndefined(linkRecord)?.label;

                  let pinnedEpoch: string | null = null;
                  let lastCommittedRevision = 0;
                  let activeTransfer: {
                    readonly revision: number;
                    readonly expectedTotal: number;
                    expectedChunkIndex: number;
                    readonly buffer: Map<ThreadId, PeerThreadChildStatusV1>;
                  } | null = null;
                  let nextRetries = retries;
                  let attemptedGeneration: string | undefined;
                  let cutWatchdog: Fiber.Fiber<void, never> | null = null;
                  const cutStalled = yield* Deferred.make<PeerLinkThreadReadError>();
                  const attemptScope = yield* Effect.scope;

                  const invalidCutError = () =>
                    unreachable(initialLabel ?? peerEnvironmentId, "Incomplete peer child cut");

                  const disarmCutWatchdog = Effect.suspend(() => {
                    const prev = cutWatchdog;
                    cutWatchdog = null;
                    return prev === null ? Effect.void : Fiber.interrupt(prev);
                  });

                  const armCutWatchdog = disarmCutWatchdog.pipe(
                    Effect.andThen(
                      Effect.forkIn(
                        Effect.sleep(CHILD_CUT_PROGRESS_TIMEOUT).pipe(
                          Effect.andThen(Deferred.succeed(cutStalled, invalidCutError())),
                          Effect.asVoid,
                        ),
                        attemptScope,
                        { startImmediately: true },
                      ),
                    ),
                    Effect.tap((fiber) =>
                      Effect.sync(() => {
                        cutWatchdog = fiber;
                      }),
                    ),
                    Effect.asVoid,
                  );

                  return relay
                    .subscribeChildStatuses({
                      environmentId: peerEnvironmentId,
                      onGrantRead: (generation) => {
                        attemptedGeneration = generation;
                      },
                      onOpen: armCutWatchdog,
                      request: {
                        version: 1,
                        parentEnvironmentId,
                        parentThreadId,
                        childThreadIds,
                      },
                    })
                    .pipe(
                      Stream.mapEffect(
                        (
                          frame,
                        ): Effect.Effect<
                          Option.Option<RemotePeerChildBatchObservation>,
                          PeerLinkThreadReadError
                        > =>
                          Effect.gen(function* () {
                            if (pinnedEpoch !== null && frame.epoch !== pinnedEpoch) {
                              return yield* invalidCutError();
                            }
                            if (frame.kind === "reset") {
                              if (
                                activeTransfer !== null ||
                                frame.revision <= lastCommittedRevision ||
                                frame.totalCount !== requestedSet.size
                              ) {
                                return yield* invalidCutError();
                              }
                              pinnedEpoch = frame.epoch;
                              activeTransfer = {
                                revision: frame.revision,
                                expectedTotal: frame.totalCount,
                                expectedChunkIndex: 0,
                                buffer: new Map(),
                              };
                              yield* armCutWatchdog;
                              // An accepted reset for a newer revision immediately suspends
                              // verification of any currently verified cut until ready arrives.
                              if (
                                lastEmittedAvailability === "complete" &&
                                lastCommittedStatuses !== undefined
                              ) {
                                lastEmittedAvailability = "incomplete";
                                return Option.some<RemotePeerChildBatchObservation>({
                                  availability: "incomplete",
                                  ...(initialLabel === undefined ? {} : { label: initialLabel }),
                                  statuses: new Map(lastCommittedStatuses),
                                });
                              }
                              return Option.none();
                            }
                            if (
                              activeTransfer === null ||
                              frame.revision !== activeTransfer.revision
                            ) {
                              return yield* invalidCutError();
                            }
                            if (frame.kind === "rows") {
                              if (
                                frame.index !== activeTransfer.expectedChunkIndex ||
                                frame.children.length === 0
                              ) {
                                return yield* invalidCutError();
                              }
                              for (const child of frame.children) {
                                if (
                                  !requestedSet.has(child.threadId) ||
                                  activeTransfer.buffer.has(child.threadId)
                                ) {
                                  return yield* invalidCutError();
                                }
                                activeTransfer.buffer.set(child.threadId, child);
                              }
                              activeTransfer.expectedChunkIndex += 1;
                              yield* armCutWatchdog;
                              return Option.none();
                            }
                            // ready frame commits the batch cut only if chunk sequence and requested IDs match.
                            const expectedFinalChunkIndex =
                              activeTransfer.expectedChunkIndex === 0
                                ? null
                                : activeTransfer.expectedChunkIndex - 1;
                            if (
                              frame.totalCount !== requestedSet.size ||
                              frame.totalCount !== activeTransfer.expectedTotal ||
                              activeTransfer.buffer.size !== requestedSet.size ||
                              frame.finalChunkIndex !== expectedFinalChunkIndex
                            ) {
                              return yield* invalidCutError();
                            }
                            yield* disarmCutWatchdog;
                            lastCommittedRevision = frame.revision;
                            lastCommittedStatuses = new Map(activeTransfer.buffer);
                            lastEmittedAvailability = "complete";
                            activeTransfer = null;
                            nextRetries = 0;
                            return Option.some<RemotePeerChildBatchObservation>({
                              availability: "complete",
                              ...(initialLabel === undefined ? {} : { label: initialLabel }),
                              statuses: new Map(lastCommittedStatuses),
                            });
                          }),
                      ),
                      Stream.filterMap((obs) =>
                        Option.isSome(obs) ? Result.succeed(obs.value) : Result.failVoid,
                      ),
                      Stream.interruptWhen(Deferred.await(cutStalled).pipe(Effect.asVoid)),
                      Stream.concat(
                        Stream.unwrap(
                          Deferred.isDone(cutStalled).pipe(
                            Effect.flatMap((done) =>
                              done
                                ? Deferred.await(cutStalled).pipe(
                                    Effect.map((err) => Stream.fail(err)),
                                  )
                                : activeTransfer !== null
                                  ? Effect.succeed(Stream.fail(invalidCutError()))
                                  : Effect.succeed(Stream.empty),
                            ),
                          ),
                        ),
                      ),
                      Stream.ensuring(disarmCutWatchdog),
                      Stream.catch((error: PeerLinkThreadReadError) =>
                        Stream.unwrap(
                          Effect.gen(function* () {
                            // Replacements can arrive before the refusal or while it is being delivered.
                            const catchBaseline = yield* snapshotLinkState;
                            const alreadyRecovered =
                              (attemptedGeneration !== undefined &&
                                catchBaseline.generation !== undefined &&
                                attemptedGeneration !== catchBaseline.generation) ||
                              (error.reason === "disabled" && catchBaseline.enabled) ||
                              (error.reason === "unknown_link" &&
                                attemptedGeneration === undefined &&
                                catchBaseline.generation !== undefined);
                            const isIncompleteCut =
                              error.reason === "unreachable" &&
                              (error.cause === "Incomplete peer child cut" ||
                                error.cause === "Malformed peer child status frame");
                            const isOriginDisabled =
                              error.reason === "rejected" &&
                              error.cause === "linked_environments_off";
                            const availability: ThreadTasksAvailability = isIncompleteCut
                              ? "incomplete"
                              : isOriginDisabled
                                ? "offline"
                                : mapPeerErrorToAvailability(error.reason);
                            const keepUnverified =
                              availability === "offline" || availability === "incomplete";
                            if (!keepUnverified) {
                              lastCommittedStatuses = undefined;
                            }
                            const unavailableObs: RemotePeerChildBatchObservation = {
                              availability,
                              ...(error.label !== null
                                ? { label: error.label }
                                : initialLabel !== undefined
                                  ? { label: initialLabel }
                                  : {}),
                              ...(keepUnverified && lastCommittedStatuses !== undefined
                                ? { statuses: new Map(lastCommittedStatuses) }
                                : {}),
                            };
                            const waitNext = Effect.gen(function* () {
                              if (alreadyRecovered) return 0;
                              if (error.reason === "unreachable" || isOriginDisabled) {
                                return yield* Effect.raceFirst(
                                  Effect.sleep(remoteChildRetryDelay(nextRetries)).pipe(
                                    Effect.as(nextRetries + 1),
                                  ),
                                  waitForLinkStateChange(catchBaseline).pipe(Effect.as(0)),
                                );
                              }
                              yield* waitForLinkStateChange(catchBaseline);
                              return 0;
                            });
                            const retryStream = Stream.unwrap(
                              waitNext.pipe(Effect.map((r) => runAttempt(r))),
                            );
                            if (
                              availability === "incomplete" &&
                              lastEmittedAvailability === "incomplete"
                            ) {
                              return retryStream;
                            }
                            lastEmittedAvailability = availability;
                            return Stream.make(unavailableObs).pipe(Stream.concat(retryStream));
                          }),
                        ),
                      ),
                    );
                }),
              );

            return runAttempt(0);
          }),
        ),
    };
  }),
);
