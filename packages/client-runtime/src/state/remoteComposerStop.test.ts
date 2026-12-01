import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderDriverKind,
  RemoteComposerStopFeedbackV1,
  RunId,
  ThreadId,
  ThreadTasksError,
  type AuthSessionState,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Atom, AtomRegistry } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import { SocketCloseError } from "effect/socket/Socket";
import { vi } from "vite-plus/test";
import wire from "../../../contracts/src/__fixtures__/remoteComposerStop.json" with { type: "json" };
import presentation from "./remoteComposerStop.fixture.json" with { type: "json" };
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
  type TeamHostConnectionTarget,
  type TeamHostHttpAuthorization,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { ComposerStopDispatchOutcome } from "../operations/commands.ts";
import type { StopFacts } from "../remoteComposerStop.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { v2Now, v2Projection } from "./orchestrationV2TestFixtures.ts";
import { createComposerStopStore, createRemoteComposerStop } from "./remoteComposerStop.ts";

const decode = Schema.decodeUnknownSync(RemoteComposerStopFeedbackV1);
const thread = { environmentId: EnvironmentId.make("here"), threadId: ThreadId.make("parent") };
const work = { remoteOnly: true, hasWork: true, runId: null };
const socket = { generation: 1 };
const guardedRpc = ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop;
const localRun = { remoteOnly: false, hasWork: true, runId: RunId.make("local-run") };
const idleWork = { remoteOnly: false, hasWork: false, runId: null };
const secondSocket = { generation: 2 };
const ordinaryFailure = { _tag: "Failure" } as const;
type LegacyReply = void | typeof ordinaryFailure;

const bindController = Effect.fn("TestComposerStop.bindController")(function* (
  access: "ordinary" | "trusted-operator" | "expired" | "viewer",
  reply: ReturnType<WsRpcProtocolClient[typeof guardedRpc]> = Effect.succeed({ sequence: 1 }),
) {
  const { environmentId, threadId } = thread;
  const ordinary = access === "ordinary";
  const viewer = access === "viewer";
  const origin = "https://environment.example.test";
  const team: TeamHostConnectionTarget = {
    _tag: "TeamHostConnectionTarget",
    environmentId,
    label: "Team Host",
    origin,
    probe: Effect.succeed("answered"),
    prepare: Effect.die("unused"),
    deny: () => Effect.void,
  };
  const target = ordinary
    ? new PrimaryConnectionTarget({
        environmentId,
        label: "Ordinary host",
        httpBaseUrl: origin,
        wsBaseUrl: "wss://environment.example.test",
      })
    : team;
  let leaseExpired = access === "expired";
  const lease: TeamHostHttpAuthorization = {
    _tag: "TeamHost",
    permissions: TEAM_HOST_PERMISSIONS[viewer ? "viewer" : "trusted-operator"],
    expiresAtEpochMs: 1,
    valid: Effect.suspend(() =>
      leaseExpired
        ? Effect.fail(new ConnectionBlockedError({ reason: "authentication", detail: "Expired" }))
        : Effect.void,
    ),
    ended: Effect.never,
    release: Effect.void,
    deny: () => Effect.void,
    request: () => Effect.die("unused"),
  };
  const prepared: PreparedConnection = {
    environmentId,
    label: target.label,
    httpBaseUrl: origin,
    socketUrl: "wss://environment.example.test/ws",
    httpAuthorization: ordinary ? null : lease,
    target,
  };
  const mutations: CommandId[] = [];
  const reads: CommandId[] = [];
  const session: RpcSession = {
    client: {
      [guardedRpc]: ({ commandId }) =>
        Effect.sync(() => mutations.push(commandId)).pipe(Effect.andThen(reply)),
      [ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop]: ({ commandId }) =>
        Stream.suspend(() => {
          reads.push(commandId);
          return Stream.make(
            decode({
              ...(ordinary ? wire.removed : wire.trusted_operator_confirmed),
              commandId,
              threadId,
            }),
          );
        }),
    } as Pick<
      WsRpcProtocolClient,
      | typeof ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop
      | typeof ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop
    > as WsRpcProtocolClient,
    initialConfig: Effect.die("capabilities come from the live config atom"),
    subscribeServerConfig: () => Stream.empty,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.some(prepared)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const authSession: AuthSessionState = {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    permissions: [AuthOrchestrationOperateScope],
  };
  const http = HttpClient.make((request, url) => {
    expect(ordinary).toBe(true);
    expect(url.pathname).toBe("/api/auth/session");
    return Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json(authSession)));
  });
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry, {
        followStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
        run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        runStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry["Service"]),
      Layer.succeed(HttpClient.HttpClient, http),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  );
  const quiet = Atom.make({
    environmentId,
    projection: {
      ...v2Projection,
      subagents: [
        {
          id: NodeId.make("remote"),
          threadId,
          runId: null,
          parentNodeId: NodeId.make("root"),
          origin: "app_owned" as const,
          createdBy: "agent" as const,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: v2Projection.thread.providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          remoteChild: { environmentId: EnvironmentId.make("peer"), threadId, label: "Peer" },
          nativeTaskRef: null,
          prompt: "",
          title: null,
          model: null,
          status: "running" as const,
          result: null,
          startedAt: v2Now,
          completedAt: null,
          updatedAt: v2Now,
        },
      ],
    },
  });
  const caps = Atom.make({
    session,
    capabilities: {
      repositoryIdentity: false,
      threadStop: true,
      remoteComposerStopReadV1: true,
    } as const,
  });
  const bind = createRemoteComposerStop(runtime, {
    quietThreadAtom: () => quiet,
    server: { composerStopCapabilitiesAtom: () => caps },
    interruptTurn: { label: "legacy", run: () => Effect.die("unexpected ordinary Stop") },
  });
  return {
    bind,
    mutations,
    reads,
    supervisor,
    session,
    caps,
    expireLease: (expired: boolean) => {
      leaseExpired = expired;
    },
  };
});

it.effect.each([
  { access: "ordinary", allowed: true },
  { access: "trusted-operator", allowed: true },
  { access: "expired", allowed: false },
  { access: "viewer", allowed: false },
] as const)("binds guarded Stop with $access authority", ({ access, allowed }) =>
  Effect.gen(function* () {
    const { bind, mutations, reads } = yield* bindController(access);
    yield* Effect.promise(async () => {
      vi.useFakeTimers();
      const registry = AtomRegistry.make();
      const controller = bind(registry, thread, { client: "web", access: "direct" });
      const settled = Promise.withResolvers<void>();
      const unsubscribe = controller.subscribe(() => {
        if (controller.getSnapshot().phase === "settled") settled.resolve();
      });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(controller.getSnapshot().action).toEqual(
          allowed
            ? { kind: "guarded_remote", enabled: true, label: "stop_thread" }
            : { kind: "none", enabled: false, reason: "permission_denied" },
        );
        expect(await controller.press()).toEqual(
          allowed ? { kind: "guarded" } : { kind: "ignored", reason: "unavailable" },
        );
        if (allowed) {
          await settled.promise;
          expect(mutations).toHaveLength(1);
          expect(reads).toEqual(mutations);
          expect(controller.getSnapshot().feedback?.headline).toBe("confirmed");
        } else {
          expect(mutations).toEqual([]);
          expect(reads).toEqual([]);
        }
      } finally {
        unsubscribe();
        registry.dispose();
        vi.useRealTimers();
      }
    });
  }),
);

