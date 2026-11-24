import { it as effectIt } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetNativeChildWorkInput,
  PeerLinkThreadReadError,
  SubscribeThreadTasksInputV1,
  ThreadId,
  ThreadTaskStopPageV1,
  ThreadTasksError,
  ThreadTasksFrameV1,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Atom, AtomRegistry } from "effect/reactivity";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type RuntimeConnectionTarget,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createThreadTasksSubscriptionAtomFamily,
  followThreadTasksStream,
  initialThreadTasksState,
  mapThreadTasksStreamError,
  reduceThreadTasks,
  selectThreadTaskAction,
  selectThreadTasks,
  type ThreadTasksCapabilities,
} from "./threadTasks.ts";
import {
  threadTasksFixtureKeys as keys,
  threadTasksFixtures as fixtures,
  threadTaskStopReceiptFixtures,
} from "./threadTasks.test-fixtures.ts";

const encodeFrame = Schema.encodeSync(ThreadTasksFrameV1);
const decodeFrame = Schema.decodeSync(ThreadTasksFrameV1);
const decodeFrameUnknownExit = Schema.decodeUnknownExit(ThreadTasksFrameV1);
const encodePage = Schema.encodeSync(ThreadTaskStopPageV1);
const decodePage = Schema.decodeSync(ThreadTaskStopPageV1);
const decodeSubscription = Schema.decodeSync(SubscribeThreadTasksInputV1);
const decodeNativeChildWorkInput = Schema.decodeSync(OrchestrationV2GetNativeChildWorkInput);
const local = fixtures.local;

const open = (fixture = local, connectionId = "first") =>
  reduceThreadTasks(initialThreadTasksState, {
    kind: "connect",
    connectionId,
    owner: fixture.owner,
    mode: fixture.mode,
  });

const frame = (
  state: ReturnType<typeof reduceThreadTasks>,
  value: ThreadTasksFrameV1,
  connectionId = "first",
) => reduceThreadTasks(state, { kind: "frame", frame: value, connectionId });

const read = (fixture = local) =>
  fixture.frames.reduce(
    (state, value) => frame(state, decodeFrame(encodeFrame(value))),
    open(fixture),
  );

