import { observedTurnTokenFields } from "@t3tools/provider-testing/observedTurnTokenFields";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ChatAttachmentId,
  CommandId,
  MessageId,
  NodeId,
  OrchestrationV2UserInputQuestion,
  ProviderInstanceId,
  ProviderDriverKind,
  CheckpointId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  resolveContextPolicy,
  type ChatAttachment,
  type ContextPoint,
  type ContextPolicyCapability,
  type ContextPolicySnapshot,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeOmpAdapterV2, ompStaticCapabilities, ompThreadContextPolicy } from "./adapter.ts";
import { OmpDriver } from "./driver.ts";
import { makeOmpRpcConnection, type OmpRpcRecord } from "./rpc.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const decodeJsonLine = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const OMP_INSTANCE_ID = ProviderInstanceId.make("omp");
const THREAD_ID = ThreadId.make("thread-omp-test");
const SESSION_ID = ProviderSessionId.make("provider-session-omp-test");
const FAKE_SESSION_FILE = "/fake/.omp/agent/sessions/--workspace--/0001_abc.jsonl";
/** Deliberately outside the valid pid range so a group-kill can never land. */
const FAKE_PID = 999_999_999;

const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});

const modelSelection = (model: string): ModelSelection => ({
  instanceId: OMP_INSTANCE_ID,
  model,
});

const confirmation = (id: string) => ({
  type: "extension_ui_request",
  method: "confirm",
  id,
  title: "Continue?",
  message: "Repeat",
});

const makeFakeOmp = Effect.gen(function* () {
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const requests = yield* Queue.unbounded<OmpRpcRecord>();
  const emit = (record: OmpRpcRecord) =>
    Queue.offer(stdout, new TextEncoder().encode(`${encodeJsonLine(record)}\n`));
  const startup = yield* Deferred.make<void>();
  const processExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  let slowStartup = false;
  let slowSessionStart = false;
  const startupResponses: OmpRpcRecord[] = [];
  let buffered = "";
  let todoPhases: unknown = [];
  let capabilities: unknown = {};
  let pendingPlanReview: unknown = null;
  let sessionFile = FAKE_SESSION_FILE;
  let nativeSessionId = "fixture-session";
  let planModeEnabled = true;
  let askDialogSupported = true;
  let promptAdmission: unknown = {};
  let relocateOnTitle = false;
  let claimOnTitle = false;
  let sessionClaimed = false;
  let model: unknown;
  const knownModels = new Map<string, unknown>();
  let modelAfterSwitch: unknown;
  let extraState: OmpRpcRecord = {};
  let settings: ReadonlyArray<OmpRpcRecord> = [];
  let subagents: ReadonlyArray<OmpRpcRecord> = [];
  let cancelSubagentResult = false;
  let entries: unknown = { entries: [], leafId: null };
  let nextIdentity:
    | {
        command: string;
        id: string;
        file: string;
        announce: boolean;
      }
    | undefined;
  let vetoCommand: string | undefined;
  let nextStats: "timeout" | "error" | undefined;
  let confirmationCommand: { command: string; id: string; showImmediately: boolean } | undefined;
  let waitingForConfirmation: string | undefined;
  const heldResponses: OmpRpcRecord[] = [];
  const receivedRequests: OmpRpcRecord[] = [];
  const launchArgs: string[][] = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (ChildProcess.isStandardCommand(command)) launchArgs.push(command.args.map(String));
      if (!slowStartup) {
        yield* emit({ type: "ready", protocolVersion: 1 });
        yield* Deferred.succeed(startup, undefined);
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(FAKE_PID),
        exitCode: Deferred.await(processExit),
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.gen(function* () {
            yield* Deferred.await(startup);
            buffered += new TextDecoder().decode(chunk);
            const lines = buffered.split("\n");
            buffered = lines.pop() ?? "";
            for (const line of lines.filter(Boolean)) {
              const record = decodeJsonLine(line) as OmpRpcRecord;
              receivedRequests.push(record);
              yield* Queue.offer(requests, record);
              if (record["type"] === "extension_ui_response") {
                if (
                  waitingForConfirmation !== undefined &&
                  record["id"] === waitingForConfirmation
                ) {
                  waitingForConfirmation = undefined;
                  yield* Effect.forEach(heldResponses.splice(0), emit, { discard: true });
                }
                continue;
              }
              if (nextIdentity !== undefined && record["type"] === nextIdentity.command) {
                const { id, file, announce } = nextIdentity;
                nextIdentity = undefined;
                nativeSessionId = id;
                sessionFile = file;
                sessionClaimed = false;
                if (announce)
                  yield* emit({
                    type: "session_identity_changed",
                    sessionId: id,
                    sessionFile: file,
                  });
              }
              if (
                confirmationCommand !== undefined &&
                record["type"] === confirmationCommand.command
              ) {
                const { id, showImmediately } = confirmationCommand;
                waitingForConfirmation = id;
                confirmationCommand = undefined;
                if (showImmediately) yield* emit(confirmation(id));
              }
              if (record["type"] === "set_session_name" && relocateOnTitle) {
                sessionFile = `${sessionFile}.sibling`;
                sessionClaimed = true;
              }
              if (record["type"] === "set_session_name" && claimOnTitle) sessionClaimed = true;
              if (record["type"] === "switch_session" && modelAfterSwitch !== undefined)
                model = modelAfterSwitch;
              if (record["type"] === "set_model")
                model = knownModels.get(`${record["provider"]}/${record["modelId"]}`) ?? {
                  provider: record["provider"],
                  id: record["modelId"],
                };
              if (record["type"] === "set_plan_mode") planModeEnabled = record["enabled"] === true;
              if (
                record["type"] === "open_plan_review" &&
                planModeEnabled &&
                pendingPlanReview !== null
              )
                yield* emit(pendingPlanReview as OmpRpcRecord);
              const data =
                record["type"] === "open_plan_review"
                  ? { opened: planModeEnabled && pendingPlanReview !== null }
                  : record["type"] === "get_session_lease"
                    ? { held: sessionClaimed ? [nativeSessionId] : [], unknown: [] }
                    : record["type"] === "cancel_subagent"
                      ? { cancelled: cancelSubagentResult }
                      : record["type"] === "resolve_plan_review"
                        ? { accepted: true }
                        : record["type"] === "get_pending_plan_review"
                          ? { review: pendingPlanReview }
                          : record["type"] === "get_state"
                            ? {
                                capabilities,
                                model,
                                ...(pendingPlanReview === null ? {} : { pendingPlanReview }),
                                sessionFile,
                                sessionId: nativeSessionId,
                                todoPhases,
                                isStreaming: false,
                                isSettled: true,
                                hasPendingAsyncWork: false,
                                queuedMessageCount: 0,
                                ...extraState,
                              }
                            : record["type"] === "get_entries"
                              ? entries
                              : record["type"] === "get_available_models"
                                ? { models: [...knownModels.values()] }
                                : record["type"] === "set_model"
                                  ? model
                                  : record["type"] === "prompt"
                                    ? promptAdmission
                                    : record["type"] === "get_session_stats"
                                      ? { sessionFile, sessionId: nativeSessionId }
                                      : record["type"] === "get_settings"
                                        ? { settings }
                                        : record["type"] === "get_subagents"
                                          ? { subagents }
                                          : record["type"] === vetoCommand
                                            ? { cancelled: true }
                                            : {};
              const stats = record["type"] === "get_session_stats" ? nextStats : undefined;
              if (stats !== undefined) nextStats = undefined;
              if (stats === "timeout") continue;
              const success =
                stats !== "error" && (record["type"] !== "set_ask_dialog" || askDialogSupported);
              const response = {
                type: "response",
                id: record["id"],
                command: record["type"],
                success,
                ...(success
                  ? { data }
                  : {
                      error:
                        stats === "error" ? "Stats unavailable" : "Unknown command: set_ask_dialog",
                    }),
              };
              if (waitingForConfirmation !== undefined) {
                heldResponses.push(response);
              } else if (slowSessionStart && record["type"] !== "set_ask_dialog") {
                startupResponses.push(response);
              } else {
                yield* emit(response);
              }
            }
          }),
        ),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const takeRequest = (...types: string[]) =>
    Effect.gen(function* () {
      while (true) {
        const request = yield* Queue.take(requests);
        if (types.includes(String(request["type"]))) return request;
      }
    });
  return {
    spawner,
    launchArgs,
    receivedRequests,
    delaySessionStart: () => {
      slowSessionStart = true;
    },
    finishSessionStart: Effect.gen(function* () {
      slowSessionStart = false;
      yield* Effect.forEach(startupResponses.splice(0), emit, { discard: true });
    }),
    delayStartup: () => {
      slowStartup = true;
    },
    finishStartup: emit({ type: "ready", protocolVersion: 1 }).pipe(
      Effect.andThen(Deferred.succeed(startup, undefined)),
    ),
    getPlanMode: () => planModeEnabled,
    clearRequests: Queue.clear(requests),
    useLegacyDialogs: () => {
      askDialogSupported = false;
    },
    setPromptAdmission: (data: unknown) => {
      promptAdmission = data;
    },
    claimSessionOnTitle: () => {
      claimOnTitle = true;
    },
    setNativeSession: (id: string, path: string) => {
      nativeSessionId = id;
      sessionFile = path;
    },
    changeIdentityOn: (command: string, id: string, file: string, announce: boolean) => {
      nextIdentity = { command, id, file, announce };
    },
    setEntries: (value: unknown) => {
      entries = value;
    },
    failNextStats: (failure: "timeout" | "error") => {
      nextStats = failure;
    },
    veto: (command: string) => {
      vetoCommand = command;
    },
    confirmDuring: (command: string, id: string, showImmediately = true) => {
      confirmationCommand = { command, id, showImmediately };
    },
    setModel: (value: unknown) => {
      model = value;
      if (typeof value === "object" && value !== null && "provider" in value && "id" in value)
        knownModels.set(`${value.provider}/${value.id}`, value);
    },
    setState: (value: OmpRpcRecord) => {
      extraState = value;
    },
    setCompactionSettings: (values: OmpRpcRecord) => {
      settings = Object.entries(values).map(([key, value]) => ({
        path: `compaction.${key}`,
        value,
      }));
    },
    setSubagents: (value: ReadonlyArray<OmpRpcRecord>) => {
      subagents = value;
    },
    setCancelSubagentResult: (value: boolean) => {
      cancelSubagentResult = value;
    },
    restoreModelOnSwitch: (value: unknown) => {
      modelAfterSwitch = value;
      claimOnTitle = true;
    },
    setCapabilities: (value: unknown) => {
      capabilities = value;
    },
    setPendingReview: (value: unknown) => {
      pendingPlanReview = value;
    },
    emit,
    takeRequest,
    takeCommand: () =>
      Effect.gen(function* () {
        while (true) {
          const record = yield* Queue.take(requests);
          if (["prompt", "open_plan_review"].includes(String(record["type"]))) return record;
        }
      }),
    takeCommandOrModel: () =>
      Effect.gen(function* () {
        while (true) {
          const record = yield* Queue.take(requests);
          if (["prompt", "set_model"].includes(String(record["type"]))) return record;
        }
      }),
    relocateOnClaim: (path: string) => {
      sessionFile = path;
      relocateOnTitle = true;
    },
    setTodoPhases: (phases: unknown) => {
      todoPhases = phases;
    },
    closeStdout: Queue.end(stdout),
    exitWith: (code: number) =>
      Deferred.succeed(processExit, ChildProcessSpawner.ExitCode(code)).pipe(
        Effect.andThen(Queue.end(stdout)),
      ),
  };
});
type FakeOmp = Effect.Success<typeof makeFakeOmp>;
const makeAdapter = (
  fake: Pick<FakeOmp, "spawner">,
  launchArgs = "",
  threadContextPolicy?: ContextPolicyCapability,
) =>
  makeOmpAdapterV2({
    instanceId: OMP_INSTANCE_ID,
    settings: { enabled: true, binaryPath: "omp", launchArgs, customModels: [] },
    environment: {},
    ...(threadContextPolicy === undefined
      ? {}
      : { threadContextPolicy: Effect.succeed(threadContextPolicy) }),
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

const openRuntime = Effect.fnUntraced(function* (
  fake: FakeOmp,
  model = "default",
  threadId = THREAD_ID,
  providerSessionId = SESSION_ID,
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy & {
    readonly library?: unknown;
  } = runtimePolicy,
) {
  const adapter = yield* makeAdapter(fake);
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId,
    modelSelection: modelSelection(model),
    runtimePolicy: policy,
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );
  const takeEvent = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(emitted);
        if (predicate(event)) return event;
      }
    });
  const takeUiRequest = Effect.fnUntraced(function* (nativeId: string) {
    const event = yield* takeEvent(
      (event) =>
        event.type === "runtime_request.updated" &&
        event.runtimeRequest.nativeRequestRef?.nativeId === nativeId &&
        event.runtimeRequest.status === "pending",
    );
    if (event.type !== "runtime_request.updated") throw new Error("Missing UI request");
    return event.runtimeRequest;
  });
  const takeUiOutcome = (nativeId: string, ...otherRequests: string[]) =>
    Effect.raceFirst(
      takeUiRequest(nativeId).pipe(
        Effect.map((request) => ({ type: "new approval" as const, request })),
      ),
      fake
        .takeRequest("extension_ui_response", ...otherRequests)
        .pipe(Effect.map((response) => ({ type: "provider response" as const, response }))),
    );
  const respond = Effect.fnUntraced(function* (
    nativeId: string,
    requestId: Parameters<typeof runtime.respondToRuntimeRequest>[0]["requestId"],
    decision: "accept" | "acceptForSession" = "acceptForSession",
  ) {
    yield* runtime.respondToRuntimeRequest({ requestId, decision });
    assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
      type: "extension_ui_response",
      id: nativeId,
      confirmed: true,
    });
  });
  return { runtime, takeEvent, takeUiRequest, takeUiOutcome, respond };
});

const smallForm = (
  id: string,
  html = '<form><label>Name <input name="name" value="Suggested"></label></form>',
) => ({
  type: "extension_ui_request",
  method: "form",
  id,
  html,
});

const makeAppThread = Effect.fnUntraced(function* (model: string, threadId = THREAD_ID) {
  const now = yield* DateTime.now;
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: "project:fixture:omp" as OrchestrationV2AppThread["projectId"],
    title: "Omp test thread",
    providerInstanceId: OMP_INSTANCE_ID,
    modelSelection: modelSelection(model),
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  } satisfies OrchestrationV2AppThread;
});

const startTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  providerThread: OrchestrationV2ProviderThread,
  model = "default",
  attachments: ReadonlyArray<ChatAttachment> = [],
  text = "Hello omp",
  selection?: ModelSelection,
  runOrdinal = 1,
  threadId = THREAD_ID,
  continuation = false,
  interactionMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["interactionMode"] = "default",
  runtimeMode = runtimePolicy.runtimeMode,
  contextPolicy?: ContextPolicySnapshot,
) {
  const appThread = yield* makeAppThread(model, threadId);
  const runId = RunId.make(`run:${threadId}:${runOrdinal}`);
  yield* runtime.startTurn({
    appThread,
    threadId,
    runId,
    runOrdinal,
    providerTurnOrdinal: runOrdinal,
    attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    providerThread,
    message: {
      messageId: `message:${threadId}:${runOrdinal}` as never,
      text,
      attachments,
      createdBy: continuation ? "agent" : "user",
      creationSource: continuation ? "provider" : "web",
    },
    modelSelection: selection ?? modelSelection(model),
    ...(contextPolicy === undefined ? {} : { contextPolicy }),
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      ...runtimePolicy,
      interactionMode,
      runtimeMode,
    }),
  });
});

const approvalThreadInput = {
  threadId: THREAD_ID,
  modelSelection: modelSelection("default"),
  runtimePolicy,
};
const supervisedPolicy = { ...runtimePolicy, runtimeMode: "approval-required" } as const;
const childApproval = (id: string) => ({
  ...confirmation(id),
  rootSessionId: "fixture-session",
  subagent: { agentId: "child", sessionId: "child-session" },
});

const contextSelection = modelSelection("fixture/large");
const contextRevision = CommandId.make("context-policy-1");
const contextGeneration = "omp-runtime-1";
const fixtureContextCapability = {
  mode: "native",
  thresholds: 1,
  canDisableRoutine: false,
  scope: "process",
  applies: "nextSession",
} satisfies ContextPolicyCapability;

const contextThreshold = (
  at: ContextPoint,
  windowTokens?: number,
  selection = contextSelection,
): ContextPolicySnapshot => ({
  key: { source: "thread", revision: contextRevision },
  threadRevision: contextRevision,
  policy: { mode: "threshold", at },
  capability: fixtureContextCapability,
  basis: { modelSelection: selection, ...(windowTokens === undefined ? {} : { windowTokens }) },
  resolution: resolveContextPolicy({
    policy: { mode: "threshold", at },
    capability: fixtureContextCapability,
    sessionQualified: true,
    windowTokens,
  }),
});

const contextSettings = {
  enabled: true,
  asyncEnabled: false,
  idleEnabled: false,
  methodOrder: ["remote", "snapcompact", "handoff", "shake", "soft"],
};

const setContextWindow = (fake: FakeOmp, window: number, model = "large") => {
  fake.setModel({ provider: "fixture", id: model, contextWindow: window });
  fake.setState({ isCompacting: false, autoCompactionEnabled: true });
};

const openContextSession = Effect.fnUntraced(function* (
  fake: FakeOmp,
  policy: ContextPolicySnapshot,
  threadId = THREAD_ID,
  providerSessionId = SESSION_ID,
  continuationGeneration = contextGeneration,
) {
  const adapter = yield* makeAdapter(
    fake,
    "--config /fixture/native.yml",
    fixtureContextCapability,
  );
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId,
    continuationGeneration,
    modelSelection: policy.basis.modelSelection,
    runtimePolicy,
    contextPolicy: policy,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection: policy.basis.modelSelection,
    runtimePolicy,
    contextPolicy: policy,
  });
  return { runtime, providerThread };
});
const writeApprovalSession = Effect.fnUntraced(function* (
  files: FileSystem.FileSystem,
  path: string,
  id: string,
) {
  yield* files.writeFileString(path, `${JSON.stringify({ type: "session", id })}\n`);
  return yield* files.realPath(path);
});