it.effect.each([
  {
    name: "socket close",
    reply: Effect.fail(
      new RpcClientError.RpcClientError({ reason: new SocketCloseError({ code: 1006 }) }),
    ),
    recover: true,
  },
  { name: "request interruption", reply: Effect.interrupt, recover: true },
  {
    name: "typed refusal",
    reply: Effect.fail(new ThreadTasksError({ reason: "conflict" })),
    recover: false,
  },
  {
    name: "lease expires before the request",
    reply: Effect.succeed({ sequence: 1 }),
    recover: false,
    expire: true,
  },
])("only reads feedback after reconnect for an uncertain dispatch ($name)", (scenario) =>
  Effect.gen(function* () {
    const h = yield* bindController("trusted-operator", scenario.reply);
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    const controller = h.bind(registry, thread, { client: "web", access: "direct" });
    const unsubscribe = controller.subscribe(() => {});
    try {
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
      expect(controller.getSnapshot().action.kind).toBe("guarded_remote");
      if (scenario.expire) h.expireLease(true);
      yield* Effect.promise(() => controller.press());
      expect(controller.getSnapshot()).toMatchObject({
        phase: "settled",
        feedback: { headline: "unverified", entries: [] },
      });
      expect(h.mutations).toHaveLength(scenario.expire ? 0 : 1);
      expect(h.reads).toEqual([]);
      h.expireLease(false);
      yield* SubscriptionRef.set(h.supervisor.session, Option.none());
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
      expect(controller.getSnapshot().notice).toBe("disconnected");

      const next = { ...h.session };
      registry.set(h.caps, { ...registry.get(h.caps), session: next });
      yield* SubscriptionRef.set(h.supervisor.session, Option.some(next));
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
      expect(controller.getSnapshot().action.kind).toBe("guarded_remote");
      expect(h.reads).toEqual(scenario.recover ? h.mutations : []);
      expect(h.mutations).toHaveLength(scenario.expire ? 0 : 1);
      expect(controller.getSnapshot().feedback?.headline).toBe(
        scenario.recover ? "confirmed" : "unverified",
      );
    } finally {
      unsubscribe();
      registry.dispose();
      vi.useRealTimers();
    }
  }),
);

it.effect(
  "shares one live Stop controller per registry and route until its last subscriber leaves",
  () =>
    Effect.gen(function* () {
      const h = yield* bindController("trusted-operator");
      const registry = AtomRegistry.make();
      const otherRegistry = AtomRegistry.make();
      const options = { client: "web", access: "direct" } as const;
      const cleanups: (() => void)[] = [];
      vi.useFakeTimers();
      try {
        const composer = h.bind(registry, thread, options);
        const background = h.bind(registry, { ...thread }, { access: "direct", client: "web" });
        expect(background).toBe(composer);
        expect(h.bind(otherRegistry, thread, options)).not.toBe(composer);
        expect(
          h.bind(registry, { ...thread, threadId: ThreadId.make("different") }, options),
        ).not.toBe(composer);
        expect(
          h.bind(registry, { ...thread, environmentId: EnvironmentId.make("different") }, options),
        ).not.toBe(composer);
        expect(h.bind(registry, thread, { ...options, client: "mobile" })).not.toBe(composer);
        expect(h.bind(registry, thread, { ...options, access: "linked" })).not.toBe(composer);

        const listener = () => {};
        const unsubscribeComposer = composer.subscribe(listener);
        const unsubscribeBackground = background.subscribe(listener);
        cleanups.push(unsubscribeComposer, unsubscribeBackground);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        yield* Effect.promise(() => composer.press());
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        expect(h.mutations).toHaveLength(1);
        expect(h.reads).toEqual(h.mutations);
        expect(background.getSnapshot().phase).toBe("settled");

        unsubscribeComposer();
        expect(background.getSnapshot().phase).toBe("settled");
        expect(h.bind(registry, thread, options)).toBe(background);
        unsubscribeBackground();
        expect(background.getSnapshot().phase).toBe("cleared");
        expect(yield* Effect.promise(() => composer.press())).toEqual({
          kind: "ignored",
          reason: "unbound",
        });

        const replacement = h.bind(registry, thread, options);
        expect(replacement).not.toBe(composer);
        cleanups.push(replacement.subscribe(listener), composer.subscribe(listener));
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        yield* Effect.promise(() => replacement.press());
        expect(composer.getSnapshot()).toBe(replacement.getSnapshot());
        expect(replacement.getSnapshot().phase).not.toBe("cleared");
        expect(h.mutations).toHaveLength(2);
        expect(h.reads).toEqual(h.mutations);
      } finally {
        for (const unsubscribe of cleanups) unsubscribe();
        registry.dispose();
        otherRegistry.dispose();
        vi.useRealTimers();
      }
    }),
);

function setup(
  input: {
    facts?: Partial<StopFacts<typeof socket>>;
    options?: Parameters<typeof createComposerStopStore>[1];
    skipSubscribe?: boolean;
    commandId?: () => Promise<CommandId>;
    guarded?: (id: CommandId) => Promise<ComposerStopDispatchOutcome>;
    legacy?: (signal?: AbortSignal) => Promise<LegacyReply>;
  } = {},
) {
  let facts: StopFacts<typeof socket> = {
    work,
    connection: socket,
    guarded: true,
    canOperate: true,
    threadStop: true,
    ...input.facts,
  };
  let clock = 0;
  const timers = new Set<{ at: number; callback: () => void }>();
  let changed: (() => void) | undefined;
  let allocated = 0;
  const mutations: (
    | { kind: "guarded"; id: CommandId }
    | { kind: "legacy"; runId: RunId | undefined }
  )[] = [];
  const reads: {
    id: CommandId;
    connection: typeof socket;
    signal: AbortSignal;
    emit: (frame: RemoteComposerStopFeedbackV1) => boolean;
    end: () => Promise<void>;
    fail: (cause: unknown) => void;
  }[] = [];
  const model = createComposerStopStore(
    thread,
    input.options ?? { client: "web", access: "direct" },
    {
      read: () => facts,
      subscribe: (listener) => {
        changed = listener;
        return () => {
          changed = undefined;
        };
      },
      now: () => clock,
      after: (ms: number, callback: () => void) => {
        const timer = { at: clock + ms, callback };
        timers.add(timer);
        return () => {
          timers.delete(timer);
        };
      },
      commandId:
        input.commandId ??
        (async () => CommandId.make(allocated++ === 0 ? "guarded-press" : `press-${allocated}`)),
      legacy: (runId, signal?: AbortSignal) => {
        mutations.push({ kind: "legacy", runId });
        return input.legacy?.(signal) ?? Promise.resolve();
      },
      guarded: (_connection, id) => {
        mutations.push({ kind: "guarded", id });
        return input.guarded?.(id) ?? Promise.resolve("accepted" as const);
      },
      feedback: (connection, id, receive, signal) => {
        const result = Promise.withResolvers<void>();
        signal.addEventListener("abort", () => result.resolve(), { once: true });
        reads.push({
          connection,
          id,
          signal,
          emit: (frame) => {
            const ended = receive(frame);
            if (ended) result.resolve();
            return ended;
          },
          end: () => {
            result.resolve();
            return result.promise;
          },
          fail: result.reject,
        });
        return result.promise;
      },
    },
  );
  const unmount = input.skipSubscribe ? () => {} : model.subscribe(() => {});
  return {
    ...model,
    reads,
    mutations,
    unmount,
    activeTimers: () => timers.size,
    advance: (ms: number, fire = true) => {
      clock += ms;
      if (!fire) return;
      for (const timer of timers) {
        if (timer.at > clock) continue;
        timers.delete(timer);
        timer.callback();
      }
    },
    update: (next: Partial<StopFacts<typeof socket>>, publish = true) => {
      facts = { ...facts, ...next };
      if (publish) changed?.();
    },
  };
}

