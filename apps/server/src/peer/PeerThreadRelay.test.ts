import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  OrchestrationV2ThreadStreamItem,
  PeerLinkThreadReadError,
  PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_TASKS_READ_V1_ROUTE,
  PEER_THREAD_CHILD_STATUS_MAX_BODY_BYTES,
  type PeerThreadChildStatusFrameV1,
  type PeerThreadChildStatusV1,
  ProviderThreadId,
  ThreadId,
  ThreadTasksFrameV1,
  type ThreadTaskRequestId,
  TurnItemId,
} from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  peerAdmissionSentinel,
  runBirthWithPeerAdmission,
} from "../orchestration-v2/testkit/PeerAdmissionFixtures.ts";
import { resolveEffectiveContextPolicy } from "../orchestration-v2/EffectiveContextPolicy.ts";
import {
  framePeerChildStatuses,
  threadTasksSha256,
} from "../orchestration-v2/ThreadTasksFraming.ts";
import * as ThreadTasksService from "../orchestration-v2/ThreadTasksService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LinkThreadHttp from "./linkThreadHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerThreadRelay from "./PeerThreadRelay.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  linkThreadStream: true,
  linkThreadTasksReadV1: true,
});
const boxThread = ThreadId.make("thread:box");
const boxItem = TurnItemId.make("item:box");
const input = { environmentId: box.environmentId, threadId: boxThread };

const boxShell = { ...liveThreadShell(boxThread, { activeRunId: null }), title: "On the box" };
const boxToolkitSummary = {
  version: 1,
  revision: 1,
  off: ["browser"],
  unknownOffCount: 0,
  restrictedWork: "active",
} as const;
const boxTurn: OrchestrationV2TurnItem = {
  id: boxItem,
  type: "command_execution",
  threadId: boxThread,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: "Check status",
  startedAt: DateTime.makeUnsafe(0),
  completedAt: DateTime.makeUnsafe(0),
  updatedAt: DateTime.makeUnsafe(0),
  input: "git status",
  outputOmitted: true,
  exitCode: 0,
};
const boxProjection = {
  ...idleThreadProjection({ ...boxShell, toolkitPolicySummary: boxToolkitSummary }),
  turnItems: [boxTurn],
  visibleTurnItems: [
    {
      position: 0,
      visibility: "local",
      sourceThreadId: boxThread,
      sourceItemId: boxItem,
      item: boxTurn,
    },
  ] as const,
};

