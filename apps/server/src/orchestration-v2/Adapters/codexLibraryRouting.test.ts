import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import {
  CodexAppServerEventSink,
  makeLibraryRoutedCodexRuntime,
  type CodexLibrary,
  type CodexSessionRuntime,
} from "./codexLibraryRouting.ts";

const DRIVER = ProviderDriverKind.make("codex");
const SESSION = ProviderSessionId.make("provider-session-library-routing");

const library = (processKey: string): CodexLibrary => ({
  harness: "codex",
  processKey,
  skillRoots: [`/state/library/projections/codex/${processKey}/skills`],
  threadMcpServers: [],
});

const policy = (processKey?: string): ProviderAdapter.ProviderAdapterV2RuntimePolicy => ({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
  ...(processKey === undefined ? {} : { library: library(processKey) }),
});

const providerThread = (name: string): OrchestrationV2ProviderThread => {
  const now = DateTime.makeUnsafe(0);
  return {
    id: ProviderThreadId.make(`provider-thread-${name}`),
    driver: DRIVER,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: SESSION,
    appThreadId: ThreadId.make(`thread-${name}`),
    ownerNodeId: null,
    nativeThreadRef: { driver: DRIVER, nativeId: `native-${name}`, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
};

const turnInput = (thread: OrchestrationV2ProviderThread, processKey?: string) =>
  ({
    threadId: thread.appThreadId!,
    providerThread: thread,
    runtimePolicy: policy(processKey),
  }) as unknown as ProviderAdapter.ProviderAdapterV2TurnInput;

/**
 * Fake app-servers: every call is logged as `<method>:<processKey or "plain">`, and `sinks`
 * holds the event sink the router gave each one.
 */
const makeHarness = (
  options: {
    readonly failOpen?: (key: string) => boolean;
  } = {},
) => {
  const log: Array<string> = [];
  const closed: Array<string> = [];
  const sinks = new Map<
    string,
    {
      readonly offer: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
      readonly fail: (
        error: ProviderAdapter.ProviderAdapterEventStreamError,
      ) => Effect.Effect<void>;
    }
  >();
  const open = (opened: CodexLibrary | undefined) =>
    Effect.gen(function* () {
      const key = opened?.processKey ?? "plain";
      log.push(`open:${key}`);
      yield* Effect.addFinalizer(() => Effect.sync(() => closed.push(key)));
      const sink = yield* CodexAppServerEventSink;
      if (sink !== undefined) sinks.set(key, sink);
      if (options.failOpen?.(key) === true) {
        return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: DRIVER,
          providerSessionId: SESSION,
          cause: "skills/extraRoots/set rejected",
        });
      }
      const record = (method: string) => Effect.sync(() => log.push(`${method}:${key}`));
      const loaded = (method: string, thread: OrchestrationV2ProviderThread) =>
        record(method).pipe(Effect.as(thread));
      const runtime: CodexSessionRuntime = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: DRIVER,
        providerSessionId: SESSION,
        providerSession: undefined as never,
        events: Stream.never,
        canReuseContextUsage: () => true,
        normalizeThreadLoadModelSelection: (selection) => selection,
        hasPendingBackgroundWork: Effect.succeed(key === "k1"),
        hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
        ensureThread: (input) =>
          loaded("ensure", providerThread(String(input.threadId).replace(/^thread-/, ""))),
        resumeThread: (input) => loaded("resume", input.providerThread),
        forkThread: (input) =>
          loaded("fork", providerThread(String(input.targetThreadId).replace(/^thread-/, ""))),
        prepareStartTurn: (input) => record("prepare").pipe(Effect.as(input)),
        startTurn: () => record("start"),
        resumeTurn: () => record("resumeTurn"),
        compactThread: () => record("compact"),
        injectHistory: () => record("inject").pipe(Effect.as(true)),
        steerTurn: () => record("steer"),
        applyModelSelection: () => record("select"),
        applyThreadTitle: () => record("rename"),
        unloadThread: (input) => record(`unload(${input.providerThread.appThreadId})`),
        interruptTurn: () => record("interrupt"),
        respondToRuntimeRequest: () => record("respond"),
        uploadFeedback: () => record("feedback").pipe(Effect.as({ feedbackId: "f" })),
        mcpApps: {
          listTools: () => record("listTools").pipe(Effect.as([])),
          callTool: () => Effect.die("unused"),
          readResource: () => Effect.die("unused"),
        },
        mcpSignIn: {
          start: () =>
            record("sign-in").pipe(
              Effect.as({ authorizationUrl: `https://${key}.example.test/authorize` }),
            ),
          complete: () => record("complete-sign-in").pipe(Effect.asVoid),
        },
        readThreadSnapshot: (input) =>
          record("snapshot").pipe(
            Effect.as({
              providerThread: input.providerThread,
              providerTurns: [],
              messages: [],
              runtimeRequests: [],
            }),
          ),
        rollbackThread: (input) =>
          record("rollback").pipe(
            Effect.as({
              providerThread: input.providerThread,
              providerTurns: [],
              messages: [],
              runtimeRequests: [],
            }),
          ),
      };
      return runtime;
    });
  return { log, closed, sinks, open };
};