it("keeps the first guarded press and reader while Stop is pending", async () => {
  const commandId = Promise.withResolvers<CommandId>();
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<"accepted">();
  const allocate = vi.fn(() => commandId.promise);
  const view = setup({
    commandId: allocate,
    guarded: async () => {
      entered.resolve();
      return reply.promise;
    },
  });
  const background = view.press();
  const composer = view.press();
  expect(allocate).toHaveBeenCalledOnce();
  await expect(composer).resolves.toEqual({ kind: "ignored", reason: "in_flight" });
  expect(view.mutations).toEqual([]);
  commandId.resolve(CommandId.make("guarded-press"));
  await entered.promise;

  expect(await view.press()).toEqual({ kind: "ignored", reason: "in_flight" });
  expect(view.mutations).toEqual([{ kind: "guarded", id: "guarded-press" }]);
  view.advance(20_000);
  expect(view.getSnapshot().phase).toBe("pending");
  reply.resolve("accepted");
  await background;

  const firstReader = view.reads[0]!;
  firstReader.emit(decode(wire.pending));
  view.advance(4_999);
  const pending = view.getSnapshot();
  expect(await view.press()).toEqual({ kind: "ignored", reason: "in_flight" });
  expect(allocate).toHaveBeenCalledOnce();
  expect(view.reads).toEqual([firstReader]);
  expect(firstReader.signal.aborted).toBe(false);
  expect(view.getSnapshot()).toBe(pending);
  view.advance(1);
  expect(view.getSnapshot()).toMatchObject({ phase: "settled", handlesPress: true });
  expect(view.getSnapshot().feedback).toBe(pending.feedback);
  firstReader.emit(decode(wire.pending));
  expect(view.getSnapshot().phase).toBe("settled");
  firstReader.emit(decode(wire.removed));
  expect(view.getSnapshot()).toMatchObject({
    phase: "settled",
    feedback: { headline: "confirmed" },
  });
  view.unmount();
});

it.each(["canOperate", "guarded"] as const)(
  "does not send after the guarded command ID arrives following loss and recovery of %s",
  async (field) => {
    const commandId = Promise.withResolvers<CommandId>();
    const view = setup({ commandId: () => commandId.promise });
    const press = view.press();
    expect(view.getSnapshot().phase).toBe("pending");
    view.update({ [field]: false });
    view.update({ [field]: true });
    expect(view.getSnapshot()).toMatchObject({
      handlesPress: true,
      phase: "settled",
      feedback: { headline: "unverified", entries: [] },
    });
    expect(view.activeTimers()).toBe(0);

    commandId.resolve(CommandId.make("guarded-press"));
    await expect(press).resolves.toEqual({ kind: "guarded" });
    expect(view.mutations).toEqual([]);
    expect(view.reads).toEqual([]);
    expect(view.activeTimers()).toBe(0);
    view.unmount();
  },
);

it("does not send after the guarded command ID arrives past the deadline", async () => {
  const commandId = Promise.withResolvers<CommandId>();
  const view = setup({ commandId: () => commandId.promise });
  const press = view.press();
  view.advance(25_000);
  await expect(press).resolves.toEqual({ kind: "timed_out" });

  commandId.resolve(CommandId.make("guarded-press"));
  await commandId.promise;
  expect(view.mutations).toEqual([]);
  expect(view.reads).toEqual([]);
  expect(view.getSnapshot()).toMatchObject({
    handlesPress: true,
    phase: "settled",
    feedback: { headline: "unverified", entries: [] },
  });
  expect(view.activeTimers()).toBe(0);
  view.unmount();
});

it("offers guarded Stop before subscribing but rejects a press as unbound", async () => {
  const view = setup({ skipSubscribe: true });
  expect(view.getSnapshot()).toEqual(presentation.cleared);
  expect(await view.press()).toEqual({ kind: "ignored", reason: "unbound" });
  expect(view.mutations).toEqual([]);
  expect(view.activeTimers()).toBe(0);
});

it("hands Stop back to the shell when local work starts or all work ends during a guarded read", async () => {
  const view = setup();
  await view.press();
  view.update({ work: localRun });
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "ordinary" },
    handlesPress: false,
    phase: "pending",
  });
  view.update({ work: idleWork });
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "none", reason: "no_work" },
    handlesPress: false,
    phase: "pending",
  });
  expect(view.reads[0]!.signal.aborted).toBe(false);
  view.unmount();
});

it.each([
  ["the socket closes", { connection: null }],
  ["permission is lost", { canOperate: false }],
  ["the advertised capability is lost", { guarded: false }],
  ["a live local run starts", { work: localRun }],
] as const)(
  "reports a previously available Stop as unavailable when %s",
  async (_reason, facts) => {
    const view = setup({ options: { client: "mobile", access: "direct" } });
    const rendered = view.getSnapshot();
    expect(rendered.handlesPress).toBe(true);
    view.update(facts, false);

    expect(await view.press()).toEqual({ kind: "ignored", reason: "unavailable" });
    expect(view.mutations).toEqual([]);
    expect(view.reads).toEqual([]);
    expect(view.activeTimers()).toBe(0);
    expect(view.getSnapshot()).toBe(rendered);
    view.unmount();
  },
);

