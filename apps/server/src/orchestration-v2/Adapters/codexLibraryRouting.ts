import type { OrchestrationV2ProviderThread, ProviderThreadId } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

export type CodexLibrary = Extract<
  ProviderAdapter.ProviderLibraryRuntime,
  { readonly harness: "codex" }
>;

/** The members the Codex runtime always defines, so routing never drops one. */
export type CodexSessionRuntime = ProviderAdapter.ProviderAdapterV2SessionRuntime &
  Required<
    Pick<
      ProviderAdapter.ProviderAdapterV2SessionRuntime,
      | "canReuseContextUsage"
      | "normalizeThreadLoadModelSelection"
      | "hasPendingBackgroundWork"
      | "hasPendingBackgroundWorkForThread"
      | "compactThread"
      | "injectHistory"
      | "resumeTurn"
      | "applyModelSelection"
      | "unloadThread"
      | "uploadFeedback"
      | "mcpApps"
    >
  >;

/**
 * Where one app-server runtime emits, when the Library router owns the session's event stream.
 * Emitting straight into the router's queue keeps events in the order and on the fiber they
 * were produced, exactly as a single app-server's own queue does.
 */
export const CodexAppServerEventSink = Context.Reference<
  | {
      readonly offer: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
      readonly fail: (
        error: ProviderAdapter.ProviderAdapterEventStreamError,
      ) => Effect.Effect<void>;
    }
  | undefined
>("t3/orchestration-v2/Adapters/codexLibraryRouting/CodexAppServerEventSink", {
  defaultValue: () => undefined,
});

const libraryOf = (policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy | undefined) =>
  policy?.library?.harness === "codex" ? policy.library : undefined;

const keyOf = (library: CodexLibrary | undefined) => library?.processKey ?? "";

/**
 * Codex applies skill roots to a whole app-server, while one Codex provider session serves
 * threads from many projects. Each distinct Library projection therefore gets its own
 * app-server inside the session, and every thread call goes to the app-server that loaded the
 * thread. Threads without a projection share the plain app-server.
 */
