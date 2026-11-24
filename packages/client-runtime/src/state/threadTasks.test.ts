import { it as effectIt } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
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
});