it.each(["dismiss", "deadline"] as const)(
  "drops late frames after %s and a newer guarded press",
  async (end) => {
    const view = setup({ facts: { threadStop: false } });
    expect(view.getSnapshot().action).toEqual({
      kind: "guarded_remote",
      enabled: true,
      label: "stop_thread",
    });
    expect(view.getSnapshot().handlesPress).toBe(true);
    expect(view.mutations).toEqual([]);
    expect(view.reads).toEqual([]);
    await view.press();
    const old = view.reads[0]!;
    old.emit(decode(wire.pending));
    expect(view.getSnapshot().feedback?.entries[0]?.destinationLabel).toBe("Remote environment");

    if (end === "dismiss") view.dismiss();
    else view.advance(25_000);
    const second = view.press();
    expect(view.getSnapshot()).toMatchObject({ phase: "pending", feedback: { entries: [] } });
    expect(old.signal.aborted).toBe(true);
    old.emit(decode(wire.removed));
    await second;
    const current = view.reads[1]!;
    expect(old.id).not.toBe(current.id);
    current.emit(decode(wire.removed));
    expect(view.getSnapshot().phase).toBe("pending");
    current.emit(decode({ ...wire.removed, commandId: current.id }));
    expect(view.getSnapshot()).toMatchObject({
      phase: "settled",
      feedback: { headline: "confirmed" },
    });
    expect(view.activeTimers()).toBe(0);
    view.unmount();
  },
);

it.each([
  ["dismiss", "accepted"],
  ["deadline", "accepted"],
  ["dismiss", "unsupported"],
  ["dismiss", "unverified"],
  ["dismiss", "throws"],
] as const)("ignores a superseded guarded dispatch reply after %s (%s)", async (end, outcome) => {
  const entered = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const firstReply = Promise.withResolvers<ComposerStopDispatchOutcome>();
  const secondReply = Promise.withResolvers<"accepted">();
  const view = setup({
    guarded: (id) => {
      if (id === "guarded-press") {
        entered.resolve();
        return firstReply.promise;
      }
      secondEntered.resolve();
      return secondReply.promise;
    },
  });
  const first = view.press();
  await entered.promise;
  if (end === "dismiss") view.dismiss();
  else {
    view.advance(24_999);
    expect(view.getSnapshot().phase).toBe("pending");
    expect(await view.press()).toEqual({ kind: "ignored", reason: "in_flight" });
    view.advance(1);
    expect(view.getSnapshot()).toMatchObject({ phase: "settled", handlesPress: true });
    await expect(first).resolves.toEqual({ kind: "timed_out" });
    expect(view.mutations).toEqual([{ kind: "guarded", id: "guarded-press" }]);
  }
  const second = view.press();
  await secondEntered.promise;
  const pending = view.getSnapshot();
  expect(pending).toMatchObject({ phase: "pending", notice: null, handlesPress: true });
  if (outcome === "throws") firstReply.reject(new Error("Late dispatch rejection"));
  else firstReply.resolve(outcome);
  await firstReply.promise.catch(() => undefined);
  await first;
  expect(view.getSnapshot()).toBe(pending);
  expect(view.activeTimers()).toBe(1);
  expect(view.reads).toEqual([]);
  secondReply.resolve("accepted");
  await second;
  expect(view.reads.map((read) => read.id)).toEqual(["press-2"]);
  view.reads[0]!.emit(decode({ ...wire.removed, commandId: "press-2" }));
  expect(view.getSnapshot().feedback?.headline).toBe("confirmed");
  view.unmount();
});

it("strips destination data on disconnect and rereads the same command on reconnect", async () => {
  const view = setup();
  await view.press();
  const original = view.reads[0]!;
  original.emit(decode(wire.phase_unsupported));
  expect(view.getSnapshot().feedback?.entries[0]?.reverseAction.kind).toBe("open_child");
  view.update({ connection: null });
  expect(view.getSnapshot()).toMatchObject({
    phase: "settled",
    notice: "disconnected",
    feedback: { headline: "unverified", entries: [] },
  });
  expect(original.signal.aborted).toBe(true);
  const next = { generation: 2 };
  view.update({ connection: next, guarded: false });
  expect(view.reads).toHaveLength(1);
  view.update({ guarded: true });
  const replay = view.reads[1]!;
  expect(replay.connection).toBe(next);
  expect(replay.id).toBe(original.id);
  expect(view.mutations).toHaveLength(1);
  original.emit(decode(wire.phase_unsupported));
  expect(view.getSnapshot().feedback?.entries).toEqual([]);
  replay.emit(decode(wire.removed));
  expect(view.getSnapshot().feedback?.headline).toBe("confirmed");
  view.unmount();
});

it.each(["ends", "fails"] as const)(
  "clears the disconnected notice when a live feedback stream %s without a frame",
  async (finish) => {
    const view = setup();
    await view.press();
    view.update({ connection: null });
    expect(view.getSnapshot().notice).toBe("disconnected");
    view.update({ connection: { generation: 2 } });
    const replay = view.reads[1]!;
    if (finish === "ends") replay.end();
    else replay.fail(new Error("stream closed"));
    await Promise.resolve();
    expect(view.getSnapshot()).toMatchObject({
      action: { kind: "guarded_remote" },
      phase: "settled",
      feedback: { headline: "unverified", entries: [] },
      notice: null,
    });
    view.unmount();
  },
);

it("does not reopen feedback after the seven-day horizon", async () => {
  const view = setup();
  await view.press();
  view.update({ connection: null });
  view.advance(7 * 24 * 60 * 60_000);
  view.update({ connection: { generation: 2 } });
  expect(view.reads).toHaveLength(1);
  view.unmount();
});

it("settles an accepted reply past the replay horizon before the timer callback fires", async () => {
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<"accepted">();
  const view = setup({
    guarded: () => {
      entered.resolve();
      return reply.promise;
    },
  });
  const press = view.press();
  await entered.promise;
  view.advance(7 * 24 * 60 * 60_000, false);
  reply.resolve("accepted");
  await press;
  expect(view.reads).toEqual([]);
  expect(view.activeTimers()).toBe(0);
  expect(view.getSnapshot()).toMatchObject({
    phase: "settled",
    feedback: { headline: "unverified", entries: [] },
    canDismiss: true,
  });
  view.unmount();
});

it.each(["work removed", "permission lost"] as const)(
  "drops the old stream and its destination when %s",
  async (change) => {
    const view = setup();
    await view.press();
    const reading = view.reads[0]!;
    reading.emit(decode(wire.pending));
    if (change === "work removed") view.update({ work: null });
    else view.update({ canOperate: false });
    expect(reading.signal.aborted).toBe(true);
    reading.emit(decode(wire.removed));
    expect(view.getSnapshot()).toMatchObject({
      action: { kind: "none", enabled: false },
      feedback: change === "work removed" ? null : { headline: "unverified", entries: [] },
    });
    view.unmount();
  },
);

it.each(["canOperate", "guarded"] as const)(
  "opens one feedback read after %s recovers on the same socket",
  async (authority) => {
    const view = setup();
    await view.press();
    const initial = view.reads[0]!;
    initial.emit(decode(wire.pending));
    view.update({ [authority]: false });
    expect(initial.signal.aborted).toBe(true);
    expect(view.getSnapshot()).toMatchObject({
      phase: "settled",
      feedback: { headline: "unverified", entries: [] },
    });

    view.update({ [authority]: true });
    view.update({ [authority]: true });
    expect(view.reads).toHaveLength(2);
    expect(view.reads[1]!.connection).toBe(initial.connection);
    expect(view.reads[1]!.id).toBe(initial.id);
    initial.emit(decode(wire.removed));
    expect(view.getSnapshot().feedback?.headline).toBe("unverified");
    view.reads[1]!.emit(decode(wire.removed));
    expect(view.getSnapshot().feedback?.headline).toBe("confirmed");
    expect(view.mutations).toHaveLength(1);
    view.unmount();
  },
);