export const makeLibraryRoutedCodexRuntime = Effect.fn("CodexAdapterV2.makeLibraryRoutedRuntime")(
  function* (input: {
    readonly initial: CodexLibrary | undefined;
    /** Opens one app-server and its runtime; it must release them when the scope closes. */
    readonly open: (
      library: CodexLibrary | undefined,
    ) => Effect.Effect<CodexSessionRuntime, ProviderAdapter.ProviderAdapterV2Error, Scope.Scope>;
  }) {
    const sessionScope = yield* Scope.Scope;
    const events = yield* Queue.unbounded<
      ProviderAdapter.ProviderAdapterV2Event,
      ProviderAdapter.ProviderAdapterEventStreamError
    >();
    const runtimes = new Map<string, CodexSessionRuntime>();
    const threadKeys = new Map<ProviderThreadId, string>();
    const requestKeys = new Map<string, string>();
    const openPermit = yield* Semaphore.make(1);

    // Event bookkeeping runs once per provider event inside the forwarding fiber.
    const track = (key: string, event: ProviderAdapter.ProviderAdapterV2Event) => {
      if (event.type === "runtime_request.updated") {
        requestKeys.set(String(event.runtimeRequest.id), key);
      } else if (event.type === "provider_thread.updated") {
        // Native subagent threads first appear here; explicit loads below take precedence.
        if (!threadKeys.has(event.providerThread.id)) {
          threadKeys.set(event.providerThread.id, key);
        }
      }
    };

    const runtimeFor = (library: CodexLibrary | undefined) =>
      openPermit.withPermit(
        Effect.gen(function* () {
          const key = keyOf(library);
          const existing = runtimes.get(key);
          if (existing !== undefined) return existing;
          const scope = yield* Scope.fork(sessionScope);
          let started = false;
          let earlyFailure: ProviderAdapter.ProviderAdapterEventStreamError | undefined;
          const sink = {
            // Bookkeeping runs on the emitting fiber, before anyone can act on the event.
            offer: (event: ProviderAdapter.ProviderAdapterV2Event) =>
              Effect.sync(() => track(key, event)).pipe(
                Effect.andThen(Queue.offer(events, event)),
                Effect.asVoid,
              ),
            // One app-server ending retires the whole session, as the shared one always has.
            // Until its start succeeds, a failure is held: a failed start reports its own error.
            fail: (error: ProviderAdapter.ProviderAdapterEventStreamError) =>
              Effect.suspend(() => {
                if (started) return Queue.fail(events, error).pipe(Effect.asVoid);
                earlyFailure ??= error;
                return Effect.void;
              }),
          };
          // A failed start closes its own app-server and leaves the other runtimes untouched.
          const runtime = yield* input.open(library).pipe(
            Effect.provideService(CodexAppServerEventSink, sink),
            Effect.provideService(Scope.Scope, scope),
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
          );
          started = true;
          if (earlyFailure !== undefined) yield* Queue.fail(events, earlyFailure);
          runtimes.set(key, runtime);
          return runtime;
        }),
      );

    const initialRuntime = yield* runtimeFor(input.initial);

    const routed = (providerThread: OrchestrationV2ProviderThread) =>
      runtimes.get(threadKeys.get(providerThread.id) ?? keyOf(input.initial)) ?? initialRuntime;

    /** Turn calls carry the admitted Library; a thread already loaded stays where it is. */
    const routedForTurn = (
      providerThread: OrchestrationV2ProviderThread,
      policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
    ) => {
      const key = threadKeys.get(providerThread.id);
      return key === undefined
        ? runtimeFor(libraryOf(policy))
        : Effect.succeed(runtimes.get(key) ?? initialRuntime);
    };

    /**
     * Loads a thread on the app-server for its Library. A thread re-admitted with another
     * projection is unloaded from its previous app-server first, so no two load it at once.
     */
    const load = Effect.fnUntraced(function* (
      library: CodexLibrary | undefined,
      previous: OrchestrationV2ProviderThread | undefined,
      run: (
        runtime: CodexSessionRuntime,
      ) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterV2Error>,
    ) {
      const key = keyOf(library);
      const runtime = yield* runtimeFor(library);
      const previousKey = previous === undefined ? undefined : threadKeys.get(previous.id);
      if (previous !== undefined && previousKey !== undefined && previousKey !== key) {
        const previousRuntime = runtimes.get(previousKey);
        if (previousRuntime !== undefined) {
          yield* previousRuntime.unloadThread({ providerThread: previous });
        }
        threadKeys.delete(previous.id);
      }
      const providerThread = yield* run(runtime);
      threadKeys.set(providerThread.id, key);
      return providerThread;
    });

    const runtime: CodexSessionRuntime = {
      instanceId: initialRuntime.instanceId,
      driver: initialRuntime.driver,
      providerSessionId: initialRuntime.providerSessionId,
      get providerSession() {
        return initialRuntime.providerSession;
      },
      events: Stream.fromEffectRepeat(Queue.take(events)),
      canReuseContextUsage: initialRuntime.canReuseContextUsage,
      normalizeThreadLoadModelSelection: initialRuntime.normalizeThreadLoadModelSelection,
      hasPendingBackgroundWork: Effect.suspend(() =>
        Effect.forEach([...runtimes.values()], (inner) => inner.hasPendingBackgroundWork),
      ).pipe(Effect.map((pending) => pending.some(Boolean))),
      hasPendingBackgroundWorkForThread: (providerThread, options) =>
        Effect.suspend(() =>
          routed(providerThread).hasPendingBackgroundWorkForThread(providerThread, options),
        ),
      ensureThread: (threadInput) =>
        load(libraryOf(threadInput.runtimePolicy), threadInput.existingProviderThread, (inner) =>
          inner.ensureThread(threadInput),
        ),
      resumeThread: (threadInput) =>
        threadInput.runtimePolicy === undefined
          ? Effect.suspend(() => routed(threadInput.providerThread).resumeThread(threadInput))
          : load(libraryOf(threadInput.runtimePolicy), threadInput.providerThread, (inner) =>
              inner.resumeThread(threadInput),
            ),
      forkThread: (threadInput) =>
        load(libraryOf(threadInput.runtimePolicy), undefined, (inner) =>
          inner.forkThread(threadInput),
        ),
      startTurn: (turnInput) =>
        routedForTurn(turnInput.providerThread, turnInput.runtimePolicy).pipe(
          Effect.flatMap((inner) => inner.startTurn(turnInput)),
        ),
      resumeTurn: (turnInput) =>
        routedForTurn(turnInput.providerThread, turnInput.runtimePolicy).pipe(
          Effect.flatMap((inner) => inner.resumeTurn(turnInput)),
        ),
      compactThread: (turnInput) =>
        routedForTurn(turnInput.providerThread, turnInput.runtimePolicy).pipe(
          Effect.flatMap((inner) => inner.compactThread(turnInput)),
        ),
      injectHistory: (historyInput) =>
        Effect.suspend(() => routed(historyInput.providerThread).injectHistory(historyInput)),
      steerTurn: (steerInput) =>
        Effect.suspend(() => routed(steerInput.providerThread).steerTurn(steerInput)),
      applyModelSelection: (selectionInput) =>
        Effect.suspend(() =>
          routed(selectionInput.providerThread).applyModelSelection(selectionInput),
        ),
      unloadThread: (unloadInput) =>
        Effect.suspend(() => routed(unloadInput.providerThread).unloadThread(unloadInput)),
      interruptTurn: (interruptInput) =>
        Effect.suspend(() => routed(interruptInput.providerThread).interruptTurn(interruptInput)),
      respondToRuntimeRequest: (requestInput) =>
        Effect.suspend(() =>
          (
            runtimes.get(requestKeys.get(String(requestInput.requestId)) ?? keyOf(input.initial)) ??
            initialRuntime
          ).respondToRuntimeRequest(requestInput),
        ),
      uploadFeedback: (feedbackInput) =>
        Effect.suspend(() => routed(feedbackInput.providerThread).uploadFeedback(feedbackInput)),
      mcpApps: {
        listTools: (toolInput) =>
          Effect.suspend(() => routed(toolInput.providerThread).mcpApps.listTools(toolInput)),
        callTool: (toolInput) =>
          Effect.suspend(() => routed(toolInput.providerThread).mcpApps.callTool(toolInput)),
        readResource: (resourceInput) =>
          Effect.suspend(() =>
            routed(resourceInput.providerThread).mcpApps.readResource(resourceInput),
          ),
      },
      readThreadSnapshot: (snapshotInput) =>
        Effect.suspend(() =>
          routed(snapshotInput.providerThread).readThreadSnapshot(snapshotInput),
        ),
      rollbackThread: (rollbackInput) =>
        Effect.suspend(() => routed(rollbackInput.providerThread).rollbackThread(rollbackInput)),
    };
    return runtime;
  },
);