describe("makeLibraryRoutedCodexRuntime", () => {
  it.effect("gives each Library projection one app-server and routes threads to it", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const runtime = yield* makeLibraryRoutedCodexRuntime({
        initial: undefined,
        open: harness.open,
      });
      const a = providerThread("a");
      const b = providerThread("b");
      const c = providerThread("c");

      yield* runtime.ensureThread({
        threadId: a.appThreadId!,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimePolicy: policy("k1"),
      });
      yield* runtime.resumeThread({ providerThread: b, runtimePolicy: policy() });
      // Two threads of one projection arriving together still share one app-server.
      yield* Effect.all(
        [
          runtime.resumeThread({ providerThread: c, runtimePolicy: policy("k2") }),
          runtime.startTurn(turnInput(providerThread("d"), "k2")),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(harness.log.slice(0, 4), [
        "open:plain",
        "open:k1",
        "ensure:k1",
        "resume:plain",
      ]);
      assert.deepStrictEqual(harness.log.slice(4).toSorted(), ["open:k2", "resume:k2", "start:k2"]);
      harness.log.length = 0;

      const prepared = yield* runtime.prepareStartTurn(turnInput(a, "k1"));
      yield* runtime.startTurn(prepared);
      yield* runtime.startTurn(turnInput(b));
      yield* runtime.applyThreadTitle({ providerThread: a, title: "Renamed" });
      yield* runtime.interruptTurn({ providerThread: a, providerTurnId: ProviderTurnId.make("t") });
      yield* runtime.readThreadSnapshot({ providerThread: c });
      yield* runtime.unloadThread({ providerThread: b });
      assert.isDefined(runtime.mcpSignIn);
      const credentials = { providerThread: c, server: "fixture" };
      assert.deepStrictEqual(yield* runtime.mcpSignIn.start(credentials), {
        authorizationUrl: "https://k2.example.test/authorize",
      });
      yield* runtime.mcpSignIn.complete({
        ...credentials,
        callbackUrl: "http://localhost/callback",
      });
      assert.deepStrictEqual(harness.log, [
        "prepare:k1",
        "start:k1",
        "start:plain",
        "rename:k1",
        "interrupt:k1",
        "snapshot:k2",
        `unload(${b.appThreadId}):plain`,
        "sign-in:k2",
        "complete-sign-in:k2",
      ]);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork);
    }).pipe(Effect.scoped),
  );

  it.effect("unloads a re-admitted thread from its previous app-server first", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const runtime = yield* makeLibraryRoutedCodexRuntime({
        initial: library("k1"),
        open: harness.open,
      });
      const a = providerThread("a");
      yield* runtime.resumeThread({ providerThread: a, runtimePolicy: policy("k1") });
      yield* runtime.resumeThread({ providerThread: a, runtimePolicy: policy("k1") });
      yield* runtime.resumeThread({ providerThread: a, runtimePolicy: policy("k2") });
      yield* runtime.startTurn(turnInput(a, "k1"));
      assert.deepStrictEqual(harness.log, [
        "open:k1",
        "resume:k1",
        "resume:k1",
        "open:k2",
        `unload(${a.appThreadId}):k1`,
        "resume:k2",
        // The thread now lives on k2; a stale policy cannot pull it back.
        "start:k2",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("routes a call without a policy by the target thread's own admission", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const admissions = new Map<string, CodexLibrary | undefined>([
        ["thread-a", library("k1")],
        ["thread-b", library("k2")],
        ["thread-plain", undefined],
        ["thread-fork", library("k3")],
      ]);
      const runtime = yield* makeLibraryRoutedCodexRuntime({
        initial: library("k1"),
        admitted: (threadId) =>
          admissions.has(threadId)
            ? Effect.succeed({ cwd: null, library: admissions.get(threadId) })
            : Effect.fail(
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: DRIVER,
                  detail: "selection refused",
                }),
              ),
        open: harness.open,
      });
      const rollback = (thread: OrchestrationV2ProviderThread) =>
        runtime.rollbackThread({
          providerThread: thread,
          target: { type: "thread_start", checkpointId: "c" as never, appRunOrdinal: 0 },
          providerThreadTurns: [],
        });

      // Neither thread was loaded here, as after a restart: never the opener's projection.
      yield* rollback(providerThread("b"));
      yield* rollback(providerThread("plain"));
      yield* runtime.resumeThread({ providerThread: providerThread("b") });
      yield* runtime.forkThread({
        sourceProviderThread: providerThread("b"),
        targetThreadId: ThreadId.make("thread-fork"),
      });
      const refused = yield* rollback(providerThread("refused")).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(refused));
      // A probe or unload of a thread no app-server holds opens nothing.
      yield* runtime.unloadThread({ providerThread: providerThread("unseen") });
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread(providerThread("unseen")));
      assert.deepStrictEqual(harness.log, [
        "open:k1",
        "open:k2",
        "rollback:k2",
        "open:plain",
        "rollback:plain",
        "resume:k2",
        "open:k3",
        "fork:k3",
      ]);
      harness.log.length = 0;

      // A thread re-admitted with another projection leaves its previous app-server first.
      const a = providerThread("a");
      yield* runtime.resumeThread({ providerThread: a, runtimePolicy: policy("k1") });
      admissions.set("thread-a", library("k2"));
      yield* rollback(a);
      assert.deepStrictEqual(harness.log, [
        "resume:k1",
        `unload(${a.appThreadId}):k1`,
        "rollback:k2",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("never uses the opener's projection for an unknown thread without admissions", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const runtime = yield* makeLibraryRoutedCodexRuntime({
        initial: library("k1"),
        open: harness.open,
      });
      yield* runtime.readThreadSnapshot({ providerThread: providerThread("b") });
      assert.deepStrictEqual(harness.log, ["open:k1", "open:plain", "snapshot:plain"]);
    }).pipe(Effect.scoped),
  );

  it.effect("closes only the app-server whose start failed", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ failOpen: (key) => key === "k3" });
      const runtime = yield* makeLibraryRoutedCodexRuntime({
        initial: undefined,
        open: harness.open,
      });
      const events = yield* runtime.events.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const failed = yield* runtime
        .resumeThread({ providerThread: providerThread("a"), runtimePolicy: policy("k3") })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(failed));
      assert.deepStrictEqual(harness.closed, ["k3"]);
      // A failure the failed app-server reports while closing must not retire the session.
      yield* harness.sinks.get("k3")!.fail(
        new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: DRIVER,
          providerSessionId: SESSION,
          cause: "exited",
        }),
      );
      yield* runtime.startTurn(turnInput(providerThread("b")));
      assert.deepStrictEqual(harness.log.slice(-1), ["start:plain"]);
      // The retry opens a fresh app-server rather than reusing the failed one.
      yield* runtime
        .resumeThread({ providerThread: providerThread("a"), runtimePolicy: policy("k3") })
        .pipe(Effect.exit);
      assert.deepStrictEqual(
        harness.log.filter((entry) => entry === "open:k3"),
        ["open:k3", "open:k3"],
      );
      const marker = providerThread("marker");
      yield* harness.sinks.get("plain")!.offer({
        type: "provider_thread.updated",
        driver: DRIVER,
        providerThread: marker,
      });
      const [received] = yield* Fiber.join(events);
      assert.equal(received?.type, "provider_thread.updated");
    }).pipe(Effect.scoped),
  );

  it.effect("routes requests and native children to the app-server that reported them", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const runtime = yield* makeLibraryRoutedCodexRuntime({
        initial: undefined,
        open: harness.open,
      });
      const received = yield* Deferred.make<ReadonlyArray<string>>();
      yield* runtime.events.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.flatMap((all) =>
          Deferred.succeed(
            received,
            all.map((event) => event.type),
          ),
        ),
        Effect.forkScoped,
      );
      yield* runtime.resumeThread({
        providerThread: providerThread("a"),
        runtimePolicy: policy("k1"),
      });
      const child = providerThread("child");
      const requestId = RuntimeRequestId.make("request-1");
      const sink = harness.sinks.get("k1")!;
      yield* sink.offer({ type: "provider_thread.updated", driver: DRIVER, providerThread: child });
      yield* sink.offer({
        type: "runtime_request.updated",
        driver: DRIVER,
        runtimeRequest: {
          id: requestId,
          nodeId: NodeId.make("node-1"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: SESSION },
          createdAt: DateTime.makeUnsafe(0),
          resolvedAt: null,
        },
      });
      assert.deepStrictEqual(yield* Deferred.await(received), [
        "provider_thread.updated",
        "runtime_request.updated",
      ]);
      yield* runtime.respondToRuntimeRequest({ requestId, answers: {} });
      yield* runtime.interruptTurn({
        providerThread: child,
        providerTurnId: ProviderTurnId.make("t"),
      });
      assert.deepStrictEqual(harness.log.slice(-2), ["respond:k1", "interrupt:k1"]);

      // An app-server ending after its start retires the whole session's stream.
      const ended = yield* runtime.events.pipe(Stream.runDrain, Effect.exit, Effect.forkScoped);
      yield* sink.fail(
        new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: DRIVER,
          providerSessionId: SESSION,
          cause: "exited",
        }),
      );
      assert.isTrue(Exit.isFailure(yield* Fiber.join(ended)));
    }).pipe(Effect.scoped),
  );
});