it("clears pending and links on stream error without changing the Stop kind", async () => {
  const failed = Promise.withResolvers<void>();
  const view = setup();
  const unsubscribe = view.subscribe(() => {
    if (view.getSnapshot().phase === "settled") failed.resolve();
  });
  await view.press();
  view.reads[0]!.emit(decode(wire.pending));
  view.reads[0]!.fail(new Error("stream closed"));
  await failed.promise;
  expect(view.getSnapshot()).toMatchObject({
    phase: "settled",
    action: { kind: "guarded_remote" },
    feedback: { headline: "unverified", entries: [] },
  });
  unsubscribe();
  view.unmount();
});

it.each(["dismiss", "unmount"] as const)(
  "tears down a route subscription on %s",
  async (method) => {
    const view = setup();
    await view.press();
    const reading = view.reads[0]!;
    view[method]();
    expect(reading.signal.aborted).toBe(true);
    reading.emit(decode(wire.removed));
    expect(view.getSnapshot()).toMatchObject({
      phase: "cleared",
      feedback: null,
      canDismiss: false,
    });
    expect(view.activeTimers()).toBe(0);
    view.unmount();
  },
);

it.each([
  ["local_work", "work changes"],
  ["local_work", "dismissed"],
  ["local_work", "the follow-up succeeds"],
  ["unsupported", "work changes"],
  ["unsupported", "dismissed"],
  ["unsupported", "the follow-up succeeds"],
] as const)("offers ordinary Stop after %s until %s", async (refusal, reset) => {
  const view = setup({ guarded: async () => (refusal === "unsupported" ? refusal : "accepted") });
  await view.press();
  if (refusal === "local_work") view.reads[0]!.emit(decode(wire.local_work));
  view.update({ work });
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "ordinary", enabled: true },
    handlesPress: true,
    notice: refusal,
  });
  expect(view.mutations).toEqual([{ kind: "guarded", id: "guarded-press" }]);

  if (reset === "work changes") view.update({ work: { ...work } });
  else if (reset === "dismissed") view.dismiss();
  else {
    await view.press();
    expect(view.mutations[1]).toEqual({ kind: "legacy", runId: undefined });
  }
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "guarded_remote", enabled: true },
    handlesPress: true,
    phase: "cleared",
    feedback: null,
    notice: null,
    canDismiss: false,
  });
  if (reset === "dismissed") {
    await view.press();
    expect(view.mutations[1]).toEqual({ kind: "guarded", id: "press-2" });
    if (refusal === "local_work")
      view.reads[1]!.emit(decode({ ...wire.local_work, commandId: "press-2" }));
    expect(view.getSnapshot()).toMatchObject({
      phase: "settled",
      handlesPress: true,
      notice: refusal,
    });
  }
  view.unmount();
});

it("keeps the guarded hint if local_work arrives for an older work slice", async () => {
  const view = setup();
  await view.press();
  view.update({ work: { ...work } });
  view.reads[0]!.emit(decode(wire.local_work));
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "guarded_remote" },
    notice: null,
    phase: "settled",
  });
  expect(view.mutations).toHaveLength(1);
  view.unmount();
});

it("keeps the guarded hint when reconnect replays historical local_work", async () => {
  const view = setup();
  await view.press();
  view.update({ connection: null });
  view.advance(60 * 60_000);
  view.update({ connection: { generation: 2 }, work });
  expect(view.reads[1]!.id).toBe(view.reads[0]!.id);
  view.reads[1]!.emit(decode(wire.local_work));
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "guarded_remote" },
    phase: "settled",
    notice: null,
    feedback: { headline: "unverified" },
  });
  expect(view.mutations).toHaveLength(1);
  view.unmount();
});

it("starts a guarded press when capability recovers before the snapshot is published", async () => {
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<"accepted">();
  const view = setup({
    guarded: (id) => {
      if (id === "guarded-press") return Promise.resolve("unsupported");
      entered.resolve();
      return reply.promise;
    },
  });
  await view.press();
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "ordinary" },
    handlesPress: true,
    phase: "settled",
    feedback: { headline: "unverified", entries: [] },
    notice: "unsupported",
  });
  expect(view.mutations).toHaveLength(1);
  expect(view.reads).toEqual([]);
  view.update({ guarded: false });
  expect(view.getSnapshot().handlesPress).toBe(false);
  view.update({ guarded: true }, false);
  const press = view.press();
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "guarded_remote" },
    handlesPress: true,
    notice: null,
    phase: "pending",
  });
  await entered.promise;
  expect(await view.press()).toEqual({ kind: "ignored", reason: "in_flight" });
  expect(view.mutations).toEqual([
    { kind: "guarded", id: "guarded-press" },
    { kind: "guarded", id: "press-2" },
  ]);
  reply.resolve("accepted");
  await press;
  view.unmount();
});

it.each(["web", "mobile"] as const)(
  "drops the unsupported follow-up when a local run starts on %s",
  async (client) => {
    const view = setup({
      options: { client, access: "direct" },
      guarded: async () => "unsupported",
    });
    await view.press();
    expect(view.getSnapshot()).toMatchObject({ handlesPress: true, notice: "unsupported" });
    view.update({ work: localRun });
    expect(view.getSnapshot()).toMatchObject({
      action: { kind: client === "web" ? "ordinary" : "interrupt_run" },
      handlesPress: false,
      feedback: null,
      notice: null,
    });
    expect(view.mutations).toEqual([{ kind: "guarded", id: "guarded-press" }]);
    view.unmount();
  },
);

