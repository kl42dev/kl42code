// @effect-diagnostics nodeBuiltinImport:off -- the managed replay uses an in-process loopback fixture.
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatImageAttachment,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  RuntimeRequestId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type ChatAttachment,
  type ProviderReplayTranscript,
} from "@t3tools/contracts";
import {
  PiDurableFeedFrame,
  type PiDurableDeliveryProof,
  type PiDurableDecisionV1,
  type PiDurableWaitV1,
  type PiDurableDeliveryIdentity,
  type PiDurableHistoryQuery,
  type PiDurableSessionCommand,
  type PiDurableSessionResult,
} from "@t3tools/contracts/piDurableHost";
import * as CoreAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  HostError,
  hostSupported,
  NATIVE_SESSION_OFFER,
  PI_DURABLE_CODING_OFFER,
  PI_DURABLE_DRIVER,
  makePiDurableSessionRuntime,
  piDurableWaitId,
  piDurableActionFingerprint,
  protectedSteerFingerprint,
  type PiDurablePeer,
} from "@t3tools/provider-pi-durable/server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { serveHost } from "../../../../../packages/provider-pi-durable/src/host/main.ts";
import { makeManagedRuntime } from "../../../../../packages/provider-pi-durable/src/host/models.ts";
import { nativeHome } from "../../../../../packages/provider-pi-durable/src/testkit/nativeFixture.ts";
import { resolveAttachmentPath, resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PiDurableHostLifecycle from "../../provider/PiDurableHostLifecycle.ts";
import * as PiDurableRuntimeAvailability from "../../provider/PiDurableRuntimeAvailability.ts";
import * as PiDurableProviderManagement from "../../provider/PiDurableProviderManagement.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makePiDurableCodingSessionRuntime } from "../../provider/piDurableSessionRuntime.ts";
import { stagePiDurableToolImage } from "../../provider/piDurableAttachments.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../ProviderSessionManager.ts";
import * as Orchestrator from "../Orchestrator.ts";
import { EffectOutboxV2 } from "../EffectOutbox.ts";
import { OrchestrationEffectWorkerV2 } from "../EffectWorker.ts";
import { EventSinkV2 } from "../EventSink.ts";
import { readReplayFixtureTranscript } from "./ProviderReplayFixtures.ts";
import {
  layerProviderReplay,
  type OrchestratorV2ProviderReplayHarness,
} from "./ProviderReplayHarness.ts";
import { provideDeterministicTestRuntime } from "./DeterministicRuntime.ts";
import { materializeFixtureInput } from "./fixtures/shared.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

const modelSelection = { instanceId: ProviderInstanceId.make("piDurable"), model: "offline" };
const workspace = new URL(
  "../../../../../packages/provider-pi-durable/src/testkit/traces/",
  import.meta.url,
);

const visionModelId = "fixture/vision";
const revisedModelConfig = "00000000-0000-4000-8000-000000000002";
const fixtureRules = "Use the replay workspace rules.";
const fixtureAnswer = "The offline image turn finished.";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYqB4MAAJYAQwR6jz7AAAAAElFTkSuQmCC";
const decodeToolAttachments = Schema.decodeUnknownEffect(
  Schema.Struct({ attachments: Schema.Array(ChatImageAttachment) }),
);
const encodeToolOutput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

async function codingTransport(holdFirstResponse = false) {
  const firstRequested = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  const calls: Array<{
    model: string;
    stagedRules: boolean;
    images: number;
    toolResult: boolean;
  }> = [];
  const server = NodeHttp.createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body: {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
      } = JSON.parse(Buffer.concat(chunks).toString());
      const messages = JSON.stringify(body.messages);
      calls.push({
        model: body.model,
        stagedRules: body.messages.some(
          ({ role, content }) =>
            (role === "system" || role === "developer") &&
            typeof content === "string" &&
            content.includes(fixtureRules),
        ),
        images: messages.match(/data:image\/png;base64,/g)?.length ?? 0,
        toolResult: body.messages.some(({ role }) => role === "tool"),
      });
      const toolCall = {
        index: 0,
        id: "call-fixture-read",
        type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: "fixture.png" }) },
      };
      const choice =
        calls.length === 1
          ? { delta: { tool_calls: [toolCall] }, finish_reason: "tool_calls" }
          : { delta: { content: fixtureAnswer }, finish_reason: "stop" };
      if (calls.length === 1 && holdFirstResponse) {
        firstRequested.resolve();
        await respond.promise;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ id: "fixture", choices: [choice] })}\n\ndata: [DONE]\n\n`,
      );
    } catch {
      response.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected loopback");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    calls,
    firstRequested: firstRequested.promise,
    respond: () => respond.resolve(),
    async close() {
      respond.resolve();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// The in-process protocol fixture opens a Unix socket on the supported Pi Durable host platforms.
for (const restrict of [false, true]) {
  it.live.skipIf(!hostSupported)(
    `replays a managed coding turn (permission reduction requested: ${restrict})`,
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("pi-durable-coding");
        const home = yield* Effect.acquireDisposable(Effect.sync(nativeHome));
        const transport = yield* Effect.acquireRelease(
          Effect.promise(() => codingTransport(restrict)),
          (transport) => Effect.promise(transport.close),
        );
        const { baseDir, stateDir } = home.input.paths;
        const native = yield* Effect.promise(() =>
          makeManagedRuntime({ stateDir, loopbackTestOrigin: transport.origin }),
        );
        yield* Effect.acquireRelease(
          Effect.promise(() => serveHost(home.input, { native })),
          (host) =>
            Effect.promise(async () => {
              host.stop();
              await host.finished;
            }),
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentsDir = path.join(stateDir, "attachments");
        const bytes = Buffer.from(png, "base64");
        const image = ChatImageAttachment.make({
          type: "image",
          id: "fixture-01234567-89ab-4def-8123-456789abcdef",
          name: "fixture.png",
          mimeType: "image/png",
          sizeBytes: bytes.length,
        });
        yield* fs.makeDirectory(attachmentsDir, { mode: 0o700 });
        const attachmentPath = (attachment: ChatAttachment) =>
          resolveAttachmentPath({ attachmentsDir, attachment });
        yield* fs.writeFile(attachmentPath(image)!, bytes);
        yield* fs.writeFile(path.join(cwd, "fixture.png"), bytes);
        yield* fs.writeFileString(path.join(cwd, "AGENTS.md"), fixtureRules);

        const instanceId = home.input.instanceId;
        const selection = { instanceId, model: `openai-compatible/${visionModelId}` };
        const reference = { provider: SecretProviderId.make("synthetic"), reference: "fixture" };
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [instanceId]: {
              driver: PI_DURABLE_DRIVER,
              config: {
                enabled: true,
                fullAccessOptIn: true,
                model: {
                  vendor: "openai-compatible",
                  endpoint: "https://fixture.invalid/v1",
                  models: [
                    {
                      modelId: visionModelId,
                      name: "Replay vision",
                      images: true,
                      thinking: [],
                      contextWindow: 8192,
                      maxOutputTokens: 1024,
                    },
                  ],
                },
                credential: reference,
              },
            },
          },
        };
        const testHost = yield* ProviderHost;
        const host = ProviderHost.of({
          ...testHost,
          paths: { ...testHost.paths, baseDir, stateDir, cwd, attachmentsDir },
          settings: {
            ...testHost.settings,
            get: Effect.succeed(settings),
            withSnapshot: (use) => use(settings),
          },
          resolveAttachmentPath: attachmentPath,
        });
        const resolver = SecretResolver.of({
          read: (references, options) =>
            Effect.sync(() => {
              assert.deepEqual(references, [reference]);
              assert.isTrue(options?.fresh);
              return ["fixture-only-key"];
            }),
          invalidate: () => Effect.void,
          label: () => Effect.succeed("Synthetic"),
        });
        const staged = {
          entry: path.join(baseDir, "unused"),
          executable: path.join(baseDir, "unused"),
          runtime: home.input.runtime,
        };
        const lifecycle = Context.get(
          yield* Layer.build(
            PiDurableHostLifecycle.layer.pipe(
              Layer.provide([
                Layer.succeed(ProviderHost, host),
                Layer.succeed(PiDurableRuntimeAvailability.PiDurableRuntimeAvailability, {
                  resolve: Effect.succeed(staged),
                  verifyRetained: () => Promise.resolve(),
                }),
                SqlitePersistence.layerMemory,
              ]),
            ),
          ),
          PiDurableHostLifecycle.PiDurableHostLifecycle,
        );
        const name = "offline-text";
        const transcript = yield* readReplayFixtureTranscript(new URL(`${name}.jsonl`, workspace));
        const fixture = yield* materializeFixtureInput({
          scenario: "pi-durable-coding",
          driver: PI_DURABLE_DRIVER,
          modelSelection: selection,
          fixtureInput: { steps: [{ type: "message", text: prompt, attachments: [image] }] },
        }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
        const admitted = yield* Deferred.make<void, CoreAdapter.ProviderAdapterV2Error>();
        const harness: OrchestratorV2ProviderReplayHarness = {
          driver: PI_DURABLE_DRIVER,
          decodeTranscript: Effect.succeed,
          makeProviderAdapterRegistryLayer: () =>
            ProviderAdapterRegistry.layerSingle({
              driver: PI_DURABLE_DRIVER,
              instanceId,
              getCapabilities: () => Effect.succeed(makePiDurableSessionRuntime.capabilities),
              planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
              openSession: (input) =>
                makePiDurableCodingSessionRuntime(input, {
                  enabled: true,
                }).pipe(
                  Effect.provideService(ProviderHost, host),
                  Effect.provideService(SecretResolver, resolver),
                  Effect.provideService(PiDurableHostLifecycle.PiDurableHostLifecycle, lifecycle),
                  Effect.provide(Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto)),
                  Effect.tapError((cause) => Deferred.fail(admitted, cause)),
                  Effect.map((runtime) => ({
                    ...runtime,
                    ensureThread: (input) =>
                      runtime
                        .ensureThread(input)
                        .pipe(Effect.tapError((cause) => Deferred.fail(admitted, cause))),
                    startTurn: (input) =>
                      runtime
                        .startTurn(input)
                        .pipe(
                          Effect.onExit((exit) => Effect.asVoid(Deferred.done(admitted, exit))),
                        ),
                  })),
                ),
            }),
        };
        const scenario = {
          name: "pi-durable-coding",
          transcript,
          commands: fixture.commands,
          runtimePolicyOverride: { cwd, runtimeMode: "full-access" as const },
        };
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threadId = fixture.projectionThreadIds[0]!;
          const checkpoint = yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "checkpoint.captured" && event.payload.status === "ready",
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          for (const step of fixture.steps) {
            if (step.type !== "dispatch") continue;
            yield* orchestrator.dispatch(step.command);
          }
          yield* Deferred.await(admitted);
          const requestId = CommandId.make("restrict-pi-durable");
          if (restrict) {
            yield* Effect.promise(() => transport.firstRequested);
            yield* orchestrator.dispatch({
              type: "thread.runtime-mode.set",
              commandId: requestId,
              threadId,
              runtimeMode: "approval-required",
              apply: "when-idle",
            });
            const projections = yield* ProjectionStoreV2;
            const waiting = yield* projections.getThread(threadId);
            assert.equal(waiting.runtimeMode, "full-access");
            assert.deepEqual(waiting.runtimeModeChange, {
              requestId,
              requestedMode: "approval-required",
              status: "waiting",
            });
            transport.respond();
          }
          yield* Fiber.join(checkpoint);
          if (restrict) {
            const sink = yield* EventSinkV2;
            yield* sink.stream({ threadId, eventType: "thread.runtime-mode-updated" }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "thread.runtime-mode-updated" &&
                  event.payload.runtimeModeChange?.requestId === requestId &&
                  (event.payload.runtimeModeChange.status === "applied" ||
                    event.payload.runtimeModeChange.status === "failed"),
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          }
          const result = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            result.runs.map(({ status }) => status),
            ["completed"],
          );
          assert.deepEqual(result.messages[0]?.attachments, [image]);
          assert.equal(result.messages.at(-1)?.text, fixtureAnswer);
          assert.deepEqual(transport.calls, [
            { model: visionModelId, images: 1, stagedRules: true, toolResult: false },
            { model: visionModelId, images: 2, stagedRules: true, toolResult: true },
          ]);
          const read = result.turnItems.find(
            (item) => item.type === "dynamic_tool" && item.toolName === "read",
          );
          if (read?.type !== "dynamic_tool") return assert.fail("Expected the completed read tool");
          assert.equal(read.status, "completed");
          if (restrict) {
            assert.equal(result.thread.runtimeMode, "full-access");
            assert.equal(result.thread.runtimeModeChange?.status, "failed");
            return;
          }
          const { attachments } = yield* decodeToolAttachments(read.output);
          assert.lengthOf(attachments, 1);
          const saved = attachments[0]!;
          assert.equal(saved.mimeType, "image/png");
          assert.notEqual(saved.id, image.id);
          assert.notInclude(yield* encodeToolOutput(read.output), "base64");
          const assetPath = resolveAttachmentPathById({ attachmentsDir, attachmentId: saved.id });
          assert.isNotNull(assetPath);
          const savedBytes = yield* fs.readFile(assetPath);
          assert.deepEqual([...savedBytes.subarray(0, 8)], [...bytes.subarray(0, 8)]);

          const commandId = CommandId.make("delete-managed-image-thread");
          yield* orchestrator.dispatch({ type: "thread.delete", commandId, threadId });
          const outbox = yield* EffectOutboxV2;
          const cleanup = (yield* outbox.listByCommandId(commandId)).find(
            ({ request }) => request.type === "attachment.cleanup",
          );
          assert.deepEqual(cleanup?.request, {
            type: "attachment.cleanup",
            attachmentIds: [image.id, saved.id],
          });
        }).pipe(
          Effect.provide(layerProviderReplay(scenario, harness)),
          provideDeterministicTestRuntime,
        );
      }).pipe(
        Effect.provide(TestProviderHost.layer().pipe(Layer.provideMerge(NodeServices.layer))),
        Effect.scoped,
      ),
  );
}
const projection = {
  derive,
  makeProviderFailure,
  makeProviderRetryTurnItem,
  makeSubagentChildThread,
};
const isFeed = Schema.is(PiDurableFeedFrame);
const epoch = "00000000-0000-4000-8000-000000000001";
type StageToolImage = Extract<PiDurableSessionCommand, { method: "stage-tool-image" }>["body"];

function replayPeer(
  transcript: ProviderReplayTranscript,
  loss:
    | "none"
    | "reply"
    | "connection"
    | "refusal"
    | "compact"
    | "reconnect"
    | "host-stop"
    | "create-before"
    | "create-after"
    | "wait-reply"
    | "wait-crash"
    | "wait-rotated"
    | "wait-closed"
    | "wait-revoked"
    | "absent"
    | "image"
    | "protected-steer"
    | "protected-reconnect"
    | "linked-model-unavailable"
    | "linked-stale-model-config",
  verifyImageReservation: (input: StageToolImage, effectId: string) => Promise<void>,
) {
  const protectedSteer =
    loss === "protected-steer" || loss === "protected-reconnect" || loss.startsWith("linked-");
  const frames = transcript.entries.flatMap((entry) =>
    entry.type === "emit_inbound" && isFeed(entry.frame) && entry.frame.kind === "feed"
      ? [entry.frame]
      : [],
  );
  const listeners = new Set<(frame: PiDurableFeedFrame) => void>();
  const called: PiDurableDeliveryIdentity[] = [];
  const creations: Array<Extract<PiDurableSessionCommand, { method: "create" }>["body"]> = [];
  const lookedUp: string[] = [];
  const attachments: string[] = [];
  const historyQueries: PiDurableHistoryQuery[] = [];
  const closed = Promise.withResolvers<void>();
  let disconnected = false;
  let wait: PiDurableWaitV1 | undefined;
  let savedDecision: PiDurableDecisionV1 | undefined;
  let decisionLinkAvailable = true;
  let controllerGeneration = 1;
  const decisionDeliveries: string[] = [];
  let receipt: Extract<PiDurableSessionResult, { method: "submit" }>["receipt"] | undefined;
  let refusedLinked: PiDurableDeliveryIdentity | undefined;
  let subscriptionId: string | undefined;
  let binding: Extract<PiDurableSessionResult, { method: "create" }>["binding"] | undefined;
  let steerProof: Extract<PiDurableDeliveryProof, { kind: "admission" }> | undefined;

  function publish(frame: (typeof frames)[number], identity: PiDurableDeliveryIdentity) {
    assert.isDefined(binding);
    assert.isDefined(subscriptionId);
    const body =
      frame.body.type === "entries"
        ? {
            ...frame.body,
            entries: [
              ...(loss === "image" && frame.committedEntry === 11
                ? ([
                    {
                      id: 10,
                      conversationId: binding.conversationId,
                      kind: "tool-result",
                      toolResult: {
                        id: "read-image",
                        name: "read",
                        isError: false,
                        diagnostics: [],
                      },
                      blocks: [{ type: "image", mimeType: "image/png", imageIndex: 0 }],
                    },
                  ] as const)
                : []),
              ...frame.body.entries.map((row) =>
                row.identity === undefined ? row : { ...row, identity },
              ),
            ],
          }
        : frame.body.type === "commit"
          ? {
              ...frame.body,
              receipts: frame.body.receipts.map((row) => ({
                ...row,
                deliveryId: identity.deliveryId,
              })),
            }
          : frame.body;
    const cursor = loss.startsWith("wait-")
      ? { ...frame.cursor, sequence: frame.cursor.sequence + 1 }
      : frame.cursor;
    const committedEntry =
      loss === "image" && body.type === "view" && cursor.sequence === 7 ? 11 : frame.committedEntry;
    for (const listener of listeners) {
      listener({ ...frame, cursor, body, binding, subscriptionId, committedEntry });
    }
  }

  function execute(command: PiDurableSessionCommand): PiDurableSessionResult {
    switch (command.method) {
      case "create":
        creations.push(command.body);
        if (loss === "create-before" && creations.length === 1)
          throw new HostError({ code: "timeout" });
        binding = { storageId: command.body.storageId, conversationId: 1 };
        if (loss === "create-after" && creations.length === 1)
          throw new HostError({ code: "timeout" });
        return { method: "create", binding, nativeThreadId: `${binding.storageId}#1` };
      case "open":
        assert.deepEqual(command.body.binding, binding);
        return {
          method: "open",
          binding: command.body.binding,
          nativeThreadId: `${command.body.binding.storageId}#1`,
        };
      case "inspect":
        return {
          method: "inspect",
          inspection: { scheduling: "running", tasks: [], submissions: [], truncated: false },
        };
      case "subscribe": {
        assert.isNotEmpty([...listeners]);
        subscriptionId = command.body.subscriptionId;
        const barrier =
          disconnected && !protectedSteer
            ? frames.findLast((frame) => frame.body.type === "entries")
            : undefined;
        if (barrier !== undefined && receipt !== undefined) {
          for (const frame of frames) {
            if (frame.cursor.sequence > barrier.cursor.sequence) publish(frame, receipt.identity);
          }
        }
        return {
          method: "subscribe",
          status: "snapshot",
          cursor: barrier?.cursor ?? { epoch, sequence: 1 },
          committedEntry: barrier?.committedEntry ?? 0,
          view: { tools: [], compactions: [], inbox: [], truncated: false },
          graph: { tasks: [], truncated: false },
          receipts: disconnected && receipt !== undefined ? [receipt] : [],
        };
      }
      case "history": {
        const { query } = command.body;
        historyQueries.push(query);
        const entries = frames
          .flatMap((frame) => (frame.body.type === "entries" ? frame.body.entries : []))
          .filter(({ id }) => id > (query.after ?? 0) && id <= (query.through ?? 0));
        const entry = entries[0];
        return {
          method: "history",
          page: {
            rows: entry === undefined ? [] : [{ entry, context: "active" }],
            barrier: query.through ?? 0,
            ...(entry !== undefined && entries.length > 1 ? { next: entry.id } : {}),
          },
        };
      }
      case "submit": {
        assert.isDefined(
          subscriptionId,
          "the runtime must install the listener and barrier before dispatch",
        );
        assert.isNotEmpty([...listeners]);
        assert.isDefined(binding);
        const identity = command.body.input.identity;
        called.push(identity);
        if (loss === "absent" && called.length === 1) throw new HostError({ code: "timeout" });
        if (loss === "refusal") throw new HostError({ code: "model-unavailable" });
        receipt = {
          id: 9,
          entry: 8,
          mode: "start",
          status: "placed",
          afterEntry: 0,
          deliveryId: identity.deliveryId,
          identity,
        };
        if (loss.startsWith("wait-")) {
          const native = {
            environmentId: EnvironmentId.make("replay-environment"),
            instanceId: modelSelection.instanceId,
            runId: identity.runId,
            attemptId: identity.attemptId,
            binding,
            taskId: 19,
            signal: "t3.approval:decision",
          };
          wait = {
            ...native,
            version: 1,
            requestId: RuntimeRequestId.make("replay-wait-request"),
            waitId: piDurableWaitId(native),
            permissionRevision: epoch,
            actionFingerprint: piDurableActionFingerprint(
              "fixture-approval-call",
              "needs_approval",
            ),
            subject: "fixture-subject",
          };
          const frame = {
            kind: "feed",
            cursor: { epoch, sequence: 2 },
            committedEntry: 0,
            binding,
            subscriptionId,
            body: { type: "fixture-wait", wait },
          } as const;
          for (const listener of listeners) listener(frame);
        } else if (
          loss !== "connection" &&
          loss !== "reconnect" &&
          loss !== "host-stop" &&
          !protectedSteer
        ) {
          for (const frame of frames) publish(frame, identity);
        }
        if (loss === "reply" || loss === "connection") throw new HostError({ code: "timeout" });
        return { method: "submit", receipt };
      }
      case "submit-protected-steer": {
        const { steer, binding } = command.body;
        if (loss === "protected-steer") {
          assert.equal(command.body.modelRevision, revisedModelConfig);
        }
        assert.isUndefined(steerProof);
        assert.equal(steer.target.deliveryId, receipt?.identity.deliveryId);
        steerProof = {
          version: 1,
          kind: "admission",
          identity: steer.identity,
          binding,
          fingerprint: protectedSteerFingerprint(modelSelection.instanceId, binding, steer),
          revision: 1,
          receipt: {
            id: 10,
            identity: steer.identity,
            mode: "steer",
            status: "queued",
            afterEntry: 8,
          },
        };
        if (loss === "protected-reconnect") throw new HostError({ code: "timeout" });
        return { method: command.method, proof: steerProof };
      }
      case "submit-linked-start":
        assert.isTrue(loss.startsWith("linked-"));
        refusedLinked = command.body.input.identity;
        called.push(refusedLinked);
        throw new HostError({
          code: loss === "linked-stale-model-config" ? "stale-model-config" : "model-unavailable",
        });
      case "lookup-protected-steer":
        assert.equal(command.body.deliveryId, steerProof?.identity.deliveryId);
        assert.equal(command.body.fingerprint, steerProof?.fingerprint);
        return { method: command.method, proof: steerProof ?? null };
      case "compact": {
        assert.isDefined(command.body.maintenance);
        assert.isDefined(subscriptionId);
        called.push(command.body.maintenance.identity);
        for (const listener of listeners)
          listener({
            kind: "feed",
            subscriptionId,
            binding: command.body.binding,
            cursor: { epoch, sequence: 10 },
            committedEntry: 11,
            body: {
              type: "commit",
              receipts: [],
              children: [],
              tasks: [{ id: 12, kind: "pi.compaction", status: "completed" }],
            },
          });
        return { method: "compact", taskId: 12, afterEntry: 11 };
      }
      case "lookup-admission":
        lookedUp.push(command.body.deliveryId);
        if (loss === "connection") throw new HostError({ code: "unreachable" });
        if (command.body.deliveryId === refusedLinked?.deliveryId) {
          return { method: "lookup-admission", receipt: null };
        }
        return { method: "lookup-admission", receipt: receipt ?? null };
      case "lookup-decision":
        assert.deepEqual(command.body.wait, wait);
        if (!decisionLinkAvailable) throw new HostError({ code: "closed" });
        return {
          method: "lookup-decision",
          outcome:
            loss === "wait-closed" || loss === "wait-revoked"
              ? { kind: loss === "wait-closed" ? "closed" : "revoked" }
              : savedDecision === undefined
                ? { kind: "absent" }
                : { kind: "receipt", decision: savedDecision, outcome: "applied" },
        };
      case "deliver-decision":
        assert.deepEqual(command.body.wait, wait);
        assert.equal(command.body.authorityGeneration, controllerGeneration);
        decisionDeliveries.push(command.body.decision.decisionId);
        savedDecision = command.body.decision;
        if (loss === "wait-rotated") decisionLinkAvailable = false;
        throw new HostError({ code: "timeout" });
      case "unsubscribe":
        return { method: "unsubscribe" };
      case "release":
        return { method: "release" };
      default:
        throw new Error(`Unexpected fixture command ${command.method}`);
    }
  }
  const base = {
    instanceId: modelSelection.instanceId,
    agreement: {
      management: 1,
      data: {
        state: "compatible",
        version: (protectedSteer ? PI_DURABLE_CODING_OFFER : NATIVE_SESSION_OFFER).data[0]!,
      },
    },
    epoch,
    generation: 1,
    isClosed: () => false,
    closed: new Promise<void>(() => {}),
    onFeed(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    request: async (command) => {
      if (command.method !== "stage-tool-image" || loss !== "image")
        return execute(command) as never;
      assert.isDefined(receipt);
      await verifyImageReservation(command.body, receipt.identity.deliveryId);
      const { attachmentId } = command.body;
      return {
        method: "stage-tool-image",
        attachment: {
          type: "image",
          id: attachmentId,
          name: "fixture.png",
          mimeType: "image/png",
          sizeBytes: 24,
        },
      } as never;
    },
  } satisfies PiDurablePeer;
  const replacement: PiDurablePeer = {
    ...base,
    get generation() {
      return loss === "protected-reconnect" ? controllerGeneration + 1 : base.generation;
    },
    request: async (command) => {
      switch (command.method) {
        case "create":
        case "configure":
        case "set-model-config":
        case "stage-instructions":
        case "compact":
          throw new HostError({ code: "replacement-blocked" });
        case "submit":
          if (receipt?.deliveryId === command.body.input.identity.deliveryId) {
            return { method: "submit", receipt } as never;
          }
          throw new HostError({ code: "replacement-blocked" });
        default:
          return base.request(command);
      }
    },
  };
  const peer: PiDurablePeer = {
    ...base,
    get generation() {
      return controllerGeneration;
    },
    isClosed: () => disconnected,
    closed: closed.promise,
    request: async (command) => {
      if (disconnected) throw new HostError({ code: "closed" });
      return base.request(command);
    },
  };
  return {
    connect(expectedEpoch?: string) {
      if (expectedEpoch === undefined) return Effect.succeed(peer);
      attachments.push(expectedEpoch);
      return Effect.succeed(replacement);
    },
    finishAdmittedTurn() {
      if (receipt === undefined) throw new Error("Expected the admitted fixture turn");
      for (const frame of frames) publish(frame, receipt.identity);
    },
    placeProtectedSteer() {
      assert.isDefined(steerProof);
      assert.isDefined(binding);
      assert.isDefined(subscriptionId);
      steerProof = {
        ...steerProof,
        revision: 2,
        receipt: { ...steerProof.receipt, status: "placed", entry: 9 },
      };
      if (loss === "protected-reconnect") {
        disconnected = true;
        listeners.clear();
        closed.resolve();
        return;
      }
      for (const listener of listeners)
        listener({
          kind: "feed",
          subscriptionId,
          binding,
          cursor: { epoch, sequence: 2 },
          committedEntry: 9,
          body: { type: "commit", receipts: [steerProof.receipt], tasks: [], children: [] },
        });
    },
    disconnect() {
      disconnected = true;
      listeners.clear();
      closed.resolve();
    },
    reconnectDecisions(generation: number) {
      controllerGeneration = generation;
      decisionLinkAvailable = true;
    },
    called,
    creations,
    decisionDeliveries,
    lookedUp,
    attachments,
    historyQueries,
  };
}