const archived = (sequence: number): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:${sequence}`),
    type: "thread.archived",
    threadId: boxThread,
    occurredAt: DateTime.makeUnsafe(0),
    payload: boxProjection.thread,
  },
});

/**
 * B, serving one thread to its links: `live` feeds the thread's live events, and `closed`
 * completes when B's stream of them is torn down.
 */
const serveBox = Effect.gen(function* () {
  const live = yield* Queue.unbounded<OrchestrationV2StoredEvent, Cause.Done>();
  const closed = yield* Deferred.make<void>();
  const ownerSettings = yield* Deferred.make<ServerSettings.ServerSettingsService["Service"]>();
  const tasksClosed = yield* Deferred.make<void>();
  const tasksLive = yield* Queue.unbounded<ThreadTasksFrameV1, Cause.Done>();
  const childStatusInvalidations = yield* PubSub.unbounded<ThreadId | ProviderThreadId>();
  const childStatusesRef = yield* Ref.make<ReadonlyMap<ThreadId, PeerThreadChildStatusV1>>(
    new Map(),
  );
  const childReferencedProviderThreadIdsRef = yield* Ref.make<ReadonlyArray<ProviderThreadId>>([]);
  const childStatusCallsRef = yield* Ref.make<
    ReadonlyArray<{
      readonly parentEnvironmentId: EnvironmentId;
      readonly parentThreadId: ThreadId;
      readonly callerSessionId: string;
      readonly childThreadIds: ReadonlyArray<ThreadId>;
    }>
  >([]);
  let tasksEpochCounter = 0;
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed(threadId === boxThread ? boxShell : null),
    ensureLegacyTranscript: () => Effect.void,
    getThreadSnapshotWindow: () =>
      Deferred.await(ownerSettings).pipe(
        Effect.flatMap((settings) => settings.getSettings),
        Effect.orDie,
        Effect.map((settings) => ({
          schemaVersion: 2,
          snapshotSequence: 7,
          projection: {
            ...boxProjection,
            effectiveContextPolicy: resolveEffectiveContextPolicy(boxProjection.thread, settings),
          },
        })),
      ),
    streamStoredEventsFrom: () =>
      Stream.fromQueue(live).pipe(Stream.ensuring(Deferred.succeed(closed, undefined))),
    getThreadHistoryPage: (_threadId, cursor) =>
      Effect.succeed({ snapshotSequence: 7, items: [], hasMoreHistory: false, nextCursor: cursor }),
    getTurnItem: () => Effect.succeed({ item: null }),
  });
  const threadTasks = Layer.mock(ThreadTasksService.ThreadTasksService)({
    subscribe: ({ owner, authority }) => {
      tasksEpochCounter += 1;
      const epoch =
        `00000000-0000-4000-8000-${String(tasksEpochCounter).padStart(12, "0")}` as ThreadTaskRequestId;
      const key = threadTasksSha256(["run", owner.environmentId, owner.threadId, "run:1"]);
      const initial: ReadonlyArray<ThreadTasksFrameV1> = [
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "reset",
          totalCount: 1,
          ownerAvailability: "complete",
        },
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "rows",
          index: 0,
          entries: [
            {
              kind: "row",
              row: {
                key,
                kind: "run",
                status: "running",
                title: `audience:${authority.audience}`,
                control: { kind: "readOnly", reason: "read_only" },
              },
            },
          ],
        },
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "ready",
          totalCount: 1,
          finalChunkIndex: 0,
        },
      ];
      return Stream.concat(Stream.fromIterable(initial), Stream.fromQueue(tasksLive)).pipe(
        Stream.ensuring(Deferred.succeed(tasksClosed, undefined)),
      );
    },
  });
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getDelegatedChildActiveStatus: (query) =>
      Effect.gen(function* () {
        yield* Ref.update(childStatusCallsRef, (calls) => [...calls, query]);
        const current = yield* Ref.get(childStatusesRef);
        const referencedProviderThreadIds = yield* Ref.get(childReferencedProviderThreadIdsRef);
        return {
          statuses: query.childThreadIds.map(
            (childId): PeerThreadChildStatusV1 =>
              current.get(childId) ?? { threadId: childId, status: "not_found" },
          ),
          referencedProviderThreadIds,
        };
      }),
  });
  const eventSink = Layer.mock(EventSink.EventSinkV2)({
    openTasksInvalidationReader: (initial) =>
      Effect.gen(function* () {
        let watchedThreads = new Set<ThreadId>(initial.threadIds);
        let watchedProviderThreads = new Set<ProviderThreadId>(initial.providerThreadIds ?? []);
        const dirty = yield* Queue.dropping<void>(1);
        const sub = yield* PubSub.subscribe(childStatusInvalidations);
        yield* Effect.forkScoped(
          Stream.fromSubscription(sub).pipe(
            Stream.filter(
              (id) =>
                watchedThreads.has(id as ThreadId) ||
                watchedProviderThreads.has(id as ProviderThreadId),
            ),
            Stream.runForEach(() => Queue.offer(dirty, undefined).pipe(Effect.asVoid)),
          ),
          { startImmediately: true },
        );
        const markDirty = Queue.offer(dirty, undefined).pipe(Effect.asVoid);
        return {
          position: () => 0,
          setInterest: (next) =>
            Effect.sync(() => {
              watchedThreads = new Set(next.threadIds);
              watchedProviderThreads = new Set(next.providerThreadIds ?? []);
              return false;
            }),
          takeDirty: Queue.take(dirty),
          markDirty,
          markDirtySync: () => {
            Queue.offerUnsafe(dirty, undefined);
          },
          markDirtyAfterCommit: markDirty,
          clearDirty: Queue.clear(dirty).pipe(Effect.map((items) => items.length > 0)),
        };
      }),
  });
  const peer = yield* servePeer(box, Layer.empty, LinkThreadHttp.layer).pipe(
    Effect.provide(
      Layer.mergeAll(
        threads,
        threadTasks,
        projections,
        eventSink,
        Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
      ),
    ),
  );
  const initialSettings = yield* peer.settings.updateSettings({
    projectContextDefaults: { [boxShell.projectId]: { contextPolicy: { mode: "off" } } },
  });
  yield* Deferred.succeed(ownerSettings, peer.settings);
  return {
    ...peer,
    live,
    closed,
    initialSettings,
    tasksLive,
    tasksClosed,
    childStatusesRef,
    childReferencedProviderThreadIdsRef,
    childStatusInvalidations,
    childStatusCallsRef,
  };
});

/** A, holding the link and relaying B's threads to its own clients. */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const answered = yield* Queue.unbounded<number>();
  const relay = yield* PeerThreadRelay.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(
      Layer.effect(
        HttpClient.HttpClient,
        Effect.map(
          HttpClient.HttpClient,
          HttpClient.tap((response) => Queue.offer(answered, response.status)),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer)),
    ),
    Layer.build,
  );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    settings: Context.get(linking, ServerSettings.ServerSettingsService),
    relay: Context.get(relay, PeerThreadRelay.PeerThreadRelay),
    /** The status of each answer the relay got, once its headers arrived. */
    answered,
  };
});

const encodeStreamItem = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);

it.effect("relays a linked thread's snapshot and live items, and stops when the client does", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");
      const projectId = boxShell.projectId;
      yield* a.settings.updateSettings({
        projectContextDefaults: { [projectId]: { contextPolicy: { mode: "off" } } },
      });
      const effectiveContextPolicy = {
        key: {
          source: "project",
          projectId,
          revision: b.initialSettings.projectSettingsOverrides[projectId]!.contextPolicyRevision!,
        },
        policy: { mode: "off" },
      };

      const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const optedIn = {
        ...input,
        requestCompletionMarker: true,
        acceptCompactTurnItems: true,
      } as const;
      const subscription = yield* a.relay.subscribe(optedIn).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.forkScoped,
      );
      const first = yield* Queue.take(received);
      expect(first).toMatchObject({
        kind: "snapshot",
        snapshotSequence: 7,
        turnItemsOmitLocalVisible: true,
        projection: {
          thread: { id: boxThread, title: "On the box", toolkitPolicySummary: boxToolkitSummary },
          effectiveContextPolicy,
          turnItems: [],
        },
      });
      if (first.kind === "snapshot") {
        expect(boundedSnapshotProjection(first).turnItems).toEqual([boxTurn]);
      }
      expect(yield* Queue.take(received)).toEqual({ kind: "synchronized" });
      yield* Queue.offer(b.live, archived(8));
      expect(yield* Queue.take(received)).toMatchObject({
        kind: "event",
        sequence: 8,
        event: {
          type: "thread.archived",
          threadId: boxThread,
          payload: { toolkitPolicySummary: boxToolkitSummary },
        },
      });
      const metadata = archived(9);
      yield* Queue.offer(b.live, {
        ...metadata,
        event: {
          ...metadata.event,
          type: "thread.metadata-updated",
          payload: boxProjection.thread,
        },
      });
      expect(yield* Queue.take(received)).toMatchObject({
        kind: "event",
        sequence: 9,
      });
      yield* b.settings.updateSettings({
        projectContextDefaults: { [projectId]: { contextPolicy: null } },
      });
      const baseline = { key: { source: "baseline" } };
      expect(yield* Queue.take(received)).toEqual({
        kind: "synchronized",
        contextPolicyUpdate: { projectId, effectiveContextPolicy: baseline },
      });

      // The client unsubscribing ends B's stream, not only A's relay of it.
      yield* Fiber.interrupt(subscription);
      yield* Deferred.await(b.closed);

      expect(
        Option.getOrUndefined(yield* a.relay.subscribe(optedIn).pipe(Stream.runHead)),
      ).toMatchObject({
        kind: "snapshot",
        projection: { effectiveContextPolicy: baseline },
      });

      expect(yield* a.relay.historyPage({ ...input, cursor: "cursor-1" })).toMatchObject({
        hasMoreHistory: false,
        nextCursor: "cursor-1",
      });
      expect(yield* a.relay.item({ ...input, itemId: boxItem })).toEqual({ item: null });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the client when the linked environment closes the stream", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const ended = yield* a.relay
        .subscribe(input)
        .pipe(Stream.runDrain, Effect.flip, Effect.forkScoped);
      yield* Queue.end(b.live);
      expect(yield* Fiber.join(ended)).toMatchObject({ reason: "unreachable", label: "Box" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a linked subscription without opt-in on the legacy stream", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");
      const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      yield* a.relay.subscribe(input).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.forkScoped,
      );
      const first = yield* Queue.take(received);
      expect(first.kind).toBe("snapshot");
      if (first.kind === "snapshot") {
        expect(first.turnItemsOmitLocalVisible).toBeUndefined();
        expect(first.projection.turnItems).toEqual([boxTurn]);
        expect(first.projection).not.toHaveProperty("effectiveContextPolicy");
      }

      const projectId = boxShell.projectId;
      yield* b.settings.updateSettings({
        projectContextDefaults: { [projectId]: { contextPolicy: null } },
      });
      const metadata = archived(8);
      yield* Queue.offer(b.live, {
        ...metadata,
        event: {
          ...metadata.event,
          type: "thread.metadata-updated",
          payload: boxProjection.thread,
        },
      });
      const next = yield* Queue.take(received);
      expect(next).toMatchObject({ kind: "event", sequence: 8 });
      expect(next).not.toHaveProperty("effectiveContextPolicy");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([true, false])(
  "sends a linked thread's streamed text as deltas only when asked (%s)",
  (acceptTextDeltas) =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox;
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "read-only");
        const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        yield* a.relay
          .subscribe({
            ...input,
            acceptCompactTurnItems: true,
            ...(acceptTextDeltas ? { acceptTextDeltas } : {}),
          })
          .pipe(
            Stream.runForEach((item) => Queue.offer(received, item)),
            Effect.forkScoped,
          );
        const thinking = (sequence: number, text: string): OrchestrationV2StoredEvent => ({
          sequence,
          commandId: null,
          event: {
            id: EventId.make(`event:thinking:${sequence}`),
            type: "turn-item.updated",
            threadId: boxThread,
            occurredAt: DateTime.makeUnsafe(sequence),
            payload: {
              id: boxItem,
              type: "reasoning",
              threadId: boxThread,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: null,
              updatedAt: DateTime.makeUnsafe(sequence),
              text,
              streaming: true,
            },
          },
        });
        // Each archive event flushes the streamed update held before it.
        yield* Queue.offerAll(b.live, [
          thinking(8, "First"),
          archived(9),
          thinking(10, "First, then"),
          archived(11),
        ]);
        const items = yield* Queue.takeN(received, 5);
        expect(items.map((item) => item.kind)).toEqual([
          "snapshot",
          "event",
          "event",
          acceptTextDeltas ? "text-delta" : "event",
          "event",
        ]);
        expect(items[0]).toMatchObject({ turnItemsOmitLocalVisible: true });
        expect(items[3]).toMatchObject(
          acceptTextDeltas
            ? { sequence: 10, target: "turn-item", id: boxItem, offset: 5, chunk: ", then" }
            : { sequence: 10, event: { payload: { text: "First, then" } } },
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("serves a thread only to a link's own session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const linkBearer = `Bearer ${(yield* a.links.resolve(box.environmentId)).token}`;
      const agent = yield* b.auth.issueMcpClientSession({
        label: "ChatGPT",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      const http = yield* HttpClient.HttpClient;
      const statusOf = (headers: Record<string, string>) =>
        http
          .execute(
            HttpClientRequest.get(
              `${b.url}${PEER_LINK_THREAD_STREAM_ROUTE}?thread=${encodeURIComponent(boxThread)}&compactTurnItems=1`,
            ).pipe(HttpClientRequest.setHeaders(headers)),
          )
          .pipe(Effect.map((response) => response.status));

      expect(yield* statusOf({})).toBe(401);
      // An outside agent's session reads through `/mcp`, never here.
      expect(yield* statusOf({ authorization: `Bearer ${agent.token}` })).toBe(403);
      // A browser page never holds a link's token, so no page's request is served.
      expect(yield* statusOf({ authorization: linkBearer, origin: "https://app.t3.codes" })).toBe(
        403,
      );
      yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(yield* statusOf({ authorization: linkBearer })).toBe(403);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect("tells a client why a linked environment's thread cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const session = (yield* b.linkedSessions)[0]!.sessionId;
      const reasonOf = (target: Partial<typeof input> = {}) =>
        a.relay.subscribe({ ...input, ...target }).pipe(
          Stream.runHead,
          Effect.flip,
          Effect.map(({ reason, label }: PeerLinkThreadReadError) => ({ reason, label })),
        );

      expect(yield* reasonOf({ threadId: ThreadId.make("thread:box-gone") })).toEqual({
        reason: "thread_not_found",
        label: "Box",
      });

      yield* Ref.set(b.bearers, []);
      expect(
        yield* reasonOf({ environmentId: EnvironmentId.make("environment-elsewhere") }),
      ).toEqual({ reason: "unknown_link", label: null });
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(yield* reasonOf()).toEqual({ reason: "disabled", label: null });
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: true });
      // A box from before it served threads to links is never asked for one.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box"));
      expect(yield* reasonOf()).toEqual({ reason: "incompatible", label: "Box" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      yield* b.auth.revokeSession(session);
      expect(yield* reasonOf()).toEqual({ reason: "rejected", label: "Box" });

      yield* Ref.set(b.bearers, []);
      yield* TestClock.adjust(Duration.days(31));
      expect(yield* reasonOf()).toEqual({ reason: "expired", label: "Box" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("leaves out what a newer linked environment sends that this one cannot pass on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const legacyProjection = idleThreadProjection(boxShell);
      const frames = [
        encodeStreamItem({ kind: "snapshot", snapshotSequence: 7, projection: legacyProjection }),
        // An event type added after this version, which its schema reads but never writes.
        JSON.stringify({ kind: "event", sequence: 8, event: { type: "thread.teleported" } }),
        encodeStreamItem({ kind: "event", ...archived(9) }),
        JSON.stringify({
          kind: "event",
          sequence: 10,
          event: runBirthWithPeerAdmission(legacyProjection.thread),
        }),
      ];
      const b = yield* servePeer(
        box,
        Layer.empty,
        HttpRouter.add(
          "GET",
          PEER_LINK_THREAD_STREAM_ROUTE,
          Effect.succeed(
            HttpServerResponse.stream(
              Stream.fromIterable(frames).pipe(
                Stream.map((frame) => `data: ${frame}\n\n`),
                Stream.concat(Stream.never),
                Stream.encodeText,
              ),
              { contentType: "text/event-stream" },
            ),
          ),
        ),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);

      const relayed = yield* a.relay.subscribe(input).pipe(Stream.take(3), Stream.runCollect);
      expect(relayed.map((item) => [item.kind, "sequence" in item ? item.sequence : null])).toEqual(
        [
          ["snapshot", null],
          ["event", 9],
          ["event", 10],
        ],
      );
      const opening = relayed[0];
      expect(opening?.kind === "snapshot" && opening.projection.thread).not.toHaveProperty(
        "toolkitPolicySummary",
      );
      // Each one goes on to this environment's client in the same encoding.
      expect(JSON.stringify(relayed[2])).not.toContain(peerAdmissionSentinel);
      expect(relayed.map((item) => encodeStreamItem(item))).toHaveLength(3);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("gives up on an answer whose body never arrives", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const stalled = (status: number) =>
        Effect.succeed(
          HttpServerResponse.stream(
            Stream.make("{").pipe(Stream.concat(Stream.never), Stream.encodeText),
            { status, contentType: "application/json" },
          ),
        );
      const b = yield* servePeer(
        box,
        Layer.empty,
        Layer.mergeAll(
          HttpRouter.add("GET", PEER_LINK_THREAD_ITEM_ROUTE, stalled(200)),
          HttpRouter.add("GET", PEER_LINK_THREAD_HISTORY_ROUTE, stalled(403)),
        ),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);

      const item = yield* a.relay
        .item({ ...input, itemId: boxItem })
        .pipe(Effect.flip, Effect.forkScoped);
      expect(yield* Queue.take(a.answered)).toBe(200);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(item)).toMatchObject({ reason: "unreachable", label: "Box" });

      // A refusal is known by its status, so its body is not waited for either.
      const page = yield* a.relay
        .historyPage({ ...input, cursor: "cursor-1" })
        .pipe(Effect.flip, Effect.forkScoped);
      expect(yield* Queue.take(a.answered)).toBe(403);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(page)).toMatchObject({ reason: "rejected", label: "Box" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "relays linked Tasks frames with linked audience, fresh epochs, capability gate, and unknown-detail compat",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox;
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "read-only");

        // 1. Live linked Tasks read succeeds with linked audience and tears down peer stream on unsubscribe.
        const received = yield* Queue.unbounded<ThreadTasksFrameV1>();
        const sub = yield* a.relay.subscribeTasks(input).pipe(
          Stream.runForEach((frame) => Queue.offer(received, frame)),
          Effect.forkScoped,
        );
        const firstReset = yield* Queue.take(received);
        const firstRows = yield* Queue.take(received);
        const firstReady = yield* Queue.take(received);
        expect(firstReset.kind).toBe("reset");
        expect(firstRows.kind).toBe("rows");
        expect(firstReady.kind).toBe("ready");
        if (firstRows.kind === "rows" && firstRows.entries[0]?.kind === "row") {
          expect(firstRows.entries[0].row.title).toBe("audience:linked");
          expect(firstRows.entries[0].row.control).toEqual({
            kind: "readOnly",
            reason: "read_only",
          });
        }
        yield* Fiber.interrupt(sub);
        yield* Deferred.await(b.tasksClosed);

        // 2. Reconnect starts a fresh epoch.
        const secondReset = yield* a.relay
          .subscribeTasks(input)
          .pipe(Stream.take(1), Stream.runCollect);
        expect(secondReset[0]?.epoch).not.toBe(firstReset.epoch);

        // 3. Peer without linkThreadTasksReadV1 (even with linkThreadStream: true) is rejected as incompatible without hitting HTTP.
        yield* Ref.set(b.bearers, []);
        yield* Ref.set(
          b.descriptor,
          descriptorOf("environment-box", "Box", { linkThreadStream: true }),
        );
        const compatErr = yield* a.relay.subscribeTasks(input).pipe(Stream.runHead, Effect.flip);
        expect(compatErr).toMatchObject({ reason: "incompatible", label: "Box" });
        expect(yield* Ref.get(b.bearers)).toEqual([]);
        yield* Ref.set(b.descriptor, box);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "intermediary Tasks relay strips unknown future optional details while preserving valid rows",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* makeLaptop;
        const futureEpoch = "00000000-0000-4000-8000-000000000099" as ThreadTaskRequestId;
        const futureRowKey = threadTasksSha256(["future", "env", "t", "1"]);
        const futureFrames = [
          JSON.stringify({
            version: 1,
            epoch: futureEpoch,
            revision: 1,
            kind: "reset",
            totalCount: 1,
            ownerAvailability: "complete",
          }),
          JSON.stringify({
            version: 1,
            epoch: futureEpoch,
            revision: 1,
            kind: "rows",
            index: 0,
            entries: [
              {
                kind: "row",
                row: {
                  key: futureRowKey,
                  kind: "run",
                  status: "running",
                  control: { kind: "readOnly", reason: "read_only" },
                  navigation: { kind: "future_portal_v2", target: "mars" },
                },
              },
            ],
          }),
          JSON.stringify({
            version: 1,
            epoch: futureEpoch,
            revision: 1,
            kind: "ready",
            totalCount: 1,
            finalChunkIndex: 0,
          }),
        ];
        const newerOrigin = yield* servePeer(
          descriptorOf("environment-newer", "Newer", {
            linkThreadStream: true,
            linkThreadTasksReadV1: true,
          }),
          Layer.empty,
          HttpRouter.add(
            "GET",
            PEER_LINK_THREAD_TASKS_READ_V1_ROUTE,
            Effect.succeed(
              HttpServerResponse.stream(
                Stream.fromIterable(futureFrames).pipe(
                  Stream.map((frame) => `data: ${frame}\n\n`),
                  Stream.concat(Stream.never),
                  Stream.encodeText,
                ),
                { contentType: "text/event-stream" },
              ),
            ),
          ),
        );
        yield* linkTo(a.links, newerOrigin, "read-only");
        const relayedFuture = yield* a.relay
          .subscribeTasks({
            environmentId: EnvironmentId.make("environment-newer"),
            threadId: boxThread,
          })
          .pipe(Stream.take(3), Stream.runCollect);
        expect(relayedFuture.map((f) => f.kind)).toEqual(["reset", "rows", "ready"]);
        const rowFrame = relayedFuture[1];
        if (rowFrame?.kind === "rows" && rowFrame.entries[0]?.kind === "row") {
          expect(rowFrame.entries[0].row.key).toBe(futureRowKey);
          expect(rowFrame.entries[0].row.navigation).toBeUndefined();
        }
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "streams POST peer child-status without local parent lookup, enforces 12 KiB / 128-id limits, and updates live",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox;
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "read-only");

        const parentThreadId = ThreadId.make("thread:remote-parent-not-on-box");
        const childActive = ThreadId.make("thread:child-active");
        const childIdle = ThreadId.make("thread:child-idle");
        const childMismatch = ThreadId.make("thread:child-mismatch");
        const childMissing = ThreadId.make("thread:child-missing");

        yield* Ref.set(
          b.childStatusesRef,
          new Map<ThreadId, PeerThreadChildStatusV1>([
            [
              childActive,
              { threadId: childActive, status: "active", activity: ["foreground", "watch"] },
            ],
            [childIdle, { threadId: childIdle, status: "idle" }],
            [childMismatch, { threadId: childMismatch, status: "provenance_mismatch" }],
          ]),
        );

        // 1. Live observer over PeerThreadRelay.layerThreadTasksRemoteChildObserver:
        //    receives initial cut (without parentThreadId existing on peer B) and live updates on invalidation.
        const observerLayer = PeerThreadRelay.layerThreadTasksRemoteChildObserver.pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(PeerThreadRelay.PeerThreadRelay, a.relay),
              Layer.succeed(PeerLinks.PeerLinks, a.links),
            ),
          ),
        );
        const observerCtx = yield* Layer.build(observerLayer);
        const observer = Context.get(
          observerCtx,
          ThreadTasksService.ThreadTasksRemoteChildObserver,
        );

        const observations =
          yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
        const watchFiber = yield* observer
          .observeBatch({
            peerEnvironmentId: box.environmentId,
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            childThreadIds: [childActive, childIdle, childMismatch, childMissing],
          })
          .pipe(
            Stream.runForEach((obs) => Queue.offer(observations, obs)),
            Effect.forkScoped,
          );

        const firstObs = yield* Queue.take(observations);
        expect(firstObs.availability).toBe("complete");
        expect(firstObs.label).toBe("Box");
        expect(firstObs.statuses?.get(childActive)).toEqual({
          threadId: childActive,
          status: "active",
          activity: ["foreground", "watch"],
        });
        expect(firstObs.statuses?.get(childIdle)).toEqual({ threadId: childIdle, status: "idle" });
        expect(firstObs.statuses?.get(childMismatch)).toEqual({
          threadId: childMismatch,
          status: "provenance_mismatch",
        });
        expect(firstObs.statuses?.get(childMissing)).toEqual({
          threadId: childMissing,
          status: "not_found",
        });

        // Verify callerSessionId was forwarded from the authenticated peer link session.
        const calls = yield* Ref.get(b.childStatusCallsRef);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.parentThreadId).toBe(parentThreadId);
        expect(calls[0]?.callerSessionId).toBeTruthy();

        // Update childIdle -> active and publish invalidation -> second observation arrives after pacing.
        yield* Ref.update(b.childStatusesRef, (map) => {
          const next = new Map(map);
          next.set(childIdle, {
            threadId: childIdle,
            status: "active",
            activity: ["pendingRequest"],
          });
          return next;
        });
        yield* PubSub.publish(b.childStatusInvalidations, childIdle);
        yield* TestClock.adjust("1 millis");
        yield* TestClock.adjust("300 millis");
        const suspendedObs = yield* Queue.take(observations);
        expect(suspendedObs.availability).toBe("incomplete");
        const secondObs = yield* Queue.take(observations);
        expect(secondObs.availability).toBe("complete");
        expect(secondObs.statuses?.get(childIdle)).toEqual({
          threadId: childIdle,
          status: "active",
          activity: ["pendingRequest"],
        });

        // Referenced provider-owner update wakes POST /child-status/v1 without any write to childThreadId.
        const referencedPt = ProviderThreadId.make("pt:remote-referenced-owner");
        yield* Ref.set(b.childReferencedProviderThreadIdsRef, [referencedPt]);
        yield* Ref.update(b.childStatusesRef, (map) => {
          const next = new Map(map);
          next.set(childIdle, {
            threadId: childIdle,
            status: "active",
            activity: ["background"],
          });
          return next;
        });
        yield* PubSub.publish(b.childStatusInvalidations, childIdle);
        yield* TestClock.adjust("1 millis");
        yield* TestClock.adjust("300 millis");
        expect((yield* Queue.take(observations)).availability).toBe("incomplete");
        const thirdObs = yield* Queue.take(observations);
        expect(thirdObs.availability).toBe("complete");
        expect(thirdObs.statuses?.get(childIdle)).toEqual({
          threadId: childIdle,
          status: "active",
          activity: ["background"],
        });

        yield* Ref.update(b.childStatusesRef, (map) => {
          const next = new Map(map);
          next.set(childIdle, { threadId: childIdle, status: "idle" });
          return next;
        });
        yield* PubSub.publish(b.childStatusInvalidations, referencedPt);
        yield* TestClock.adjust("1 millis");
        yield* TestClock.adjust("300 millis");
        expect((yield* Queue.take(observations)).availability).toBe("incomplete");
        const fourthObs = yield* Queue.take(observations);
        expect(fourthObs.availability).toBe("complete");
        expect(fourthObs.statuses?.get(childIdle)).toEqual({
          threadId: childIdle,
          status: "idle",
        });
        yield* Fiber.interrupt(watchFiber);

        // 2. Direct HTTP boundary checks on POST /child-status/v1:
        //    a) Raw body > 12 KiB is rejected with 413 payload_too_large BEFORE JSON parsing.
        const linkBearer = `Bearer ${(yield* a.links.resolve(box.environmentId)).token}`;
        const http = yield* HttpClient.HttpClient;
        const oversizedNotEvenJson = "{".repeat(PEER_THREAD_CHILD_STATUS_MAX_BODY_BYTES + 64);
        const tooLargeRes = yield* http.execute(
          HttpClientRequest.post(`${b.url}${PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE}`).pipe(
            HttpClientRequest.setHeaders({
              authorization: linkBearer,
              "content-type": "application/json",
            }),
            HttpClientRequest.bodyText(oversizedNotEvenJson, "application/json"),
          ),
        );
        expect(tooLargeRes.status).toBe(413);

        //    b) > 128 child IDs or duplicates are rejected with 400 invalid_request.
        const tooManyIdsBody = JSON.stringify({
          version: 1,
          parentEnvironmentId: laptop.environmentId,
          parentThreadId,
          childThreadIds: Array.from({ length: 129 }, (_, i) => `c${i}`),
        });
        const tooManyRes = yield* http.execute(
          HttpClientRequest.post(`${b.url}${PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE}`).pipe(
            HttpClientRequest.setHeaders({
              authorization: linkBearer,
              "content-type": "application/json",
            }),
            HttpClientRequest.bodyText(tooManyIdsBody, "application/json"),
          ),
        );
        expect(tooManyRes.status).toBe(400);

        // 3. Peer without linkThreadTasksReadV1 maps to availability "unsupported" in the observer.
        yield* Ref.set(
          b.descriptor,
          descriptorOf("environment-box", "Box", { linkThreadStream: true }),
        );
        const unsupportedObs = yield* observer
          .observeBatch({
            peerEnvironmentId: box.environmentId,
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            childThreadIds: [childActive],
          })
          .pipe(Stream.runHead);
        expect(unsupportedObs._tag === "Some" ? unsupportedObs.value.availability : null).toBe(
          "unsupported",
        );
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect(
  "cancels open Tasks relays on intermediary link loss and recovers child observers across offline, unlink, and re-link",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox;
        const a = yield* makeLaptop;
        const parentThreadId = ThreadId.make("thread:parent-recover");
        const childId = ThreadId.make("thread:child-recover");
        yield* Ref.set(
          b.childStatusesRef,
          new Map<ThreadId, PeerThreadChildStatusV1>([
            [childId, { threadId: childId, status: "active", activity: ["foreground"] }],
          ]),
        );

        // 1. Open Tasks relay, then disable Linked environments on intermediary -> stream cancels and closes origin.
        yield* linkTo(a.links, b, "read-only");
        const tasksFrames = yield* Queue.unbounded<ThreadTasksFrameV1>();
        const tasksExit = yield* Deferred.make<unknown>();
        const tasksFiber = yield* a.relay.subscribeTasks(input).pipe(
          Stream.runForEach((frame) => Queue.offer(tasksFrames, frame)),
          Effect.catch((err) => Deferred.succeed(tasksExit, err).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        expect((yield* Queue.take(tasksFrames)).kind).toBe("reset");
        expect((yield* Queue.take(tasksFrames)).kind).toBe("rows");
        expect((yield* Queue.take(tasksFrames)).kind).toBe("ready");

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const disabledErr = yield* Deferred.await(tasksExit);
        expect(disabledErr).toMatchObject({ reason: "disabled" });
        yield* Deferred.await(b.tasksClosed);
        yield* Fiber.interrupt(tasksFiber);

        // 2. Child observer starts while Linked environments is off -> emits offline -> re-enable recovers ->
        //    unlink cancels to offline -> re-link recovers on the SAME mounted observer & fixed child batch.
        const observerLayer = PeerThreadRelay.layerThreadTasksRemoteChildObserver.pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(PeerThreadRelay.PeerThreadRelay, a.relay),
              Layer.succeed(PeerLinks.PeerLinks, a.links),
            ),
          ),
        );
        const observerCtx = yield* Layer.build(observerLayer);
        const observer = Context.get(
          observerCtx,
          ThreadTasksService.ThreadTasksRemoteChildObserver,
        );

        const observations =
          yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
        const watchFiber = yield* observer
          .observeBatch({
            peerEnvironmentId: box.environmentId,
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            childThreadIds: [childId],
          })
          .pipe(
            Stream.runForEach((obs) => Queue.offer(observations, obs)),
            Effect.forkScoped,
          );

        const firstOffline = yield* Queue.take(observations);
        expect(firstOffline.availability).toBe("offline");

        // Re-enable Linked environments -> same observer must automatically connect and emit complete.
        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        const recovered = yield* Queue.take(observations);
        expect(recovered.availability).toBe("complete");
        expect(recovered.statuses?.get(childId)).toEqual({
          threadId: childId,
          status: "active",
          activity: ["foreground"],
        });

        // Unlink peer on intermediary -> open child-status relay must cancel to offline.
        yield* a.links.unlink(box.environmentId);
        const afterUnlink = yield* Queue.take(observations);
        expect(afterUnlink.availability).toBe("offline");

        // Re-link peer -> same observer must recover again with a fresh epoch.
        yield* linkTo(a.links, b, "read-only");
        const recoveredAgain = yield* Queue.take(observations);
        expect(recoveredAgain.availability).toBe("complete");
        expect(recoveredAgain.statuses?.get(childId)).toEqual({
          threadId: childId,
          status: "active",
          activity: ["foreground"],
        });

        // 3. Transient unreachable failure recovers with TestClock backoff on the same mounted
        //    observer, and unmounting closes the recovered connection cleanly.
        let transientAttempts = 0;
        const recoveredClosed = yield* Deferred.make<void>();
        const flakyRelay = PeerThreadRelay.PeerThreadRelay.of({
          ...a.relay,
          subscribeChildStatuses: (req) => {
            transientAttempts += 1;
            if (transientAttempts === 1) {
              return Stream.fail(
                new PeerLinkThreadReadError({
                  reason: "unreachable",
                  label: "Box",
                  message: "temporarily unreachable",
                }),
              );
            }
            return a.relay
              .subscribeChildStatuses(req)
              .pipe(Stream.ensuring(Deferred.succeed(recoveredClosed, undefined)));
          },
        });
        const flakyCtx = yield* Layer.build(
          PeerThreadRelay.layerThreadTasksRemoteChildObserver.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(PeerThreadRelay.PeerThreadRelay, flakyRelay),
                Layer.succeed(PeerLinks.PeerLinks, a.links),
              ),
            ),
          ),
        );
        const flakyObserver = Context.get(
          flakyCtx,
          ThreadTasksService.ThreadTasksRemoteChildObserver,
        );
        const flakyObs =
          yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
        const flakyFiber = yield* flakyObserver
          .observeBatch({
            peerEnvironmentId: box.environmentId,
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            childThreadIds: [childId],
          })
          .pipe(
            Stream.runForEach((obs) => Queue.offer(flakyObs, obs)),
            Effect.forkScoped,
          );
        expect((yield* Queue.take(flakyObs)).availability).toBe("offline");
        yield* TestClock.adjust("1 second");
        const recoveredAfterBackoff = yield* Queue.take(flakyObs);
        expect(recoveredAfterBackoff.availability).toBe("complete");
        expect(transientAttempts).toBe(2);
        yield* Fiber.interrupt(flakyFiber);
        yield* Deferred.await(recoveredClosed);

        yield* Fiber.interrupt(watchFiber);
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect(
  "rejects incomplete, out-of-order, or wrong-epoch peer child cuts and reopens with unverified retention",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* makeLaptop;
        const parentThreadId = ThreadId.make("thread:parent-strict");
        const c1 = ThreadId.make("thread:strict-c1");
        const c2 = ThreadId.make("thread:strict-c2");
        const epoch1 = "00000000-0000-4000-8000-000000000101" as ThreadTaskRequestId;
        const epoch2 = "00000000-0000-4000-8000-000000000102" as ThreadTaskRequestId;
        const epoch3 = "00000000-0000-4000-8000-000000000103" as ThreadTaskRequestId;

        let attempts = 0;
        const mockRelay = PeerThreadRelay.PeerThreadRelay.of({
          ...a.relay,
          subscribeChildStatuses: () =>
            Stream.suspend((): Stream.Stream<PeerThreadChildStatusFrameV1> => {
              attempts += 1;
              if (attempts === 1) {
                // QA probe: requested 2 children, delivered 1 at index 2 with ready finalChunkIndex 4.
                return Stream.fromIterable([
                  {
                    version: 1 as const,
                    epoch: epoch1,
                    revision: 1,
                    kind: "reset" as const,
                    totalCount: 1,
                  },
                  {
                    version: 1 as const,
                    epoch: epoch1,
                    revision: 1,
                    kind: "rows" as const,
                    index: 2,
                    children: [{ threadId: c1, status: "idle" as const }],
                  },
                  {
                    version: 1 as const,
                    epoch: epoch1,
                    revision: 1,
                    kind: "ready" as const,
                    totalCount: 1,
                    finalChunkIndex: 4,
                  },
                ]).pipe(Stream.concat(Stream.never));
              }
              if (attempts === 2) {
                // Valid rev 1, then mid-transfer reset interruption on rev 2.
                return Stream.fromIterable([
                  {
                    version: 1 as const,
                    epoch: epoch2,
                    revision: 1,
                    kind: "reset" as const,
                    totalCount: 2,
                  },
                  {
                    version: 1 as const,
                    epoch: epoch2,
                    revision: 1,
                    kind: "rows" as const,
                    index: 0,
                    children: [
                      {
                        threadId: c1,
                        status: "active" as const,
                        activity: ["foreground" as const],
                      },
                      { threadId: c2, status: "idle" as const },
                    ],
                  },
                  {
                    version: 1 as const,
                    epoch: epoch2,
                    revision: 1,
                    kind: "ready" as const,
                    totalCount: 2,
                    finalChunkIndex: 0,
                  },
                  {
                    version: 1 as const,
                    epoch: epoch2,
                    revision: 2,
                    kind: "reset" as const,
                    totalCount: 2,
                  },
                  {
                    version: 1 as const,
                    epoch: epoch2,
                    revision: 3,
                    kind: "reset" as const,
                    totalCount: 2,
                  },
                ]).pipe(Stream.concat(Stream.never));
              }
              return Stream.fromIterable([
                {
                  version: 1 as const,
                  epoch: epoch3,
                  revision: 1,
                  kind: "reset" as const,
                  totalCount: 2,
                },
                {
                  version: 1 as const,
                  epoch: epoch3,
                  revision: 1,
                  kind: "rows" as const,
                  index: 0,
                  children: [
                    { threadId: c1, status: "idle" as const },
                    { threadId: c2, status: "idle" as const },
                  ],
                },
                {
                  version: 1 as const,
                  epoch: epoch3,
                  revision: 1,
                  kind: "ready" as const,
                  totalCount: 2,
                  finalChunkIndex: 0,
                },
              ]).pipe(Stream.concat(Stream.never));
            }),
        });

        const observerCtx = yield* Layer.build(
          PeerThreadRelay.layerThreadTasksRemoteChildObserver.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(PeerThreadRelay.PeerThreadRelay, mockRelay),
                Layer.succeed(PeerLinks.PeerLinks, a.links),
              ),
            ),
          ),
        );
        const observer = Context.get(
          observerCtx,
          ThreadTasksService.ThreadTasksRemoteChildObserver,
        );

        const obsQueue =
          yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
        const fiber = yield* observer
          .observeBatch({
            peerEnvironmentId: box.environmentId,
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            childThreadIds: [c1, c2],
          })
          .pipe(
            Stream.runForEach((obs) => Queue.offer(obsQueue, obs)),
            Effect.forkScoped,
          );

        // Attempt 1 invalid cut must emit incomplete (never complete) and reopen.
        const first = yield* Queue.take(obsQueue);
        expect(first.availability).toBe("incomplete");

        yield* TestClock.adjust("1 second");
        const second = yield* Queue.take(obsQueue);
        expect(second.availability).toBe("complete");
        expect(second.statuses?.get(c1)?.status).toBe("active");

        // Mid-transfer reset on rev 2 must mark incomplete while keeping prior statuses only as unverified.
        const interrupted = yield* Queue.take(obsQueue);
        expect(interrupted.availability).toBe("incomplete");
        expect(interrupted.statuses?.get(c1)?.status).toBe("active");

        yield* TestClock.adjust("1 second");
        const third = yield* Queue.take(obsQueue);
        expect(third.availability).toBe("complete");
        expect(third.statuses?.get(c1)?.status).toBe("idle");
        expect(attempts).toBe(3);

        yield* Fiber.interrupt(fiber);
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect("scopes peer grant watchers by environment and ignores unrelated settings changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const otherEnv = descriptorOf("env-other-peer", "OtherPeer", {
        linkThreadStream: true,
        linkThreadTasksReadV1: true,
      });
      const otherHttpCtx = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const otherPeer = yield* servePeer(otherEnv, Layer.empty, Layer.empty).pipe(
        Effect.provide(otherHttpCtx),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");

      let boxLinkLookups = 0;
      const countedLinks = PeerLinks.PeerLinks.of({
        ...a.links,
        get: (envId) =>
          Effect.sync(() => {
            if (envId === box.environmentId) boxLinkLookups += 1;
          }).pipe(Effect.andThen(a.links.get(envId))),
      });
      const relayCtx = yield* Layer.build(
        PeerThreadRelay.layer.pipe(
          Layer.provide(Layer.succeed(PeerLinks.PeerLinks, countedLinks)),
          Layer.provide(FetchHttpClient.layer),
        ),
      );
      const relay = Context.get(relayCtx, PeerThreadRelay.PeerThreadRelay);

      const frames = yield* Queue.unbounded<ThreadTasksFrameV1>();
      const tasksExit = yield* Deferred.make<unknown>();
      const fiber = yield* relay.subscribeTasks(input).pipe(
        Stream.runForEach((frame) => Queue.offer(frames, frame)),
        Effect.catch((err) => Deferred.succeed(tasksExit, err).pipe(Effect.asVoid)),
        Effect.forkScoped,
      );
      expect((yield* Queue.take(frames)).kind).toBe("reset");
      expect((yield* Queue.take(frames)).kind).toBe("rows");
      expect((yield* Queue.take(frames)).kind).toBe("ready");

      const lookupsAfterOpen = boxLinkLookups;

      // 1. An unrelated server setting change must NOT wake box's grant watcher or query SQLite.
      yield* a.settings.updateSettings({ defaultThreadEnvMode: "worktree" });
      // 2. Linking and unlinking an UNRELATED peer must NOT wake box's grant watcher or query SQLite.
      yield* linkTo(a.links, otherPeer, "read-only");
      yield* a.links.unlink(otherEnv.environmentId);

      // 3. Downstream barrier: toggling Linked environments off cancels box's stream on the same
      //    grant-watch channel without querying box's row (enabled check exits early).
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(yield* Deferred.await(tasksExit)).toMatchObject({ reason: "disabled" });
      yield* Deferred.await(b.tasksClosed);

      expect(boxLinkLookups).toBe(lookupsAfterOpen);
      yield* Fiber.interrupt(fiber);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect(
  "recovers child observer from origin-only linked_environments_off and pre-delivery local re-enable while keeping revoked links gated on fresh local grants",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox;
        const a = yield* makeLaptop;
        const parentThreadId = ThreadId.make("thread:parent-point9");
        const childId = ThreadId.make("thread:child-point9");
        yield* Ref.set(
          b.childStatusesRef,
          new Map<ThreadId, PeerThreadChildStatusV1>([
            [childId, { threadId: childId, status: "active", activity: ["foreground"] }],
          ]),
        );
        yield* linkTo(a.links, b, "read-only");

        const observerCtx = yield* Layer.build(
          PeerThreadRelay.layerThreadTasksRemoteChildObserver.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(PeerThreadRelay.PeerThreadRelay, a.relay),
                Layer.succeed(PeerLinks.PeerLinks, a.links),
              ),
            ),
          ),
        );
        const observer = Context.get(
          observerCtx,
          ThreadTasksService.ThreadTasksRemoteChildObserver,
        );

        // 1. Origin turns Linked environments OFF while intermediary stays ON.
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const obs1 = yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
        const fiber1 = yield* observer
          .observeBatch({
            peerEnvironmentId: box.environmentId,
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            childThreadIds: [childId],
          })
          .pipe(
            Stream.runForEach((obs) => Queue.offer(obs1, obs)),
            Effect.forkScoped,
          );

        const originOffObs = yield* Queue.take(obs1);
        expect(originOffObs.availability).toBe("offline");

        // Origin turns Linked environments back ON -> bounded backoff retry MUST recover!
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* TestClock.adjust("1 second");
        const originBackObs = yield* Queue.take(obs1);
        expect(originBackObs.availability).toBe("complete");
        expect(originBackObs.statuses?.get(childId)?.status).toBe("active");
        yield* Fiber.interrupt(fiber1);

        // 2. Permanent revocation (not linked_environments_off) stays permission_denied and does NOT poll on timer.
        const sessions = yield* b.linkedSessions;
        for (const s of sessions) {
          yield* b.auth.revokeSession(s.sessionId);
        }
        const obs2 = yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
        const fiber2 = yield* observer
          .observeBatch({
            peerEnvironmentId: box.environmentId,
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            childThreadIds: [childId],
          })
          .pipe(
            Stream.runForEach((obs) => Queue.offer(obs2, obs)),
            Effect.forkScoped,
          );
        const revokedObs = yield* Queue.take(obs2);
        expect(revokedObs.availability).toBe("permission_denied");
        const callsBeforeTimer = (yield* Ref.get(b.childStatusCallsRef)).length;
        yield* TestClock.adjust("60 seconds");
        expect((yield* Ref.get(b.childStatusCallsRef)).length).toBe(callsBeforeTimer);
        expect((yield* Queue.clear(obs2)).length).toBe(0);
        // Fresh local re-link recovers immediately.
        yield* linkTo(a.links, b, "read-only");
        const relinkedObs = yield* Queue.take(obs2);
        expect(relinkedObs.availability).toBe("complete");
        yield* Fiber.interrupt(fiber2);

        // 3. Pre-delivery local re-enable: intermediary re-enables BEFORE waitNext begins (during first offline delivery).
        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const obs3 = yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
        let toggledDuringDelivery = false;
        const fiber3 = yield* observer
          .observeBatch({
            peerEnvironmentId: box.environmentId,
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            childThreadIds: [childId],
          })
          .pipe(
            Stream.mapEffect((obs) =>
              Effect.gen(function* () {
                if (!toggledDuringDelivery && obs.availability === "offline") {
                  toggledDuringDelivery = true;
                  yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: true });
                }
                yield* Queue.offer(obs3, obs);
              }),
            ),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const preDeliveryOffline = yield* Queue.take(obs3);
        expect(preDeliveryOffline.availability).toBe("offline");
        const preDeliveryRecovered = yield* Queue.take(obs3);
        expect(preDeliveryRecovered.availability).toBe("complete");
        yield* Fiber.interrupt(fiber3);
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

const inProcessChildObserver = (
  linksLayer: Layer.Layer<PeerLinks.PeerLinks>,
  http: HttpClient.HttpClient,
) =>
  Layer.build(
    PeerThreadRelay.layerThreadTasksRemoteChildObserver.pipe(
      Layer.provide(
        Layer.merge(
          linksLayer,
          PeerThreadRelay.layer.pipe(
            Layer.provide(Layer.merge(linksLayer, Layer.succeed(HttpClient.HttpClient, http))),
          ),
        ),
      ),
    ),
  ).pipe(
    Effect.map((context) =>
      Context.get(context, ThreadTasksService.ThreadTasksRemoteChildObserver),
    ),
  );

it.effect(
  "reopens immediately when an old grant refuses the already replaced child-status attempt",
  () =>
    Effect.gen(function* () {
      const peerEnvironmentId = EnvironmentId.make("environment-replaced-peer");
      const childId = ThreadId.make("thread:replaced-grant-child");
      const requestEntered = yield* Deferred.make<void>();
      const releaseRefusal = yield* Deferred.make<void>();
      const replacementObserved = yield* Deferred.make<void>();
      const grantChanges = yield* Queue.unbounded<void>();
      const linkedAt = yield* DateTime.now;
      const link = {
        environmentId: peerEnvironmentId,
        label: "Replacement peer",
        urls: ["http://127.0.0.1:1"],
        access: "read-only",
        linkedAt,
        expiresAt: DateTime.add(linkedAt, { days: 1 }),
        lastReachedAt: null,
        lastError: null,
      } as const;
      let activeGrant = "fixture-original";
      const linksLayer = Layer.mock(PeerLinks.PeerLinks)({
        enabled: Effect.succeed(true),
        get: () => Effect.succeedSome(link),
        grantGeneration: () => Effect.sync(() => activeGrant),
        resolve: (_environmentId, onGrantRead) =>
          Effect.sync(() => {
            onGrantRead?.(activeGrant);
            return {
              link,
              url: link.urls[0],
              token: activeGrant,
              capabilities: { repositoryIdentity: true, linkThreadTasksReadV1: true },
            };
          }),
        watchGrantChanges: () =>
          Stream.fromQueue(grantChanges).pipe(
            Stream.take(1),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(replacementObserved, undefined)).pipe(
                Stream.drain,
              ),
            ),
            Stream.concat(Stream.never),
          ),
        recordOutcome: () => Effect.void,
      });
      let attempts = 0;
      const epoch = "00000000-0000-4000-8000-000000000301";
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          attempts += 1;
          if (attempts === 1) {
            yield* Deferred.succeed(requestEntered, undefined);
            yield* Deferred.await(releaseRefusal);
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: "link_session_required" }, { status: 403 }),
            );
          }
          const content = [
            { version: 1, epoch, revision: 1, kind: "reset", totalCount: 1 },
            {
              version: 1,
              epoch,
              revision: 1,
              kind: "rows",
              index: 0,
              children: [{ threadId: childId, status: "idle" }],
            },
            { version: 1, epoch, revision: 1, kind: "ready", totalCount: 1, finalChunkIndex: 0 },
          ]
            .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
            .join("");
          const body = yield* Stream.toReadableStreamEffect(
            Stream.succeed(content).pipe(Stream.concat(Stream.never), Stream.encodeText),
          );
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, { headers: { "content-type": "text/event-stream" } }),
          );
        }),
      );
      const observer = yield* inProcessChildObserver(linksLayer, http);
      const observations =
        yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
      yield* observer
        .observeBatch({
          peerEnvironmentId,
          parentEnvironmentId: laptop.environmentId,
          parentThreadId: ThreadId.make("thread:replaced-grant-parent"),
          childThreadIds: [childId],
        })
        .pipe(
          Stream.runForEach((obs) => Queue.offer(observations, obs)),
          Effect.forkScoped,
        );
      yield* Deferred.await(requestEntered);
      activeGrant = "fixture-replacement";
      yield* Queue.offer(grantChanges, undefined);
      yield* Deferred.await(replacementObserved);
      yield* Deferred.succeed(releaseRefusal, undefined);
      expect((yield* Queue.take(observations)).availability).toBe("permission_denied");
      yield* TestClock.adjust("0 millis");
      expect(attempts).toBe(2);
      expect(yield* Queue.take(observations)).toMatchObject({
        availability: "complete",
        statuses: new Map([[childId, { threadId: childId, status: "idle" }]]),
      });
    }),
);

it.effect(
  "suspends verification immediately on a partial new peer revision and times out stalled cuts despite SSE heartbeats",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:parent-point10");
        const c1 = ThreadId.make("thread:child-point10-1");
        const epoch1 = "00000000-0000-4000-8000-000000000201" as ThreadTaskRequestId;
        const epoch2 = "00000000-0000-4000-8000-000000000202" as ThreadTaskRequestId;
        let attempts = 0;

        const stallingPeer = yield* servePeer(
          descriptorOf("environment-stalling-peer", "StallingBox", {
            linkThreadStream: true,
            linkThreadTasksReadV1: true,
          }),
          Layer.empty,
          HttpRouter.add(
            "POST",
            PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE,
            Effect.sync(() => {
              attempts += 1;
              if (attempts === 1) {
                const rev1AndPartialRev2 = [
                  `data: ${JSON.stringify({ version: 1, epoch: epoch1, revision: 1, kind: "reset", totalCount: 1 })}\n\n`,
                  `data: ${JSON.stringify({ version: 1, epoch: epoch1, revision: 1, kind: "rows", index: 0, children: [{ threadId: c1, status: "idle" }] })}\n\n`,
                  `data: ${JSON.stringify({ version: 1, epoch: epoch1, revision: 1, kind: "ready", totalCount: 1, finalChunkIndex: 0 })}\n\n`,
                  `data: ${JSON.stringify({ version: 1, epoch: epoch1, revision: 2, kind: "reset", totalCount: 1 })}\n\n`,
                ];
                // Keep sending SSE comment heartbeats every 5 seconds while rev 2 never finishes.
                const heartbeats = Stream.fromEffect(
                  Effect.sleep(Duration.seconds(5)).pipe(Effect.as(": ping\n\n")),
                ).pipe(Stream.forever);
                return HttpServerResponse.stream(
                  Stream.fromIterable(rev1AndPartialRev2).pipe(
                    Stream.concat(heartbeats),
                    Stream.encodeText,
                  ),
                  { contentType: "text/event-stream" },
                );
              }
              const recovered = [
                `data: ${JSON.stringify({ version: 1, epoch: epoch2, revision: 1, kind: "reset", totalCount: 1 })}\n\n`,
                `data: ${JSON.stringify({ version: 1, epoch: epoch2, revision: 1, kind: "rows", index: 0, children: [{ threadId: c1, status: "active", activity: ["foreground"] }] })}\n\n`,
                `data: ${JSON.stringify({ version: 1, epoch: epoch2, revision: 1, kind: "ready", totalCount: 1, finalChunkIndex: 0 })}\n\n`,
              ];
              return HttpServerResponse.stream(
                Stream.fromIterable(recovered).pipe(Stream.concat(Stream.never), Stream.encodeText),
                { contentType: "text/event-stream" },
              );
            }),
          ),
        );

        const a = yield* makeLaptop;
        yield* linkTo(a.links, stallingPeer, "read-only");
        const observerCtx = yield* Layer.build(
          PeerThreadRelay.layerThreadTasksRemoteChildObserver.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(PeerThreadRelay.PeerThreadRelay, a.relay),
                Layer.succeed(PeerLinks.PeerLinks, a.links),
              ),
            ),
          ),
        );
        const observer = Context.get(
          observerCtx,
          ThreadTasksService.ThreadTasksRemoteChildObserver,
        );

        const obsQueue =
          yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
        const fiber = yield* observer
          .observeBatch({
            peerEnvironmentId: EnvironmentId.make("environment-stalling-peer"),
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            childThreadIds: [c1],
          })
          .pipe(
            Stream.runForEach((obs) => Queue.offer(obsQueue, obs)),
            Effect.forkScoped,
          );

        // 1. Rev 1 commits complete (idle).
        const rev1Obs = yield* Queue.take(obsQueue);
        expect(rev1Obs.availability).toBe("complete");
        expect(rev1Obs.statuses?.get(c1)?.status).toBe("idle");

        // 2. Partial rev 2 reset MUST immediately suspend verification (incomplete) BEFORE any timeout!
        const suspendedObs = yield* Queue.take(obsQueue);
        expect(suspendedObs.availability).toBe("incomplete");
        expect(suspendedObs.statuses?.get(c1)?.status).toBe("idle");

        // 3. Advance TestClock across SSE heartbeats (5s each) past the cut-progress timeout + 1s retry backoff.
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("1 second");

        // 4. Stalled cut MUST have timed out despite heartbeats and reopened into attempt 2 (complete, active).
        const recoveredObs = yield* Queue.take(obsQueue);
        expect(recoveredObs.availability).toBe("complete");
        expect(recoveredObs.statuses?.get(c1)?.status).toBe("active");
        expect(attempts).toBe(2);

        yield* Fiber.interrupt(fiber);
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect(
  "times out a heartbeat-only initial child cut and keeps the recovered complete cut open",
  () =>
    Effect.gen(function* () {
      const peerEnvironmentId = EnvironmentId.make("environment-heartbeat-only-peer");
      const childId = ThreadId.make("thread:heartbeat-only-child");
      const linkedAt = yield* DateTime.now;
      const link = {
        environmentId: peerEnvironmentId,
        label: "Heartbeat peer",
        urls: ["http://127.0.0.1:1"],
        access: "read-only",
        linkedAt,
        expiresAt: DateTime.add(linkedAt, { days: 1 }),
        lastReachedAt: null,
        lastError: null,
      } as const;
      const linksLayer = Layer.mock(PeerLinks.PeerLinks)({
        enabled: Effect.succeed(true),
        get: () => Effect.succeedSome(link),
        grantGeneration: () => Effect.succeed("heartbeat-fixture"),
        resolve: () =>
          Effect.succeed({
            link,
            url: link.urls[0],
            token: "heartbeat-fixture",
            capabilities: { repositoryIdentity: true, linkThreadTasksReadV1: true },
          }),
        watchGrantChanges: () => Stream.never,
        recordOutcome: () => Effect.void,
      });
      const writeHeartbeat = yield* Queue.unbounded<void>();
      const readHeartbeat = yield* Queue.unbounded<void>();
      const heartbeat = ": ping\n\n";
      const heartbeats = Stream.fromQueue(writeHeartbeat).pipe(
        Stream.tap(() => Queue.offer(readHeartbeat, undefined)),
        Stream.as(heartbeat),
      );
      const frames = framePeerChildStatuses({
        epoch: "00000000-0000-4000-8000-000000000401" as ThreadTaskRequestId,
        revision: 1,
        statuses: [{ threadId: childId, status: "idle" }],
      }).map((frame) => `data: ${JSON.stringify(frame)}\n\n`);
      let attempts = 0;
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          attempts += 1;
          const body = yield* Stream.toReadableStreamEffect(
            (attempts === 1
              ? heartbeats
              : Stream.fromIterable(frames).pipe(Stream.concat(heartbeats))
            ).pipe(Stream.encodeText),
          );
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, { headers: { "content-type": "text/event-stream" } }),
          );
        }),
      );
      const observer = yield* inProcessChildObserver(linksLayer, http);
      const observations =
        yield* Queue.unbounded<ThreadTasksService.RemotePeerChildBatchObservation>();
      yield* observer
        .observeBatch({
          peerEnvironmentId,
          parentEnvironmentId: laptop.environmentId,
          parentThreadId: ThreadId.make("thread:heartbeat-only-parent"),
          childThreadIds: [childId],
        })
        .pipe(
          Stream.runForEach((obs) => Queue.offer(observations, obs)),
          Effect.forkScoped,
        );
      const sendHeartbeat = Queue.offer(writeHeartbeat, undefined).pipe(
        Effect.andThen(Queue.take(readHeartbeat)),
      );
      yield* sendHeartbeat;
      yield* TestClock.adjust("5 seconds");
      yield* sendHeartbeat;
      yield* TestClock.adjust("5 seconds");
      yield* sendHeartbeat;
      yield* TestClock.adjust("5 seconds");
      yield* TestClock.adjust("1 second");
      expect(attempts).toBe(2);
      expect((yield* Queue.take(observations)).availability).toBe("incomplete");
      expect(yield* Queue.take(observations)).toMatchObject({
        availability: "complete",
        statuses: new Map([[childId, { threadId: childId, status: "idle" }]]),
      });

      yield* TestClock.adjust("10 seconds");
      yield* sendHeartbeat;
      yield* TestClock.adjust("10 seconds");
      expect(attempts).toBe(2);
      expect(yield* Queue.clear(observations)).toEqual([]);
    }),
);