it.each([
  ["local_work", "settles"],
  ["unsupported", "settles"],
  ["local_work", "rejects"],
  ["unsupported", "rejects"],
  ["unsupported", "returns a failure"],
  ["local_work", "changes socket"],
  ["unsupported", "unsubscribes"],
  ["local_work", "times out and retries"],
  ["unsupported", "times out and retries"],
] as const)("holds the ordinary follow-up for %s until it %s", async (refusal, until) => {
  const reply = Promise.withResolvers<LegacyReply>();
  const retry = Promise.withResolvers<void>();
  const legacy = vi
    .fn<(signal?: AbortSignal) => Promise<LegacyReply>>()
    .mockReturnValueOnce(reply.promise)
    .mockReturnValue(retry.promise);
  const view = setup({
    guarded: async () => (refusal === "unsupported" ? "unsupported" : "accepted"),
    legacy,
  });
  await view.press();
  if (refusal === "local_work") view.reads[0]!.emit(decode(wire.local_work));
  expect(view.getSnapshot().notice).toBe(refusal);
  const refused = view.getSnapshot();

  const ordinary = view.press();
  const whileFollowing = view.getSnapshot();
  expect(await view.press()).toEqual({ kind: "ignored", reason: "in_flight" });
  expect(view.mutations).toEqual([
    { kind: "guarded", id: "guarded-press" },
    { kind: "legacy", runId: undefined },
  ]);

  if (until === "changes socket" || until === "unsubscribes") {
    if (until === "changes socket") view.update({ connection: { generation: 2 } });
    else view.unmount();
    expect(view.getSnapshot().phase).toBe("cleared");
    expect(legacy.mock.calls[0]?.[0]?.aborted).toBe(true);
  }

  if (until === "rejects") {
    const rejected = expect(ordinary).rejects.toThrow("Stop was rejected");
    reply.reject(new Error("Stop was rejected"));
    await rejected;
    expect(view.getSnapshot()).toEqual(refused);
  } else if (until === "returns a failure") {
    reply.resolve(ordinaryFailure);
    await expect(ordinary).resolves.toEqual({ kind: "legacy", result: ordinaryFailure });
    expect(view.getSnapshot()).toEqual(refused);
  } else if (until === "times out and retries") {
    view.advance(9_999);
    expect(view.getSnapshot().phase).toBe("pending");
    view.advance(1);
    expect(view.getSnapshot()).toEqual(refused);
    await expect(ordinary).resolves.toEqual({ kind: "timed_out" });
    expect(legacy.mock.calls[0]?.[0]?.aborted).toBe(true);
    expect(legacy).toHaveBeenCalledOnce();

    const second = view.press();
    const pending = view.getSnapshot();
    expect(pending.phase).toBe("pending");
    expect(view.mutations).toEqual([
      { kind: "guarded", id: "guarded-press" },
      { kind: "legacy", runId: undefined },
      { kind: "legacy", runId: undefined },
    ]);
    reply.reject(new Error("Late failure from the first ordinary Stop"));
    await reply.promise.catch(() => undefined);
    expect(view.getSnapshot()).toBe(pending);
    retry.resolve();
    await expect(second).resolves.toEqual({ kind: "legacy", result: undefined });
  } else {
    reply.resolve();
    await expect(ordinary).resolves.toEqual({ kind: "legacy", result: undefined });
  }
  expect(view.getSnapshot().phase).toBe(
    until === "rejects" || until === "returns a failure" ? "settled" : "cleared",
  );
  expect(whileFollowing).toEqual({ ...refused, phase: "pending" });
  expect(view.activeTimers()).toBe(0);
  view.unmount();
});

it.each([
  ["dismisses", "unavailable"],
  ["unsubscribes", "unbound"],
] as const)(
  "skips dispatch when a listener %s as the store publishes the ordinary follow-up",
  async (event, reason) => {
    const view = setup({ guarded: async () => "unsupported", skipSubscribe: true });
    const unsubscribe = view.subscribe(() => {
      const { phase, notice } = view.getSnapshot();
      if (phase !== "pending" || notice !== "unsupported") return;
      if (event === "dismisses") view.dismiss();
      else unsubscribe();
    });

    try {
      await view.press();
      expect(view.getSnapshot().notice).toBe("unsupported");
      const result = await view.press();
      expect(view.mutations).toEqual([{ kind: "guarded", id: "guarded-press" }]);
      expect(result).toEqual({ kind: "ignored", reason });
      expect(view.getSnapshot()).toEqual(presentation.cleared);
      expect(view.activeTimers()).toBe(0);
    } finally {
      unsubscribe();
    }
  },
);

it("sends only the retry when a listener expires the bound as the store publishes the ordinary follow-up", async () => {
  const view = setup({ guarded: async () => "unsupported" });
  await view.press();
  const retry = Promise.withResolvers<ReturnType<typeof view.press>>();
  let expired = false;
  const unsubscribe = view.subscribe(() => {
    if (expired || view.getSnapshot().phase !== "pending") return;
    expired = true;
    view.advance(10_000);
    retry.resolve(view.press());
  });

  try {
    await expect(view.press()).resolves.toEqual({ kind: "timed_out" });
    await expect(retry.promise).resolves.toEqual({ kind: "legacy", result: undefined });
    expect(view.mutations).toEqual([
      { kind: "guarded", id: "guarded-press" },
      { kind: "legacy", runId: undefined },
    ]);
    expect(view.getSnapshot()).toEqual(presentation.cleared);
    expect(view.activeTimers()).toBe(0);
  } finally {
    unsubscribe();
    view.unmount();
  }
});

it.each([
  ["operate authority is lost", { canOperate: false }, "none", false],
  ["the capability is lost", { guarded: false }, "ordinary", false],
  ["the projection disappears", { work: null }, "none", false],
  ["work ends", { work: idleWork }, "none", false],
  ["a live local run starts", { work: localRun }, "ordinary", false],
  ["another remote-only slice starts", { work: { ...work } }, "guarded_remote", true],
] as const)(
  "discards the refusal and aborts its follow-up when %s",
  async (_name, facts, kind, owned) => {
    const reply = Promise.withResolvers<void>();
    const legacy = vi.fn<(signal?: AbortSignal) => Promise<void>>(() => reply.promise);
    const view = setup({ legacy });
    await view.press();
    view.reads[0]!.emit(decode(wire.local_work));
    const press = view.press();
    expect(view.getSnapshot().phase).toBe("pending");
    view.update(facts);
    expect(view.getSnapshot()).toMatchObject({
      action: { kind },
      handlesPress: owned,
      phase: "cleared",
      notice: null,
      feedback: null,
      canDismiss: false,
    });
    expect(view.activeTimers()).toBe(0);
    expect(legacy.mock.calls[0]?.[0]?.aborted).toBe(true);
    if (!owned) expect(await view.press()).toEqual({ kind: "ignored", reason: "unavailable" });
    reply.resolve();
    await press;
    expect(view.getSnapshot().phase).toBe("cleared");
    view.unmount();
  },
);

it.each(["canOperate", "guarded"] as const)(
  "does not revive a timed-out refusal when %s recovers",
  async (field) => {
    const reply = Promise.withResolvers<void>();
    const view = setup({ legacy: () => reply.promise });
    await view.press();
    view.reads[0]!.emit(decode(wire.local_work));
    const press = view.press();
    view.advance(10_000);
    await expect(press).resolves.toEqual({ kind: "timed_out" });
    view.update({ [field]: false });
    expect(view.getSnapshot().handlesPress).toBe(false);
    view.update({ [field]: true });
    expect(view.getSnapshot()).toEqual(presentation.cleared);
    await view.press();
    expect(view.mutations.at(-1)).toEqual({ kind: "guarded", id: "press-2" });
    reply.resolve();
    view.unmount();
  },
);

it("accepts a new ordinary follow-up in the abort listener of a timed-out one", async () => {
  const held = Promise.withResolvers<void>();
  const retried = Promise.withResolvers<ReturnType<ReturnType<typeof setup>["press"]>>();
  const legacy = vi.fn<(signal?: AbortSignal) => Promise<void>>();
  const view = setup({ legacy });
  legacy
    .mockImplementationOnce((signal) => {
      signal?.addEventListener("abort", () => retried.resolve(view.press()), { once: true });
      return held.promise;
    })
    .mockResolvedValueOnce(undefined);
  await view.press();
  view.reads[0]!.emit(decode(wire.local_work));
  const first = view.press();
  view.advance(10_000);
  await expect(first).resolves.toEqual({ kind: "timed_out" });
  await expect(retried.promise).resolves.toEqual({ kind: "legacy", result: undefined });
  expect(legacy).toHaveBeenCalledTimes(2);
  expect(view.getSnapshot()).toEqual(presentation.cleared);
  held.resolve();
  view.unmount();
});