describe("OmpAdapterV2", () => {
  it.effect("launches and confirms isolated context policy overlays", () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const path = yield* Path.Path;
      const stateDir = yield* files.realPath(host.paths.stateDir);
      const paths = yield* Effect.scoped(
        Effect.gen(function* () {
          const paths = [];
          const cases = [
            [{ unit: "tokens", value: 40_000 }, 120_000, 40_000, { thresholdTokens: 40_000 }],
            [
              { unit: "windowShare", basisPoints: 3_750 },
              120_000,
              45_000,
              { thresholdTokens: 45_000 },
            ],
            [{ unit: "windowShare", basisPoints: 5_800 }, 100, 58, { thresholdTokens: 58 }],
            [
              { unit: "windowShare", basisPoints: 5_000 },
              120_000,
              60_000,
              { thresholdTokens: -1, thresholdPercent: 50 },
            ],
          ] as const;
          for (const [index, [point, window, atTokens, threshold]] of cases.entries()) {
            const fake = yield* makeFakeOmp;
            const threadId = ThreadId.make(`context-thread-${index}`);
            const sessionId = ProviderSessionId.make(`context-session-${index}`);
            setContextWindow(fake, window);
            fake.setCompactionSettings({ ...contextSettings, ...threshold });
            const policy = contextThreshold(point, window);
            const generation = `${contextGeneration}-${index}`;
            const { providerThread } = yield* openContextSession(
              fake,
              policy,
              threadId,
              sessionId,
              generation,
            );
            const args = fake.launchArgs[0]!;
            assert.deepEqual(args.slice(2, 4), ["--config", "/fixture/native.yml"]);
            assert.strictEqual(args.at(-2), "--config");
            const overlay = args.at(-1)!;
            assert.strictEqual(path.dirname(path.dirname(overlay)), stateDir);
            assert.deepEqual(yield* files.readDirectory(path.dirname(overlay)), ["config.yml"]);
            assert.deepEqual(decodeJsonLine(yield* files.readFileString(overlay)), {
              compaction: { ...threshold, modelThresholdsEnabled: false },
            });
            assert.deepEqual(providerThread.contextPolicyBinding, {
              key: policy.key,
              threadRevision: contextRevision,
              basis: policy.basis,
              attachment: {
                providerSessionId: sessionId,
                providerThreadId: providerThread.id,
                nativeThreadId: FAKE_SESSION_FILE,
                generation,
              },
              result: { status: "applied", target: { mode: "threshold", atTokens } },
            });
            paths.push(overlay);
          }
          assert.strictEqual(new Set(paths).size, paths.length);
          return paths;
        }),
      );
      for (const overlay of paths) assert.isFalse(yield* files.exists(overlay));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    [{ thresholdTokens: -1 }, { status: "pending", reason: "sessionCheck" }],
    [
      { thresholdTokens: -1, thresholdPercent: 40 },
      { status: "failed", reason: "bindingFailed" },
    ],
    [
      { thresholdTokens: 40_000, thresholdPercent: 50 },
      { status: "failed", reason: "bindingFailed" },
    ],
  ] as const)(
    "requires a matching percent and cleared fixed limit in OMP (%j)",
    ([settings, result]) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        setContextWindow(fake, 120_000);
        fake.setCompactionSettings({ ...contextSettings, ...settings });
        const policy = contextThreshold({ unit: "windowShare", basisPoints: 5_000 }, 120_000);
        const { providerThread } = yield* openContextSession(fake, policy);
        assert.deepEqual(providerThread.contextPolicyBinding?.result, result);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    ["another", 40_000, { status: "pending", reason: "unknownWindow" }],
    ["large", undefined, { status: "pending", reason: "sessionCheck" }],
    ["large", 50_000, { status: "failed", reason: "bindingFailed" }],
  ] as const)(
    "requires matching OMP model and effective threshold (%s, %s)",
    ([model, thresholdTokens, result]) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        setContextWindow(fake, 120_000, model);
        fake.setCompactionSettings({
          ...contextSettings,
          ...(thresholdTokens === undefined ? {} : { thresholdTokens }),
        });
        const policy = contextThreshold({ unit: "tokens", value: 40_000 }, 120_000);
        const { providerThread } = yield* openContextSession(fake, policy);
        assert.deepEqual(providerThread.contextPolicyBinding?.result, result);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps an unqualified OMP runtime on its original launch arguments", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const adapter = yield* makeAdapter(fake);
      const policy = contextThreshold({ unit: "tokens", value: 40_000 }, 120_000);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        continuationGeneration: contextGeneration,
        modelSelection: contextSelection,
        runtimePolicy,
        contextPolicy: policy,
      });
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: contextSelection,
        runtimePolicy,
        contextPolicy: policy,
      });
      assert.notInclude(fake.launchArgs[0]!, "--config");
      assert.isUndefined(runtime.contextPolicyReopen);
      assert.isUndefined(thread.contextPolicyBinding);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps a qualified OMP runtime on baseline launch args and zero get_settings RPCs without a policy",
    () =>
      Effect.gen(function* () {
        const baselineFake = yield* makeFakeOmp;
        setContextWindow(baselineFake, 120_000);
        const baselineAdapter = yield* makeAdapter(baselineFake);
        yield* baselineAdapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          continuationGeneration: contextGeneration,
          modelSelection: contextSelection,
          runtimePolicy,
        });

        const fake = yield* makeFakeOmp;
        setContextWindow(fake, 120_000);
        fake.setCompactionSettings({ ...contextSettings });
        const adapter = yield* makeAdapter(fake, "", fixtureContextCapability);
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          continuationGeneration: contextGeneration,
          modelSelection: contextSelection,
          runtimePolicy,
        });
        const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(emitted, event)),
          Effect.forkScoped,
        );
        const thread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: contextSelection,
          runtimePolicy,
        });
        assert.deepEqual(fake.launchArgs[0], baselineFake.launchArgs[0]);
        assert.isUndefined(thread.contextPolicyBinding);
        yield* startTurn(
          runtime,
          thread,
          contextSelection.model,
          [],
          "Hello without policy",
          contextSelection,
        );
        const seenCommands: string[] = [];
        while (true) {
          const request = yield* fake.takeRequest(
            "set_ask_dialog",
            "set_subagent_subscription",
            "get_state",
            "get_available_models",
            "get_entries",
            "get_settings",
            "set_model",
            "set_session_name",
            "prompt",
          );
          const type = String(request["type"]);
          seenCommands.push(type);
          if (type === "prompt") break;
        }
        assert.notInclude(seenCommands, "get_settings");
        yield* fake.emit({ type: "prompt_result", status: "completed", sessionSettled: true });
        while ((yield* Queue.take(emitted)).type !== "turn.terminal") {
          // Wait for the turn to settle before checking idle reopen eligibility.
        }
        // Native work ran without observing maintenance settings, so retirement requires natural close.
        assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "blocks OMP policy reopen after a policy-less turn even when async compaction is later disabled",
    () =>
      Effect.gen(function* () {
        const preTurnFake = yield* makeFakeOmp;
        setContextWindow(preTurnFake, 120_000);
        preTurnFake.setCompactionSettings({ ...contextSettings, asyncEnabled: false });
        const preTurnAdapter = yield* makeAdapter(preTurnFake, "", fixtureContextCapability);
        const preTurnRuntime = yield* preTurnAdapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          continuationGeneration: contextGeneration,
          modelSelection: contextSelection,
          runtimePolicy,
        });
        yield* preTurnRuntime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: contextSelection,
          runtimePolicy,
        });
        assert.isTrue(yield* preTurnRuntime.contextPolicyReopen!.isIdle);

        const fake = yield* makeFakeOmp;
        setContextWindow(fake, 120_000);
        fake.setCompactionSettings({ ...contextSettings, asyncEnabled: true });
        const adapter = yield* makeAdapter(fake, "", fixtureContextCapability);
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          continuationGeneration: contextGeneration,
          modelSelection: contextSelection,
          runtimePolicy,
        });
        const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(emitted, event)),
          Effect.forkScoped,
        );
        const thread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: contextSelection,
          runtimePolicy,
        });
        yield* startTurn(
          runtime,
          thread,
          contextSelection.model,
          [],
          "Policy-less turn with async enabled",
          contextSelection,
        );
        const seenCommands: string[] = [];
        while (true) {
          const request = yield* fake.takeRequest(
            "set_ask_dialog",
            "set_subagent_subscription",
            "get_state",
            "get_available_models",
            "get_entries",
            "get_settings",
            "set_model",
            "set_session_name",
            "prompt",
          );
          const type = String(request["type"]);
          seenCommands.push(type);
          if (type === "prompt") break;
        }
        assert.notInclude(seenCommands, "get_settings");
        yield* fake.emit({ type: "prompt_result", status: "completed", sessionSettled: true });
        while ((yield* Queue.take(emitted)).type !== "turn.terminal") {
          // Wait for the turn to settle before flipping asyncEnabled.
        }
        fake.setCompactionSettings({ ...contextSettings, asyncEnabled: false, idleEnabled: false });
        assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    ["unsettled native work", { isSettled: false }, [], false, false],
    ["active compaction", { isCompacting: true }, [], false, false],
    ["queued native work", { queuedMessageCount: 1 }, [], false, false],
    ["pending async work", { hasPendingAsyncWork: true }, [], false, false],
    ["pending plan review", { pendingPlanReview: { id: "review-1" } }, [], false, false],
    ["wrong conversation", { sessionId: "another-session" }, [], false, false],
    ["native child", {}, [{ id: "child", status: "running" }], false, false],
    ["unobservable speculation", {}, [], true, false],
    ["settled owned session", {}, [], false, true],
  ] as const)(
    "probes for safe OMP policy reopen with %s",
    ([, state, children, asyncEnabled, idle]) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const point = { unit: "tokens", value: 40_000 } as const;
        const policy = contextThreshold(point, 120_000);
        setContextWindow(fake, 120_000);
        fake.setCompactionSettings({
          ...contextSettings,
          asyncEnabled,
          thresholdTokens: point.value,
        });
        const { runtime } = yield* openContextSession(fake, policy);
        fake.setSubagents(children);
        fake.setState({ autoCompactionEnabled: true, isCompacting: false, ...state });
        const reopen = runtime.contextPolicyReopen;
        assert.isDefined(reopen);
        assert.strictEqual(yield* reopen!.isIdle, idle);
        const revision = CommandId.make("context-policy-equal");
        assert.strictEqual(
          reopen!.launchKeyFor({
            modelSelection: contextSelection,
            contextPolicy: {
              ...policy,
              key: { source: "thread", revision },
              threadRevision: revision,
            },
          }),
          reopen!.launchKey,
        );
        assert.isUndefined(reopen!.launchKeyFor({ modelSelection: contextSelection }));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("blocks OMP policy reopen while checking a repeat approval dialog", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      setContextWindow(fake, 120_000);
      fake.setCompactionSettings({ ...contextSettings, thresholdTokens: 40_000 });
      const policy = contextThreshold({ unit: "tokens", value: 40_000 }, 120_000);
      const { runtime } = yield* openContextSession(fake, policy);
      const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(emitted, event)),
        Effect.forkScoped,
      );
      assert.isTrue(yield* runtime.contextPolicyReopen!.isIdle);
      yield* fake.emit(confirmation("first"));
      const firstRequest = yield* Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(emitted);
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.nativeRequestRef?.nativeId === "first" &&
            event.runtimeRequest.status === "pending"
          )
            return event.runtimeRequest;
        }
      });
      yield* runtime.respondToRuntimeRequest({
        requestId: firstRequest.id,
        decision: "acceptForSession",
      });
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "first",
        confirmed: true,
      });
      fake.failNextStats("timeout");
      yield* fake.emit(confirmation("repeat"));
      yield* fake.takeRequest("get_session_stats");
      assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the previous fitted threshold while native work defers reset", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      setContextWindow(fake, 120_000);
      fake.setCompactionSettings({ ...contextSettings, thresholdTokens: 40_000 });
      const policy = contextThreshold({ unit: "tokens", value: 40_000 }, 120_000);
      const { runtime, providerThread } = yield* openContextSession(fake, policy);
      fake.setState({ isCompacting: true, autoCompactionEnabled: true });
      assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);
      const reset = {
        key: { source: "baseline" },
        threadRevision: CommandId.make("context-policy-reset"),
        basis: { modelSelection: contextSelection },
        resolution: { status: "ready", target: { mode: "defaults" } },
      } satisfies ContextPolicySnapshot;
      yield* startTurn(
        runtime,
        providerThread,
        contextSelection.model,
        [],
        "Next message",
        contextSelection,
        1,
        THREAD_ID,
        false,
        "default",
        runtimePolicy.runtimeMode,
        reset,
      );
      const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
      assert.deepInclude(snapshot.providerThread.contextPolicyBinding, {
        result: { status: "pending", reason: "safeSession" },
        threadRevision: reset.threadRevision,
        previousApplied: {
          key: policy.key,
          threadRevision: contextRevision,
          basis: policy.basis,
          target: { mode: "threshold", atTokens: 40_000 },
        },
      });
      assert.lengthOf(fake.launchArgs, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["reset", "smaller overlay window"] as const)(
    "reopens the same owned OMP conversation with baseline arguments after %s",
    (scenario) =>
      Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem;
        const directory = yield* files.makeTempDirectoryScoped();
        const sessionFile = yield* writeApprovalSession(
          files,
          `${directory}/chat.jsonl`,
          "fixture-session",
        );
        const userConfig = `${directory}/user.yml`;
        const userConfigText = "compaction:\n  modelThresholds:\n    fixture/large: f95000\n";
        yield* files.writeFileString(userConfig, userConfigText);
        const first = yield* makeFakeOmp;
        first.setNativeSession("fixture-session", sessionFile);
        setContextWindow(first, scenario === "reset" ? 120_000 : 40_000);
        first.setCompactionSettings({ ...contextSettings, thresholdTokens: 60_000 });
        const second = yield* makeFakeOmp;
        second.setNativeSession("fixture-session", sessionFile);
        second.claimSessionOnTitle();
        setContextWindow(second, 120_000);
        second.setCompactionSettings({ ...contextSettings, thresholdTokens: 95_000 });
        let current = first;
        const adapter = yield* makeAdapter(
          { spawner: ChildProcessSpawner.make((command) => current.spawner.spawn(command)) },
          `--config "${userConfig}"`,
          fixtureContextCapability,
        );
        const base = {
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: contextSelection,
          runtimePolicy,
        };
        const policy = contextThreshold({ unit: "tokens", value: 60_000 }, 120_000);
        const desired: ContextPolicySnapshot =
          scenario === "reset"
            ? {
                key: { source: "baseline" },
                threadRevision: CommandId.make("context-policy-reset"),
                basis: { modelSelection: contextSelection },
                resolution: { status: "ready", target: { mode: "defaults" } },
              }
            : policy;
        const original = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              ...base,
              continuationGeneration: contextGeneration,
              contextPolicy: policy,
            });
            const providerThread = yield* runtime.ensureThread(base);
            assert.isTrue(yield* runtime.contextPolicyReopen!.isIdle);
            assert.isUndefined(
              runtime.contextPolicyReopen!.launchKeyFor({
                modelSelection: contextSelection,
                contextPolicy: desired,
              }),
            );
            return providerThread;
          }),
        );
        const firstOverlay = first.launchArgs[0]?.at(-1);
        assert.isDefined(firstOverlay);
        assert.isFalse(yield* files.exists(firstOverlay!));
        current = second;
        const runtime = yield* adapter.openSession({
          ...base,
          continuationGeneration: "omp-runtime-2",
          initialNativeThreadId: sessionFile,
          contextPolicy: desired,
        });
        const resumed = yield* runtime.resumeThread({
          ...base,
          providerThread: original,
          contextPolicy: desired,
        });
        assert.strictEqual(resumed.nativeThreadRef?.nativeId, sessionFile);
        assert.strictEqual(resumed.id, original.id);
        assert.strictEqual(resumed.contextPolicyBinding?.attachment.generation, "omp-runtime-2");
        assert.deepEqual(
          resumed.contextPolicyBinding?.result,
          scenario === "reset"
            ? { status: "applied", target: { mode: "defaults" } }
            : { status: "parked", reason: "outOfRange" },
        );
        assert.deepEqual(
          second.launchArgs[0]?.filter((arg) => arg === "--config"),
          ["--config"],
        );
        assert.strictEqual(yield* files.readFileString(userConfig), userConfigText);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    [
      { unit: "windowShare", basisPoints: 5_000 },
      { thresholdTokens: -1, thresholdPercent: 50 },
      { status: "applied", target: { mode: "threshold", atTokens: 20_000 } },
      "50%",
    ],
    [
      { unit: "windowShare", basisPoints: 3_750 },
      { thresholdTokens: 45_000 },
      { status: "pending", reason: "safeSession" },
      "15000",
    ],
    [
      { unit: "tokens", value: 60_000 },
      { thresholdTokens: 60_000 },
      { status: "parked", reason: "outOfRange" },
      undefined,
    ],
  ] as const)(
    "revalidates a fitted OMP context point when the live window shrinks (%j)",
    ([point, threshold, result, nextLaunchKey]) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        setContextWindow(fake, 120_000);
        fake.setCompactionSettings({ ...contextSettings, ...threshold });
        const policy = contextThreshold(point, 120_000);
        const { runtime, providerThread } = yield* openContextSession(fake, policy);
        assert.strictEqual(providerThread.contextPolicyBinding?.result.status, "applied");
        setContextWindow(fake, 40_000);
        yield* startTurn(
          runtime,
          providerThread,
          contextSelection.model,
          [],
          "Next message",
          contextSelection,
          1,
          THREAD_ID,
          false,
          "default",
          runtimePolicy.runtimeMode,
          policy,
        );
        const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
        const binding = snapshot.providerThread.contextPolicyBinding;
        assert.deepEqual(binding?.result, result);
        assert.strictEqual(binding?.basis.windowTokens, 40_000);
        assert.isUndefined(binding?.previousApplied);
        assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);
        assert.strictEqual(
          runtime.contextPolicyReopen?.launchKeyFor({
            modelSelection: contextSelection,
            contextPolicy: contextThreshold(point, binding?.basis.windowTokens),
          }),
          nextLaunchKey,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    [false, [], "providerDisabled"],
    [true, [], "noConfiguredMethods"],
  ] as const)(
    "removes a parked OMP overlay when enablement is %s and method order is %j",
    ([enabled, methodOrder, reason]) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const point = { unit: "tokens", value: 40_000 } as const;
        const policy = contextThreshold(point, 120_000);
        setContextWindow(fake, 120_000);
        fake.setState({ isCompacting: false, autoCompactionEnabled: false });
        fake.setCompactionSettings({
          ...contextSettings,
          enabled,
          methodOrder,
          thresholdTokens: point.value,
        });
        const { runtime, providerThread } = yield* openContextSession(fake, policy);
        assert.deepEqual(providerThread.contextPolicyBinding?.result, { status: "parked", reason });
        assert.isUndefined(
          runtime.contextPolicyReopen?.launchKeyFor({
            modelSelection: contextSelection,
            contextPolicy: policy,
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "strips source policy evidence on fork and binds the adopted provider thread on turn 1",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* ProviderHost.ProviderHost;
        const directory = yield* fs.makeTempDirectoryScoped();
        const sourcePath = `${directory}/source.jsonl`;
        const forkPath = `${host.paths.stateDir}/omp-sessions/policy-fork-result.jsonl`;
        yield* fs.makeDirectory(`${host.paths.stateDir}/omp-sessions`, { recursive: true });
        for (const path of [sourcePath, forkPath])
          yield* fs.writeFileString(path, '{"type":"session","id":"fixture-session"}\n');
        const canonicalSource = yield* fs.realPath(sourcePath);
        const canonicalFork = yield* fs.realPath(forkPath);
        const now = yield* DateTime.now;
        const sourcePolicy = contextThreshold({ unit: "tokens", value: 30_000 }, 120_000);
        const sourceAttachment = {
          providerSessionId: ProviderSessionId.make("provider-session-source"),
          providerThreadId: ProviderThreadId.make("provider-thread-source"),
          nativeThreadId: canonicalSource,
          generation: "source-generation",
        };
        const sourceThread: OrchestrationV2ProviderThread = {
          id: sourceAttachment.providerThreadId,
          driver: ProviderDriverKind.make("omp"),
          providerInstanceId: OMP_INSTANCE_ID,
          providerSessionId: sourceAttachment.providerSessionId,
          appThreadId: ThreadId.make("source-app-thread"),
          ownerNodeId: null,
          nativeThreadRef: {
            driver: ProviderDriverKind.make("omp"),
            nativeId: canonicalSource,
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          nativeMetadata: null,
          contextUsage: {
            usedTokens: 12_000,
            maxTokens: 120_000,
            policyMeasurement: {
              boundary: {
                runId: RunId.make("run:source:1"),
                attemptId: RunAttemptId.make("run-attempt:source:1"),
                providerTurnId: ProviderTurnId.make("provider-turn:source:1"),
              },
              attachment: sourceAttachment,
              basis: sourcePolicy.basis,
              quality: "exact",
              source: "session",
              sampleOrdinal: 1,
            },
          },
          contextPolicyBinding: {
            key: sourcePolicy.key,
            threadRevision: contextRevision,
            basis: sourcePolicy.basis,
            attachment: sourceAttachment,
            result: { status: "applied", target: { mode: "threshold", atTokens: 30_000 } },
          },
          contextPolicyNegotiation: {
            attachment: sourceAttachment,
            basis: sourcePolicy.basis,
            canCompact: true,
          },
          createdAt: now,
          updatedAt: now,
        };

        // Unqualified runtime must still never leak source policy evidence onto the forked row.
        const unqualifiedTargetFake = yield* makeFakeOmp;
        unqualifiedTargetFake.setNativeSession("fixture-session", canonicalSource);
        unqualifiedTargetFake.claimSessionOnTitle();
        const unqualifiedForkFake = yield* makeFakeOmp;
        unqualifiedForkFake.setNativeSession("fixture-session", canonicalFork);
        let unqualifiedLaunches = 0;
        const unqualifiedAdapter = yield* makeAdapter({
          spawner: ChildProcessSpawner.make((command) => {
            unqualifiedLaunches += 1;
            if (unqualifiedLaunches === 1) return unqualifiedTargetFake.spawner.spawn(command);
            unqualifiedTargetFake.setNativeSession("fixture-session", canonicalFork);
            return unqualifiedForkFake.spawner.spawn(command);
          }),
        });
        const unqualifiedRuntime = yield* unqualifiedAdapter.openSession({
          threadId: ThreadId.make("fork-unqualified-target"),
          providerSessionId: ProviderSessionId.make("provider-session-fork-unqualified"),
          modelSelection: contextSelection,
          runtimePolicy,
        });
        const unqualifiedForked = yield* unqualifiedRuntime.forkThread({
          sourceProviderThread: sourceThread,
          targetThreadId: ThreadId.make("fork-unqualified-target"),
          modelSelection: contextSelection,
          runtimePolicy,
        });
        assert.isUndefined(unqualifiedForked.contextPolicyBinding);
        assert.isUndefined(unqualifiedForked.contextPolicyNegotiation);
        assert.isUndefined(unqualifiedForked.contextUsage?.policyMeasurement);

        // Qualified runtime + fork adoption (orchestrator assigns a distinct providerThread.id).
        const targetThreadId = ThreadId.make("fork-qualified-target");
        const targetSessionId = ProviderSessionId.make("provider-session-fork-qualified");
        const forkSelection = modelSelection("default");
        const forkPolicy = contextThreshold(
          { unit: "windowShare", basisPoints: 5_000 },
          undefined,
          forkSelection,
        );
        const targetFake = yield* makeFakeOmp;
        targetFake.setNativeSession("fixture-session", canonicalSource);
        setContextWindow(targetFake, 120_000, "startup");
        targetFake.restoreModelOnSwitch({
          provider: "fixture",
          id: "forked",
          contextWindow: 40_000,
        });
        targetFake.setCompactionSettings({
          ...contextSettings,
          thresholdTokens: -1,
          thresholdPercent: 50,
        });
        const forkFake = yield* makeFakeOmp;
        forkFake.setNativeSession("fixture-session", canonicalFork);
        let qualifiedLaunches = 0;
        const qualifiedAdapter = yield* makeAdapter(
          {
            spawner: ChildProcessSpawner.make((command) => {
              qualifiedLaunches += 1;
              if (qualifiedLaunches === 1) return targetFake.spawner.spawn(command);
              targetFake.setNativeSession("fixture-session", canonicalFork);
              return forkFake.spawner.spawn(command);
            }),
          },
          "",
          fixtureContextCapability,
        );
        const runtime = yield* qualifiedAdapter.openSession({
          threadId: targetThreadId,
          providerSessionId: targetSessionId,
          continuationGeneration: contextGeneration,
          modelSelection: forkSelection,
          runtimePolicy,
          contextPolicy: forkPolicy,
        });
        assert.strictEqual(qualifiedLaunches, 1);
        const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(emitted, event)),
          Effect.forkScoped,
        );
        const forked = yield* runtime.forkThread({
          sourceProviderThread: sourceThread,
          targetThreadId,
          modelSelection: forkSelection,
          runtimePolicy,
          contextPolicy: forkPolicy,
        });
        assert.isUndefined(forked.contextPolicyNegotiation);
        assert.isUndefined(forked.contextUsage?.policyMeasurement);
        assert.strictEqual(qualifiedLaunches, 2);
        const adoptedId = ProviderThreadId.make("provider-thread-orchestrator-adopted");
        assert.notStrictEqual(forked.id, adoptedId);
        const { contextPolicyBinding: _stripped, ...forkedWithoutBinding } = forked;
        const adoptedThread: OrchestrationV2ProviderThread = {
          ...forkedWithoutBinding,
          id: adoptedId,
        };
        yield* startTurn(
          runtime,
          adoptedThread,
          forkSelection.model,
          [],
          "First message on fork",
          forkSelection,
          1,
          targetThreadId,
          false,
          "default",
          runtimePolicy.runtimeMode,
          forkPolicy,
        );
        yield* targetFake.takeRequest("prompt");
        const snapshot = yield* runtime.readThreadSnapshot({ providerThread: adoptedThread });
        assert.deepEqual(snapshot.providerThread.contextPolicyBinding, {
          key: forkPolicy.key,
          threadRevision: contextRevision,
          basis: { modelSelection: forkSelection, windowTokens: 40_000 },
          attachment: {
            providerSessionId: targetSessionId,
            providerThreadId: adoptedId,
            nativeThreadId: canonicalFork,
            generation: contextGeneration,
          },
          result: { status: "applied", target: { mode: "threshold", atTokens: 20_000 } },
        });
        const published = yield* Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(emitted);
            if (
              event.type === "provider_thread.updated" &&
              event.providerThread.id === adoptedId &&
              event.providerThread.contextPolicyBinding !== undefined
            )
              return event.providerThread;
          }
        });
        assert.strictEqual(published.contextPolicyBinding?.attachment.providerThreadId, adoptedId);
        assert.isUndefined(published.contextPolicyBinding?.previousApplied);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    [
      { unit: "windowShare", basisPoints: 5_000 },
      40_000,
      { thresholdTokens: -1, thresholdPercent: 50 },
      { status: "applied", target: { mode: "threshold", atTokens: 20_000 } },
      "50%",
    ],
    [
      { unit: "windowShare", basisPoints: 5_800 },
      100,
      { thresholdTokens: -1, thresholdPercent: 58 },
      { status: "pending", reason: "safeSession" },
      "58",
    ],
    [
      { unit: "windowShare", basisPoints: 3_750 },
      40_000,
      undefined,
      { status: "pending", reason: "safeSession" },
      "15000",
    ],
    [
      { unit: "tokens", value: 30_000 },
      40_000,
      undefined,
      { status: "pending", reason: "safeSession" },
      "30000",
    ],
    [
      { unit: "tokens", value: 60_000 },
      40_000,
      undefined,
      { status: "parked", reason: "outOfRange" },
      undefined,
    ],
  ] as const)(
    "uses only the owned OMP process to fit a cold context policy (%j)",
    ([point, windowTokens, threshold, result, nextLaunchKey]) =>
      Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem;
        const fakes: FakeOmp[] = [];
        const adapter = yield* makeAdapter(
          {
            spawner: ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                const fake = yield* makeFakeOmp;
                fake.setState({ isCompacting: false, autoCompactionEnabled: true });
                fake.setCompactionSettings({ ...contextSettings, ...threshold });
                fakes.push(fake);
                return yield* fake.spawner.spawn(command);
              }),
            ),
          },
          "--config /fixture/native.yml",
          fixtureContextCapability,
        );
        const policy = contextThreshold(point);
        const base = {
          threadId: THREAD_ID,
          modelSelection: contextSelection,
          runtimePolicy,
          contextPolicy: policy,
        };
        const runtime = yield* adapter.openSession({
          ...base,
          providerSessionId: SESSION_ID,
          continuationGeneration: contextGeneration,
        });
        assert.lengthOf(fakes, 1);
        const fake = fakes[0]!;
        const args = fake.launchArgs[0]!;
        assert.deepEqual(args.slice(0, 4), ["--mode", "rpc-ui", "--config", "/fixture/native.yml"]);
        assert.lengthOf(
          args.filter((arg) => arg === "--config"),
          threshold ? 2 : 1,
        );
        if (threshold !== undefined) {
          assert.strictEqual(args.at(-2), "--config");
          assert.deepEqual(decodeJsonLine(yield* files.readFileString(args.at(-1)!)), {
            compaction: { ...threshold, modelThresholdsEnabled: false },
          });
        } else {
          assert.isUndefined(runtime.contextPolicyReopen?.launchKey);
        }

        const providerThread = yield* runtime.ensureThread(base);
        assert.deepEqual(providerThread.contextPolicyBinding?.result, {
          status: "pending",
          reason: "unknownWindow",
        });
        setContextWindow(fake, windowTokens);
        yield* startTurn(
          runtime,
          providerThread,
          contextSelection.model,
          [],
          "First cold prompt",
          contextSelection,
          1,
          THREAD_ID,
          false,
          "default",
          runtimePolicy.runtimeMode,
          policy,
        );
        yield* fake.takeRequest("prompt");
        const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
        const binding = snapshot.providerThread.contextPolicyBinding;
        assert.deepEqual(binding?.result, result);
        assert.strictEqual(binding?.basis.windowTokens, windowTokens);
        assert.strictEqual(
          runtime.contextPolicyReopen?.launchKeyFor({
            modelSelection: contextSelection,
            contextPolicy: contextThreshold(point, binding?.basis.windowTokens),
          }),
          nextLaunchKey,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fits a cold share on the model restored by the owned OMP session", () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const directory = yield* files.makeTempDirectoryScoped();
      const sessionFile = yield* writeApprovalSession(
        files,
        `${directory}/chat.jsonl`,
        "fixture-session",
      );
      const selection = modelSelection("default");
      const policy = contextThreshold(
        { unit: "windowShare", basisPoints: 5_000 },
        undefined,
        selection,
      );
      const fakes: FakeOmp[] = [];
      const adapter = yield* makeAdapter(
        {
          spawner: ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeOmp;
              fake.setNativeSession("fixture-session", sessionFile);
              setContextWindow(fake, 120_000, "startup");
              fake.restoreModelOnSwitch({
                provider: "fixture",
                id: "restored",
                contextWindow: 40_000,
              });
              fake.setCompactionSettings({
                ...contextSettings,
                asyncEnabled: true,
                thresholdTokens: -1,
                thresholdPercent: 50,
              });
              fakes.push(fake);
              return yield* fake.spawner.spawn(command);
            }),
          ),
        },
        "",
        fixtureContextCapability,
      );
      const base = {
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: selection,
        runtimePolicy,
        contextPolicy: policy,
      };
      const prior = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* adapter.openSession({
            ...base,
            continuationGeneration: contextGeneration,
          });
          return yield* runtime.ensureThread(base);
        }),
      );
      const runtime = yield* adapter.openSession({
        ...base,
        continuationGeneration: "omp-restored-runtime",
        initialNativeThreadId: sessionFile,
      });
      const resumed = yield* runtime.resumeThread({ ...base, providerThread: prior });
      assert.strictEqual(resumed.id, prior.id);
      yield* startTurn(
        runtime,
        resumed,
        selection.model,
        [],
        "First resumed prompt",
        selection,
        2,
        THREAD_ID,
        false,
        "default",
        runtimePolicy.runtimeMode,
        policy,
      );
      assert.lengthOf(fakes, 2);
      yield* fakes[1]!.takeRequest("prompt");
      const snapshot = yield* runtime.readThreadSnapshot({ providerThread: resumed });
      assert.deepInclude(snapshot.providerThread.contextPolicyBinding, {
        basis: { modelSelection: selection, windowTokens: 40_000 },
        result: { status: "applied", target: { mode: "threshold", atTokens: 20_000 } },
      });
      assert.strictEqual(runtime.contextPolicyReopen?.launchKey, "50%");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "latches unobservable OMP maintenance only after native work has started on the process",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const point = { unit: "tokens", value: 40_000 } as const;
        const policy = contextThreshold(point, 120_000);
        setContextWindow(fake, 120_000);
        fake.setCompactionSettings({
          ...contextSettings,
          asyncEnabled: true,
          thresholdTokens: point.value,
        });
        const { runtime, providerThread } = yield* openContextSession(fake, policy);
        const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(emitted, event)),
          Effect.forkScoped,
        );
        assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);

        // Disabling asyncEnabled before any prompt runs on this process allows safe reopen.
        fake.setCompactionSettings({
          ...contextSettings,
          asyncEnabled: false,
          thresholdTokens: point.value,
        });
        assert.isTrue(yield* runtime.contextPolicyReopen!.isIdle);

        // Once a turn starts while asyncEnabled is true, disabling it later cannot prove the process quiet.
        fake.setCompactionSettings({
          ...contextSettings,
          asyncEnabled: true,
          thresholdTokens: point.value,
        });
        yield* startTurn(
          runtime,
          providerThread,
          contextSelection.model,
          [],
          "Turn with async compaction enabled",
          contextSelection,
          1,
          THREAD_ID,
          false,
          "default",
          runtimePolicy.runtimeMode,
          policy,
        );
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "prompt_result", status: "completed", sessionSettled: true });
        while ((yield* Queue.take(emitted)).type !== "turn.terminal") {
          // Wait for the turn to settle before re-checking idle reopen.
        }
        fake.setCompactionSettings({
          ...contextSettings,
          asyncEnabled: false,
          thresholdTokens: point.value,
        });
        assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.each([
    ["unqualified installed release", { enabled: true, installed: true, version: "19.1.0" }],
    ["disabled release", { enabled: false, installed: true, version: "19.1.0" }],
    ["uninstalled release", { enabled: true, installed: false, version: "19.1.0" }],
    ["null version", { enabled: true, installed: true, version: null }],
  ] as const)(
    "declares candidate OMP thread policy statically while withholding assessment for %s",
    (_label, snapshotOverrides) => {
      const staticCapabilities = OmpDriver.getStaticCapabilities?.(OmpDriver.defaultConfig());
      assert.deepEqual(staticCapabilities, ompStaticCapabilities);
      assert.deepEqual(
        staticCapabilities?.context?.autoCompaction?.threadPolicy,
        ompThreadContextPolicy,
      );
      const assessed = OmpDriver.assessNativeThreadContextPolicy?.({
        snapshot: {
          instanceId: OMP_INSTANCE_ID,
          driver: ProviderDriverKind.make("omp"),
          enabled: snapshotOverrides.enabled,
          installed: snapshotOverrides.installed,
          version: snapshotOverrides.version,
          status: snapshotOverrides.installed ? "ready" : "error",
          auth: { status: "authenticated" },
          models: [],
          slashCommands: [],
          skills: [],
          checkedAt: "1970-01-01T00:00:00.000Z",
        },
        declaration: ompThreadContextPolicy,
      });
      assert.isUndefined(assessed);
    },
  );

  it.effect(
    "revalidates OMP policy binding on config_update, model_changed, and retry_fallback_applied",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const point = { unit: "windowShare", basisPoints: 3_750 } as const;
        const policy = contextThreshold(point, 120_000);
        setContextWindow(fake, 120_000);
        fake.setCompactionSettings({ ...contextSettings, thresholdTokens: 45_000 });
        const { runtime, providerThread } = yield* openContextSession(fake, policy);
        const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(emitted, event)),
          Effect.forkScoped,
        );
        const nextBinding = (
          predicate: (
            binding: NonNullable<OrchestrationV2ProviderThread["contextPolicyBinding"]>,
          ) => boolean,
        ) =>
          Effect.gen(function* () {
            while (true) {
              const event = yield* Queue.take(emitted);
              if (
                event.type === "provider_thread.updated" &&
                event.providerThread.contextPolicyBinding !== undefined &&
                predicate(event.providerThread.contextPolicyBinding)
              )
                return event.providerThread.contextPolicyBinding;
            }
          });

        assert.deepEqual(providerThread.contextPolicyBinding?.result, {
          status: "applied",
          target: { mode: "threshold", atTokens: 45_000 },
        });

        // config_update shrinks the active model window -> share recomputes and awaits reopen.
        setContextWindow(fake, 40_000);
        yield* fake.emit({
          type: "config_update",
          model: { provider: "fixture", id: "large", contextWindow: 40_000 },
          thinkingLevel: "medium",
        });
        const afterConfig = yield* nextBinding(
          (binding) => binding.basis.windowTokens === 40_000 && binding.result.status === "pending",
        );
        assert.deepEqual(afterConfig.result, { status: "pending", reason: "safeSession" });

        // model_changed restores the matching window -> reconfirms applied on the same process.
        setContextWindow(fake, 120_000);
        yield* fake.emit({ type: "model_changed" });
        const afterModelChanged = yield* nextBinding(
          (binding) =>
            binding.basis.windowTokens === 120_000 && binding.result.status === "applied",
        );
        assert.deepEqual(afterModelChanged.result, {
          status: "applied",
          target: { mode: "threshold", atTokens: 45_000 },
        });

        // retry_fallback_applied moves OMP to another model -> basis window becomes unknown.
        yield* startTurn(
          runtime,
          providerThread,
          contextSelection.model,
          [],
          "Trigger fallback",
          contextSelection,
          1,
          THREAD_ID,
          false,
          "default",
          runtimePolicy.runtimeMode,
          policy,
        );
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        setContextWindow(fake, 100_000, "fallback");
        yield* fake.emit({
          type: "retry_fallback_applied",
          from: "fixture/large",
          to: "fixture/fallback",
          role: "default",
        });
        const afterFallback = yield* nextBinding(
          (binding) =>
            binding.result.status === "pending" && binding.result.reason === "unknownWindow",
        );
        assert.isUndefined(afterFallback.basis.windowTokens);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("invalidates OMP policy binding on session_identity_changed and rollbackThread", () =>
    Effect.gen(function* () {
      // Native session identity change clears the old binding.
      const identityFake = yield* makeFakeOmp;
      const policy = contextThreshold({ unit: "tokens", value: 40_000 }, 120_000);
      setContextWindow(identityFake, 120_000);
      identityFake.setCompactionSettings({ ...contextSettings, thresholdTokens: 40_000 });
      const { runtime: identityRuntime, providerThread: identityThread } =
        yield* openContextSession(identityFake, policy);
      assert.strictEqual(identityThread.contextPolicyBinding?.result.status, "applied");
      const identityEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* identityRuntime.events.pipe(
        Stream.runForEach((event) => Queue.offer(identityEvents, event)),
        Effect.forkScoped,
      );
      identityFake.setNativeSession("rotated-session", "/fake/rotated.jsonl");
      yield* identityFake.emit({
        type: "session_identity_changed",
        sessionId: "rotated-session",
        sessionFile: "/fake/rotated.jsonl",
      });
      const rotated = yield* Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(identityEvents);
          if (
            event.type === "provider_thread.updated" &&
            event.providerThread.nativeThreadRef?.nativeId === "/fake/rotated.jsonl"
          )
            return event.providerThread;
        }
      });
      assert.isUndefined(rotated.contextPolicyBinding);

      // Native fork rollback and no-op rollback both clear the binding.
      const rollbackFake = yield* makeFakeOmp;
      setContextWindow(rollbackFake, 120_000);
      rollbackFake.setCompactionSettings({ ...contextSettings, thresholdTokens: 40_000 });
      const { runtime: rollbackRuntime, providerThread: rollbackThread } =
        yield* openContextSession(
          rollbackFake,
          policy,
          THREAD_ID,
          SESSION_ID,
          "omp-rollback-runtime",
        );
      assert.strictEqual(rollbackThread.contextPolicyBinding?.result.status, "applied");
      const now = yield* DateTime.now;
      const turn = {
        id: ProviderTurnId.make("provider-turn:rollback:1"),
        providerThreadId: rollbackThread.id,
        nodeId: NodeId.make("node:rollback:1"),
        runAttemptId: RunAttemptId.make("run-attempt:rollback:1"),
        nativeTurnRef: {
          driver: ProviderDriverKind.make("omp"),
          nativeId: "entry-1",
          strength: "weak" as const,
        },
        ordinal: 1,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      const noOp = yield* rollbackRuntime.rollbackThread({
        providerThread: rollbackThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-noop"),
          appRunOrdinal: 1,
          providerTurn: turn,
        },
        providerThreadTurns: [turn],
      });
      assert.isUndefined(noOp.providerThread.contextPolicyBinding);

      const forkFake = yield* makeFakeOmp;
      setContextWindow(forkFake, 120_000);
      forkFake.setCompactionSettings({ ...contextSettings, thresholdTokens: 40_000 });
      forkFake.setEntries({
        leafId: "entry-1",
        entries: [
          {
            id: "entry-1",
            parentId: null,
            type: "message",
            message: { role: "user" },
            timestamp: DateTime.formatIso(now),
          },
        ],
      });
      const { runtime: forkRuntime, providerThread: forkTargetThread } = yield* openContextSession(
        forkFake,
        policy,
        THREAD_ID,
        SESSION_ID,
        "omp-fork-rollback-runtime",
      );
      assert.strictEqual(forkTargetThread.contextPolicyBinding?.result.status, "applied");
      forkFake.changeIdentityOn("new_session", "rolled-session", "/fake/rolled.jsonl", false);
      const rolledBack = yield* forkRuntime.rollbackThread({
        providerThread: forkTargetThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-start"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [
          {
            ...turn,
            providerThreadId: forkTargetThread.id,
            nativeTurnRef: {
              driver: ProviderDriverKind.make("omp"),
              nativeId: "entry-1",
              strength: "strong",
            },
          },
        ],
      });
      assert.isUndefined(rolledBack.providerThread.contextPolicyBinding);
      assert.strictEqual(rolledBack.providerThread.nativeThreadRef?.nativeId, "/fake/rolled.jsonl");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps policy binding intact across steerTurn and blocks policy reopen on Stop", () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const fake = yield* makeFakeOmp;
      const policy = contextThreshold({ unit: "tokens", value: 40_000 }, 120_000);
      setContextWindow(fake, 120_000);
      fake.setCompactionSettings({ ...contextSettings, thresholdTokens: 40_000 });
      const overlay = yield* Effect.scoped(
        Effect.gen(function* () {
          const { runtime, providerThread } = yield* openContextSession(fake, policy);
          const overlayPath = fake.launchArgs[0]!.at(-1)!;
          assert.isTrue(yield* files.exists(overlayPath));
          const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(emitted, event)),
            Effect.forkScoped,
          );
          yield* startTurn(
            runtime,
            providerThread,
            contextSelection.model,
            [],
            "Start active turn",
            contextSelection,
            1,
            THREAD_ID,
            false,
            "default",
            runtimePolicy.runtimeMode,
            policy,
          );
          const turnEvent = yield* Effect.gen(function* () {
            while (true) {
              const event = yield* Queue.take(emitted);
              if (event.type === "provider_turn.updated") return event.providerTurn;
            }
          });
          yield* fake.takeRequest("prompt");
          assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);

          yield* fake.clearRequests;
          yield* runtime.steerTurn({
            threadId: THREAD_ID,
            runId: RunId.make(`run:${THREAD_ID}:1`),
            providerThread,
            providerTurnId: turnEvent.id,
            message: {
              messageId: MessageId.make("steer-policy-1"),
              text: "Adjust mid-turn",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          const steerRequests: string[] = [];
          while (true) {
            const req = yield* fake.takeRequest("get_settings", "prompt");
            steerRequests.push(String(req["type"]));
            if (req["type"] === "prompt") {
              assert.strictEqual(req["streamingBehavior"], "steer");
              break;
            }
          }
          assert.deepEqual(steerRequests, ["prompt"]);
          assert.deepEqual(
            (yield* runtime.readThreadSnapshot({ providerThread })).providerThread
              .contextPolicyBinding?.result,
            { status: "applied", target: { mode: "threshold", atTokens: 40_000 } },
          );
          assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);

          // Stop sets stopRequested, blocks policy reopen, and terminates cleanly.
          yield* runtime.interruptTurn({
            providerThread,
            providerTurnId: turnEvent.id,
            requestRuntimeRestart: true,
          });
          assert.isFalse(yield* runtime.contextPolicyReopen!.isIdle);
          return overlayPath;
        }),
      );
      assert.isFalse(yield* files.exists(overlay));
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("queries Omp only before reusing an untagged root grant", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setCapabilities({ childApprovals: 1 });
      const { runtime, takeUiOutcome, respond } = yield* openRuntime(fake);
      yield* runtime.ensureThread(approvalThreadInput);
      for (const frame of [
        confirmation("first"),
        { ...confirmation("unmatched"), message: "Different" },
        childApproval("child"),
      ]) {
        yield* fake.emit(frame);
        const outcome = yield* takeUiOutcome(frame.id, "get_session_stats");
        if (outcome.type !== "new approval")
          assert.fail(`Uncached dialog sent ${outcome.response["type"]}`);
        yield* respond(frame.id, outcome.request.id);
      }
      yield* fake.emit(childApproval("child-repeat"));
      const outcome = yield* takeUiOutcome("child-repeat", "get_session_stats");
      assert.deepEqual(outcome, {
        type: "provider response",
        response: { type: "extension_ui_response", id: "child-repeat", confirmed: true },
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["timeout", "error"] as const)(
    "preserves Omp grants after a verification %s",
    (failure) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const { runtime, takeUiRequest, takeUiOutcome, respond } = yield* openRuntime(fake);
        yield* runtime.ensureThread(approvalThreadInput);
        const unrelated = (id: string) => ({ ...confirmation(id), message: "Another grant" });
        for (const frame of [confirmation("first"), unrelated("other")]) {
          yield* fake.emit(frame);
          yield* respond(frame.id, (yield* takeUiRequest(frame.id)).id);
        }
        yield* fake.emit({ ...confirmation("pending"), message: "Independent dialog" });
        const pending = yield* takeUiRequest("pending");
        fake.failNextStats(failure);
        yield* fake.emit(confirmation("fallback"));
        yield* fake.takeRequest("get_session_stats");
        if (failure === "timeout") {
          const answering = yield* runtime
            .respondToRuntimeRequest({ requestId: pending.id, decision: "accept" })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* TestClock.adjust("1999 millis");
          const answeredWhileChecking = answering.pollUnsafe() !== undefined;
          yield* TestClock.adjust("1 millis");
          yield* Fiber.join(answering);
          assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
            type: "extension_ui_response",
            id: "pending",
            confirmed: true,
          });
          assert.isTrue(
            answeredWhileChecking,
            "An independent dialog can be answered during the check",
          );
        }
        const fallback = yield* takeUiOutcome("fallback");
        if (fallback.type !== "new approval") assert.fail("Expected a fallback confirmation");
        yield* respond("fallback", fallback.request.id);
        for (const frame of [unrelated("other-repeat"), confirmation("repeat")]) {
          yield* fake.emit(frame);
          assert.deepEqual(yield* takeUiOutcome(frame.id), {
            type: "provider response",
            response: { type: "extension_ui_response", id: frame.id, confirmed: true },
          });
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("records the fallback under the current Omp policy after a verification timeout", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeUiOutcome, respond } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread(approvalThreadInput);
      yield* fake.emit(confirmation("first"));
      const first = yield* takeUiOutcome("first", "get_session_stats");
      if (first.type !== "new approval") assert.fail("The initial grant must not wait for a probe");
      yield* respond("first", first.request.id);
      fake.failNextStats("timeout");
      yield* fake.emit(confirmation("fallback"));
      yield* fake.takeRequest("get_session_stats");
      yield* startTurn(
        runtime,
        thread,
        "default",
        [],
        "Hello omp",
        undefined,
        1,
        THREAD_ID,
        false,
        "default",
        "approval-required",
      );
      yield* TestClock.adjust("2 seconds");
      const fallback = yield* takeUiOutcome("fallback");
      if (fallback.type !== "new approval")
        assert.fail("Expected a fresh approval after tightening");
      yield* respond("fallback", fallback.request.id);
      yield* fake.emit(confirmation("repeat"));
      assert.deepEqual(yield* takeUiOutcome("repeat"), {
        type: "provider response",
        response: { type: "extension_ui_response", id: "repeat", confirmed: true },
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("bounds an Omp verification by the dialog deadline", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeUiRequest, takeEvent, respond } = yield* openRuntime(fake);
      yield* runtime.ensureThread(approvalThreadInput);
      yield* fake.emit(confirmation("first"));
      yield* respond("first", (yield* takeUiRequest("first")).id);
      fake.failNextStats("timeout");
      yield* fake.emit({ ...confirmation("short"), timeout: 100 });
      yield* fake.takeRequest("get_session_stats");
      const expired = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.nativeRequestRef?.nativeId === "short" &&
          event.runtimeRequest.status === "expired",
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust("100 millis");
      const expiredOnTime = expired.pollUnsafe() !== undefined;
      yield* TestClock.adjust("1900 millis");
      yield* Fiber.join(expired);
      assert.isTrue(expiredOnTime);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["takeover", "permissive takeover", "veto", "turn"] as const)(
    "keeps the active Omp policy and grant after failed %s",
    (operation) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const files = yield* FileSystem.FileSystem;
        const dir = yield* files.makeTempDirectoryScoped();
        const source = yield* writeApprovalSession(files, `${dir}/source.jsonl`, "fixture-session");
        const target = yield* writeApprovalSession(files, `${dir}/target.jsonl`, "target");
        fake.setNativeSession("fixture-session", source);
        fake.claimSessionOnTitle();
        const permissiveFailure = operation === "permissive takeover";
        const policy = permissiveFailure ? supervisedPolicy : runtimePolicy;
        const { runtime, takeUiRequest, takeUiOutcome, respond } = yield* openRuntime(fake);
        const thread = yield* runtime.ensureThread({
          ...approvalThreadInput,
          runtimePolicy: policy,
        });
        yield* fake.emit(confirmation("first"));
        yield* respond("first", (yield* takeUiRequest("first")).id);
        if (operation === "turn") {
          yield* startTurn(
            runtime,
            thread,
            "invalid-model-format",
            [],
            "Hello omp",
            undefined,
            1,
            THREAD_ID,
            false,
            "default",
            "approval-required",
          ).pipe(Effect.flip);
        } else {
          if (operation === "veto") fake.veto("switch_session");
          yield* runtime
            .resumeThread({
              providerThread: {
                ...thread,
                ...(operation !== "veto" ? { providerSessionId: null } : {}),
                nativeThreadRef: { ...thread.nativeThreadRef!, nativeId: target },
              },
              runtimePolicy: permissiveFailure ? runtimePolicy : supervisedPolicy,
            })
            .pipe(Effect.flip);
        }
        const message = permissiveFailure ? "Granted after refusal" : "Repeat";
        if (permissiveFailure) {
          yield* fake.emit({ ...confirmation("after-refusal"), message });
          yield* respond("after-refusal", (yield* takeUiRequest("after-refusal")).id);
          yield* runtime.resumeThread({ providerThread: thread, runtimePolicy: policy });
        }
        yield* fake.emit({ ...confirmation("repeat"), message });
        assert.deepEqual(yield* takeUiOutcome("repeat"), {
          type: "provider response",
          response: { type: "extension_ui_response", id: "repeat", confirmed: true },
        });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects a late grant issued before an Omp mode downgrade", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeUiRequest, takeUiOutcome, respond } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread(approvalThreadInput);
      yield* fake.emit(confirmation("old"));
      const old = yield* takeUiRequest("old");
      yield* startTurn(
        runtime,
        thread,
        "default",
        [],
        "Hello omp",
        undefined,
        1,
        THREAD_ID,
        false,
        "default",
        "approval-required",
      );
      yield* respond("old", old.id);
      yield* fake.emit(confirmation("repeat"));
      const outcome = yield* takeUiOutcome("repeat");
      if (outcome.type !== "new approval")
        assert.fail("A fresh approval is required under the stricter policy");
      yield* respond("repeat", outcome.request.id);
      yield* fake.emit(confirmation("regranted"));
      assert.equal((yield* takeUiOutcome("regranted")).type, "provider response");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("asks during Omp registration before changing the thread binding", () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const dir = yield* files.makeTempDirectoryScoped();
      const path = yield* writeApprovalSession(files, `${dir}/source.jsonl`, "fixture-session");
      const fake = yield* makeFakeOmp;
      fake.setNativeSession("fixture-session", path);
      fake.claimSessionOnTitle();
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { runtime, takeUiRequest, takeUiOutcome, respond } = yield* openRuntime(fake).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            ...files,
            realPath: (path) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                return yield* files.realPath(path);
              }),
          }),
        ),
      );
      const thread = yield* runtime.ensureThread(approvalThreadInput);
      yield* fake.emit(confirmation("first"));
      yield* respond("first", (yield* takeUiRequest("first")).id);
      fake.delaySessionStart();
      yield* fake.emit(confirmation("checking"));
      yield* fake.takeRequest("get_session_stats");
      const registration = yield* runtime
        .resumeThread({ providerThread: thread })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* fake.finishSessionStart;
      const checking = yield* takeUiOutcome("checking");
      if (checking.type !== "new approval")
        assert.fail("A check that returns during registration must ask");
      yield* respond("checking", checking.request.id, "accept");
      yield* fake.emit(confirmation("during"));
      const outcome = yield* takeUiOutcome("during", "get_session_stats");
      assert.equal(outcome.type, "new approval");
      if (outcome.type !== "new approval") return;
      yield* respond("during", outcome.request.id, "accept");
      yield* fake.emit({ ...confirmation("fresh"), message: "During preflight" });
      const fresh = yield* takeUiOutcome("fresh", "get_session_stats");
      if (fresh.type !== "new approval")
        assert.fail("Expected a fresh request on the bound session");
      yield* respond("fresh", fresh.request.id);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(registration);
      yield* fake.emit(confirmation("after"));
      assert.equal((yield* takeUiOutcome("after")).type, "provider response");
      yield* fake.emit({ ...confirmation("fresh-repeat"), message: "During preflight" });
      assert.equal((yield* takeUiOutcome("fresh-repeat")).type, "provider response");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["a failed registration", "a cancelled rollback"] as const)(
    "revokes an Omp grant when an identity mismatch completes during %s",
    (transition) =>
      Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem;
        const dir = yield* files.makeTempDirectoryScoped();
        const sourceId = "fixture-session";
        const source = yield* writeApprovalSession(files, `${dir}/source.jsonl`, sourceId);
        const fake = yield* makeFakeOmp;
        fake.setNativeSession(sourceId, source);
        fake.claimSessionOnTitle();
        const { runtime, takeUiRequest, takeUiOutcome, respond } = yield* openRuntime(fake);
        const thread = yield* runtime.ensureThread(approvalThreadInput);
        const registering = transition === "a failed registration";
        if (registering) {
          yield* runtime.resumeThread({ providerThread: thread });
        } else {
          fake.setEntries({
            entries: [
              { id: "kept", type: "message", parentId: null },
              { id: "discarded", type: "message", parentId: "kept" },
            ],
            leafId: "discarded",
          });
          fake.veto("fork");
        }

        yield* fake.emit(confirmation("first"));
        yield* respond("first", (yield* takeUiRequest("first")).id);
        fake.failNextStats("timeout");
        yield* fake.emit(confirmation("checking"));
        const probe = yield* fake.takeRequest("get_session_stats");
        const command = registering ? "get_session_lease" : "fork";
        fake.confirmDuring(command, "checking", false);
        const operation = yield* Effect.gen(function* () {
          if (registering) {
            const copy = yield* writeApprovalSession(files, `${dir}/copy.jsonl`, sourceId);
            const error = yield* runtime
              .resumeThread({
                providerThread: {
                  ...thread,
                  nativeThreadRef: { ...thread.nativeThreadRef!, nativeId: copy },
                },
              })
              .pipe(Effect.flip);
            assert.include(String(error.cause), "still owned by another process");
            return;
          }
          const error = yield* runtime
            .rollbackThread({
              providerThread: thread,
              target: {
                type: "thread_start",
                checkpointId: CheckpointId.make("approval-mismatch"),
                appRunOrdinal: 0,
              },
              providerThreadTurns: [
                {
                  id: ProviderTurnId.make("discarded"),
                  providerThreadId: thread.id,
                  nodeId: NodeId.make("discarded"),
                  runAttemptId: null,
                  nativeTurnRef: {
                    driver: thread.driver,
                    strength: "strong",
                    nativeId: "discarded",
                  },
                  ordinal: 1,
                  status: "completed",
                  startedAt: null,
                  completedAt: null,
                },
              ],
            })
            .pipe(Effect.flip);
          assert.include(String(error.cause), "cancelled the session fork");
        }).pipe(Effect.forkScoped);
        yield* fake.takeRequest(command);
        yield* fake.emit({
          type: "response",
          id: probe["id"],
          command: "get_session_stats",
          success: true,
          data: { sessionId: "other-session", sessionFile: `${dir}/other.jsonl` },
        });
        const checking = yield* takeUiOutcome("checking");
        if (checking.type !== "new approval") assert.fail("A verified mismatch must ask");
        yield* respond("checking", checking.request.id, "accept");
        yield* Fiber.join(operation);
        yield* fake.emit(confirmation("after"));
        assert.equal((yield* takeUiOutcome("after")).type, "new approval");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("expires an Omp grant when an identity notification arrives while unbound", () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const dir = yield* files.makeTempDirectoryScoped();
      const path = yield* writeApprovalSession(files, `${dir}/source.jsonl`, "fixture-session");
      const fake = yield* makeFakeOmp;
      fake.setNativeSession("fixture-session", path);
      fake.claimSessionOnTitle();
      const { runtime, takeUiRequest, takeUiOutcome, respond } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread(approvalThreadInput);
      yield* fake.emit(confirmation("first"));
      yield* respond("first", (yield* takeUiRequest("first")).id);
      fake.confirmDuring("switch_session", "hook", false);
      const registration = yield* runtime
        .resumeThread({ providerThread: thread })
        .pipe(Effect.forkScoped);
      yield* fake.takeRequest("switch_session");
      yield* fake.emit({
        type: "session_identity_changed",
        sessionId: "intermediate",
        sessionFile: path,
      });
      yield* fake.emit(confirmation("hook"));
      yield* respond("hook", (yield* takeUiRequest("hook")).id, "accept");
      yield* Fiber.join(registration);
      yield* fake.emit(confirmation("after"));
      assert.equal((yield* takeUiOutcome("after")).type, "new approval");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("asks a tagged Omp child during a native rollback hook", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setCapabilities({ childApprovals: 1 });
      const { runtime, takeUiRequest, takeUiOutcome, respond } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread(approvalThreadInput);
      yield* fake.emit(childApproval("first"));
      yield* respond("first", (yield* takeUiRequest("first")).id);
      fake.setEntries({
        entries: [
          { id: "kept", type: "message", parentId: null },
          { id: "discarded", type: "message", parentId: "kept" },
        ],
        leafId: "discarded",
      });
      fake.confirmDuring("fork", "hook", false);
      fake.veto("fork");
      const rollback = yield* runtime
        .rollbackThread({
          providerThread: thread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("rollback"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [
            {
              id: ProviderTurnId.make("discarded"),
              providerThreadId: thread.id,
              nodeId: NodeId.make("discarded"),
              runAttemptId: null,
              nativeTurnRef: { driver: thread.driver, strength: "strong", nativeId: "discarded" },
              ordinal: 1,
              status: "completed",
              startedAt: null,
              completedAt: null,
            },
          ],
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* fake.takeRequest("fork");
      yield* fake.emit(childApproval("hook"));
      const hook = yield* takeUiOutcome("hook");
      if (hook.type !== "new approval") assert.fail("Rollback must suspend reuse of child grants");
      yield* respond("hook", hook.request.id, "accept");
      yield* Fiber.join(rollback);
      yield* fake.emit(childApproval("after"));
      assert.equal((yield* takeUiOutcome("after")).type, "provider response");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("asks during Omp compaction and remembers fresh approvals", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeUiRequest, takeUiOutcome, takeEvent, respond } =
        yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread(approvalThreadInput);
      yield* fake.emit(confirmation("first"));
      yield* respond("first", (yield* takeUiRequest("first")).id);
      fake.confirmDuring("compact", "hook", false);
      yield* startTurn(runtime, thread, "default", [], "/compact");
      yield* fake.takeRequest("compact");
      yield* fake.emit({ ...confirmation("fresh"), message: "Compact-only dialog" });
      const fresh = yield* takeUiOutcome("fresh", "get_session_stats");
      if (fresh.type !== "new approval") assert.fail("Expected an immediate fresh request");
      yield* respond("fresh", fresh.request.id);
      yield* fake.emit(confirmation("hook"));
      const hook = yield* takeUiOutcome("hook", "get_session_stats");
      if (hook.type !== "new approval")
        assert.fail("A busy serial command must skip the identity check");
      yield* respond("hook", hook.request.id, "accept");
      yield* takeEvent((event) => event.type === "turn.terminal");
      yield* fake.emit({ ...confirmation("fresh-repeat"), message: "Compact-only dialog" });
      assert.equal((yield* takeUiOutcome("fresh-repeat")).type, "provider response");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { boundary: "same native session", reuse: true },
    { boundary: "same-file resume", reuse: true },
    { boundary: "different confirmation text", reuse: false },
    { boundary: "dialog without a session approval option", reuse: false },
    { boundary: "native identity notification", reuse: false },
    { boundary: "unannounced native file change", reuse: false },
    { boundary: "unannounced native ID change", reuse: false },
    { boundary: "unverifiable native identity", reuse: false },
    { boundary: "identity change between a dialog and its verification", reuse: false },
    { boundary: "explicit switch", reuse: false },
    { boundary: "new session", reuse: false },
    { boundary: "fork", reuse: false },
    { boundary: "rollback with a native fork", reuse: false },
    { boundary: "announced rollback", reuse: false },
    { boundary: "rollback through new_session", reuse: false },
    { boundary: "rollback without a native fork", reuse: false },
    { boundary: "vetoed rollback", reuse: true },
    { boundary: "late answer after a rollback", reuse: false },
    { boundary: "child confirmation after a rollback", reuse: false },
    { boundary: "resume into another session", reuse: false },
    { boundary: "refused same-file resume that later succeeds", reuse: false },
    { boundary: "same native file in another T3 thread", reuse: false },
    { boundary: "runtime mode downgrade at resume", reuse: false },
    { boundary: "runtime mode downgrade at turn start", reuse: false },
    { boundary: "runtime mode relaxation after a downgrade", reuse: false },
    { boundary: "confirmation during an explicit switch", reuse: false },
    { boundary: "confirmation during a serialized model change", reuse: true },
    { boundary: "confirmation after interruption of a serialized RPC", reuse: true },
  ] as const)("scopes session approvals across $boundary", ({ boundary, reuse }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const files = yield* FileSystem.FileSystem;
      const directory = yield* files.makeTempDirectoryScoped();
      const sourceId = "fixture-session";
      const targetId = "target-session";
      const targetThreadId = ThreadId.make("omp-target-thread");
      yield* files.writeFileString(
        `${directory}/source.jsonl`,
        `{"type":"session","id":"${sourceId}"}\n`,
      );
      yield* files.writeFileString(
        `${directory}/target.jsonl`,
        `{"type":"session","id":"${targetId}"}\n`,
      );
      const sourceFile = yield* files.realPath(`${directory}/source.jsonl`);
      const targetFile = yield* files.realPath(`${directory}/target.jsonl`);
      fake.setNativeSession(sourceId, sourceFile);
      fake.claimSessionOnTitle();
      fake.setCapabilities({ childApprovals: 1 });

      let source = fake;
      if (boundary === "fork") {
        const forkFake = yield* makeFakeOmp;
        forkFake.setNativeSession(targetId, targetFile);
        let launchedSource = false;
        source = {
          ...fake,
          spawner: ChildProcessSpawner.make((command) => {
            if (launchedSource) return forkFake.spawner.spawn(command);
            launchedSource = true;
            return fake.spawner.spawn(command);
          }),
        };
      }
      const { runtime, takeUiRequest, takeUiOutcome, respond } = yield* openRuntime(source);
      const threadInput = {
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      };
      const providerThread = yield* runtime.ensureThread(threadInput);
      const childConfirmation = (id: string, rootSessionId: string) => ({
        ...confirmation(id),
        rootSessionId,
        subagent: { agentId: "child", sessionId: "child-session" },
      });
      const changesDuringVerification =
        boundary === "identity change between a dialog and its verification";
      yield* fake.emit(
        boundary === "child confirmation after a rollback"
          ? childConfirmation("first", sourceId)
          : confirmation("first"),
      );
      const original = yield* takeUiRequest("first");
      const grant = Effect.gen(function* () {
        yield* runtime.respondToRuntimeRequest({
          requestId: original.id,
          decision: "acceptForSession",
        });
        assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
          type: "extension_ui_response",
          id: "first",
          confirmed: true,
        });
      });
      if (boundary !== "late answer after a rollback") yield* grant;

      const targetThread = {
        ...providerThread,
        nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: targetFile },
      };
      const supervised = { ...runtimePolicy, runtimeMode: "approval-required" } as const;
      const rollbackTarget = {
        type: "thread_start",
        checkpointId: CheckpointId.make("approval-scope"),
        appRunOrdinal: 0,
      } as const;
      switch (boundary) {
        case "same-file resume":
          yield* runtime.resumeThread({ providerThread });
          break;
        case "native identity notification":
          fake.setNativeSession(targetId, targetFile);
          yield* fake.emit({
            type: "session_identity_changed",
            sessionId: targetId,
            sessionFile: targetFile,
          });
          break;
        case "unannounced native file change":
          fake.setNativeSession(sourceId, targetFile);
          break;
        case "unannounced native ID change":
          fake.setNativeSession(targetId, sourceFile);
          break;
        case "unverifiable native identity":
          fake.setNativeSession("", sourceFile);
          break;
        case "explicit switch":
          fake.changeIdentityOn("switch_session", targetId, targetFile, true);
          assert.equal(
            (yield* runtime.ensureThread({
              ...threadInput,
              existingProviderThread: targetThread,
            })).nativeThreadRef?.nativeId,
            targetFile,
          );
          break;
        case "new session":
          fake.changeIdentityOn("new_session", targetId, targetFile, true);
          assert.equal(
            (yield* runtime.ensureThread({
              ...threadInput,
              threadId: targetThreadId,
            })).nativeThreadRef?.nativeId,
            targetFile,
          );
          break;
        case "fork":
          fake.changeIdentityOn("switch_session", targetId, targetFile, true);
          assert.equal(
            (yield* runtime.forkThread({
              sourceProviderThread: providerThread,
              targetThreadId,
            })).nativeThreadRef?.nativeId,
            targetFile,
          );
          break;
        case "rollback with a native fork":
        case "rollback through new_session":
        case "announced rollback":
        case "late answer after a rollback":
        case "child confirmation after a rollback":
        case "vetoed rollback": {
          const command = boundary === "rollback through new_session" ? "new_session" : "fork";
          if (boundary === "vetoed rollback") fake.veto(command);
          else
            fake.changeIdentityOn(command, targetId, targetFile, boundary === "announced rollback");
          fake.setEntries({
            entries: [
              { id: "kept", type: "message", parentId: null },
              { id: "discarded", type: "message", parentId: command === "fork" ? "kept" : null },
            ],
            leafId: "discarded",
          });
          const rollback = runtime.rollbackThread({
            providerThread,
            target: rollbackTarget,
            providerThreadTurns: [
              {
                id: ProviderTurnId.make("discarded"),
                providerThreadId: providerThread.id,
                nodeId: NodeId.make("discarded"),
                runAttemptId: null,
                nativeTurnRef: {
                  driver: providerThread.driver,
                  strength: "strong",
                  nativeId: "discarded",
                },
                ordinal: 1,
                status: "completed",
                startedAt: null,
                completedAt: null,
              },
            ],
          });
          if (boundary === "vetoed rollback") {
            assert.equal(
              (yield* rollback.pipe(Effect.flip))._tag,
              "ProviderAdapterRollbackThreadError",
            );
          } else {
            const snapshot = yield* rollback;
            assert.equal(snapshot.providerThread.nativeThreadRef?.nativeId, targetFile);
            if (boundary === "late answer after a rollback") {
              yield* fake.emit({ ...confirmation("replacement"), message: "New session" });
              const replacement = yield* takeUiRequest("replacement");
              yield* runtime.respondToRuntimeRequest({
                requestId: replacement.id,
                decision: "acceptForSession",
              });
              yield* fake.takeRequest("extension_ui_response");
              yield* grant;
            }
          }
          break;
        }
        case "rollback without a native fork": {
          const snapshot = yield* runtime.rollbackThread({
            providerThread,
            target: rollbackTarget,
            providerThreadTurns: [],
          });
          assert.equal(snapshot.providerThread.nativeThreadRef?.nativeId, sourceFile);
          break;
        }
        case "resume into another session":
          fake.changeIdentityOn("switch_session", targetId, targetFile, true);
          assert.equal(
            (yield* runtime.resumeThread({ providerThread: targetThread })).nativeThreadRef
              ?.nativeId,
            targetFile,
          );
          break;
        case "refused same-file resume that later succeeds":
          fake.changeIdentityOn("switch_session", targetId, targetFile, false);
          assert.equal(
            (yield* runtime.resumeThread({ providerThread }).pipe(Effect.flip))._tag,
            "ProviderAdapterResumeThreadError",
          );
          fake.changeIdentityOn("switch_session", sourceId, sourceFile, false);
          yield* runtime.resumeThread({ providerThread });
          break;
        case "same native file in another T3 thread": {
          const resumed = yield* runtime.resumeThread({
            providerThread,
            threadId: targetThreadId,
          });
          assert.equal(resumed.appThreadId, targetThreadId);
          assert.equal(resumed.nativeThreadRef?.nativeId, sourceFile);
          break;
        }
        case "runtime mode downgrade at resume":
        case "runtime mode relaxation after a downgrade":
          yield* runtime.resumeThread({ providerThread, runtimePolicy: supervised });
          if (boundary === "runtime mode relaxation after a downgrade")
            yield* runtime.resumeThread({ providerThread, runtimePolicy });
          break;
        case "runtime mode downgrade at turn start":
          yield* startTurn(
            runtime,
            providerThread,
            "default",
            [],
            "Hello omp",
            undefined,
            1,
            THREAD_ID,
            false,
            "default",
            supervised.runtimeMode,
          );
          break;
        case "confirmation during an explicit switch":
        case "confirmation during a serialized model change":
        case "confirmation after interruption of a serialized RPC": {
          const switching = boundary === "confirmation during an explicit switch";
          const interrupted = boundary === "confirmation after interruption of a serialized RPC";
          const command = switching ? "switch_session" : "set_model";
          if (switching) fake.changeIdentityOn(command, targetId, targetFile, true);
          fake.confirmDuring(command, "hook", switching);
          const operation = yield* (
            switching
              ? runtime.resumeThread({ providerThread: targetThread }).pipe(Effect.asVoid)
              : startTurn(runtime, providerThread, "openai/selected")
          ).pipe(Effect.forkScoped);
          yield* fake.takeRequest(command);
          if (interrupted) yield* Fiber.interrupt(operation);
          if (!switching) {
            yield* fake.emit(confirmation("busy-repeat"));
            const repeat = yield* takeUiOutcome("busy-repeat", "get_session_stats");
            if (repeat.type !== "new approval")
              assert.fail("A busy serial command must skip checking a root grant");
            yield* respond("busy-repeat", repeat.request.id, "accept");
            yield* fake.emit({ ...confirmation("hook"), message: "Model hook" });
          }
          const hook = yield* takeUiOutcome("hook", "get_state", "get_session_stats");
          assert.equal(
            hook.type,
            "new approval",
            hook.type === "provider response" ? JSON.stringify(hook.response) : undefined,
          );
          if (hook.type !== "new approval") return;
          yield* runtime.respondToRuntimeRequest({
            requestId: hook.request.id,
            decision: "acceptForSession",
          });
          assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
            type: "extension_ui_response",
            id: "hook",
            confirmed: true,
          });
          if (interrupted) yield* startTurn(runtime, providerThread, "openai/selected");
          else yield* Fiber.join(operation);
          break;
        }
      }

      if (changesDuringVerification)
        fake.changeIdentityOn("get_session_stats", targetId, targetFile, false);
      const repeat =
        boundary === "confirmation during a serialized model change" ||
        boundary === "confirmation after interruption of a serialized RPC"
          ? { ...confirmation("repeat"), message: "Model hook" }
          : confirmation("repeat");
      yield* fake.emit(
        boundary === "different confirmation text"
          ? { ...repeat, message: "Different" }
          : boundary === "dialog without a session approval option"
            ? { ...repeat, method: "select", options: ["Continue", "Cancel"] }
            : boundary === "child confirmation after a rollback"
              ? childConfirmation("repeat", targetId)
              : repeat,
      );
      const outcome = yield* takeUiOutcome("repeat");
      assert.equal(
        outcome.type,
        reuse ? "provider response" : "new approval",
        outcome.type === "provider response" ? JSON.stringify(outcome.response) : undefined,
      );
      if (outcome.type === "provider response") {
        assert.deepEqual(outcome.response, {
          type: "extension_ui_response",
          id: "repeat",
          confirmed: true,
        });
      } else if (boundary === "dialog without a session approval option") {
        assert.equal(outcome.request.kind, "user_input");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { decision: "accept", confirmed: true },
    { decision: "decline", confirmed: false },
  ] as const)("does not reuse an Omp approval answered with $decision", ({ decision, confirmed }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeUiRequest, takeUiOutcome } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit(confirmation("first"));
      const original = yield* takeUiRequest("first");
      yield* runtime.respondToRuntimeRequest({ requestId: original.id, decision });
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "first",
        confirmed,
      });
      yield* fake.emit(confirmation("repeat"));
      assert.equal((yield* takeUiOutcome("repeat")).type, "new approval");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "pins Library plugin roots per process through resume and keeps reopen and parallel selections independent",
    () =>
      Effect.gen(function* () {
        const selected = { harness: "omp" as const, pluginDirs: ["/verified/r1"] };
        const fake = yield* makeFakeOmp;
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const sessionPath = `${directory}/session.jsonl`;
        yield* fs.writeFileString(sessionPath, '{"type":"session","id":"fixture-session"}\n');
        fake.setNativeSession("fixture-session", yield* fs.realPath(sessionPath));
        const first = yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, {
          ...runtimePolicy,
          library: selected,
        });
        fake.claimSessionOnTitle();
        const original = yield* first.runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        assert.include(fake.launchArgs[0]!, "/verified/r1");
        selected.pluginDirs[0] = "/unverified/mutation";
        const changedPolicy = {
          ...runtimePolicy,
          library: { harness: "omp" as const, pluginDirs: ["/verified/r2"] },
        };
        yield* first.runtime.resumeThread({
          providerThread: original,
          runtimePolicy: changedPolicy,
        });
        assert.lengthOf(fake.launchArgs, 1, "resume must retain the active process");
        const secondFake = yield* makeFakeOmp;
        yield* openRuntime(
          secondFake,
          "default",
          ThreadId.make("parallel-library"),
          ProviderSessionId.make("parallel-library"),
          changedPolicy,
        );
        assert.include(secondFake.launchArgs[0]!, "/verified/r2");
        assert.notInclude(secondFake.launchArgs[0]!, "/verified/r1");
        const controlFake = yield* makeFakeOmp;
        yield* openRuntime(controlFake);
        assert.notInclude(controlFake.launchArgs[0]!, "--plugin-dir");
        const reopenedFake = yield* makeFakeOmp;
        yield* openRuntime(reopenedFake, "default", THREAD_ID, SESSION_ID, changedPolicy);
        assert.include(reopenedFake.launchArgs[0]!, "/verified/r2");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "forks with an inert helper and keeps Library roots on the actual session process",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* ProviderHost.ProviderHost;
        const directory = yield* fs.makeTempDirectoryScoped();
        const sourcePath = `${directory}/source.jsonl`;
        const forkPath = `${host.paths.stateDir}/omp-sessions/fixture-fork-result.jsonl`;
        yield* fs.makeDirectory(`${host.paths.stateDir}/omp-sessions`, { recursive: true });
        for (const path of [sourcePath, forkPath])
          yield* fs.writeFileString(path, '{"type":"session","id":"fixture-session"}\n');
        const sourceFake = yield* makeFakeOmp;
        sourceFake.setNativeSession("fixture-session", yield* fs.realPath(sourcePath));
        sourceFake.claimSessionOnTitle();
        const forkFake = yield* makeFakeOmp;
        const canonicalFork = yield* fs.realPath(forkPath);
        forkFake.setNativeSession("fixture-session", canonicalFork);
        let launches = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          launches += 1;
          if (launches === 1) return sourceFake.spawner.spawn(command);
          sourceFake.setNativeSession("fixture-session", canonicalFork);
          return forkFake.spawner.spawn(command);
        });
        const adapter = yield* makeAdapter(
          { ...sourceFake, spawner },
          "--plugin-dir /native/plugin",
        );
        const policy = {
          ...runtimePolicy,
          library: { harness: "omp" as const, pluginDirs: ["/verified/r1"] },
        };
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy: policy,
        });
        const source = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy: policy,
        });
        const forked = yield* runtime.forkThread({
          sourceProviderThread: source,
          targetThreadId: ThreadId.make("library-fork-target"),
          runtimePolicy: policy,
        });
        assert.equal(forked.nativeThreadRef?.nativeId, canonicalFork);
        assert.lengthOf(sourceFake.launchArgs, 1);
        assert.include(sourceFake.launchArgs[0]!, "/verified/r1");
        assert.lengthOf(forkFake.launchArgs, 1);
        assert.notInclude(forkFake.launchArgs[0]!, "--plugin-dir");
        assert.include(forkFake.launchArgs[0]!, "--no-extensions");
        assert.include(forkFake.launchArgs[0]!, "--no-tools");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("allows startup to exceed the command deadline before enabling ask dialogs", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.delayStartup();
      const { runtime } = yield* openRuntime(fake);
      const registration = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("20 seconds");
      yield* fake.finishStartup;
      const thread = yield* Fiber.join(registration);
      assert.equal(thread.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
      const dialog = yield* fake.takeRequest("set_ask_dialog");
      assert.equal(dialog["enabled"], true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("waits beyond the command deadline for session_start after ready", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.delaySessionStart();
      const { runtime } = yield* openRuntime(fake);
      const registration = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* fake.takeRequest("set_subagent_subscription");
      yield* TestClock.adjust("20 seconds");
      yield* fake.finishSessionStart;
      const thread = yield* Fiber.join(registration);
      assert.equal(thread.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("reports a startup timeout when OMP never becomes ready", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.delayStartup();
      const { runtime } = yield* openRuntime(fake);
      const registration = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* TestClock.adjust("60 seconds");
      const failure = yield* Fiber.join(registration);
      assert.include(String(failure.cause), "Omp RPC startup failed: timed out after 60000ms.");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("refuses to bind a native resume that relocates during the ownership claim", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const path = `${directory}/native.jsonl`;
      yield* fs.writeFileString(path, '{"type":"session","id":"fixture-session"}\n');
      const canonical = yield* fs.realPath(path);
      const fake = yield* makeFakeOmp;
      const { runtime } = yield* openRuntime(fake);
      const original = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.relocateOnClaim(canonical);
      const providerThread = {
        ...original,
        nativeThreadRef: { ...original.nativeThreadRef!, nativeId: canonical },
      };
      const failure = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
          existingProviderThread: providerThread,
        })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterEnsureThreadError");
      assert.instanceOf(failure.cause, ProviderAdapter.ProviderAdapterProtocolError);
      assert.include(String(failure.cause), "could not acquire the original session exclusively");
      const snapshotFailure = yield* runtime
        .readThreadSnapshot({ providerThread })
        .pipe(Effect.flip);
      assert.include(String(snapshotFailure.cause), "does not host");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect.each(["native", "unresolved", "missing", "unsupported", "compact"] as const)(
    "prepares the whole Omp prompt and steer before sending (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const fileSystem = yield* FileSystem.FileSystem;
        const file: ChatAttachment = {
          id: ChatAttachmentId.make("notes"),
          type: "file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 3,
        };
        const image: ChatAttachment = {
          id: ChatAttachmentId.make("diagram"),
          type: "file",
          name: "image.png",
          mimeType: "IMAGE/PNG",
          sizeBytes: 3,
        };
        const badImage: ChatAttachment = {
          ...image,
          type: "image",
          id: ChatAttachmentId.make(`image-${scenario}`),
          mimeType: scenario === "unsupported" ? "image/svg+xml" : "image/png",
        };
        const imagePath = host.resolveAttachmentPath(image)!;
        const filePath = host.resolveAttachmentPath(file)!;
        yield* fileSystem.writeFile(imagePath, Uint8Array.from([1, 2, 3]));
        yield* fileSystem.writeFileString(filePath, "abc");
        if (scenario === "unsupported") {
          yield* fileSystem.writeFileString(host.resolveAttachmentPath(badImage)!, "<svg/>");
        }
        const fake = yield* makeFakeOmp;
        fake.setCapabilities({ nativePlanReview: 1 });
        const { runtime, takeEvent } = yield* openRuntime(fake).pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...host,
            resolveAttachmentPath: (attachment) =>
              scenario === "unresolved" && attachment.id === badImage.id
                ? null
                : host.resolveAttachmentPath(attachment),
          }),
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const refused = [file, image, scenario === "compact" ? image : badImage];
        const reason =
          scenario === "unsupported"
            ? /image format/i
            : scenario === "compact"
              ? /image attachments.*not supported/i
              : /reattach/i;
        const rejectedText = scenario === "compact" ? "/compact" : "Read all attachments.";
        if (scenario !== "native") {
          yield* fake.clearRequests;
          const result = yield* startTurn(
            runtime,
            providerThread,
            "openai/rejected",
            refused,
            rejectedText,
            {
              ...modelSelection("openai/rejected"),
              options: [{ id: "thinking", value: "high" }],
            },
          ).pipe(Effect.result);
          assert.match(
            knownProviderFailureMessage(result._tag === "Failure" ? result.failure : undefined) ??
              "",
            reason,
          );
          assert.isEmpty(
            yield* fake.clearRequests,
            "a refused turn must not send model, thinking, plan mode or session name changes",
          );
          assert.isTrue(fake.getPlanMode());
        }
        yield* startTurn(runtime, providerThread, "default", [file, image], "Read the image.");
        const started = yield* fake.takeRequest("prompt");
        assert.equal(
          started["message"],
          `Read the image.\n\n[Attached file "notes.txt" is saved at: ${filePath}]\n\n[Attached file "image.png" is saved at: ${imagePath}]`,
        );
        const expectedImages = [{ type: "image", data: "AQID", mimeType: "image/png" }];
        assert.deepEqual(started["images"], expectedImages);

        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        if (running.type !== "provider_turn.updated")
          return yield* Effect.die("Missing provider turn");
        const steer = {
          threadId: THREAD_ID,
          runId: RunId.make(`run:${THREAD_ID}:1`),
          providerThread,
          providerTurnId: running.providerTurn.id,
          message: {
            messageId: MessageId.make("image-steer"),
            text: "Focus on the image.",
            attachments: [image],
            createdBy: "user",
            creationSource: "web",
          },
        } as const;
        if (scenario !== "native") {
          const result = yield* runtime
            .steerTurn({
              ...steer,
              message: { ...steer.message, text: rejectedText, attachments: refused },
            })
            .pipe(Effect.result);
          assert.match(
            knownProviderFailureMessage(result._tag === "Failure" ? result.failure : undefined) ??
              "",
            reason,
          );
        }
        yield* runtime.steerTurn(steer);
        const steered = yield* fake.takeRequest("prompt");
        assert.equal(steered["streamingBehavior"], "steer");
        assert.equal(
          steered["message"],
          `Focus on the image.\n\n[Attached file "image.png" is saved at: ${imagePath}]`,
        );
        assert.deepEqual(steered["images"], expectedImages);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("resumes a pre-existing legacy session copy for a long OMP session path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const sourcePath =
        "/Users/klukacin/.omp/agent/sessions/--Users-klukacin-projects-t3code-project-repo--/2026-11-24T15-00-00-000Z_550e8400-e29b-41d4-a716-446655440000.jsonl";
      const legacyIdentity = `provider-thread:provider:omp:native-thread:${encodeURIComponent(sourcePath)}`;
      const sessionDir = `${host.paths.stateDir}/omp-sessions`;
      const legacyCopy = `${sessionDir}/${encodeURIComponent(THREAD_ID)}-${encodeURIComponent(legacyIdentity)}.jsonl`;
      yield* fs.makeDirectory(sessionDir, { recursive: true });
      yield* fs.writeFileString(legacyCopy, '{"type":"session","id":"fixture-session"}\n');
      const canonicalCopy = yield* fs.realPath(legacyCopy);
      const fake = yield* makeFakeOmp;
      fake.setNativeSession("fixture-session", canonicalCopy);
      fake.claimSessionOnTitle();
      const { runtime } = yield* openRuntime(fake);
      const original = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const resumed = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: {
          ...original,
          nativeThreadRef: { ...original.nativeThreadRef!, nativeId: sourcePath },
        },
      });
      assert.equal(resumed.nativeThreadRef?.nativeId, canonicalCopy);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect(
    "resumes an original OMP session when the legacy copy filename exceeds filesystem limits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* ProviderHost.ProviderHost;
        const originalDirectory = [
          host.paths.baseDir,
          "omp-overlong-source",
          `--${"workspace-".repeat(9)}--`,
        ].join("/");
        const sourcePath = `${originalDirectory}/2026-11-24T15-00-00-000Z_fixture-session.jsonl`;
        yield* fs.makeDirectory(originalDirectory, { recursive: true });
        yield* fs.writeFileString(sourcePath, '{"type":"session","id":"fixture-session"}\n');
        yield* fs.makeDirectory(`${host.paths.stateDir}/omp-sessions`, { recursive: true });
        const canonicalSource = yield* fs.realPath(sourcePath);
        const legacyIdentity = `provider-thread:provider:omp:native-thread:${encodeURIComponent(canonicalSource)}`;
        const legacyBasename = `${encodeURIComponent(THREAD_ID)}-${encodeURIComponent(legacyIdentity)}.jsonl`;
        assert.isAbove(Buffer.byteLength(legacyBasename), 255);
        const fake = yield* makeFakeOmp;
        fake.setNativeSession("fixture-session", canonicalSource);
        fake.claimSessionOnTitle();
        const { runtime } = yield* openRuntime(fake);
        const original = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const resumed = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
          existingProviderThread: original,
        });
        assert.equal(resumed.nativeThreadRef?.nativeId, canonicalSource);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect.each([
    { patch: undefined, expected: "Edit rejected: [image omitted]" },
    {
      patch: "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+data:image/png;base64,UEFUQ0g=\n",
      expected: "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+data:image/png;base64,UEFUQ0g=\n",
    },
  ])("scrubs failed edit output only when no native patch exists ($patch)", ({ patch, expected }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.emit({
        type: "tool_execution_start",
        toolName: "edit",
        toolCallId: "edit-1",
        args: { path: "a.ts" },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolName: "edit",
        toolCallId: "edit-1",
        isError: true,
        result: {
          content: [{ type: "text", text: "Edit rejected: data:image/png;base64,T01QX0VESVQ=" }],
          ...(patch === undefined ? {} : { details: { patch } }),
        },
      });

      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "failed",
      );
      assert.equal(
        event.type === "turn_item.updated" && event.turnItem.type === "file_change"
          ? event.turnItem.diffStr
          : undefined,
        expected,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("translates only committed native todo snapshots and clears the same list", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.setTodoPhases([{ name: "Earlier", tasks: [{ content: "Resume", status: "pending" }] }]);
      yield* startTurn(runtime, providerThread);
      const phases = [
        {
          name: "Build",
          tasks: [
            { content: "Design", status: "completed" },
            { content: "Implement", status: "in_progress" },
            { content: "Verify", status: "pending" },
            { content: "Publish", status: "blocked", blocker: "Review" },
            { content: "Old approach", status: "abandoned" },
          ],
        },
      ];
      yield* fake.emit({
        type: "tool_execution_start",
        toolName: "todo",
        toolCallId: "todo-1",
        args: { op: "init", phases },
      });
      yield* fake.emit({
        type: "tool_execution_update",
        toolName: "todo",
        toolCallId: "todo-1",
        partialResult: { details: { phases } },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolName: "todo",
        toolCallId: "todo-1",
        isError: false,
        result: { details: { phases } },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolName: "todo",
        toolCallId: "todo-2",
        isError: true,
        result: { details: { phases: [] } },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolName: "todo",
        toolCallId: "todo-3",
        isError: false,
        result: {
          details: {
            phases: [{ name: "Broken", tasks: [{ content: "Oops", status: "invented" }] }],
          },
        },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolName: "todo",
        toolCallId: "todo-4",
        isError: false,
        result: { details: { phases: [] } },
      });
      yield* fake.emit({ type: "command_output", text: "todo-barrier" });
      const lists: Array<
        Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>["turnItem"]
      > = [];
      yield* takeEvent((event) => {
        if (event.type === "turn_item.updated" && event.turnItem.type === "todo_list")
          lists.push(event.turnItem);
        return event.type === "turn_item.updated" && event.turnItem.type === "system_notice";
      });
      assert.equal(lists.length, 3);
      const restored = lists[0];
      assert.isTrue(restored?.type === "todo_list");
      if (restored?.type !== "todo_list") return;
      assert.equal(restored.steps[0]?.text, "Earlier: Resume");
      const first = lists[1];
      const last = lists[2];
      assert.isTrue(first?.type === "todo_list" && last?.type === "todo_list");
      if (first?.type !== "todo_list" || last?.type !== "todo_list") return;
      assert.equal(restored.id, first.id);
      assert.equal(first.id, last.id);
      assert.equal(first.planId, last.planId);
      assert.deepEqual(
        first.steps.map(({ text, status }) => ({ text, status })),
        [
          { text: "Build: Design", status: "completed" },
          { text: "Build: Implement", status: "running" },
          { text: "Build: Verify", status: "pending" },
          { text: "Build: Publish (blocked: Review)", status: "pending" },
          { text: "Build: Old approach (abandoned)", status: "completed" },
        ],
      );
      assert.deepEqual(last.steps, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "renders command-only output and reapplies the selected model and thinking after native config changes",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const { runtime, takeEvent } = yield* openRuntime(fake, "openai/selected");
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("openai/selected"),
          runtimePolicy,
        });
        const selection = {
          ...modelSelection("openai/selected"),
          options: [{ id: "thinking", value: "high" }],
        };
        yield* startTurn(runtime, providerThread, "openai/selected", [], "/model", selection);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "command_output", text: "Current model: openai/native" });
        const notice = yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
        );
        assert.isTrue(
          notice.type === "turn_item.updated" &&
            notice.turnItem.type === "system_notice" &&
            notice.turnItem.message === "Current model: openai/native",
        );
        yield* fake.emit({
          type: "config_update",
          model: { provider: "openai", id: "native", contextWindow: 32000 },
          thinkingLevel: "low",
        });
        yield* fake.emit({
          type: "prompt_result",
          status: "completed",
          agentInvoked: false,
          sessionSettled: true,
        });
        yield* takeEvent((event) => event.type === "turn.terminal");
        yield* startTurn(runtime, providerThread, "openai/selected", [], "Next", selection, 2);
        const setModel = yield* fake.takeRequest("set_model");
        assert.equal(setModel["modelId"], "selected");
        const setThinking = yield* fake.takeRequest("set_thinking_level");
        assert.equal(setThinking["level"], "high");
        yield* fake.takeRequest("prompt");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("reports the model and usage of a turn OMP moved to a fallback model", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setModel({ provider: "anthropic", id: "primary", contextWindow: 200000 });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      assert.equal(providerThread.nativeMetadata?.modelSelection?.model, "anthropic/primary");
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const started = yield* takeEvent((event) => event.type === "provider_turn.updated");
      assert.isTrue(
        started.type === "provider_turn.updated" &&
          started.providerTurn.model === "anthropic/primary",
      );
      yield* fake.emit({ type: "agent_start" });
      fake.setModel({ provider: "openai", id: "fallback", contextWindow: 100000 });
      yield* fake.emit({
        type: "retry_fallback_applied",
        from: "anthropic/primary",
        to: "openai/fallback",
        role: "default",
      });
      const notice = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
      );
      assert.isTrue(
        notice.type === "turn_item.updated" &&
          notice.turnItem.type === "system_notice" &&
          notice.turnItem.message === "OMP fell back from anthropic/primary to openai/fallback.",
      );
      const reported = yield* takeEvent((event) => event.type === "provider_thread.updated");
      assert.isTrue(
        reported.type === "provider_thread.updated" &&
          reported.providerThread.nativeMetadata?.modelSelection?.model === "openai/fallback",
      );
      const switched = yield* takeEvent((event) => event.type === "provider_turn.updated");
      assert.isTrue(
        switched.type === "provider_turn.updated" &&
          switched.providerTurn.model === "openai/fallback",
      );
      for (const usage of [
        {
          input: 100,
          output: 20,
          cacheRead: 1000,
          cacheWrite: 50,
          reasoning: 5,
          cost: { total: 0.125 },
        },
        { input: 10, output: 30, cacheRead: 2000, cacheWrite: 0, cost: { total: 0 } },
      ]) {
        yield* fake.emit({
          type: "message_end",
          message: { role: "assistant", provider: "openai", model: "fallback", usage },
        });
      }
      yield* fake.emit({ type: "prompt_result", status: "completed", sessionSettled: false });
      yield* fake.emit({ type: "session_settled" });
      const completed = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.isTrue(completed.type === "provider_turn.updated");
      if (completed.type === "provider_turn.updated") {
        assert.equal(completed.providerTurn.model, "openai/fallback");
        assert.deepEqual(completed.providerTurn.cost, {
          amount: 0.125,
          currency: "USD",
          source: "providerReported",
        });
        assert.deepEqual(completed.providerTurn.turnTokenUsage, {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 3160,
          outputTokens: 50,
          cachedInputTokens: 3000,
          cacheCreationTokens: 50,
          reasoningTokens: 5,
          models: ["openai/fallback"],
        });
        assert.deepEqual(
          ompStaticCapabilities.usage?.tokens,
          observedTurnTokenFields(completed.providerTurn.turnTokenUsage),
        );
        assert.equal(
          ompStaticCapabilities.context?.manualCompaction,
          runtime.compactThread !== undefined,
        );
        assert.equal(
          ompStaticCapabilities.tools?.introspection,
          runtime.mcpApps?.listTools ? "mcp" : "none",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("returns a resumed session T3 pinned to OMP's configured default", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const path = `${directory}/native.jsonl`;
      yield* fs.writeFileString(path, '{"type":"session","id":"fixture-session"}\n');
      const canonical = yield* fs.realPath(path);
      const fake = yield* makeFakeOmp;
      fake.setModel({ provider: "anthropic", id: "configured" });
      const { runtime } = yield* openRuntime(fake);
      const original = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.setNativeSession("fixture-session", canonical);
      fake.restoreModelOnSwitch({ provider: "openai", id: "pinned" });
      const resumed = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: {
          ...original,
          nativeThreadRef: { ...original.nativeThreadRef!, nativeId: canonical },
          nativeMetadata: { ompPinnedModel: "openai/pinned" },
        },
      });
      assert.equal(resumed.nativeMetadata?.modelSelection?.model, "openai/pinned");
      yield* startTurn(runtime, resumed);
      const requests: Array<unknown> = [];
      while (requests.at(-1) !== "prompt") {
        const record = yield* fake.takeCommandOrModel();
        requests.push(record["type"] === "set_model" ? record["modelId"] : record["type"]);
      }
      assert.deepEqual(requests, ["configured", "prompt"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps background work open until OMP reports session settlement", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const otherThread = { ...providerThread, id: ProviderThreadId.make("other-provider-thread") };
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", isTerminal: false, messages: [] });
      yield* fake.emit({ type: "prompt_result", status: "completed", sessionSettled: false });
      yield* fake.emit({
        type: "subagent_lifecycle",
        payload: {
          id: "native-child",
          agent: "explore",
          description: "Inspect files",
          status: "started",
          parentToolCallId: "spawn",
        },
      });
      const child = yield* takeEvent(
        (event) => event.type === "subagent.updated" || event.type === "turn.terminal",
      );
      assert.isTrue(child.type === "subagent.updated" && child.subagent.status === "running");
      if (child.type === "subagent.updated" && child.subagent.startedAt !== null) {
        assert.isDefined(runtime.stopSubagent);
        const staleStop = yield* runtime.stopSubagent!({
          providerThread,
          nativeTaskId: "native-child",
          requestedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(child.subagent.startedAt) - 1),
        }).pipe(Effect.flip);
        assert.include(String(staleStop), "predates");
        const refusedStop = yield* runtime.stopSubagent!({
          providerThread,
          nativeTaskId: "native-child",
        }).pipe(Effect.flip);
        assert.include(String(refusedStop), "already finished");
        const cancel = yield* fake.takeRequest("cancel_subagent");
        assert.equal(cancel["subagentId"], "native-child");
      }
      yield* fake.emit({ type: "session_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");
      // The live child dies with the OMP process, so idle release and replacement checks must wait for it.
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );
      assert.isFalse(
        yield* runtime.hasPendingBackgroundWorkForThread!(otherThread, { includeSubagents: true }),
      );
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      yield* startTurn(runtime, providerThread, "default", [], "Next turn", undefined, 2);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({
        type: "subagent_lifecycle",
        payload: {
          id: "native-child",
          agent: "explore",
          status: "completed",
        },
      });
      const completedChild = yield* takeEvent((event) => event.type === "subagent.updated");
      assert.isTrue(completedChild.type === "subagent.updated");
      if (child.type === "subagent.updated" && completedChild.type === "subagent.updated") {
        assert.equal(completedChild.subagent.id, child.subagent.id);
        assert.equal(completedChild.subagent.prompt, "Inspect files");
        assert.equal(completedChild.subagent.runId, child.subagent.runId);
        assert.equal(completedChild.subagent.parentNodeId, child.subagent.parentNodeId);
        assert.deepEqual(completedChild.subagent.startedAt, child.subagent.startedAt);
      }
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );
      assert.isDefined(runtime.stopSubagent);
      if (runtime.stopSubagent !== undefined) {
        const failure = yield* runtime
          .stopSubagent({ providerThread, nativeTaskId: "native-child" })
          .pipe(Effect.flip);
        assert.include(String(failure), "already finished");
      }
      yield* fake.emit({
        type: "subagent_lifecycle",
        payload: {
          id: "native-child",
          agent: "explore",
          status: "started",
          parentToolCallId: "revived-spawn",
        },
      });
      yield* fake.emit({ type: "command_output", text: "revival processed" });
      const revived = yield* takeEvent(
        (event) =>
          event.type === "subagent.updated" ||
          (event.type === "turn_item.updated" && event.turnItem.type === "system_notice"),
      );
      assert.isTrue(revived.type === "subagent.updated");
      if (revived.type === "subagent.updated") {
        assert.equal(revived.subagent.runId, RunId.make(`run:${THREAD_ID}:2`));
        assert.equal(revived.subagent.status, "running");
      }
      yield* fake.emit({ type: "session_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const watchSessionEvents = Effect.fnUntraced(function* (
    runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  ) {
    const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
    const statuses: Array<{ status: string; lastError: string | null | undefined }> = [];
    const drained = yield* runtime.events.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          events.push(event);
          if (event.type === "provider_session.updated")
            statuses.push({
              status: event.providerSession.status,
              lastError: event.providerSession.lastError,
            });
          yield* Queue.offer(emitted, event);
        }),
      ),
      Effect.exit,
      Effect.forkScoped,
    );
    const takeEvent = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(emitted);
          if (predicate(event)) return event;
        }
      });
    const barrier = (fake: FakeOmp, key: string) =>
      fake
        .emit({
          type: "extension_ui_request",
          method: "setStatus",
          statusKey: key,
          statusText: key,
        })
        .pipe(
          Effect.andThen(
            takeEvent(
              (event) =>
                event.type === "provider_session.updated" &&
                event.providerSession.extensionStatuses?.some((status) => status.key === key) ===
                  true,
            ),
          ),
        );
    const outcome = Effect.map(Fiber.join(drained), (exit) => ({
      stream: exit._tag,
      status: runtime.providerSession.status,
      lastError: runtime.providerSession.lastError,
    }));
    return { events, statuses, drained, takeEvent, barrier, outcome };
  });

  const childLifecycle = (id: string, status: "started" | "completed" | "failed" | "aborted") => ({
    type: "subagent_lifecycle",
    payload: { id, agent: "explore", description: "Inspect files", status, parentToolCallId: id },
  });

  const startSettledTurnWithLiveChild = Effect.fnUntraced(function* (
    fake: FakeOmp,
    runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
    takeEvent: (
      predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean,
    ) => Effect.Effect<ProviderAdapter.ProviderAdapterV2Event>,
  ) {
    const providerThread = yield* runtime.ensureThread({
      threadId: THREAD_ID,
      modelSelection: modelSelection("default"),
      runtimePolicy,
    });
    yield* startTurn(runtime, providerThread);
    yield* fake.takeRequest("prompt");
    const turnUpdated = yield* takeEvent((event) => event.type === "provider_turn.updated");
    if (turnUpdated.type !== "provider_turn.updated")
      return yield* Effect.die("Expected provider_turn.updated");
    yield* fake.emit({ type: "agent_start" });
    yield* fake.emit({ type: "agent_end", isTerminal: false, messages: [] });
    yield* fake.emit({ type: "prompt_result", status: "completed", sessionSettled: false });
    yield* fake.emit(childLifecycle("native-child", "started"));
    yield* takeEvent((event) => event.type === "subagent.updated");
    yield* fake.emit({ type: "session_settled" });
    yield* takeEvent((event) => event.type === "turn.terminal");
    return { providerThread, providerTurnId: turnUpdated.providerTurn.id };
  });

  it.effect.each(["newer", "earlier"] as const)(
    "keeps the %s run's child alive when a different same-thread interrupt is delivered",
    (childOwner) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const adapter = yield* makeAdapter(fake);
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const { events, takeEvent, barrier, outcome } = yield* watchSessionEvents(runtime);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const runSettled = Effect.fnUntraced(function* (ordinal: number, childId?: string) {
          yield* startTurn(runtime, providerThread, "default", [], "Turn", undefined, ordinal);
          yield* fake.takeRequest("prompt");
          const started = yield* takeEvent(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status === "running",
          );
          if (started.type !== "provider_turn.updated")
            return yield* Effect.die("Missing running turn");
          yield* fake.emit({ type: "agent_start" });
          if (childId !== undefined) {
            yield* fake.emit(childLifecycle(childId, "started"));
            yield* takeEvent((event) => event.type === "subagent.updated");
          }
          yield* fake.emit({ type: "agent_end", isTerminal: false, messages: [] });
          yield* fake.emit({ type: "prompt_result", status: "completed", sessionSettled: false });
          yield* fake.emit({ type: "session_settled" });
          yield* takeEvent((event) => event.type === "turn.terminal");
          return started.providerTurn.id;
        });
        const firstTurn = yield* runSettled(
          1,
          childOwner === "earlier" ? "unrelated-child" : undefined,
        );
        const laterTurn = yield* runSettled(
          2,
          childOwner === "newer" ? "unrelated-child" : undefined,
        );
        assert.notEqual(firstTurn, laterTurn);
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: childOwner === "newer" ? firstTurn : laterTurn,
          requestRuntimeRestart: true,
        });
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        assert.isTrue(
          yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
            includeSubagents: true,
          }),
        );
        yield* fake.emit(childLifecycle("unrelated-child", "completed"));
        const observed = yield* Effect.raceFirst(
          barrier(fake, "unrelated-child-processed").pipe(Effect.as("processed" as const)),
          outcome,
        );
        assert.deepEqual(observed, "processed");
        assert.deepEqual(
          events.flatMap((event) =>
            event.type === "subagent.updated" ? [event.subagent.status] : [],
          ),
          ["running", "completed"],
        );
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
        assert.isFalse(
          yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
            includeSubagents: true,
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps an unwitnessed child stoppable and routes its terminal after a soft parent abort",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const adapter = yield* makeAdapter(fake);
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const { events, takeEvent, barrier } = yield* watchSessionEvents(runtime);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        const turnUpdated = yield* takeEvent((event) => event.type === "provider_turn.updated");
        if (turnUpdated.type !== "provider_turn.updated")
          return assert.fail("expected provider_turn.updated");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit(childLifecycle("survivor", "started"));
        yield* takeEvent((event) => event.type === "subagent.updated");
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: turnUpdated.providerTurn.id,
        });
        yield* fake.takeRequest("abort");
        yield* fake.emit({ type: "agent_end", isTerminal: false, messages: [] });
        yield* fake.emit({ type: "prompt_result", status: "aborted", sessionSettled: false });
        yield* fake.emit({ type: "session_settled", aborted: true });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
        assert.equal(runtime.providerSession.status, "ready");
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        assert.isTrue(
          yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
            includeSubagents: true,
          }),
        );
        assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
        const refused = yield* runtime.stopSubagent!({
          providerThread,
          nativeTaskId: "survivor",
        }).pipe(Effect.flip);
        yield* fake.emit(childLifecycle("survivor", "completed"));
        yield* barrier(fake, "after-survivor");
        assert.deepEqual(
          {
            childCancelRequests: fake.receivedRequests.filter(
              (record) => record["type"] === "cancel_subagent",
            ).length,
            childStates: events.flatMap((event) =>
              event.type === "subagent.updated" ? [event.subagent.status] : [],
            ),
            acceptedChildStopLookup: String(refused).includes("or no longer exists"),
          },
          {
            childCancelRequests: 1,
            childStates: ["running", "completed"],
            acceptedChildStopLookup: true,
          },
        );
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
        assert.isFalse(
          yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
            includeSubagents: true,
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops counting a live native child when stopSubagent cancels it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setCancelSubagentResult(true);
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const { providerThread } = yield* startSettledTurnWithLiveChild(fake, runtime, takeEvent);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );
      const stopped = yield* runtime.stopSubagent!({
        providerThread,
        nativeTaskId: "native-child",
      });
      assert.isDefined(stopped);
      assert.equal(stopped?.status, "cancelled");
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "stops counting a live native child when the OMP process exits and keeps the exit an error",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const adapter = yield* makeAdapter(fake);
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const { statuses, drained, takeEvent } = yield* watchSessionEvents(runtime);
        const { providerThread } = yield* startSettledTurnWithLiveChild(fake, runtime, takeEvent);
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        assert.isTrue(
          yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
            includeSubagents: true,
          }),
        );
        assert.isTrue(
          runtime.canReadSubagentWork!({ providerThread, nativeTaskId: "native-child" }),
        );
        yield* fake.closeStdout;
        const exit = yield* Fiber.join(drained);
        assert.isTrue(Exit.isFailure(exit));
        assert.deepEqual(statuses.at(-1), {
          status: "error",
          lastError: "Omp process exited unexpectedly.",
        });
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
        assert.isFalse(
          yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
            includeSubagents: true,
          }),
        );
        assert.isFalse(
          runtime.canReadSubagentWork!({ providerThread, nativeTaskId: "native-child" }),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("drops both native child probes on session scope close", () =>
    Effect.gen(function* () {
      const { runtime, providerThread, before } = yield* Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFakeOmp;
          const { runtime, takeEvent } = yield* openRuntime(fake);
          const { providerThread } = yield* startSettledTurnWithLiveChild(fake, runtime, takeEvent);
          const before = yield* Effect.all([
            runtime.hasPendingBackgroundWork!,
            runtime.hasPendingBackgroundWorkForThread!(providerThread, { includeSubagents: true }),
          ]);
          return { runtime, providerThread, before };
        }),
      );
      assert.deepEqual(before, [true, true]);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["identity notification", "thread registration", "forking rollback"] as const)(
    "drops the old native child on %s",
    (transition) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const adapter = yield* makeAdapter(fake);
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const { events, takeEvent, barrier } = yield* watchSessionEvents(runtime);
        const { providerThread } = yield* startSettledTurnWithLiveChild(fake, runtime, takeEvent);
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        const replacementFile = "/fake/fixture-replacement.jsonl";
        if (transition === "identity notification") {
          fake.setNativeSession("fixture-replacement", replacementFile);
          yield* fake.emit({
            type: "session_identity_changed",
            sessionId: "fixture-replacement",
            sessionFile: replacementFile,
          });
          yield* barrier(fake, "after-identity-change");
        } else if (transition === "thread registration") {
          fake.changeIdentityOn("new_session", "fixture-replacement", replacementFile, false);
          const registered = yield* runtime.ensureThread({
            threadId: ThreadId.make("replacement-thread"),
            modelSelection: modelSelection("default"),
            runtimePolicy,
          });
          assert.equal(registered.nativeThreadRef?.nativeId, replacementFile);
        } else {
          const terminal = events.find(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
          );
          if (
            terminal?.type !== "provider_turn.updated" ||
            terminal.providerTurn.startedAt === null
          )
            return assert.fail("Missing completed turn");
          fake.setEntries({
            leafId: "entry-1",
            entries: [
              {
                id: "entry-1",
                parentId: null,
                type: "message",
                message: { role: "user" },
                timestamp: DateTime.formatIso(terminal.providerTurn.startedAt),
              },
            ],
          });
          fake.changeIdentityOn("new_session", "fixture-replacement", replacementFile, false);
          const rolled = yield* runtime.rollbackThread({
            providerThread,
            target: {
              type: "thread_start",
              checkpointId: CheckpointId.make("fixture-start"),
              appRunOrdinal: 0,
            },
            providerThreadTurns: [
              {
                ...terminal.providerTurn,
                nativeTurnRef: {
                  driver: ProviderDriverKind.make("omp"),
                  nativeId: "entry-1",
                  strength: "strong",
                },
              },
            ],
          });
          assert.equal(rolled.providerThread.nativeThreadRef?.nativeId, replacementFile);
        }
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
        assert.isFalse(
          yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
            includeSubagents: true,
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("negotiates native planning and resolves recovered reviews by native identity", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setCapabilities({ nativePlanReview: 1, childApprovals: 1 });
      fake.setPendingReview({
        type: "plan_review_requested",
        sessionId: "fixture-session",
        reviewId: "review-1",
        title: "Review",
        planContent: "# Native plan",
        planFilePath: "/plan.md",
        options: [{ id: "refine", label: "Refine", disabled: false }],
        tiers: [{ role: "fast", provider: "test", model: "small" }],
      });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      assert.isTrue(runtime.providerSession.capabilities.planning.emitsProposedPlan);
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      if (pending.type !== "runtime_request.updated") throw new Error("Missing review");
      const recovered = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      assert.isTrue(
        recovered.type === "turn_item.updated" &&
          recovered.turnItem.type === "user_input_request" &&
          recovered.turnItem.questions.some((question) =>
            question.question.includes("# Native plan"),
          ),
      );

      const invalid = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          answers: { choice: "execute" },
        })
        .pipe(Effect.flip);
      assert.include(String(invalid.cause), "Invalid OMP plan review");
      const emptyRefine = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          answers: { choice: "refine", feedback: "  " },
        })
        .pipe(Effect.flip);
      assert.include(String(emptyRefine.cause), "needs feedback");
      yield* runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        answers: { choice: "refine", feedback: "More detail", role: "fast" },
      });
      const duplicate = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          answers: { choice: "refine" },
        })
        .pipe(Effect.flip);
      assert.include(String(duplicate.cause), "already submitted");
      const response = yield* fake.takeRequest("resolve_plan_review");
      assert.equal(response["sessionId"], "fixture-session");
      assert.equal(response["reviewId"], "review-1");
      assert.equal(response["feedback"], "More detail");
      yield* fake.emit({
        type: "plan_review_resolved",
        sessionId: "fixture-session",
        reviewId: "review-1",
        choice: "refine",
        by: "extension",
      });
      yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "resolved",
      );
      const stale = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          answers: { choice: "refine" },
        })
        .pipe(Effect.flip);
      assert.include(String(stale.cause), "No pending");
      fake.setNativeSession("next-session", "/fake/next-session.jsonl");
      yield* fake.emit({
        type: "session_identity_changed",
        sessionId: "next-session",
        sessionFile: "/fake/next-session.jsonl",
      });

      yield* fake.emit({
        type: "extension_ui_request",
        id: "identity-barrier",
        method: "confirm",
        title: "Barrier",
        rootSessionId: "next-session",
        subagent: { agentId: "new-child", sessionId: "new-child-session" },
      });
      const identity = yield* takeEvent(
        (event) =>
          event.type === "provider_thread.updated" ||
          (event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"),
      );
      assert.isTrue(
        identity.type === "provider_thread.updated" &&
          identity.providerThread.nativeThreadRef?.nativeId === "/fake/next-session.jsonl",
      );
      yield* fake.emit({
        type: "plan_review_requested",
        sessionId: "next-session",
        reviewId: "review-2",
        planContent: "New plan",
        options: [{ id: "save", label: "Save", disabled: false }],
      });
      yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.status === "pending" &&
          event.runtimeRequest.nativeRequestRef?.nativeId === "identity-barrier",
      );
      const reopened = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      if (reopened.type !== "runtime_request.updated") throw new Error("Missing reopened review");
      yield* fake.emit({
        type: "plan_review_resolved",
        sessionId: "next-session",
        reviewId: "review-2",
        by: "local",
      });
      const cancelled = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "cancelled",
      );
      assert.isTrue(
        cancelled.type === "runtime_request.updated" &&
          cancelled.runtimeRequest.id === reopened.runtimeRequest.id,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sets native plan mode to each turn's interaction mode", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setCapabilities({ nativePlanReview: 1 });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      for (const [runOrdinal, mode] of [
        [1, "plan"],
        [2, "default"],
      ] as const) {
        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Hello omp",
          undefined,
          runOrdinal,
          THREAD_ID,
          false,
          mode,
        );
        const request = yield* fake.takeRequest("set_plan_mode");
        assert.equal(request["enabled"], mode === "plan");
        yield* fake.emit({ type: "session_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("opens native plan review without submitting a model prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setCapabilities({ nativePlanReview: 1 });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.setPendingReview({
        type: "plan_review_requested",
        sessionId: "fixture-session",
        reviewId: "active-review",
        planContent: "Plan",
        options: [{ id: "save", label: "Save", disabled: false }],
      });
      const image = {
        type: "image",
        id: ChatAttachmentId.make("plan-image"),
        name: "plan.png",
        mimeType: "image/png",
        sizeBytes: 3,
      } satisfies ChatAttachment;
      const invalid = yield* startTurn(
        runtime,
        providerThread,
        "default",
        [image],
        "/plan-review",
      ).pipe(Effect.result);
      assert.match(
        knownProviderFailureMessage(invalid._tag === "Failure" ? invalid.failure : undefined) ?? "",
        /image attachments.*not supported/i,
      );
      yield* startTurn(runtime, providerThread, "default", [], "/plan-review");
      assert.isTrue(fake.getPlanMode());
      const command = yield* fake.takeCommand();
      assert.equal(command["type"], "open_plan_review");
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      if (pending.type !== "runtime_request.updated") throw new Error("Missing native plan review");
      yield* fake.emit({ type: "session_settled", aborted: true });
      yield* fake.emit({ type: "command_output", text: "review still open" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
      );
      yield* runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        answers: { choice: "save" },
      });
      yield* fake.emit({
        type: "plan_review_resolved",
        sessionId: "fixture-session",
        reviewId: "active-review",
        choice: "save",
        by: "extension",
      });
      yield* fake.emit({ type: "session_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      fake.setPendingReview(null);
      yield* startTurn(runtime, providerThread, "default", [], "/plan-review", undefined, 2);
      const unavailable = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
      );
      assert.isTrue(
        unavailable.type === "turn_item.updated" &&
          unavailable.turnItem.type === "system_notice" &&
          unavailable.turnItem.message.includes("no active saved plan"),
      );
      yield* fake.emit({ type: "session_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps child approval grants scoped to the native child session", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setCapabilities({ childApprovals: 1 });
      const { runtime, takeEvent, takeUiOutcome } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const allocator = yield* IdAllocator.IdAllocatorV2;
      for (const [id, child, childSession, reuse] of [
        ["root", undefined, undefined, false],
        ["child-a", "a", "session-a", false],
        ["child-a-repeat", "a", "session-a", true],
        ["child-a-new-session", "a", "session-b", false],
        ["child-b", "b", "session-a", false],
      ] as const) {
        yield* fake.emit({
          ...confirmation(id),
          ...(child === undefined
            ? {}
            : {
                rootSessionId: "fixture-session",
                subagent: { agentId: child, sessionId: childSession },
              }),
        });
        const outcome = yield* takeUiOutcome(id);
        assert.equal(outcome.type, reuse ? "provider response" : "new approval");
        if (outcome.type === "provider response") {
          assert.deepEqual(outcome.response, {
            type: "extension_ui_response",
            id,
            confirmed: true,
          });
          continue;
        }
        const pending = outcome.request;
        const node = yield* takeEvent(
          (e) => e.type === "node.updated" && e.node.id === pending.nodeId,
        );
        if (child !== undefined)
          assert.isTrue(
            node.type === "node.updated" &&
              node.node.parentNodeId ===
                allocator.derive.nodeFromProviderItem({
                  driver: ProviderDriverKind.make("omp"),
                  nativeItemId: child,
                }),
          );
        yield* runtime.respondToRuntimeRequest({
          requestId: pending.id,
          decision: "acceptForSession",
        });
        const response = yield* fake.takeRequest("extension_ui_response");
        assert.equal(response["id"], id);
        yield* takeEvent(
          (e) =>
            e.type === "node.updated" &&
            e.node.id === pending.nodeId &&
            e.node.status === "completed",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("round-trips an OMP 19 form through the adapter's JSONL response", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setPromptAdmission({ agentInvoked: true });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/questions");
      const prompt = yield* fake.takeRequest("prompt");
      assert.isString(prompt["id"]);
      yield* fake.emit({
        type: "prompt_result",
        id: "previous-prompt",
        status: "error",
        sessionSettled: true,
        error: { message: "Previous prompt failed" },
      });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", isTerminal: false, messages: [] });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui_19",
        method: "form",
        html: `<form><h2>Storage settings</h2><p>Choose a backend for the local index.</p>
          <fieldset><legend>Database</legend>
          <label><input name="db" type="radio" value="pg-v2" checked required>Postgres</label>
          <label><input name="db" type="radio" value="sqlite">SQLite</label>
          </fieldset><label>Modules <select name="modules" multiple>
            <option value="auth">Authentication</option><option value="search">Search</option>
            <option value="off" disabled>Unavailable</option>
          </select></label>
          <label>Maximum rows <input name="limit" type="number" min="1" max="10" value="5"></label>
          <label>Project code <input name="code" required minlength="2" pattern="[a-z][a-z0-9]+"></label>
          <label>Notes <textarea name="notes"></textarea></label>
          <input type="hidden" name="nonce" value="server-owned"></form>`,
      });
      yield* fake.emit({ type: "command_output", text: "form frame handled" });
      const event = yield* takeEvent(
        (event) =>
          (event.type === "turn_item.updated" &&
            (event.turnItem.type === "user_input_request" ||
              (event.turnItem.type === "system_notice" &&
                event.turnItem.message === "form frame handled"))) ||
          event.type === "turn.terminal",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
        throw new Error("OMP 19 form never reached T3 as a question");
      }
      const { requestId, questions } = event.turnItem;
      assert.deepEqual(
        questions.map((question) => question.id),
        ["db", "modules", "limit", "code", "notes"],
      );
      assert.includeDeepMembers(
        [...questions[0]!.options],
        [{ label: "Postgres", description: "Selected by default", value: "pg-v2" }],
      );
      assert.isFalse(questions[1]!.options.some((option) => option.value === "off"));
      assert.include(questions[0]!.question, "Choose a backend for the local index");
      assert.notInclude(JSON.stringify(event.turnItem), "server-owned");
      for (const invalid of [
        { decision: "acceptForSession" as const },
        { answers: { db: "pg-v2", limit: "11", code: "db" } },
        { answers: { db: "pg-v2", modules: ["off"] } },
        { answers: { db: "pg-v2", nonce: "override" } },
        { answers: { db: "pg-v2", code: "DB" } },
        { answers: { db: "pg-v2", code: "  " } },
      ]) {
        const rejected = yield* runtime
          .respondToRuntimeRequest({ requestId, ...invalid })
          .pipe(Effect.flip);
        assert.isTrue(
          rejected._tag === "ProviderAdapterRuntimeRequestResponseError" &&
            rejected.requestId === requestId,
        );
      }
      yield* runtime.respondToRuntimeRequest({
        requestId,
        answers: {
          db: "pg-v2",
          modules: ["search", "auth"],
          limit: "7",
          code: "db",
          notes: "  Keep spaces\n",
        },
      });
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "ui_19",
        data: {
          db: "pg-v2",
          modules: ["search", "auth"],
          limit: 7,
          code: "db",
          notes: "  Keep spaces\n",
        },
      });
      const answered = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "user_input_request" &&
          event.turnItem.requestId === requestId &&
          event.turnItem.status === "completed",
      );
      assert.deepEqual(
        answered.type === "turn_item.updated" && answered.turnItem.type === "user_input_request"
          ? answered.turnItem.questionAnswer?.answers
          : undefined,
        {
          db: "Postgres",
          modules: ["Search", "Authentication"],
          limit: "7",
          code: "db",
          notes: "  Keep spaces\n",
        },
      );
      yield* fake.emit({
        type: "prompt_result",
        id: prompt["id"],
        status: "completed",
        sessionSettled: false,
      });
      yield* fake.emit({ type: "command_output", text: "waiting for settlement" });
      const beforeSettlement = yield* takeEvent(
        (event) =>
          event.type === "turn.terminal" ||
          (event.type === "turn_item.updated" &&
            event.turnItem.type === "system_notice" &&
            event.turnItem.message === "waiting for settlement"),
      );
      assert.equal(beforeSettlement.type, "turn_item.updated");
      yield* fake.emit({ type: "session_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("finishes a local OMP command on explicit no-agent admission", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setPromptAdmission({ agentInvoked: false });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/local");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("accepts the question and answer shapes understood by a T3 900009.3 client", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, thread);
      yield* fake.emit(
        smallForm(
          "compat",
          `<form>
        <fieldset><legend>Modules</legend>
          <label><input name="modules" type="checkbox" value="auth" checked>Authentication</label>
          <label><input name="modules" type="checkbox" value="search">Search</label>
        </fieldset>
        <label>Environment (v1.2) <select name="env" multiple>
          <option value="">No environment</option><option>Web</option><option>Mobile</option>
        </select></label>
        <label for="count">Count</label><input id="count" name=" count " type="range" value="3">
      </form>`,
        ),
      );
      const item = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (item.type !== "turn_item.updated" || item.turnItem.type !== "user_input_request")
        throw new Error("Missing form");
      const { formField: _, ...legacyFields } = OrchestrationV2UserInputQuestion.fields;
      const decodeLegacy = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct(legacyFields)));
      const [modules, environment, count] = yield* decodeLegacy(item.turnItem.questions);
      assert.isDefined(
        modules?.options.find(
          (option) => option.value === "auth" && option.description === "Selected by default",
        ),
      );
      const skip = environment?.options.find((option) => option.label === "Leave blank");
      assert.equal(skip?.value, " ");
      assert.include(environment?.question ?? "", "Environment (v1.2)");
      assert.isTrue(
        environment?.options.some(
          (option) => option.label === "No environment" && option.value === "",
        ),
      );
      assert.equal(count?.initialAnswer, "3");
      yield* runtime.respondToRuntimeRequest({
        requestId: item.turnItem.requestId,
        // Old clients submit custom text for multi-select as a single string.
        answers: { modules: "Another", env: [skip!.value!], [count!.id]: "3" },
      });
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "compat",
        data: { modules: ["Another"], " count ": 3 },
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("answers WS 18 extension asks and retains select/input/editor/confirm fallback", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeUiRequest } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      assert.isTrue((yield* fake.takeRequest("set_ask_dialog"))["enabled"]);
      for (const { request, reply, expected } of [
        {
          request: {
            id: "ask-v18",
            method: "ask",
            questions: [
              { id: "db", question: "Database?", options: [{ label: "SQLite" }] },
              { id: "note", question: "Note?", options: [] },
            ],
          },
          reply: { answers: { db: "SQLite", note: "Keep the file" } },
          expected: {
            answers: [
              { id: "db", selectedOptions: ["SQLite"] },
              { id: "note", selectedOptions: [], customInput: "Keep the file" },
            ],
          },
        },
        {
          request: {
            id: "select-v18",
            method: "select",
            title: "Which value?",
            options: ["  exact label  "],
          },
          reply: { answers: { "select-v18": "  exact label  " } },
          expected: { value: "  exact label  " },
        },
        {
          request: { id: "input-v18", method: "input", title: "Name" },
          reply: { answers: { "input-v18": "" } },
          expected: { value: "" },
        },
        {
          request: { id: "editor-v18", method: "editor", title: "Notes", prefill: "Draft" },
          reply: { answers: { "editor-v18": " Draft\n" } },
          expected: { value: " Draft\n" },
        },
        {
          request: { id: "confirm-v18", method: "confirm", title: "Continue?" },
          reply: { decision: "decline" as const },
          expected: { confirmed: false },
        },
      ]) {
        yield* fake.emit({ type: "extension_ui_request", ...request });
        const pending = yield* takeUiRequest(request.id);
        yield* runtime.respondToRuntimeRequest({ requestId: pending.id, ...reply });
        assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
          type: "extension_ui_response",
          id: request.id,
          ...expected,
        });
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("registers a peer that declines set_ask_dialog", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.useLegacyDialogs();
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      assert.equal(providerThread.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("applies only the owning child's cancel target and discards a late answer", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.setCapabilities({ childApprovals: 1 });
      const { runtime, takeUiRequest, takeEvent } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, thread);
      const owner = {
        rootSessionId: "fixture-session",
        subagent: { agentId: "child", sessionId: "child-session" },
      };
      yield* fake.emit({
        type: "subagent_lifecycle",
        payload: { id: "child", agent: "worker", status: "started", parentToolCallId: "parent" },
      });
      yield* fake.emit({ ...smallForm("child-form"), ...owner });
      const child = yield* takeUiRequest("child-form");
      yield* fake.emit(smallForm("root-form"));
      const root = yield* takeUiRequest("root-form");
      assert.isNotNull(child.providerTurnId);
      assert.equal(child.providerTurnId, root.providerTurnId);
      const cancel = {
        type: "extension_ui_request",
        id: "root-form",
        method: "cancel",
        targetId: "child-form",
      };
      for (const wrong of [
        cancel,
        { ...cancel, ...owner, targetId: "root-form" },
        { ...cancel, ...owner, rootSessionId: "other-root" },
        { ...cancel, ...owner, subagent: { ...owner.subagent, sessionId: "other-session" } },
      ]) {
        yield* fake.emit(wrong);
      }
      yield* fake.emit({ type: "command_output", text: "foreign cancels ignored" });
      const afterWrongCancels = yield* takeEvent(
        (event) =>
          (event.type === "runtime_request.updated" &&
            event.runtimeRequest.status === "cancelled") ||
          (event.type === "turn_item.updated" &&
            event.turnItem.type === "system_notice" &&
            event.turnItem.message === "foreign cancels ignored"),
      );
      assert.equal(afterWrongCancels.type, "turn_item.updated");
      yield* fake.emit({ ...cancel, ...owner });
      const closed = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "cancelled",
      );
      assert.isTrue(
        closed.type === "runtime_request.updated" && closed.runtimeRequest.id === child.id,
      );
      const rejected = yield* runtime
        .respondToRuntimeRequest({
          requestId: child.id,
          answers: { name: "Late" },
        })
        .pipe(Effect.flip);
      assert.include(String(rejected.cause), "No pending");
      yield* runtime.respondToRuntimeRequest({ requestId: root.id, decision: "cancel" });
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "root-form",
        cancelled: true,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      name: "disabled or read-only metadata",
      html: `<form><fieldset disabled>
        <label>Version <input name="version" value="1.2" disabled></label>
        <label>Notes <input name="notes" value="Draft" readonly></label>
        <label>Region <select name="region" disabled><optgroup disabled label="Region">
          <option selected value="eu">Europe</option>
        </optgroup></select></label>
      </fieldset></form>`,
      answers: { version: "1.2", notes: "Draft", region: "eu" },
    },
    {
      name: "a table header labelled Other",
      html: `<form><table>
        <tr><th>Item</th><th>Mine</th><th>Other team</th></tr>
        <tr><td>Owner</td><td><input type="radio" name="owner" value="me" checked></td>
          <td><input type="radio" name="owner" value="them"></td></tr>
      </table></form>`,
      answers: { owner: "them" },
      unavailableOther: { id: "owner", value: "Platform", label: "Other team" },
    },
    {
      name: "a detached label that also wraps a control",
      html: `<form><label for="toggle">Optional <input type="checkbox" id="toggle" name="toggle" checked></label>
        <label>Version <input name="version" value="1.2"></label></form>`,
      answers: { version: "1.2" },
      omittedQuestion: "toggle",
    },
    {
      name: "a checkbox group with a same-name hidden value",
      html: `<form><input type="hidden" name="modules" value="hidden-fallback">
        <label>Search <input type="checkbox" name="modules" value="search" required></label>
        <label>Auth <input type="checkbox" name="modules" value="auth"></label></form>`,
      answers: { modules: ["search"] },
      unavailableOther: { id: "modules", value: "hidden-fallback", label: "Search" },
    },
  ])("matches OMP 19 for $name", ({ html, answers, unavailableOther, omittedQuestion }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, thread);
      yield* fake.emit(smallForm("provider-form", html));
      yield* fake.emit({ type: "command_output", text: "form barrier" });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          (event.turnItem.type === "user_input_request" ||
            (event.turnItem.type === "system_notice" && event.turnItem.message === "form barrier")),
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
        throw new Error("A supported OMP frame was discarded");
      }
      const { questions, requestId } = event.turnItem;
      if (omittedQuestion) assert.isFalse(questions.some(({ id }) => id === omittedQuestion));
      if (unavailableOther) {
        const { id, value, label } = unavailableOther;
        const question = questions.find((question) => question.id === id);
        assert.equal(question?.allowCustomAnswer, false);
        assert.isTrue(question?.options.some((option) => option.label === label));
        const invalid = yield* runtime
          .respondToRuntimeRequest({
            requestId,
            answers: { [id]: question?.multiSelect ? [value] : value },
          })
          .pipe(Effect.flip);
        assert.equal(invalid._tag, "ProviderAdapterRuntimeRequestResponseError");
      }
      yield* runtime.respondToRuntimeRequest({ requestId, answers });
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "provider-form",
        data: answers,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("answers a startup form and uses timeout cancellation only for a deadline", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      fake.delaySessionStart();
      const { runtime, takeUiRequest, takeEvent } = yield* openRuntime(fake);
      const registration = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* fake.takeRequest("set_subagent_subscription");
      yield* fake.emit(smallForm("startup"));
      const startup = yield* takeUiRequest("startup");
      assert.isNull(startup.providerTurnId);
      yield* runtime.respondToRuntimeRequest({
        requestId: startup.id,
        answers: { name: "Entered" },
      });
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "startup",
        data: { name: "Entered" },
      });
      yield* fake.finishSessionStart;
      const thread = yield* Fiber.join(registration);
      yield* startTurn(runtime, thread);
      yield* fake.emit({ ...smallForm("deadline"), timeout: 50 });
      const pending = yield* takeUiRequest("deadline");
      yield* TestClock.adjust("50 millis");
      const expired = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "expired",
      );
      assert.isTrue(
        expired.type === "runtime_request.updated" && expired.runtimeRequest.id === pending.id,
      );
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "deadline",
        cancelled: true,
        timedOut: true,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels sensitive or unsupported dialogs without submitting data", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeUiRequest } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      for (const request of [
        smallForm(
          "password",
          '<form><input name="password" type="password" value="synthetic"></form>',
        ),
        smallForm("otp", '<form><input name="code" autocomplete="one-time-code"></form>'),
        smallForm(
          "hidden-only",
          '<form><input name="hidden" type="hidden" value="synthetic"></form>',
        ),
        smallForm("file", '<form><input name="upload" type="file" required></form>'),
        smallForm(
          "conflicting-names",
          '<form><input name="same"><select name="same"><option>One</option></select></form>',
        ),
        {
          type: "extension_ui_request",
          id: "legacy-secret",
          method: "input",
          title: "Password",
          secret: true,
        },
      ]) {
        yield* fake.emit(request);
        assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
          type: "extension_ui_response",
          id: request.id,
          cancelled: true,
        });
      }
      yield* fake.emit(smallForm("safe"));
      yield* takeUiRequest("safe");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels a native question when OMP sends its targetId", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "question",
        method: "ask",
        questions: [{ id: "q", question: "Continue?", options: [{ label: "Yes" }] }],
      });
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      yield* fake.emit({
        type: "extension_ui_request",
        id: "cancel",
        method: "cancel",
        targetId: "question",
      });
      const cancelled = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "cancelled",
      );
      assert.isTrue(
        pending.type === "runtime_request.updated" &&
          cancelled.type === "runtime_request.updated" &&
          cancelled.runtimeRequest.id === pending.runtimeRequest.id,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ends the session as stopped when OMP exits while idle", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const { statuses, drained } = yield* watchSessionEvents(runtime);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      yield* fake.closeStdout;
      const exit = yield* Fiber.join(drained);
      assert.isTrue(Exit.isSuccess(exit));
      assert.deepEqual(statuses.at(-1), { status: "stopped", lastError: null });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps OMP process exit an error during startup before and during registration", () =>
    Effect.gen(function* () {
      // Before ensureThread has registered a thread.
      const beforeFake = yield* makeFakeOmp;
      const beforeAdapter = yield* makeAdapter(beforeFake);
      const beforeRuntime = yield* beforeAdapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const beforeWatch = yield* watchSessionEvents(beforeRuntime);
      yield* beforeFake.closeStdout;
      const beforeExit = yield* Fiber.join(beforeWatch.drained);
      assert.isTrue(Exit.isFailure(beforeExit));
      assert.deepEqual(beforeWatch.statuses.at(-1), {
        status: "error",
        lastError: "Omp process exited unexpectedly.",
      });

      // While ensureThread is still in progress.
      const duringFake = yield* makeFakeOmp;
      duringFake.delaySessionStart();
      const duringAdapter = yield* makeAdapter(duringFake);
      const duringRuntime = yield* duringAdapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: ProviderSessionId.make("provider-session-omp-startup"),
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const duringWatch = yield* watchSessionEvents(duringRuntime);
      const registerFiber = yield* duringRuntime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* duringFake.takeRequest("set_subagent_subscription");
      yield* duringFake.closeStdout;
      assert.isTrue(Exit.isFailure(yield* Fiber.join(registerFiber)));
      assert.isTrue(Exit.isFailure(yield* Fiber.join(duringWatch.drained)));
      assert.deepEqual(duringWatch.statuses.at(-1), {
        status: "error",
        lastError: "Omp process exited unexpectedly.",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps OMP process exit an error while a turn is active", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const { statuses, drained, takeEvent } = yield* watchSessionEvents(runtime);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* takeEvent((event) => event.type === "provider_turn.updated");
      yield* fake.closeStdout;
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "failed");
      const exit = yield* Fiber.join(drained);
      assert.isTrue(Exit.isFailure(exit));
      assert.deepEqual(statuses.at(-1), {
        status: "error",
        lastError: "Omp process exited unexpectedly.",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps OMP process exit an error when unsolicited activity is detected or pending",
    () =>
      Effect.gen(function* () {
        // Without continuationRequests, unsolicited activity terminates the session with an error.
        const unsolicitedFake = yield* makeFakeOmp;
        const unsolicitedAdapter = yield* makeAdapter(unsolicitedFake);
        const unsolicitedRuntime = yield* unsolicitedAdapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const unsolicitedWatch = yield* watchSessionEvents(unsolicitedRuntime);
        yield* unsolicitedRuntime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* unsolicitedFake.emit({ type: "agent_start" });
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(unsolicitedWatch.drained)));
        assert.deepEqual(unsolicitedWatch.statuses.at(-1), {
          status: "error",
          lastError:
            "Omp started agent work outside an active T3 turn. The session was stopped to prevent invisible tool execution.",
        });

        // With continuationRequests, exiting while a buffered native wake is pending stays an error.
        const wakeFake = yield* makeFakeOmp;
        const offeredWakes = yield* Queue.unbounded<unknown>();
        const wakeAdapter = yield* makeOmpAdapterV2({
          instanceId: OMP_INSTANCE_ID,
          settings: { enabled: true, binaryPath: "omp", launchArgs: "", customModels: [] },
          environment: {},
          continuationRequests: {
            offer: (request) => Queue.offer(offeredWakes, request).pipe(Effect.asVoid),
          },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, wakeFake.spawner));
        const wakeRuntime = yield* wakeAdapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make("provider-session-omp-wake"),
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const wakeWatch = yield* watchSessionEvents(wakeRuntime);
        yield* wakeRuntime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* wakeFake.emit({ type: "agent_start" });
        yield* Queue.take(offeredWakes);
        assert.isTrue(yield* wakeRuntime.hasPendingBackgroundWork!);
        yield* wakeFake.closeStdout;
        assert.isTrue(Exit.isFailure(yield* Fiber.join(wakeWatch.drained)));
        assert.deepEqual(wakeWatch.statuses.at(-1), {
          status: "error",
          lastError: "Omp process exited unexpectedly.",
        });
        assert.isFalse(yield* wakeRuntime.hasPendingBackgroundWork!);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps process loss an error while a new turn is blocked before activeTurn is installed",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const adapter = yield* makeAdapter(fake);
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const { events, takeEvent, outcome } = yield* watchSessionEvents(runtime);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_end", isTerminal: false, messages: [] });
        yield* fake.emit({ type: "prompt_result", status: "completed", sessionSettled: false });
        yield* fake.emit({ type: "session_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        yield* fake.clearRequests;
        fake.delaySessionStart();
        const next = yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Next",
          undefined,
          2,
        ).pipe(Effect.exit, Effect.forkScoped);
        yield* fake.takeRequest("get_state");
        yield* fake.closeStdout;
        assert.isTrue(Exit.isFailure(yield* Fiber.join(next)));
        const startedCount = events.filter(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        ).length;
        assert.equal(startedCount, 1);
        assert.deepEqual(yield* outcome, {
          stream: "Failure",
          status: "error",
          lastError: "Omp process exited unexpectedly.",
        });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("distinguishes a nonzero exit from clean EOF immediately after a completed turn", () =>
    Effect.gen(function* () {
      const runExitAfterTurn = Effect.fnUntraced(function* (
        sessionId: ProviderSessionId,
        code: number,
      ) {
        const fake = yield* makeFakeOmp;
        const adapter = yield* makeAdapter(fake);
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: sessionId,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const { takeEvent, outcome } = yield* watchSessionEvents(runtime);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_end", isTerminal: false, messages: [] });
        yield* fake.emit({ type: "prompt_result", status: "completed", sessionSettled: false });
        yield* fake.emit({ type: "session_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
        yield* fake.exitWith(code);
        return yield* outcome;
      });
      const cleanOutcome = yield* runExitAfterTurn(
        ProviderSessionId.make("provider-session-omp-exit-0"),
        0,
      );
      const crashOutcome = yield* runExitAfterTurn(
        ProviderSessionId.make("provider-session-omp-exit-7"),
        7,
      );
      assert.deepEqual(
        { clean: cleanOutcome, crash: crashOutcome },
        {
          clean: { stream: "Success", status: "stopped", lastError: null },
          crash: {
            stream: "Failure",
            status: "error",
            lastError: "Omp process exited unexpectedly.",
          },
        },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not mistake runless extension dialogs for idle exit", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const { events, takeEvent, outcome } = yield* watchSessionEvents(runtime);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit(confirmation("pending-idle-dialog"));
      yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      yield* fake.closeStdout;
      assert.deepEqual(yield* outcome, {
        stream: "Failure",
        status: "error",
        lastError: "Omp process exited unexpectedly.",
      });
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "runtime_request.updated" ? [event.runtimeRequest.status] : [],
        ),
        ["pending", "cancelled"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["compaction_start", "manual_compaction_start"] as const)(
    "does not mistake runless %s for idle exit",
    (type) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeOmp;
        const adapter = yield* makeAdapter(fake);
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const { barrier, outcome } = yield* watchSessionEvents(runtime);
        yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type });
        yield* barrier(fake, "compaction-observed");
        yield* fake.closeStdout;
        assert.deepEqual(yield* outcome, {
          stream: "Failure",
          status: "error",
          lastError: "Omp process exited unexpectedly.",
        });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not mistake an in-flight repeat approval check for idle exit", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const { takeEvent, outcome } = yield* watchSessionEvents(runtime);
      yield* runtime.ensureThread(approvalThreadInput);
      yield* fake.emit(confirmation("first-grant"));
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      if (pending.type !== "runtime_request.updated") return assert.fail("expected pending");
      yield* runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        decision: "acceptForSession",
      });
      yield* fake.takeRequest("extension_ui_response");
      fake.failNextStats("timeout");
      yield* fake.emit(confirmation("repeat-grant"));
      yield* fake.takeRequest("get_session_stats");
      yield* fake.closeStdout;
      assert.deepEqual(yield* outcome, {
        stream: "Failure",
        status: "error",
        lastError: "Omp process exited unexpectedly.",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not mistake process loss during rollback for idle exit", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const { events, takeEvent, outcome } = yield* watchSessionEvents(runtime);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "session_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");
      const completed = events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      if (completed?.type !== "provider_turn.updated" || completed.providerTurn.startedAt === null)
        return assert.fail("expected completed turn");
      fake.setEntries({
        leafId: "entry-1",
        entries: [
          {
            id: "entry-1",
            parentId: null,
            type: "message",
            message: { role: "user" },
            timestamp: DateTime.formatIso(completed.providerTurn.startedAt),
          },
        ],
      });
      yield* fake.clearRequests;
      fake.delaySessionStart();
      const rollbackFiber = yield* runtime
        .rollbackThread({
          providerThread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("fixture-start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [
            {
              ...completed.providerTurn,
              nativeTurnRef: {
                driver: ProviderDriverKind.make("omp"),
                nativeId: "entry-1",
                strength: "strong",
              },
            },
          ],
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* fake.takeRequest("get_entries");
      yield* fake.closeStdout;
      assert.isTrue(Exit.isFailure(yield* Fiber.join(rollbackFiber)));
      assert.deepEqual(yield* outcome, {
        stream: "Failure",
        status: "error",
        lastError: "Omp process exited unexpectedly.",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("emits session-start dialogs before a turn exists", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-trust",
        method: "confirm",
        title: "Run project extensions?",
        message: "This project has .omp/extensions.",
      });
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      const requestId =
        pending.type === "runtime_request.updated" ? pending.runtimeRequest.id : undefined;
      yield* runtime.respondToRuntimeRequest({ requestId: requestId!, decision: "accept" });
      const uiResponse = yield* fake.takeRequest("extension_ui_response");
      assert.equal(uiResponse["id"], "ui-trust");
      assert.equal(uiResponse["confirmed"], true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { type: "extension_ui_request", id: "startup", method: "confirm", title: "Trust project?" },
    smallForm("startup"),
  ])("cancels a startup $method when OMP disconnects before a turn exists", (request) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit(request);
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      assert.equal(pending.type, "runtime_request.updated");
      if (pending.type !== "runtime_request.updated") throw new Error("Expected pending request");
      yield* fake.closeStdout;
      yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.id === pending.runtimeRequest.id &&
          event.runtimeRequest.status === "cancelled",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels forms on session identity change even without native plan review", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeUiRequest, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit(smallForm("old-session-form"));
      const old = yield* takeUiRequest("old-session-form");
      yield* fake.emit({
        type: "session_identity_changed",
        sessionId: "new-session",
        sessionFile: "/fake/new.jsonl",
      });
      const ended = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "cancelled",
      );
      assert.isTrue(ended.type === "runtime_request.updated" && ended.runtimeRequest.id === old.id);
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "old-session-form",
        cancelled: true,
      });
      yield* fake.emit(smallForm("new-session-form"));
      const current = yield* takeUiRequest("new-session-form");
      assert.notEqual(current.id, old.id);
      yield* runtime.respondToRuntimeRequest({
        requestId: current.id,
        answers: { name: "New answer" },
      });
      assert.deepEqual(yield* fake.takeRequest("extension_ui_response"), {
        type: "extension_ui_response",
        id: "new-session-form",
        data: { name: "New answer" },
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("raises bridge edit confirmations as file-change approvals", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      for (const [id, title, requestKind] of [
        ["ui-edit", "Allow edit?", "file-change"],
        ["ui-bash", "Allow bash?", "command"],
        ["ui-ext", "Deploy to staging?", "command"],
      ] as const) {
        yield* fake.emit({ type: "extension_ui_request", id, method: "confirm", title });
        const item = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        assert.isTrue(
          item.type === "turn_item.updated" &&
            item.turnItem.type === "approval_request" &&
            item.turnItem.requestKind === requestKind,
          `${title} should be ${requestKind}`,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const makeHandle = (options: {
    readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>;
    readonly stderr: Stream.Stream<Uint8Array>;
  }) =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(FAKE_PID),
      exitCode: options.exitCode,
      isRunning: Effect.succeed(true),
      kill: () => Effect.void,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: Stream.empty,
      stderr: options.stderr,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });

  it.effect("notices exit during startup even when a descendant holds stdout open", () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const connection = yield* makeOmpRpcConnection({
        command: "omp",
        args: [],
        cwd: undefined,
        env: {},
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed({
              ...makeHandle({ exitCode: Deferred.await(exited), stderr: Stream.empty }),
              stdout: Stream.never,
            }),
          ),
        ),
      );
      const waiting = yield* connection.ready.pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(7));
      yield* TestClock.adjust("60 seconds");
      const error = yield* Fiber.join(waiting);
      assert.equal(error._tag, "OmpRpcError");
      assert.include(error.message, "exited with code 7");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("includes safe startup progress in timeout errors without leaking stderr secrets", () =>
    Effect.gen(function* () {
      const read = yield* Deferred.make<void>();
      const connection = yield* makeOmpRpcConnection({
        command: "omp",
        args: [],
        cwd: undefined,
        env: { API_KEY: "secret-value" },
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed({
              ...makeHandle({
                exitCode: Effect.never,
                stderr: Stream.succeed(
                  new TextEncoder().encode(
                    "API_KEY=secret-value\nStill starting after 20s — phase: main > createAgentSession\n",
                  ),
                ).pipe(Stream.tap(() => Deferred.succeed(read, undefined))),
              }),
              stdout: Stream.never,
            }),
          ),
        ),
      );
      yield* Deferred.await(read);
      const waiting = yield* connection.ready.pipe(Effect.flip, Effect.forkScoped);
      yield* TestClock.adjust("60 seconds");
      const error = yield* Fiber.join(waiting);
      assert.include(error.message, "phase: main > createAgentSession");
      assert.notInclude(error.message, "secret-value");
      const requesting = yield* connection
        .request({ type: "set_ask_dialog", enabled: true }, 15_000)
        .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
      yield* TestClock.adjust("15 seconds");
      const requestError = yield* Fiber.join(requesting);
      assert.include(requestError.message, "timed out after 15000ms");
      assert.include(requestError.message, "phase: main > createAgentSession");
      assert.notInclude(requestError.message, "secret-value");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed when OMP cannot load the required permission bridge", () =>
    Effect.gen(function* () {
      const requiredExtensionPath = "/fixture/omp-t3-mcp-extension.ts";
      const connection = yield* makeOmpRpcConnection({
        command: "omp",
        args: [],
        cwd: undefined,
        env: {},
        requiredExtensionPath,
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed({
              ...makeHandle({
                exitCode: Effect.never,
                stderr: Stream.succeed(
                  new TextEncoder().encode(
                    `Failed to load extension ${requiredExtensionPath}: unavailable dependency secret-token`,
                  ),
                ),
              }),
              stdout: Stream.never,
            }),
          ),
        ),
      );
      const error = yield* Queue.take(connection.events).pipe(Effect.flip);
      const startupError = yield* connection.ready.pipe(Effect.flip);
      assert.equal(startupError, error);
      assert.equal(error.operation, "extension");
      assert.notInclude(error.message, "secret-token");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([1, 75])("reports exit code %i without exposing unrelated stderr", (exitCode) =>
    Effect.gen(function* () {
      const secret = "API_KEY=super-secret\n";
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
            stderr: Stream.fromIterable([new TextEncoder().encode(secret)]),
          }),
        ),
      );
      const connection = yield* makeOmpRpcConnection({
        command: "omp",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const error = yield* Queue.take(connection.events).pipe(Effect.flip);
      assert.equal(error._tag, "OmpRpcError");
      assert.equal(error.operation, "read");
      assert.equal(error.detail, `omp process exited with code ${exitCode}`);
      assert.isFalse((error.detail ?? "").includes("API_KEY"));
      assert.isFalse((error.detail ?? "").includes("super-secret"));
      assert.isFalse(error.message.includes("API_KEY"));
      assert.isFalse(error.message.includes("super-secret"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("surfaces the mixed-major launcher refusal when stderr arrives after exit", () =>
    Effect.gen(function* () {
      const stderr = yield* Deferred.make<Uint8Array>();
      const message =
        "A different major version of WS OMP is still in use. Close its sessions and wait for its daemon to exit, then retry. Use Update on each managed OMP instance you want to move to the same major.";
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(75)),
            stderr: Stream.fromEffect(Deferred.await(stderr)),
          }),
        ),
      );
      const connection = yield* makeOmpRpcConnection({
        command: "omp-bridge",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const waiting = yield* Effect.all(
        [
          Effect.flip(connection.ready),
          connection.request({ type: "get_state" }).pipe(Effect.asVoid, Effect.flip),
          Queue.take(connection.events).pipe(Effect.asVoid, Effect.flip),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* connection.exited;
      yield* Deferred.succeed(stderr, new TextEncoder().encode(`${message}\n`));
      for (const error of yield* Fiber.join(waiting)) {
        assert.equal(knownProviderFailureMessage(error), message);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