describe("Thread Tasks cuts", () => {
  it("uses a complete cut and joins only the matching owner and collection", () => {
    const partial = local.frames.slice(0, -1).reduce((state, value) => frame(state, value), open());
    expect(selectThreadTasks(partial)).toMatchObject({ status: "receiving", rowCount: 0 });
    expect(selectThreadTaskAction(partial, keys.held)).toBeNull();
    const state = read();
    const view = selectThreadTasks(state);
    expect(view.status).toBe("ready");
    expect(view.childrenByParent.get(keys.run)?.map((row) => row.key)).toEqual([keys.blocking]);
    expect(view.childrenByParent.get(keys.child)?.map((row) => row.key)).toEqual([keys.delegate]);
    expect(view.rows.map((row) => row.key)).toContain(keys.unrelatedRequest);
    expect(view.sources.get(keys.child)?.availability).toBe("offline");
    expect(view.rows.find((row) => row.key === keys.child)?.kind).toBe("child");
    expect(view.receipts.size).toBe(2);
    expect(selectThreadTaskAction(state, keys.held)?.selection).toMatchObject({
      action: "removeQueued",
    });
    expect(selectThreadTaskAction(state, keys.unknown)).toBeNull();
    const nativeChild = view.rows.find((row) => row.key === keys.nativeChild);
    const ompNativeChild = view.rows.find((row) => row.key === keys.ompNativeChild);
    expect(nativeChild?.kind === "native" && "disposesNestedWork" in nativeChild).toBe(false);
    expect(ompNativeChild?.kind === "native" ? ompNativeChild.disposesNestedWork : undefined).toBe(
      true,
    );
  });

  it("matches delivery order while preserving the relative order of moved and held messages", () => {
    const view = selectThreadTasks(read());
    expect(view.rows.filter((row) => row.kind === "queue").map((row) => row.key)).toEqual([
      keys.earlyWake,
      keys.held,
      keys.human,
      keys.lateWake,
    ]);
    expect(view.stopAll?.queuePolicy).toBe("hold");
  });

  it("publishes removals and receipt updates together and reuses equal row references", () => {
    const ready = read();
    const previous = selectThreadTasks(ready);
    const row = previous.rows.find((item) => item.key === keys.run)!;
    const receipt = [...previous.receipts.values()][0]!;
    const { version, epoch, revision } = local.frames[0]!;
    const header = { version, epoch, revision: revision + 1 };
    const patch = frame(ready, {
      ...header,
      kind: "patch",
      baseRevision: revision,
      index: 0,
      removes: [{ kind: "row", key: keys.child }],
      upserts: [
        { kind: "row", row: { ...row } },
        { kind: "receipt", receipt: { ...receipt, revision: receipt.revision + 1 } },
      ],
    });
    expect(selectThreadTasks(patch).stale).toBe(true);
    expect(selectThreadTasks(patch).receipts.get(receipt.operationId)).toBe(receipt);
    expect(selectThreadTaskAction(patch, keys.held)).toBeNull();
    const complete = frame(patch, {
      ...header,
      kind: "ready",
      finalChunkIndex: 0,
      totalCount: previous.rowCount - 1,
    });
    const result = selectThreadTasks(complete);
    expect(result.rows.map((item) => item.key)).not.toContain(keys.child);
    expect(result.sources.has(keys.child)).toBe(true);
    expect(result.rows.find((item) => item.key === keys.run)).toBe(row);
    expect(result.receipts.get(receipt.operationId)?.revision).toBe(receipt.revision + 1);
  });

  it("suspends retained controls during reconnect and ignores callbacks from the old connection", () => {
    const before = read();
    const reconnect = reduceThreadTasks(before, {
      kind: "connect",
      owner: local.owner,
      mode: "direct",
      connectionId: "second",
      retainCut: true,
    });
    expect(selectThreadTasks(reconnect).stale).toBe(true);
    expect(selectThreadTasks(reconnect).rowCount).toBe(selectThreadTasks(before).rowCount);
    expect(selectThreadTaskAction(reconnect, keys.held)).toBeNull();
    expect(frame(reconnect, local.frames.at(-1)!)).toBe(reconnect);
    const idle = fixtures.idle.frames.reduce(
      (state, value) => frame(state, value, "second"),
      reconnect,
    );
    expect(selectThreadTasks(idle)).toMatchObject({
      status: "ready",
      rowCount: 0,
      complete: true,
      stale: false,
    });
  });

  it.each(["chunk gap", "wrong total", "wrong base", "auth loss", "different owner"] as const)(
    "does not leave a usable action after %s",
    (failure) => {
      const before = read();
      const { version, epoch, revision } = local.frames[0]!;
      let state = before;
      if (failure === "auth loss") {
        state = reduceThreadTasks(before, {
          kind: "unavailable",
          connectionId: "first",
          reason: "permission_denied",
        });
      } else if (failure === "different owner") {
        state = reduceThreadTasks(before, {
          kind: "connect",
          connectionId: "second",
          owner: fixtures.linked.owner,
          mode: "direct",
          retainCut: true,
        });
      } else {
        const patch = {
          version,
          epoch,
          kind: "patch",
          revision: revision + 1,
          baseRevision: revision,
          index: 0,
          upserts: [],
          removes: [],
        } as const;
        state = frame(
          before,
          failure === "chunk gap"
            ? { ...patch, index: 1 }
            : failure === "wrong base"
              ? { ...patch, baseRevision: revision - 1 }
              : patch,
        );
        if (failure === "wrong total")
          state = frame(state, {
            version,
            epoch,
            kind: "ready",
            revision: revision + 1,
            finalChunkIndex: 0,
            totalCount: 0,
          });
        expect(selectThreadTasks(state).status).toBe("unavailable");
        expect(selectThreadTasks(state).complete).toBe(false);
      }
      expect(selectThreadTaskAction(state, keys.held)).toBeNull();
      expect(selectThreadTasks(state).stopAll).toBeNull();
      if (failure === "auth loss" || failure === "different owner") {
        expect(selectThreadTasks(state).rowCount).toBe(0);
      }
    },
  );

  it("keeps linked, Team Host and targeted fixture capabilities separate", () => {
    expect(selectThreadTaskAction(read(fixtures.linked), keys.held)).toBeNull();
    expect(selectThreadTasks(read(fixtures.linked)).complete).toBe(false);
    const team = selectThreadTasks(read(fixtures.teamHost));
    expect(team.rows.some((row) => row.kind === "schedule")).toBe(false);
    expect(team.stopAll?.queuePolicy).toBe("hold");
    expect(team.complete).toBe(false);
    const targeted = read(fixtures.targeted);
    expect(selectThreadTaskAction(targeted, keys.held)).not.toBeNull();
    expect(selectThreadTaskAction(targeted, keys.nativeChild)).toBeNull();
    const target = decodeSubscription({
      threadId: fixtures.targeted.owner.threadId,
      targets: [{ kind: "subagent", taskId: "native-child" }],
    });
    const nonOmp = selectThreadTasks(targeted).rows.find((row) => row.key === keys.nativeChild);
    expect(nonOmp).toMatchObject({
      subagent: target.targets?.[0],
      control: { kind: "readOnly", reason: "provider_unsupported" },
    });
    expect(nonOmp).not.toHaveProperty("navigation");
    expect(selectThreadTasks(targeted).stopAll).toBeNull();
  });

  it.each([
    { audience: "ordinary direct", fixture: local },
    { audience: "Team Host trusted operator", fixture: fixtures.teamHost },
  ])("offers a read-only OMP inspection for $audience without an exact Stop", ({ fixture }) => {
    const state = read(fixture);
    const child = selectThreadTasks(state).rows.find(
      (row) =>
        row.kind === "native" &&
        row.control.kind === "readOnly" &&
        row.navigation?.kind === "subagent",
    );
    const navigation = child?.navigation;
    const input = decodeNativeChildWorkInput({
      threadId: fixture.owner.threadId,
      ...(navigation?.kind === "subagent" ? { subagentId: navigation.taskId } : {}),
    });
    expect(input).toEqual({ threadId: "thread", subagentId: "omp-read-only-child" });
    expect(selectThreadTaskAction(state, child!.key)).toBeNull();
    expect(selectThreadTaskAction(state, keys.ompNativeChild)?.selection.action).toBe(
      "stopNativeChild",
    );
  });

  it.each([
    { audience: "linked", fixture: fixtures.linked },
    { audience: "Team Host viewer", fixture: fixtures.teamHostViewer },
  ])("keeps OMP child identity without an unsupported inspection for $audience", ({ fixture }) => {
    const rows = selectThreadTasks(read(fixture)).rows;
    expect(rows.some((row) => row.navigation?.kind === "subagent")).toBe(false);
    expect(rows).toContainEqual(
      expect.objectContaining({
        kind: "native",
        subagent: { kind: "subagent", taskId: "omp-read-only-child" },
        control: { kind: "readOnly", reason: "read_only" },
      }),
    );
  });

  it("retains stale and unsupported typed outcomes after their inventory rows are gone", () => {
    const receiptPage = decodePage(encodePage(threadTaskStopReceiptFixtures.targets));
    expect(receiptPage.kind).toBe("targets");
    if (receiptPage.kind !== "targets") return;
    expect(receiptPage.targets.map(({ outcome }) => outcome)).toEqual([
      { state: "refused", reason: "stale_generation" },
      { state: "unsupported", reason: "provider_unsupported" },
    ]);
  });

  effectIt.effect(
    "maps typed RPC/peer stream errors and drops prior data when access narrows",
    () =>
      Effect.gen(function* () {
        expect(
          mapThreadTasksStreamError(
            new EnvironmentAuthorizationError({
              message: "denied",
              requiredScope: "orchestration:read",
            }),
          ),
        ).toBe("permission_denied");
        expect(
          mapThreadTasksStreamError(new ThreadTasksError({ reason: "thread_not_found" })),
        ).toBe("not_found");
        expect(mapThreadTasksStreamError(new ThreadTasksError({ reason: "incompatible" }))).toBe(
          "unsupported",
        );
        expect(
          mapThreadTasksStreamError(
            new PeerLinkThreadReadError({ reason: "expired", label: "Box", message: "expired" }),
          ),
        ).toBe("expired");
        expect(
          mapThreadTasksStreamError(
            new PeerLinkThreadReadError({ reason: "rejected", label: "Box", message: "rejected" }),
          ),
        ).toBe("permission_denied");

        // Reconnect on same route with offline failure retains stale cut; access narrowing drops it.
        const initialReady = read();
        const afterOffline = yield* followThreadTasksStream({
          owner: local.owner,
          mode: "direct",
          connectionId: "conn-2",
          initialState: initialReady,
          retainCut: true,
          frames: Stream.fail(
            new PeerLinkThreadReadError({ reason: "unreachable", label: "Box", message: "down" }),
          ),
        }).pipe(Stream.runLast);
        expect(afterOffline._tag).toBe("Some");
        if (afterOffline._tag === "Some") {
          const view = selectThreadTasks(afterOffline.value);
          expect(view.status).toBe("unavailable");
          expect(view.reason).toBe("offline");
          expect(view.stale).toBe(true);
          expect(view.rowCount).toBe(selectThreadTasks(initialReady).rowCount);
          expect(selectThreadTaskAction(afterOffline.value, keys.held)).toBeNull();
        }

        const afterAuthLoss = yield* followThreadTasksStream({
          owner: local.owner,
          mode: "direct",
          connectionId: "conn-3",
          initialState: initialReady,
          retainCut: true,
          frames: Stream.fail(
            new EnvironmentAuthorizationError({
              message: "revoked",
              requiredScope: "orchestration:read",
            }),
          ),
        }).pipe(Stream.runLast);
        expect(afterAuthLoss._tag).toBe("Some");
        if (afterAuthLoss._tag === "Some") {
          const view = selectThreadTasks(afterAuthLoss.value);
          expect(view.status).toBe("unavailable");
          expect(view.reason).toBe("permission_denied");
          expect(view.rowCount).toBe(0);
        }
      }),
  );

  effectIt.effect(
    "gates opt-in Tasks subscriptions on capabilities before subscribing and tears down on unmount",
    () =>
      Effect.gen(function* () {
        const envDirect = EnvironmentId.make("env:direct");
        const envVia = EnvironmentId.make("env:via");
        const envLinked = EnvironmentId.make("env:linked");
        const threadId = ThreadId.make("thread:opt-in");

        let openedSubscriptions = 0;
        const closed = yield* Deferred.make<void>();
        const framesQueue = yield* Queue.unbounded<ThreadTasksFrameV1>();

        const capsMap = new Map<EnvironmentId, Atom.Writable<ThreadTasksCapabilities | null>>([
          [envDirect, Atom.make<ThreadTasksCapabilities | null>({})],
          [envVia, Atom.make<ThreadTasksCapabilities | null>({})],
        ]);

        const fakeRegistry = EnvironmentRegistry.of({
          followStream: (_environmentId: EnvironmentId, stream: unknown) =>
            Stream.suspend(() => {
              openedSubscriptions += 1;
              void stream;
              return Stream.fromQueue(framesQueue).pipe(
                Stream.ensuring(Deferred.succeed(closed, undefined).pipe(Effect.asVoid)),
              );
            }) as never,
        } as never);

        const runtime = Atom.runtime(Layer.succeed(EnvironmentRegistry, fakeRegistry));
        const tasksAtom = createThreadTasksSubscriptionAtomFamily(runtime, {
          capabilitiesAtom: (id) => capsMap.get(id) ?? Atom.make(null),
        });

        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        // 1. Unsupported direct & linked servers: NEVER open a subscription.
        const directUnsupported = tasksAtom({ mode: "direct", environmentId: envDirect, threadId });
        const linkedUnsupported = tasksAtom({
          mode: "linked",
          viaEnvironmentId: envVia,
          environmentId: envLinked,
          threadId,
        });
        expect(selectThreadTasks(registry.get(directUnsupported))).toMatchObject({
          status: "unavailable",
          reason: "unsupported",
        });
        expect(selectThreadTasks(registry.get(linkedUnsupported))).toMatchObject({
          status: "unavailable",
          reason: "unsupported",
        });
        expect(openedSubscriptions).toBe(0);

        // 2. Enable direct capability and mount: subscribes, receives frames, and tears down on unmount.
        registry.set(capsMap.get(envDirect)!, { threadTasksV1: true });
        expect(ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks).toBe(
          "orchestration.subscribeThreadTasks",
        );
        expect(WS_METHODS.peerLinksSubscribeThreadTasks).toBe("peerLinks.subscribeThreadTasks");
        const unmount = registry.mount(directUnsupported);
        expect(openedSubscriptions).toBe(1);
        unmount();
        yield* Deferred.await(closed);
      }).pipe(Effect.scoped),
  );

  effectIt.effect(
    "suspends on socket drop and accepts a fresh epoch after WebSocket reconnect",
    () =>
      Effect.gen(function* () {
        const envId = local.owner.environmentId;
        const target = new PrimaryConnectionTarget({
          environmentId: envId,
          label: "Local",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        });

        const makeSession = (
          frames: Stream.Stream<ThreadTasksFrameV1, unknown>,
          capabilities: ThreadTasksCapabilities = { threadTasksV1: true },
        ): RpcSession => ({
          client: {
            [ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]: () => frames,
            [WS_METHODS.peerLinksSubscribeThreadTasks]: () => frames,
          } as unknown as WsRpcProtocolClient,
          initialConfig: Effect.succeed({
            environment: { environmentId: envId, capabilities },
          } as never),
          subscribeServerConfig: () => Stream.empty,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        });

        const firstReady = yield* Deferred.make<void>();
        const secondReady = yield* Deferred.make<void>();
        const epochAQueue = yield* Queue.unbounded<ThreadTasksFrameV1>();
        const epochBQueue = yield* Queue.unbounded<ThreadTasksFrameV1>();
        for (const f of local.frames) yield* Queue.offer(epochAQueue, f);
        for (const f of fixtures.idle.frames) yield* Queue.offer(epochBQueue, f);

        const sessionA = makeSession(Stream.fromQueue(epochAQueue));
        const sessionB = makeSession(Stream.fromQueue(epochBQueue));

        const sessionRef = yield* SubscriptionRef.make(Option.some(sessionA));
        const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some({
            environmentId: envId,
            label: target.label,
            httpBaseUrl: target.httpBaseUrl,
            socketUrl: target.wsBaseUrl,
            httpAuthorization: null,
            target,
          }),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: sessionRef,
          prepared: preparedRef,
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const fakeRegistry = EnvironmentRegistry.of({
          followStream: (_environmentId: EnvironmentId, stream: Stream.Stream<unknown, unknown>) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as never);

        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry, fakeRegistry),
            Layer.succeed(Clock.Clock, yield* Clock.Clock),
          ),
        );
        const capsAtom = Atom.make<ThreadTasksCapabilities | null>({ threadTasksV1: true });
        const tasksAtom = createThreadTasksSubscriptionAtomFamily(runtime, {
          capabilitiesAtom: () => capsAtom,
        });

        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const direct = tasksAtom({
          mode: "direct",
          environmentId: envId,
          threadId: local.owner.threadId,
        });
        const suspended = yield* Deferred.make<void>();
        const unsub = registry.subscribe(direct, (value) => {
          const view = selectThreadTasks(value);
          if (view.status === "ready" && view.rowCount === selectThreadTasks(read()).rowCount) {
            Deferred.doneUnsafe(firstReady, Exit.void);
          }
          if (view.status === "unavailable" && view.reason === "offline" && view.stale) {
            Deferred.doneUnsafe(suspended, Exit.void);
          }
          if (view.status === "ready" && view.rowCount === 0 && !view.stale) {
            Deferred.doneUnsafe(secondReady, Exit.void);
          }
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => unsub()));
        registry.get(direct);

        yield* Deferred.await(firstReady);
        expect(selectThreadTasks(registry.get(direct)).rowCount).toBe(
          selectThreadTasks(read()).rowCount,
        );

        // Drop socket: cut must stay visible as stale with controls suspended.
        yield* SubscriptionRef.set(sessionRef, Option.none());
        yield* Deferred.await(suspended);
        const whileOffline = registry.get(direct);
        expect(selectThreadTasks(whileOffline)).toMatchObject({
          status: "unavailable",
          reason: "offline",
          stale: true,
          stopAll: null,
        });
        expect(selectThreadTaskAction(whileOffline, keys.held)).toBeNull();

        // Reconnect on new socket: fresh empty Epoch B must replace Epoch A.
        yield* SubscriptionRef.set(sessionRef, Option.some(sessionB));
        yield* Deferred.await(secondReady);
        expect(selectThreadTasks(registry.get(direct))).toMatchObject({
          status: "ready",
          rowCount: 0,
          stale: false,
          complete: true,
        });
      }).pipe(Effect.scoped),
  );

  effectIt.effect(
    "recovers on the same socket after a chunk decode defect and after an incomplete cut",
    () =>
      Effect.gen(function* () {
        const envId = local.owner.environmentId;
        const target = new PrimaryConnectionTarget({
          environmentId: envId,
          label: "Local",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        });

        let attempt = 0;
        const schemaError = decodeFrameUnknownExit({ bad: true });
        if (schemaError._tag !== "Failure") throw new Error("Expected SchemaError");
        const decodeDefect =
          schemaError.cause.reasons[0]!._tag === "Fail"
            ? schemaError.cause.reasons[0]!.error
            : new Error("decode");

        const session: RpcSession = {
          client: {
            [ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]: () =>
              Stream.suspend(() => {
                attempt += 1;
                if (attempt === 1) {
                  // Complete Epoch A, then mid-transfer SchemaError die on same socket.
                  return Stream.fromIterable(local.frames).pipe(
                    Stream.concat(Stream.die(decodeDefect)),
                  );
                }
                if (attempt === 2) {
                  // Incomplete protocol cut (chunk gap) that transitions reducer to unavailable("incomplete").
                  const base = local.frames[0]!;
                  return Stream.fromIterable([
                    {
                      ...base,
                      epoch: "epoch-broken",
                      revision: 1,
                    },
                    {
                      version: 1 as const,
                      epoch: "epoch-broken",
                      revision: 1,
                      kind: "rows" as const,
                      index: 2,
                      entries: [],
                    },
                  ]);
                }
                return Stream.fromIterable(fixtures.idle.frames).pipe(Stream.concat(Stream.never));
              }),
          } as unknown as WsRpcProtocolClient,
          initialConfig: Effect.succeed({
            environment: { environmentId: envId, capabilities: { threadTasksV1: true } },
          } as never),
          subscribeServerConfig: () => Stream.empty,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        };

        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({
              environmentId: envId,
              label: target.label,
              httpBaseUrl: target.httpBaseUrl,
              socketUrl: target.wsBaseUrl,
              httpAuthorization: null,
              target,
            }),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const fakeRegistry = EnvironmentRegistry.of({
          followStream: (_environmentId: EnvironmentId, stream: Stream.Stream<unknown, unknown>) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as never);

        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry, fakeRegistry),
            Layer.succeed(Clock.Clock, yield* Clock.Clock),
          ),
        );
        const tasksAtom = createThreadTasksSubscriptionAtomFamily(runtime, {
          capabilitiesAtom: () =>
            Atom.make<ThreadTasksCapabilities | null>({ threadTasksV1: true }),
        });

        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const direct = tasksAtom({
          mode: "direct",
          environmentId: envId,
          threadId: local.owner.threadId,
        });

        const incompleteSeen = yield* Deferred.make<void>();
        const secondAttemptIncomplete = yield* Deferred.make<void>();
        const recovered = yield* Deferred.make<void>();
        const unsub = registry.subscribe(direct, (value) => {
          const view = selectThreadTasks(value);
          if (
            attempt === 1 &&
            view.status === "unavailable" &&
            view.reason === "incomplete" &&
            view.stale
          ) {
            Deferred.doneUnsafe(incompleteSeen, Exit.void);
          }
          if (
            attempt === 2 &&
            view.status === "unavailable" &&
            view.reason === "incomplete" &&
            view.stale
          ) {
            Deferred.doneUnsafe(secondAttemptIncomplete, Exit.void);
          }
          if (attempt >= 3 && view.status === "ready" && view.rowCount === 0) {
            Deferred.doneUnsafe(recovered, Exit.void);
          }
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => unsub()));
        registry.get(direct);

        yield* Deferred.await(incompleteSeen);
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(secondAttemptIncomplete);
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.await(recovered);
        expect(attempt).toBe(3);
        expect(selectThreadTasks(registry.get(direct))).toMatchObject({
          status: "ready",
          rowCount: 0,
          stale: false,
          complete: true,
        });
      }).pipe(Effect.scoped),
  );

  effectIt.effect(
    "retries transient linked peer failures on the same intermediary and stops on peer refusal",
    () =>
      Effect.gen(function* () {
        const viaEnvId = EnvironmentId.make("env:via-intermediary");
        const peerEnvId = fixtures.linked.owner.environmentId;
        const target = new PrimaryConnectionTarget({
          environmentId: viaEnvId,
          label: "Intermediary",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        });

        let attempt = 0;
        const failSecondAttempt = yield* Deferred.make<void>();
        const session: RpcSession = {
          client: {
            [WS_METHODS.peerLinksSubscribeThreadTasks]: () =>
              Stream.suspend(() => {
                attempt += 1;
                if (attempt === 1) {
                  return Stream.fromIterable(fixtures.linked.frames).pipe(
                    Stream.concat(
                      Stream.fail(
                        new PeerLinkThreadReadError({
                          reason: "unreachable",
                          label: "Peer",
                          message: "peer offline",
                        }),
                      ),
                    ),
                  );
                }
                return Stream.fromIterable(fixtures.idle.frames).pipe(
                  Stream.concat(
                    Stream.fromEffect(Deferred.await(failSecondAttempt)).pipe(
                      Stream.flatMap(() =>
                        Stream.fail(
                          new PeerLinkThreadReadError({
                            reason: "rejected",
                            label: "Peer",
                            message: "revoked",
                          }),
                        ),
                      ),
                    ),
                  ),
                );
              }),
          } as unknown as WsRpcProtocolClient,
          initialConfig: Effect.succeed({
            environment: {
              environmentId: viaEnvId,
              capabilities: { threadTasksV1: true, peerThreadTasksRelayV1: true },
            },
          } as never),
          subscribeServerConfig: () => Stream.empty,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        };

        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({
              environmentId: viaEnvId,
              label: target.label,
              httpBaseUrl: target.httpBaseUrl,
              socketUrl: target.wsBaseUrl,
              httpAuthorization: null,
              target,
            }),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const fakeRegistry = EnvironmentRegistry.of({
          followStream: (_environmentId: EnvironmentId, stream: Stream.Stream<unknown, unknown>) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as never);

        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry, fakeRegistry),
            Layer.succeed(Clock.Clock, yield* Clock.Clock),
          ),
        );
        const tasksAtom = createThreadTasksSubscriptionAtomFamily(runtime, {
          capabilitiesAtom: () =>
            Atom.make<ThreadTasksCapabilities | null>({
              threadTasksV1: true,
              peerThreadTasksRelayV1: true,
            }),
        });

        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const linked = tasksAtom({
          mode: "linked",
          viaEnvironmentId: viaEnvId,
          environmentId: peerEnvId,
          threadId: fixtures.linked.owner.threadId,
        });

        const offlineSeen = yield* Deferred.make<void>();
        const recovered = yield* Deferred.make<void>();
        const refused = yield* Deferred.make<void>();
        const unsub = registry.subscribe(linked, (value) => {
          const view = selectThreadTasks(value);
          if (
            attempt === 1 &&
            view.status === "unavailable" &&
            view.reason === "offline" &&
            view.stale
          ) {
            Deferred.doneUnsafe(offlineSeen, Exit.void);
          }
          if (attempt === 2 && view.status === "ready" && view.rowCount === 0) {
            Deferred.doneUnsafe(recovered, Exit.void);
          }
          if (view.status === "unavailable" && view.reason === "permission_denied") {
            Deferred.doneUnsafe(refused, Exit.void);
          }
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => unsub()));
        registry.get(linked);

        yield* Deferred.await(offlineSeen);
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(recovered);

        // Now peer refuses with `rejected`: cut clears and retries must NOT reopen on this session.
        yield* Deferred.succeed(failSecondAttempt, undefined);
        yield* Deferred.await(refused);
        expect(selectThreadTasks(registry.get(linked))).toMatchObject({
          status: "unavailable",
          reason: "permission_denied",
          rowCount: 0,
        });
        yield* TestClock.adjust("60 seconds");
        expect(attempt).toBe(2);
      }).pipe(Effect.scoped),
  );

  effectIt.effect("drops prior rows across a role change even when threadTasksV1 stays true", () =>
    Effect.gen(function* () {
      const envId = fixtures.teamHost.owner.environmentId;
      const target: RuntimeConnectionTarget = {
        _tag: "TeamHostConnectionTarget",
        environmentId: envId,
        label: "Team Host",
        origin: "https://team.example.com",
        probe: Effect.succeed("answered"),
        prepare: Effect.die("unused"),
        deny: () => Effect.void,
      };
      const makeTeamPrepared = (
        permissions: ReadonlyArray<
          typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope
        >,
      ): PreparedConnection => ({
        environmentId: envId,
        label: target.label,
        httpBaseUrl: target.origin,
        socketUrl: "wss://team.example.com/ws",
        target,
        httpAuthorization: {
          _tag: "TeamHost",
          permissions,
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
          valid: Effect.void,
          ended: Effect.never,
          release: Effect.void,
          deny: () => Effect.void,
          request: () => Effect.die("unused"),
        },
      });

      const releaseViewerFrames = yield* Deferred.make<void>();
      const makeSession = (frames: Stream.Stream<ThreadTasksFrameV1, unknown>): RpcSession => ({
        client: {
          [ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]: () => frames,
        } as unknown as WsRpcProtocolClient,
        initialConfig: Effect.succeed({
          environment: { environmentId: envId, capabilities: { threadTasksV1: true } },
        } as never),
        subscribeServerConfig: () => Stream.empty,
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        closed: Effect.never,
      });

      const operatorSession = makeSession(
        Stream.fromIterable(fixtures.teamHost.frames).pipe(Stream.concat(Stream.never)),
      );
      const viewerSession = makeSession(
        Stream.fromEffect(Deferred.await(releaseViewerFrames)).pipe(
          Stream.flatMap(() => Stream.fromIterable(fixtures.teamHostViewer.frames)),
          Stream.concat(Stream.never),
        ),
      );

      const sessionRef = yield* SubscriptionRef.make(Option.some(operatorSession));
      const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some(makeTeamPrepared([AuthOrchestrationReadScope, AuthOrchestrationOperateScope])),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: sessionRef,
        prepared: preparedRef,
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const fakeRegistry = EnvironmentRegistry.of({
        followStream: (_environmentId: EnvironmentId, stream: Stream.Stream<unknown, unknown>) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as never);

      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry, fakeRegistry),
          Layer.succeed(Clock.Clock, yield* Clock.Clock),
        ),
      );
      // Capabilities keep `threadTasksV1: true` unchanged across the role change.
      const capsAtom = Atom.make<ThreadTasksCapabilities | null>({ threadTasksV1: true });
      const tasksAtom = createThreadTasksSubscriptionAtomFamily(runtime, {
        capabilitiesAtom: () => capsAtom,
      });

      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const direct = tasksAtom({
        mode: "direct",
        environmentId: envId,
        threadId: fixtures.teamHost.owner.threadId,
      });

      const operatorReady = yield* Deferred.make<void>();
      const clearedOnRoleChange = yield* Deferred.make<void>();
      const viewerReady = yield* Deferred.make<void>();
      let downgraded = false;
      const unsub = registry.subscribe(direct, (value) => {
        const view = selectThreadTasks(value);
        if (!downgraded && view.status === "ready" && view.stopAll !== null) {
          Deferred.doneUnsafe(operatorReady, Exit.void);
        }
        if (downgraded && view.status === "loading" && view.rowCount === 0 && !view.stale) {
          Deferred.doneUnsafe(clearedOnRoleChange, Exit.void);
        }
        if (downgraded && view.status === "ready" && view.stopAll === null) {
          Deferred.doneUnsafe(viewerReady, Exit.void);
        }
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => unsub()));
      registry.get(direct);

      yield* Deferred.await(operatorReady);
      expect(selectThreadTasks(registry.get(direct)).stopAll).not.toBeNull();

      // Downgrade role to viewer with unchanged `threadTasksV1: true`.
      downgraded = true;
      yield* SubscriptionRef.set(
        preparedRef,
        Option.some(makeTeamPrepared([AuthOrchestrationReadScope])),
      );
      yield* SubscriptionRef.set(sessionRef, Option.some(viewerSession));

      // Before viewer frames arrive, operator rows must already be dropped (not retained).
      yield* Deferred.await(clearedOnRoleChange);
      expect(selectThreadTasks(registry.get(direct))).toMatchObject({
        status: "loading",
        rowCount: 0,
        stale: false,
        stopAll: null,
      });

      yield* Deferred.succeed(releaseViewerFrames, undefined);
      yield* Deferred.await(viewerReady);
      expect(selectThreadTasks(registry.get(direct)).stopAll).toBeNull();
    }).pipe(Effect.scoped),
  );
});