it.each([
  ["remote-only work", {}, { client: "web", access: "direct" }, "guarded_remote"],
  ["gate off", { guarded: false }, { client: "web", access: "direct" }, "ordinary"],
  [
    "older server",
    { guarded: false, threadStop: false },
    { client: "web", access: "direct" },
    "ordinary",
  ],
  [
    "visible local work",
    { work: { ...work, remoteOnly: false } },
    { client: "web", access: "direct" },
    "ordinary",
  ],
  [
    "known mobile run",
    { work: { ...work, runId: RunId.make("live") } },
    { client: "mobile", access: "direct" },
    "interrupt_run",
  ],
  ["viewer", { canOperate: false }, { client: "web", access: "direct" }, "none"],
  ["linked view", {}, { client: "mobile", access: "linked" }, "none"],
  ["guest view", {}, { client: "web", access: "guest" }, "none"],
  ["disconnected", { connection: null }, { client: "web", access: "direct" }, "none"],
  ["no projection", { work: null }, { client: "web", access: "direct" }, "none"],
  ["no work", { work: idleWork }, { client: "web", access: "direct" }, "none"],
] as const)(
  "publishes the action and model ownership for %s",
  async (_name, facts, options, kind) => {
    const view = setup({ facts, options });
    const owned = kind === "guarded_remote";
    expect(view.getSnapshot()).toMatchObject({ action: { kind }, handlesPress: owned });
    if (!owned) {
      expect(await view.press()).toEqual({ kind: "ignored", reason: "unavailable" });
      expect(view.mutations).toEqual([]);
      expect(view.reads).toEqual([]);
      expect(view.activeTimers()).toBe(0);
    }
    view.unmount();
  },
);

const ready = presentation.cleared;
const awaitingGuard = presentation.optimistic_pending;
const refusedLocal = presentation.local_work;
const following = presentation.local_work_follow_up_pending;
const guardedUnknown = {
  ...ready,
  phase: "settled",
  feedback: { headline: "unverified", entries: [] },
  canDismiss: true,
};
const forShell = { ...ready, action: refusedLocal.action, handlesPress: false };
const disconnectedIdle = {
  ...ready,
  action: presentation.disconnected.action,
  handlesPress: false,
};
const guardedWithoutCapability = {
  ...guardedUnknown,
  action: forShell.action,
  handlesPress: false,
};
const guardedWithoutAuthority = {
  ...guardedUnknown,
  action: presentation.permission_denied.action,
  handlesPress: false,
};
const awaitingWithLocalWork = { ...awaitingGuard, action: forShell.action, handlesPress: false };
const awaitingWithNoWork = {
  ...awaitingGuard,
  action: presentation.no_work.action,
  handlesPress: false,
};
const confirmed = presentation.removed;
const confirmedWithLocalWork = { ...confirmed, action: forShell.action, handlesPress: false };
const confirmedWithNoWork = {
  ...confirmed,
  action: presentation.no_work.action,
  handlesPress: false,
};
const guardedAfterBound = { ...awaitingGuard, phase: "settled" };
const origins = ["idle", "dispatching", "reading", "settled", "refused", "follow-up"] as const;

const transitions = [
  // Idle, dispatching, reading, settled, refused, follow-up.
  ["press", awaitingGuard, awaitingGuard, awaitingGuard, awaitingGuard, following, following],
  ["dismiss", ready, ready, ready, ready, ready, ready],
  ["accepted reply", ready, awaitingGuard, awaitingGuard, confirmed, refusedLocal, following],
  ["uncertain reply", ready, guardedUnknown, awaitingGuard, confirmed, refusedLocal, following],
  ["unverified reply", ready, guardedUnknown, awaitingGuard, confirmed, refusedLocal, following],
  ["dispatch throws", ready, guardedUnknown, awaitingGuard, confirmed, refusedLocal, following],
  [
    "unsupported reply",
    ready,
    presentation.unsupported_dispatch,
    awaitingGuard,
    confirmed,
    refusedLocal,
    following,
  ],
  ["frame", ready, awaitingGuard, presentation.pending, confirmed, refusedLocal, following],
  ["settled frame", ready, awaitingGuard, confirmed, confirmed, refusedLocal, following],
  ["refusal frame", ready, awaitingGuard, refusedLocal, confirmed, refusedLocal, following],
  ["stream end", ready, awaitingGuard, guardedUnknown, confirmed, refusedLocal, following],
  ["bound", ready, guardedAfterBound, guardedAfterBound, confirmed, refusedLocal, refusedLocal],
  ["connection change", ready, guardedUnknown, guardedUnknown, guardedUnknown, ready, ready],
  [
    "disconnect",
    disconnectedIdle,
    presentation.disconnected,
    presentation.disconnected,
    presentation.disconnected,
    disconnectedIdle,
    disconnectedIdle,
  ],
  [
    "capability loss",
    forShell,
    guardedWithoutCapability,
    guardedWithoutCapability,
    guardedWithoutCapability,
    forShell,
    forShell,
  ],
  [
    "authority loss",
    presentation.permission_denied,
    guardedWithoutAuthority,
    guardedWithoutAuthority,
    guardedWithoutAuthority,
    presentation.permission_denied,
    presentation.permission_denied,
  ],
  ["new remote slice", ready, awaitingGuard, awaitingGuard, confirmed, ready, ready],
  [
    "local work starts",
    forShell,
    awaitingWithLocalWork,
    awaitingWithLocalWork,
    confirmedWithLocalWork,
    forShell,
    forShell,
  ],
  [
    "all work ends",
    presentation.no_work,
    awaitingWithNoWork,
    awaitingWithNoWork,
    confirmedWithNoWork,
    presentation.no_work,
    presentation.no_work,
  ],
  [
    "projection disappears",
    presentation.no_work,
    presentation.no_work,
    presentation.no_work,
    presentation.no_work,
    presentation.no_work,
    presentation.no_work,
  ],
  ["follow-up succeeds", ready, awaitingGuard, awaitingGuard, confirmed, refusedLocal, ready],
  ["follow-up fails", ready, awaitingGuard, awaitingGuard, confirmed, refusedLocal, refusedLocal],
  ["last unsubscribe", ready, ready, ready, ready, ready, ready],
] as const;