const prompt = "An offline fixture prompt.";

it.effect.each([
  ["offline-text", "none"],
  ["offline-text-folded", "reply"],
  ["offline-text", "connection"],
  ["offline-text", "refusal"],
  ["offline-text", "compact"],
  ["offline-text-folded", "reconnect"],
  ["offline-text", "host-stop"],
  ["offline-text", "create-before"],
  ["offline-text", "create-after"],
  ["offline-text", "wait-reply"],
  ["offline-text", "wait-crash"],
  ["offline-text", "wait-rotated"],
  ["offline-text", "wait-closed"],
  ["offline-text", "wait-revoked"],
  ["offline-text", "absent"],
  ["offline-text", "image"],
  ["offline-text", "protected-steer"],
  ["offline-text", "protected-reconnect"],
  ["offline-text", "linked-model-unavailable"],
  ["offline-text", "linked-stale-model-config"],
] as const)("replays %s with %s through the outbox and ingestion", ([name, loss]) =>
  Effect.gen(function* () {
    const transcript = yield* readReplayFixtureTranscript(new URL(`${name}.jsonl`, workspace));
    const cwd = yield* checkpointWorkspace(name);

    const fixture = yield* materializeFixtureInput({
      scenario: name,
      driver: PI_DURABLE_DRIVER,
      modelSelection,
      fixtureInput: {
        steps: [
          { type: "message", text: prompt },
          ...(loss === "connection" || loss === "host-stop"
            ? [
                {
                  type: "queue_message" as const,
                  text: "A queued prompt.",
                  ...(loss === "host-stop"
                    ? { createdBy: "agent" as const, creationSource: "mcp" as const }
                    : {}),
                },
              ]
            : []),
          ...(loss === "compact" ? [{ type: "message" as const, text: "/compact" }] : []),
        ],
      },
    }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);

    const stageImage = yield* Deferred.make<{
      input: StageToolImage;
      effectId: string;
      ack: PromiseWithResolvers<void>;
    }>();
    const stagedImageIds: string[] = [];
    const {
      connect,
      disconnect,
      reconnectDecisions,
      called,
      creations,
      decisionDeliveries,
      lookedUp,
      attachments,
      historyQueries,
      finishAdmittedTurn,
      placeProtectedSteer,
    } = replayPeer(transcript, loss, (input, effectId) => {
      const ack = Promise.withResolvers<void>();
      Deferred.doneUnsafe(stageImage, Effect.succeed({ input, effectId, ack }));
      return ack.promise;
    });
    const execution = {
      cwd,
      environment: {},
      policy: { runtimeMode: "full-access", interactionMode: "default", fullAccessOptIn: true },
    } as const;
    let modelConfigReads = 0;
    const harness: OrchestratorV2ProviderReplayHarness = {
      driver: PI_DURABLE_DRIVER,
      decodeTranscript: (input) => Effect.succeed(input),
      makeProviderAdapterRegistryLayer: () =>
        ProviderAdapterRegistry.layerSingle({
          driver: PI_DURABLE_DRIVER,
          instanceId: modelSelection.instanceId,
          getCapabilities: () => Effect.succeed(makePiDurableSessionRuntime.capabilities),
          planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
          openSession: (input) =>
            makePiDurableSessionRuntime(input, {
              core: CoreAdapter,
              projection,
              instanceId: modelSelection.instanceId,
              peer: connect,
              resolveModel: () => ({ provider: "faux", modelId: "offline" }),
              ...(loss !== "image" && loss !== "protected-steer"
                ? {}
                : {
                    coding: {
                      updatePolicy: () => Effect.void,
                      prepareBinding: () => Effect.succeed(execution),
                      withModelConfig: (_peer, _policy, use) => {
                        modelConfigReads += 1;
                        return use(
                          loss === "protected-steer" && modelConfigReads > 1
                            ? revisedModelConfig
                            : epoch,
                          execution,
                        );
                      },
                      prepareAttachments: ({ text }) => Effect.succeed({ text, attachments: [] }),
                      stageInstructions: () => Effect.succeed(epoch),
                      stageToolImage: (peer, image) =>
                        stagePiDurableToolImage(peer, image, (attachment) =>
                          resolveAttachmentPath({ attachmentsDir: cwd, attachment }),
                        ),
                    },
                  }),
            }),
        }),
    };
    const scenario = {
      name: `${name}-${loss}`,
      transcript,
      commands: fixture.commands,
      runtimePolicyOverride: { cwd, runtimeMode: "full-access" as const },
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutboxV2;
      const worker = yield* OrchestrationEffectWorkerV2;
      const sink = yield* EventSinkV2;
      if (loss === "image") {
        const projections = yield* ProjectionStoreV2;
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            const { input, effectId, ack } = yield* Deferred.await(stageImage);
            yield* Effect.gen(function* () {
              const { attachmentId, binding, entryId, imageIndex } = input;
              assert.equal(entryId, 10);
              assert.equal(imageIndex, 0);
              const cursor = yield* sink.getPiDurableCursor(effectId, binding);
              assert.equal(cursor?.rawEntry, 8);
              const reserved = yield* projections.getProtectedAttachmentIds(
                fixture.projectionThreadIds[0]!,
                [attachmentId],
              );
              assert.deepEqual(reserved, [attachmentId]);
              stagedImageIds.push(attachmentId);
            }).pipe(
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  if (Exit.isSuccess(exit)) ack.resolve();
                  else ack.reject(exit.cause);
                }),
              ),
            );
          }),
        );
      }
      const checkpoint = (ordinal: number) =>
        orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "checkpoint.captured" &&
              event.payload.status === "ready" &&
              event.payload.appRunOrdinal === ordinal,
          ),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
      const first = yield* checkpoint(1);
      const createCut = loss === "create-before" || loss === "create-after";
      const manualReclaim = createCut || loss === "absent";
      const manualDecision = loss.startsWith("wait-") && loss !== "wait-reply";
      const capturedTerminal =
        manualReclaim || (manualDecision && loss !== "wait-rotated") || loss.startsWith("linked-")
          ? yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) => event.type === "run.updated" && event.payload.status === "waiting",
              ),
              Stream.runHead,
              Effect.forkScoped({ startImmediately: true }),
            )
          : undefined;
      const pendingWait = loss.startsWith("wait-")
        ? yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "runtime-request.updated" && event.payload.status === "pending",
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
        : undefined;
      const compacted = loss === "compact" ? yield* checkpoint(2) : undefined;
      for (const step of fixture.steps) {
        if (step.type !== "dispatch") continue;
        yield* orchestrator.dispatch(step.command);
        if (step.command.type === "message.dispatch" && step.command.text === prompt) {
          const state = yield* orchestrator.getThreadProjection(step.command.threadId);
          const effectId = `effect:${step.command.commandId}:provider-turn.start:${state.runs[0]!.id}`;
          if (
            loss === "connection" ||
            manualReclaim ||
            manualDecision ||
            loss === "protected-steer" ||
            loss.startsWith("linked-")
          ) {
            yield* worker.drain();
          } else {
            yield* outbox.awaitSettled(effectId);
          }
          if (createCut) {
            const reserved = yield* sink.getPiDurableDelivery(effectId);
            assert.isDefined(reserved);
            assert.equal(reserved.phase, "reserved");
            assert.equal(reserved.fence, "recovery");
            assert.lengthOf(called, 0);
            assert.isTrue(
              yield* sink.releasePiDurableDelivery({
                effectId,
                binding: reserved.binding,
                owner: { epoch, controllerGeneration: 1 },
                proof: { kind: "never-authorized" },
              }),
            );
            yield* worker.drain();
            assert.lengthOf(creations, 2);
            assert.deepEqual(creations[0], creations[1]);
            assert.equal((yield* outbox.get(effectId)).pipe(Option.getOrThrow).attemptCount, 2);
            yield* Fiber.join(capturedTerminal!);
            yield* worker.drain();
          }
          if (loss === "absent") {
            const lost = yield* sink.getPiDurableDelivery(effectId);
            assert.isDefined(lost?.owner);
            assert.isDefined(lost?.envelope);
            assert.equal(lost.fence, "recovery");
            assert.isFalse(
              yield* sink.releasePiDurableDelivery({
                effectId,
                binding: lost.binding,
                previousOwner: lost.owner,
                owner: lost.owner,
                proof: { kind: "absent", fingerprint: "0".repeat(64) },
              }),
            );
            assert.isTrue(
              yield* sink.releasePiDurableDelivery({
                effectId,
                binding: lost.binding,
                previousOwner: lost.owner,
                owner: lost.owner,
                proof: { kind: "absent", fingerprint: lost.envelope.fingerprint },
              }),
            );
            yield* worker.drain();
            assert.lengthOf(creations, 1);
            assert.deepEqual(called, [called[0], called[0]]);
            assert.equal((yield* outbox.get(effectId)).pipe(Option.getOrThrow).attemptCount, 2);
            yield* Fiber.join(capturedTerminal!);
            yield* worker.drain();
          }
          const delivery = yield* sink.getPiDurableDelivery(effectId);
          assert.equal(delivery?.creation?.creationId, creations[0]?.creationId);
          assert.isString(creations[0]?.creationId);
          assert.equal(delivery?.binding.storageId, creations[0]?.storageId);
          assert.equal(delivery?.attemptId, state.runs[0]!.activeAttemptId);
          assert.equal(delivery?.envelope?.input.identity.deliveryId, effectId);
          if (loss === "connection") {
            assert.equal(delivery?.phase, "may-have-sent");
            assert.equal(delivery?.fence, "recovery");
          }
          if (loss === "reconnect") disconnect();
          if (loss.startsWith("linked-")) {
            finishAdmittedTurn();
            yield* Fiber.join(capturedTerminal!);
            yield* worker.drain();
            yield* Fiber.join(first);
            const messageId = MessageId.make("linked-readiness");
            yield* orchestrator.dispatch({
              ...step.command,
              commandId: CommandId.make("linked-readiness"),
              messageId,
              dispatchMode: { type: "steer_active", targetRunId: state.runs[0]!.id },
              deliveryIntent: "steer",
            });
            yield* orchestrator.resumeQueuedRuns;
            yield* worker.drain();
            const followUp = (yield* orchestrator.getThreadProjection(
              step.command.threadId,
            )).runs.find((run) => run.userMessageId === messageId);
            assert.isDefined(followUp);
            assert.lengthOf(called, 2, `Linked run is ${followUp.status}`);
            const linkedId = called[1]!.deliveryId;
            assert.deepEqual(
              yield* sink.getPiDurableLinkedReadiness(followUp.id, followUp.activeAttemptId!),
              { effectId: linkedId, reason: "model-unavailable", revision: 1 },
            );
            assert.include(followUp, { status: "running", completedAt: null });
            const parked = yield* sink.getPiDurableDelivery(linkedId);
            assert.isDefined(parked?.owner);
            assert.isDefined(parked.envelope);
            assert.include(parked, {
              phase: "may-have-sent",
              fence: "recovery",
            });
            assert.equal(Option.getOrThrow(yield* outbox.get(linkedId)).status, "pending");
            assert.deepEqual(lookedUp, [linkedId]);
            const release = {
              effectId: linkedId,
              binding: parked.binding,
              previousOwner: parked.owner,
              owner: parked.owner,
              proof: { kind: "absent" as const, fingerprint: parked.envelope.fingerprint },
            };
            assert.isFalse(yield* sink.releasePiDurableDelivery(release));
            assert.isTrue(
              yield* sink.releasePiDurableDelivery({ ...release, verifiedReadinessRevision: 1 }),
            );
            const released = yield* sink.getPiDurableDelivery(linkedId);
            assert.include(released, { phase: "reserved", fence: null });
            assert.deepEqual(released?.envelope, parked.envelope);
            return;
          }
          if (loss === "protected-steer" || loss === "protected-reconnect") {
            const messageId = MessageId.make("protected-steer");
            const commandId = CommandId.make("protected-steer");
            const run = state.runs[0]!;
            yield* orchestrator.dispatch({
              ...step.command,
              commandId,
              messageId,
              text: "Placement is pending.",
              dispatchMode: { type: "steer_active", targetRunId: run.id },
            });
            yield* worker.drain();
            const steer = (yield* outbox.listByCommandId(commandId)).find(
              ({ request }) => request.type === "provider-turn.steer",
            );
            assert.isDefined(steer);
            const admitted = yield* sink.getPiDurableProtectedSteer(steer.id);
            const current = yield* orchestrator.getThreadProjection(step.command.threadId);
            const bound = current.providerThreads.find(
              (thread) => thread.id === run.providerThreadId,
            );
            assert.deepInclude(bound, {
              nativeThreadRef: {
                driver: PI_DURABLE_DRIVER,
                nativeId: `${delivery?.binding.storageId}#${delivery?.binding.conversationId}`,
                strength: "strong",
              },
            });
            assert.isNotNull(bound?.providerSessionId);
            assert.equal(admitted?.source.phase, "admitted");
            assert.equal(
              steer.status,
              "succeeded",
              `attempts=${steer.attemptCount} protected=${steer.protectedPiDurable} phase=${admitted?.delivery.phase} fence=${admitted?.delivery.fence}`,
            );
            assert.equal(
              (yield* sink.getPiDurableProtectedSteer(steer!.id))?.disposition,
              "queued",
            );
            const placed = yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" &&
                  event.payload.type === "user_message" &&
                  event.payload.messageId === messageId &&
                  event.payload.status === "completed",
              ),
              Stream.runHead,
              Effect.forkScoped({ startImmediately: true }),
            );
            placeProtectedSteer();
            yield* Fiber.join(placed);
            const saved = yield* sink.getPiDurableProtectedSteer(steer!.id);
            assert.equal(saved?.disposition, "placed");
            assert.equal(
              saved?.delivery.owner?.controllerGeneration,
              loss === "protected-reconnect" ? 2 : 1,
            );
            assert.deepEqual(attachments, loss === "protected-reconnect" ? [epoch] : []);
            const projection = yield* orchestrator.getThreadProjection(step.command.threadId);
            assert.lengthOf(projection.runs, 1);
            assert.equal(projection.runs[0]?.status, "running");
            assert.equal(projection.messages.find(({ id }) => id === messageId)?.runId, run.id);
            return;
          }
          if (compacted !== undefined) yield* Fiber.join(first);
        }
      }
      if (pendingWait !== undefined) {
        const parked = Option.getOrThrow(yield* Fiber.join(pendingWait)).event;
        if (parked.type !== "runtime-request.updated") throw new Error("Expected fixture wait");
        const command = {
          commandId: CommandId.make("replay-wait-answer"),
          type: "runtime-request.respond",
          threadId: parked.threadId,
          requestId: parked.payload.id,
          decision: "accept",
        } as const;
        yield* orchestrator.dispatch(command);
        const reply = yield* orchestrator.dispatch(command);
        assert.isTrue(reply.replayed);
        const responseEffectId = `effect:${command.commandId}:runtime-request.respond:${command.requestId}`;
        const saved = yield* sink.getPiDurableWait(parked.threadId, parked.payload.id);
        assert.isDefined(saved?.decision);
        assert.equal(saved.decision.responseEffectId, responseEffectId);
        const owner = { epoch, controllerGeneration: 1 };
        if (loss === "wait-crash") {
          const workerId = "decision-worker-before-crash";
          const claimed = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
          assert.equal(claimed.id, responseEffectId);
          assert.isTrue(
            yield* sink.authorizePiDurableDecision(
              {
                effectId: responseEffectId,
                workerId,
                attemptCount: claimed.attemptCount,
              },
              owner,
            ),
          );
          yield* outbox.reconcileAfterProcessLoss;
          assert.equal((yield* sink.getPiDurableDelivery(responseEffectId))?.fence, "recovery");
          const peer = yield* connect();
          const { outcome } = yield* Effect.promise(() =>
            peer.request({
              method: "lookup-decision",
              body: { wait: saved.wait, decision: saved.decision! },
            }),
          );
          assert.equal(outcome.kind, "absent");
          const release = {
            effectId: responseEffectId,
            binding: saved.wait.binding,
            previousOwner: owner,
            owner,
          };
          assert.isFalse(
            yield* sink.releasePiDurableDelivery({
              ...release,
              proof: { kind: "absent", fingerprint: "0".repeat(64) },
            }),
          );
          assert.isTrue(
            yield* sink.releasePiDurableDelivery({
              ...release,
              proof: { kind: "absent", fingerprint: saved.decision.digest },
            }),
          );
          assert.isFalse(
            yield* sink.releasePiDurableDelivery({
              ...release,
              proof: { kind: "absent", fingerprint: saved.decision.digest },
            }),
          );
          yield* orchestrator.resumeQueuedRuns;
          const sql = yield* SqlClient.SqlClient;
          assert.deepStrictEqual(
            yield* sql`
              SELECT revision, consumed_revision
              FROM orchestration_v2_pi_durable_queue_rechecks
              WHERE thread_id = ${parked.threadId}
            `,
            [{ revision: 1, consumed_revision: 1 }],
          );
        }
        if (manualDecision) yield* worker.drain();
        if (loss === "wait-rotated") {
          assert.equal((yield* sink.getPiDurableDelivery(responseEffectId))?.fence, "recovery");
          const sql = yield* SqlClient.SqlClient;
          reconnectDecisions(2);
          yield* sql`UPDATE orchestration_v2_pi_durable_deliveries SET controller_generation = 2 WHERE effect_id = ${saved.runEffectId}`;
          const capability = parked.payload.responseCapability;
          if (capability.type !== "live") throw new Error("Expected live capability");
          const sessions = yield* ProviderSessionManagerV2;
          const session = Option.getOrThrow(yield* sessions.get(capability.providerSessionId));
          assert.isDefined(session.deliverPiDurableDecision);
          const proof = yield* session.deliverPiDurableDecision({
            wait: saved.wait,
            decision: saved.decision,
            authorize: () => Effect.die("A recorded receipt must not require a send grant"),
          });
          assert.equal(proof.owner.controllerGeneration, 2);
          assert.equal(proof.outcome.kind, "receipt");
          if (proof.outcome.kind !== "receipt") throw new Error("Expected the lost receipt");
          const settlement = {
            owner: proof.owner,
            decision: saved.decision,
            outcome: proof.outcome,
          };
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                sink.settlePiDurableDecision({
                  ...settlement,
                  outcome: {
                    ...proof.outcome,
                    decision: { ...saved.decision, digest: "0".repeat(64) },
                  },
                }),
              ),
            ),
          );
          assert.isTrue(yield* sink.settlePiDurableDecision(settlement));
          assert.isFalse(yield* sink.settlePiDurableDecision(settlement));
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(sink.settlePiDurableDecision({ ...settlement, owner })),
            ),
          );
          assert.deepEqual(decisionDeliveries, [saved.decision.decisionId]);
          assert.equal(Option.getOrThrow(yield* outbox.get(responseEffectId)).status, "succeeded");
          return;
        }
        if (!manualDecision) yield* outbox.awaitSettled(responseEffectId);
        assert.deepEqual(
          decisionDeliveries,
          loss === "wait-closed" || loss === "wait-revoked" ? [] : [saved.decision.decisionId],
        );
        assert.equal((yield* sink.getPiDurableDelivery(responseEffectId))?.phase, "terminal");
        const reconciled = yield* sink.getPiDurableWait(parked.threadId, parked.payload.id);
        assert.equal(
          reconciled?.outcome?.kind,
          loss === "wait-closed" ? "closed" : loss === "wait-revoked" ? "revoked" : "receipt",
        );
        finishAdmittedTurn();
        if (manualDecision) {
          yield* Fiber.join(capturedTerminal!);
          yield* worker.drain();
        }
      }
      if (loss === "host-stop") {
        const threadId = fixture.projectionThreadIds[0]!;
        const instanceId = modelSelection.instanceId;
        const otherInstanceId = ProviderInstanceId.make("codex");
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [instanceId]: { driver: PI_DURABLE_DRIVER, enabled: false },
            [otherInstanceId]: { driver: ProviderDriverKind.make("codex") },
          },
        };
        const host = {
          instanceId,
          epoch,
          offer: NATIVE_SESSION_OFFER,
          runtime: {
            pin: { id: "fixture", digest: "a".repeat(64) },
            piDurableVersion: "1.6.0",
            storage: { format: 2, writer: "1.6.0" },
          },
          phase: "running" as const,
          work: { active: 1, parked: 0, background: 0 },
          controllerAttached: true,
        };
        const alreadyStopped = yield* Deferred.make<void>();
        const managementLayer = PiDurableProviderManagement.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed(settings),
                withSettingsSnapshot: (use) => use(settings),
                managedPolicy: undefined,
              }),
              Layer.mock(PiDurableHostLifecycle.PiDurableHostLifecycle)({
                status: () =>
                  Deferred.isDone(alreadyStopped).pipe(
                    Effect.map((done) =>
                      done
                        ? undefined
                        : {
                            status: host,
                            agreement: {
                              management: 1,
                              data: { state: "compatible", version: NATIVE_SESSION_OFFER.data[0]! },
                            },
                          },
                    ),
                  ),
                stop: () =>
                  Effect.gen(function* () {
                    const state = yield* orchestrator
                      .getThreadProjection(threadId)
                      .pipe(Effect.orDie);
                    assert.deepEqual(
                      state.runs.map((run) => run.status),
                      ["running", "queued"],
                    );
                    assert.isTrue(state.runs[1]?.queueHeld);
                    finishAdmittedTurn();
                    yield* Fiber.join(first).pipe(Effect.orDie);
                    yield* Deferred.succeed(alreadyStopped, undefined);
                    return {
                      state: "accepted" as const,
                      holdQueue: true,
                      status: { ...host, phase: "stopping" as const },
                    };
                  }),
              }),
            ),
          ),
        );
        const service = yield* PiDurableProviderManagement.PiDurableProviderManagement.pipe(
          Effect.provide(managementLayer),
        );
        const input = { instanceId, expectedEpoch: epoch };
        assert.equal(
          (yield* Effect.flip(
            service.stop({
              ...input,
              expectedEpoch: "94184713-3664-4f01-8889-a4576eb7acd1",
            }),
          )).reason,
          "stale-epoch",
        );
        assert.equal(
          (yield* Effect.flip(service.stop({ ...input, instanceId: otherInstanceId }))).reason,
          "provider-mismatch",
        );
        assert.equal((yield* service.stop(input)).host.phase, "stopping");
        assert.equal((yield* service.stop(input)).host.phase, "stopped");
        const queuedMessage = fixture.commands.find(
          (command) => command.type === "message.dispatch" && command.createdBy === "agent",
        );
        if (queuedMessage?.type !== "message.dispatch") throw new Error("Expected agent prompt");
        yield* orchestrator.dispatch({
          ...queuedMessage,
          commandId: CommandId.make("after-host-stop"),
          messageId: MessageId.make("after-host-stop"),
          text: "Another agent prompt after Stop.",
        });
        const state = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          state.runs.map((run) => [run.status, run.queueHeld === true]),
          [
            ["completed", false],
            ["queued", true],
            ["queued", true],
          ],
        );
        assert.lengthOf(called, 1);
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume-after-host-stop"),
          threadId,
        });
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(resumed.runs[1]?.queueHeld === true);
        assert.notEqual(resumed.runs[1]?.status, "queued");
        return;
      }
      if (compacted !== undefined) yield* Fiber.join(compacted);
      else if (loss !== "connection" && loss !== "refusal") yield* Fiber.join(first);
      const result = yield* orchestrator.getThreadProjection(fixture.projectionThreadIds[0]!);
      assert.lengthOf(called, loss === "compact" || loss === "absent" ? 2 : 1);
      assert.include(called[0]!.deliveryId, "provider-turn.start");
      if (loss === "connection") {
        assert.deepEqual(
          result.runs.map((run) => run.status),
          ["running", "queued"],
        );
        assert.isEmpty(result.providerTurns);
        assert.deepEqual(lookedUp, [called[0]!.deliveryId]);
        return;
      }
      if (loss === "refusal") {
        assert.deepEqual(
          result.runs.map((run) => run.status),
          ["failed"],
        );
        assert.isEmpty(lookedUp);
        return;
      }
      assert.deepEqual(
        result.runs.map((run) => run.status),
        loss === "compact" ? ["completed", "completed"] : ["completed"],
      );
      assert.deepEqual(
        result.messages.map((message) => message.text),
        loss === "compact"
          ? [prompt, "A committed offline answer.", "/compact"]
          : [prompt, "A committed offline answer."],
      );
      if (loss === "compact") {
        assert.isTrue(
          result.turnItems.some(
            (item) =>
              item.type === "compaction" &&
              item.status === "completed" &&
              item.summary === undefined,
          ),
        );
      }
      assert.lengthOf(result.providerTurns, loss === "compact" ? 2 : 1);
      assert.equal(result.providerTurns[0]!.status, "completed");
      if (loss === "none") {
        const effectId = called[0]!.deliveryId;
        const delivery = yield* sink.getPiDurableDelivery(effectId);
        assert.isDefined(delivery);
        assert.deepInclude(yield* sink.getPiDurableCursor(effectId, delivery.binding), {
          token: "terminal",
          nativeCursor: { epoch, sequence: 9 },
          revision: 9,
        });
      }
      if (loss === "image") {
        const read = result.turnItems.find(
          (item) => item.type === "dynamic_tool" && item.toolName === "read",
        );
        if (read?.type !== "dynamic_tool") throw new Error("Expected a staged tool result");
        assert.lengthOf(stagedImageIds, 1);
        const { attachments } = yield* decodeToolAttachments(read.output);
        assert.deepEqual(
          attachments.map(({ id }) => id),
          stagedImageIds,
        );
      }
      if (loss === "reconnect") {
        assert.deepEqual(attachments, [epoch]);
        assert.deepEqual(historyQueries, [
          { order: "ascending", after: 0, through: 11 },
          { order: "ascending", after: 8, through: 11 },
        ]);
        assert.include(result.providerTurns[0]!.turnTokenUsage, {
          inputTokens: 8,
          outputTokens: 7,
        });
      }
      assert.isTrue(
        result.checkpoints.some(
          (checkpoint) => checkpoint.appRunOrdinal === 1 && checkpoint.status === "ready",
        ),
      );
      assert.deepEqual(
        lookedUp,
        loss === "reply" || loss === "absent" || loss === "image" ? [called[0]!.deliveryId] : [],
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          SqlitePersistence.layerMemory,
          layerProviderReplay(scenario, harness, {
            runEffectWorker:
              loss !== "connection" &&
              loss !== "create-before" &&
              loss !== "create-after" &&
              loss !== "absent" &&
              loss !== "protected-steer" &&
              !loss.startsWith("linked-") &&
              !(loss.startsWith("wait-") && loss !== "wait-reply"),
          }),
        ),
      ),
      provideDeterministicTestRuntime,
    );
  }).pipe(Effect.scoped),
);
