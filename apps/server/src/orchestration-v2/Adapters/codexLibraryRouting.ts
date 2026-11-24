import type { OrchestrationV2ProviderThread, ProviderThreadId, ThreadId } from "@t3tools/contracts";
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
      | "prepareStartTurn"
      | "resumeTurn"
      | "applyModelSelection"
      | "applyThreadTitle"
      | "unloadThread"
      | "uploadFeedback"
      | "mcpApps"
      | "mcpSignIn"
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
  codexLibraryOf(policy?.library);

const keyOf = (library: CodexLibrary | undefined) => library?.processKey ?? "";

const codexLibraryOf = (library: ProviderAdapter.ProviderLibraryRuntime | undefined) =>
  library?.harness === "codex" ? library : undefined;

/**
 * Codex applies skill roots to a whole app-server, while one Codex provider session serves
 * threads from many projects. Each distinct Library projection therefore gets its own
 * app-server inside the session, and every thread call goes to the app-server that loaded the
 * thread. Threads without a projection share the plain app-server.
 */
export const makeLibraryRoutedCodexRuntime = Effect.fn("CodexAdapterV2.makeLibraryRoutedRuntime")(
  function* (input: {
    readonly initial: CodexLibrary | undefined;
    readonly admitted?: ProviderAdapter.ProviderAdapterV2OpenSessionInput["admittedThread"];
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
    /** Threads placed by an explicit load, so by an admission; native children follow their parent. */
    const admittedThreads = new Set<ProviderThreadId>();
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

    const placed = (providerThread: OrchestrationV2ProviderThread) => {
      const key = threadKeys.get(providerThread.id);
      return key === undefined ? undefined : runtimes.get(key);
    };

    const admittedLibrary = (threadId: ThreadId | null | undefined) =>
      threadId == null || input.admitted === undefined
        ? Effect.undefined
        : input
            .admitted(threadId)
            .pipe(Effect.map((admission) => codexLibraryOf(admission?.library)));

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
      admittedThreads.add(providerThread.id);
      return providerThread;
    });

    /**
     * For calls without a runtime policy that can still load the thread natively (rollback, MCP
     * apps, snapshots). A thread no app-server holds, as after a restart, goes where its own
     * admission puts it, never to the opener's projection; a refused admission fails the call.
     */
    const routed = Effect.fnUntraced(function* (providerThread: OrchestrationV2ProviderThread) {
      const current = placed(providerThread);
      if (
        current !== undefined &&
        (input.admitted === undefined || !admittedThreads.has(providerThread.id))
      ) {
        return current;
      }
      const library = yield* admittedLibrary(providerThread.appThreadId);
      if (current !== undefined && threadKeys.get(providerThread.id) === keyOf(library)) {
        return current;
      }
      let target: CodexSessionRuntime | undefined;
      yield* load(library, current === undefined ? undefined : providerThread, (runtime) => {
        target = runtime;
        return Effect.succeed(providerThread);
      });
      return target ?? initialRuntime;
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
        Effect.suspend(
          () =>
            placed(providerThread)?.hasPendingBackgroundWorkForThread(providerThread, options) ??
            Effect.succeed(false),
        ),
      ensureThread: (threadInput) =>
        load(libraryOf(threadInput.runtimePolicy), threadInput.existingProviderThread, (inner) =>
          inner.ensureThread(threadInput),
        ),
      resumeThread: (threadInput) =>
        (threadInput.runtimePolicy === undefined
          ? admittedLibrary(threadInput.threadId ?? threadInput.providerThread.appThreadId)
          : Effect.succeed(libraryOf(threadInput.runtimePolicy))
        ).pipe(
          Effect.flatMap((library) =>
            load(library, threadInput.providerThread, (inner) => inner.resumeThread(threadInput)),
          ),
        ),
      forkThread: (threadInput) =>
        (threadInput.runtimePolicy === undefined
          ? admittedLibrary(threadInput.targetThreadId)
          : Effect.succeed(libraryOf(threadInput.runtimePolicy))
        ).pipe(
          Effect.flatMap((library) =>
            load(library, undefined, (inner) => inner.forkThread(threadInput)),
          ),
        ),
      startTurn: (turnInput) =>
        routedForTurn(turnInput.providerThread, turnInput.runtimePolicy).pipe(
          Effect.flatMap((inner) => inner.startTurn(turnInput)),
        ),
      prepareStartTurn: (turnInput) =>
        routedForTurn(turnInput.providerThread, turnInput.runtimePolicy).pipe(
          Effect.flatMap((inner) => inner.prepareStartTurn(turnInput)),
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
        routed(historyInput.providerThread).pipe(
          Effect.flatMap((inner) => inner.injectHistory(historyInput)),
        ),
      // A running turn lives where its thread is loaded.
      steerTurn: (steerInput) =>
        Effect.suspend(() => {
          const inner = placed(steerInput.providerThread);
          return inner === undefined
            ? routed(steerInput.providerThread).pipe(
                Effect.flatMap((target) => target.steerTurn(steerInput)),
              )
            : inner.steerTurn(steerInput);
        }),
      applyModelSelection: (selectionInput) =>
        routed(selectionInput.providerThread).pipe(
          Effect.flatMap((inner) => inner.applyModelSelection(selectionInput)),
        ),
      applyThreadTitle: (titleInput) =>
        Effect.suspend(() => {
          const inner = placed(titleInput.providerThread);
          return inner === undefined
            ? routed(titleInput.providerThread).pipe(
                Effect.flatMap((target) => target.applyThreadTitle(titleInput)),
              )
            : inner.applyThreadTitle(titleInput);
        }),
      unloadThread: (unloadInput) =>
        Effect.suspend(
          () => placed(unloadInput.providerThread)?.unloadThread(unloadInput) ?? Effect.void,
        ),
      interruptTurn: (interruptInput) =>
        Effect.suspend(() => {
          const inner = placed(interruptInput.providerThread);
          return inner === undefined
            ? routed(interruptInput.providerThread).pipe(
                Effect.flatMap((target) => target.interruptTurn(interruptInput)),
              )
            : inner.interruptTurn(interruptInput);
        }),
      respondToRuntimeRequest: (requestInput) =>
        Effect.suspend(() =>
          (
            runtimes.get(requestKeys.get(String(requestInput.requestId)) ?? keyOf(input.initial)) ??
            initialRuntime
          ).respondToRuntimeRequest(requestInput),
        ),
      uploadFeedback: (feedbackInput) =>
        routed(feedbackInput.providerThread).pipe(
          Effect.flatMap((inner) => inner.uploadFeedback(feedbackInput)),
        ),
      mcpApps: {
        listTools: (toolInput) =>
          routed(toolInput.providerThread).pipe(
            Effect.flatMap((inner) => inner.mcpApps.listTools(toolInput)),
          ),
        callTool: (toolInput) =>
          routed(toolInput.providerThread).pipe(
            Effect.flatMap((inner) => inner.mcpApps.callTool(toolInput)),
          ),
        readResource: (resourceInput) =>
          routed(resourceInput.providerThread).pipe(
            Effect.flatMap((inner) => inner.mcpApps.readResource(resourceInput)),
          ),
      },
      mcpSignIn: {
        start: (signInInput) =>
          routed(signInInput.providerThread).pipe(
            Effect.flatMap((inner) => inner.mcpSignIn.start(signInInput)),
          ),
        complete: (signInInput) =>
          routed(signInInput.providerThread).pipe(
            Effect.flatMap((inner) => inner.mcpSignIn.complete(signInInput)),
          ),
      },
      readThreadSnapshot: (snapshotInput) =>
        routed(snapshotInput.providerThread).pipe(
          Effect.flatMap((inner) => inner.readThreadSnapshot(snapshotInput)),
        ),
      rollbackThread: (rollbackInput) =>
        routed(rollbackInput.providerThread).pipe(
          Effect.flatMap((inner) => inner.rollbackThread(rollbackInput)),
        ),
    };
    return runtime;
  },
);