it.each(transitions)(
  "publishes the next snapshot after %s from every state",
  async (event, ...expected) => {
    for (const [index, origin] of origins.entries()) {
      const retiredReply = Promise.withResolvers<ComposerStopDispatchOutcome>();
      const activeReply = Promise.withResolvers<ComposerStopDispatchOutcome>();
      const retiredEntered = Promise.withResolvers<void>();
      const activeEntered = Promise.withResolvers<void>();
      const retiredFollowUpReply = Promise.withResolvers<LegacyReply>();
      const followUpReply = Promise.withResolvers<LegacyReply>();
      const legacy = vi
        .fn<(signal?: AbortSignal) => Promise<LegacyReply>>()
        .mockReturnValueOnce(retiredFollowUpReply.promise)
        .mockReturnValue(followUpReply.promise);
      const delays = new Map([
        ["guarded-press", { reply: retiredReply, entered: retiredEntered }],
        ...(origin === "dispatching"
          ? ([["press-3", { reply: activeReply, entered: activeEntered }]] as const)
          : []),
      ]);
      const view = setup({
        guarded: (id) => {
          const delay = delays.get(id);
          delay?.entered.resolve();
          return delay?.reply.promise ?? Promise.resolve("accepted");
        },
        legacy,
      });
      const retiredPress = view.press();
      await retiredEntered.promise;
      view.dismiss();
      await view.press();
      const retiredReader = view.reads[0]!;
      retiredReader.emit(decode({ ...wire.local_work, commandId: retiredReader.id }));
      const retiredFollowUp = view.press();
      expect(legacy).toHaveBeenCalledOnce();
      view.dismiss();
      expect(legacy.mock.calls[0]?.[0]?.aborted).toBe(true);

      const activePress = origin === "dispatching" ? view.press() : undefined;
      if (activePress) await activeEntered.promise;
      else if (origin !== "idle") {
        await view.press();
        const reader = view.reads[1]!;
        if (origin === "settled") {
          reader.emit(decode({ ...wire.removed, commandId: reader.id }));
        } else if (origin === "refused" || origin === "follow-up") {
          reader.emit(decode({ ...wire.local_work, commandId: reader.id }));
        }
      }
      const followUp = origin === "follow-up" ? view.press() : undefined;
      const reader = origin === "reading" ? view.reads[1]! : retiredReader;
      const emit = (frame: (typeof wire)[keyof typeof wire]) =>
        reader.emit(decode({ ...frame, commandId: reader.id }));
      const reply = async (result: ComposerStopDispatchOutcome) => {
        (activePress ? activeReply : retiredReply).resolve(result);
        await (activePress ?? retiredPress);
      };

      try {
        switch (event) {
          case "press":
            void view.press();
            break;
          case "dismiss":
            view.dismiss();
            break;
          case "accepted reply":
            await reply("accepted");
            break;
          case "uncertain reply":
            await reply("uncertain");
            break;
          case "unverified reply":
            await reply("unverified");
            break;
          case "dispatch throws":
            (activePress ? activeReply : retiredReply).reject(new Error("Guarded dispatch failed"));
            await expect(activePress ?? retiredPress).resolves.toEqual({ kind: "guarded" });
            break;
          case "unsupported reply":
            await reply("unsupported");
            break;
          case "frame":
            emit(wire.pending);
            break;
          case "settled frame":
            emit(wire.removed);
            break;
          case "refusal frame":
            emit(wire.local_work);
            break;
          case "stream end":
            await reader.end();
            break;
          case "bound":
            view.advance(25_000);
            break;
          case "connection change":
            view.update({ connection: secondSocket });
            break;
          case "disconnect":
            view.update({ connection: null });
            break;
          case "capability loss":
            view.update({ guarded: false });
            break;
          case "authority loss":
            view.update({ canOperate: false });
            break;
          case "new remote slice":
            view.update({ work: { ...work } });
            break;
          case "local work starts":
            view.update({ work: localRun });
            break;
          case "all work ends":
            view.update({ work: idleWork });
            break;
          case "projection disappears":
            view.update({ work: null });
            break;
          case "follow-up succeeds":
          case "follow-up fails": {
            const result = event === "follow-up succeeds" ? undefined : ordinaryFailure;
            const before = view.getSnapshot();
            retiredFollowUpReply.resolve(result);
            await expect(retiredFollowUp).resolves.toEqual({ kind: "legacy", result });
            expect(view.getSnapshot(), origin).toBe(before);
            if (followUp) {
              followUpReply.resolve(result);
              await expect(followUp).resolves.toEqual({ kind: "legacy", result });
            }
            break;
          }
          case "last unsubscribe":
            view.unmount();
            break;
        }
        const next = expected[index]!;
        expect(view.getSnapshot(), origin).toEqual(next);
        expect(view.activeTimers(), origin).toBe(next.phase === "pending" ? 1 : 0);
      } finally {
        view.unmount();
        retiredReply.resolve("accepted");
        activeReply.resolve("accepted");
        retiredFollowUpReply.resolve();
        followUpReply.resolve();
      }
    }
  },
);

it("pins the complete composer presentation fixture", async () => {
  const frames = await Promise.all(
    Object.entries(wire).map(async ([name, frame]) => {
      const view = setup();
      await view.press();
      view.reads[0]!.emit(decode(frame));
      const value = view.getSnapshot();
      view.unmount();
      return [name, value] as const;
    }),
  );
  const followUps = await Promise.all(
    (["local_work", "unsupported"] as const).map(async (reason) => {
      const reply = Promise.withResolvers<void>();
      const view = setup({
        guarded: async () => (reason === "unsupported" ? reason : "accepted"),
        legacy: () => reply.promise,
      });
      await view.press();
      if (reason === "local_work") view.reads[0]!.emit(decode(wire.local_work));
      const sent = view.press();
      const value = view.getSnapshot();
      reply.resolve();
      await sent;
      view.unmount();
      return [reason + "_follow_up_pending", value] as const;
    }),
  );
  const pending = setup();
  const press = pending.press();
  const optimisticPending = pending.getSnapshot();
  await press;
  pending.update({ connection: null });
  const disconnected = pending.getSnapshot();
  pending.dismiss();
  pending.update({ connection: socket });
  const cleared = pending.getSnapshot();
  pending.unmount();
  const viewer = setup({ facts: { canOperate: false } });
  const linked = setup({ options: { client: "web", access: "linked" } });
  const idle = setup({ facts: { work: null } });
  const olderServer = setup({ facts: { guarded: false, threadStop: false } });
  const unsupported = setup({ guarded: async () => "unsupported" });
  await unsupported.press();
  const knownRun = setup({
    options: { client: "mobile", access: "direct" },
    facts: { work: { ...work, runId: RunId.make("live") } },
  });
  const actual = {
    ...Object.fromEntries(frames),
    ...Object.fromEntries(followUps),
    optimistic_pending: optimisticPending,
    disconnected,
    cleared,
    permission_denied: viewer.getSnapshot(),
    connect_directly: linked.getSnapshot(),
    no_work: idle.getSnapshot(),
    unsupported_dispatch: unsupported.getSnapshot(),
    ordinary_no_capability: olderServer.getSnapshot(),
    known_mobile_run: knownRun.getSnapshot(),
  };
  viewer.unmount();
  linked.unmount();
  idle.unmount();
  unsupported.unmount();
  olderServer.unmount();
  knownRun.unmount();
  expect(actual).toEqual(presentation);
});
