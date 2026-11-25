import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  ThreadId,
  type PreviewAutomationRequest,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import { layerSnapshot, layerStandard } from "../../mcp/toolkits/preview/handlers.ts";
import {
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "../../mcp/toolkits/preview/tools.ts";
import * as PreviewControlsHandlers from "../../mcp/toolkits/previewControls/handlers.ts";
import { PreviewControlsToolkit } from "../../mcp/toolkits/previewControls/tools.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Preview from "../Manager.ts";
import {
  MOCK_TOKEN,
  type MockHostBridge,
  type MockReply,
  startMockHostBridge,
} from "./HostBridgeClient.testkit.ts";
import { WsurfPreviewAdapter } from "./WsurfPreviewAdapter.ts";
import * as WsurfPreviewHost from "./WsurfPreviewHost.ts";

const environmentId = EnvironmentId.make("environment-wsurf");
const threadId = ThreadId.make("thread-wsurf");
const TAB = "7C9A2F4E-1B2D-4C3E-9F00-0A1B2C3D4E5F";
const WINDOW = "0D3E6B1A-9C8F-4E7D-B6A5-112233445566";
const WINDOW_TOKEN = "window-token-never-shown";
const CAPABILITIES = { pointer: true, backgroundPointer: true, engines: ["chromium", "webkit"] };

const opened = (): MockReply => ({
  result: {
    windowId: WINDOW,
    tabId: TAB,
    threadId,
    generation: 1,
    owner: "agent",
    engine: "chromium",
    url: "http://localhost:3000/",
    title: "App",
    windowToken: WINDOW_TOKEN,
    backend: "wsurf-micro",
    mcpAllowed: true,
    capabilities: CAPABILITIES,
  },
});

const statusReply = (owner: string, generation: number): { result: Record<string, unknown> } => ({
  result: {
    windowId: WINDOW,
    tabId: TAB,
    threadId,
    url: "http://localhost:3000/",
    title: "App",
    loading: false,
    owner,
    generation,
    engine: "chromium",
    viewport: { width: 1280, height: 800 },
    mcpAllowed: true,
    capabilities: CAPABILITIES,
  },
});

const withBridge = <A, E, R>(
  use: (bridge: MockHostBridge) => Effect.Effect<A, E, R>,
  options: { readonly token?: string } = {},
) =>
  Effect.acquireRelease(
    Effect.promise(() => startMockHostBridge(options)),
    (bridge) => Effect.promise(() => bridge.close()),
  ).pipe(Effect.flatMap(use));

const layerFor = (
  wsurfPreviewHost: {
    enabled: boolean;
    socketPath: string;
    pairingToken: string;
    access?: "control" | "development" | "developer";
  },
  capabilities: ReadonlyArray<"preview"> = ["preview"],
) =>
  WsurfPreviewHost.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        PreviewAutomationBroker.layer,
        ServerSettings.ServerSettingsService.layerTest({ wsurfPreviewHost }),
        Layer.mock(SecretResolver.SecretResolver)({}),
        Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(environmentId) }),
      ),
    ),
    Layer.provideMerge(liveThreadsLayer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-wsurf-preview-" })),
    Layer.provideMerge(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider-session-1",
        thread: {
          threadId,
          providerSessionId: "provider-session-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(capabilities),
        issuedAt: 1,
      }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

type ToolName =
  | Parameters<Effect.Success<typeof PreviewStandardToolkit>["handle"]>[0]
  | "preview_snapshot";

const lastResult = <E1, R1, E2, R2>(
  handled: Effect.Effect<Stream.Stream<{ readonly result: unknown }, E1, R1>, E2, R2>,
) =>
  handled.pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((results) => results.at(-1)?.result as Record<string, unknown>),
    // Tool failures come back as the error, so a test can assert on what the agent reads.
    Effect.catch((error) => Effect.succeed(error as unknown as Record<string, unknown>)),
  );

const callTool = Effect.fn(function* (name: ToolName, input: Record<string, unknown>) {
  if (name === "preview_snapshot") {
    const toolkit = yield* PreviewSnapshotToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerSnapshot)),
    );
    return yield* lastResult(toolkit.handle(name, input as never));
  }
  const toolkit = yield* PreviewStandardToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
  );
  return yield* lastResult(toolkit.handle(name, input as never));
});

/** Queues WSurf's replies for exactly this tool call; follow-up status reads get `{}`. */
const step = (bridge: MockHostBridge, replies: ReadonlyArray<MockReply>) =>
  Effect.fn(function* (name: ToolName, input: Record<string, unknown>) {
    const before = bridge.requests.length;
    bridge.reply(...replies);
    const result = yield* callTool(name, input);
    return { result, sent: bridge.requests.slice(before) };
  });

/** Events and replies share the socket, so any answered request means earlier events arrived. */
const processedEvents = Effect.fn(function* (bridge: MockHostBridge) {
  bridge.reply({ result: { tabs: [] } });
  yield* (yield* WsurfPreviewHost.WsurfPreviewHost).ownsTab(threadId, "event-barrier");
});

const invokeParams = (sent: ReadonlyArray<{ readonly op: string; readonly params: unknown }>) =>
  sent.map(({ op, params }) => ({ op, params }));

const ACTIONS: ReadonlyArray<{
  readonly tool: ToolName;
  readonly input: Record<string, unknown>;
  readonly reply: Record<string, unknown>;
  readonly operation: string;
  readonly params: Record<string, unknown>;
  readonly expected?: Record<string, unknown>;
}> = [
  {
    tool: "preview_act",
    input: { action: "click", locator: "aria-ref=e3" },
    reply: { ok: true, action: "click", tabId: TAB, generation: 1 },
    operation: "act",
    params: { action: "click", locator: "aria-ref=e3" },
  },
  {
    tool: "preview_act",
    input: { action: "type", locator: "e4", text: "hello" },
    reply: { ok: true, tabId: TAB, generation: 1 },
    operation: "act",
    params: { action: "type", locator: "e4", text: "hello" },
  },
  {
    tool: "preview_act",
    input: { action: "press", key: "Enter", modifiers: ["Shift"] },
    reply: { ok: true, tabId: TAB, generation: 1 },
    operation: "act",
    params: { action: "press", key: "Enter", modifiers: ["Shift"] },
  },
  {
    tool: "preview_act",
    input: { action: "scroll", deltaY: 400 },
    reply: { ok: true, tabId: TAB, generation: 1 },
    operation: "act",
    params: { action: "scroll", deltaY: 400 },
  },
  {
    tool: "preview_act",
    input: { action: "hover", selector: "#menu" },
    reply: { ok: true, tabId: TAB, generation: 1 },
    operation: "act",
    params: { action: "hover", selector: "#menu" },
  },
  {
    tool: "preview_act",
    input: { action: "select", locator: "e9", values: ["dark"] },
    reply: { ok: true, tabId: TAB, generation: 1 },
    operation: "act",
    params: { action: "select", locator: "e9", option: "dark" },
  },
  {
    tool: "preview_act",
    input: { action: "drag", source: "e1", target: "e2" },
    reply: { ok: true, tabId: TAB, generation: 1 },
    operation: "act",
    params: { action: "drag", source: "e1", target: "e2" },
  },
  {
    tool: "preview_evaluate",
    input: { expression: "document.title" },
    reply: { tabId: TAB, value: "App", type: "string", untrusted: true },
    operation: "evaluate",
    params: { expression: "document.title" },
    expected: { value: "App" },
  },
  {
    tool: "preview_wait_for",
    input: { text: "Saved", timeoutMs: 2000 },
    reply: { matched: true, tabId: TAB, generation: 1 },
    operation: "wait_for",
    params: { text: "Saved", timeoutMs: 2000 },
  },
  {
    tool: "preview_resize",
    input: { mode: "freeform", width: 800, height: 600 },
    reply: { tabId: TAB, width: 800, height: 600, generation: 1 },
    operation: "resize",
    params: { width: 800, height: 600 },
    expected: {
      tabId: TAB,
      setting: { _tag: "freeform", width: 800, height: 600 },
      viewport: { width: 800, height: 600 },
    },
  },
  {
    tool: "preview_set_appearance",
    input: { colorScheme: "dark" },
    reply: { tabId: TAB, colorScheme: "dark", generation: 1 },
    operation: "set_appearance",
    params: { colorScheme: "dark" },
    expected: { tabId: TAB, colorScheme: "dark" },
  },
];

describe("WsurfPreviewHost", () => {
  it.live("serves every preview tool from the Agent Micro Window and advertises the backend", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        const open = yield* step(bridge, [opened()])("preview_open", {
          url: "http://localhost:3000",
          open: false,
        });
        expect(open.result).toEqual({
          available: true,
          visible: true,
          tabId: TAB,
          url: "http://localhost:3000/",
          title: "App",
          loading: false,
          control: { owner: "agent", ownedByCaller: true, generation: 1 },
          dialog: null,
          backend: "wsurf-micro",
          mcpAllowed: true,
          capabilities: {
            pointer: true,
            backgroundPointer: true,
            vaultLoginPrompt: true,
            engines: ["chromium", "webkit"],
          },
        });
        expect(JSON.stringify(open.result)).not.toContain(WINDOW_TOKEN);
        expect(invokeParams(open.sent)).toEqual([
          {
            op: "invokePreview",
            params: {
              threadId,
              operation: "open",
              params: {
                url: "http://localhost:3000",
                open: false,
                reuseExistingTab: true,
                access: "control",
              },
            },
          },
        ]);

        const status = yield* step(bridge, [statusReply("agent", 1)])("preview_status", {});
        expect(status.result).toMatchObject({
          tabId: TAB,
          viewport: { width: 1280, height: 800 },
          backend: "wsurf-micro",
          mcpAllowed: true,
        });

        for (const entry of ACTIONS) {
          const { result, sent } = yield* step(bridge, [{ result: entry.reply }])(
            entry.tool,
            entry.input,
          );
          expect(sent[0]).toMatchObject({
            op: "invokePreview",
            params: {
              threadId,
              tabId: TAB,
              expectedGeneration: 1,
              operation: entry.operation,
              params: entry.params,
            },
          });
          if (entry.expected) expect(result).toMatchObject(entry.expected);
        }

        const snapshot = yield* step(bridge, [
          {
            result: {
              tabId: TAB,
              url: "http://localhost:3000/",
              title: "App",
              page: "Hello from WSurf",
              accessibilityTree: '- button "Save" [ref=e3]',
              viewport: { width: 1280, height: 800 },
              generation: 1,
            },
          },
        ])("preview_snapshot", {});
        expect(snapshot.sent[0]?.params).toEqual({
          threadId,
          tabId: TAB,
          operation: "snapshot",
          params: { includeImage: false },
        });
        expect(snapshot.result).toMatchObject({
          url: "http://localhost:3000/",
          visibleText: "Hello from WSurf",
          accessibilityTree: '- button "Save" [ref=e3]',
          screenshot: { width: 1280, height: 800 },
        });

        for (const [tool, input, operation, params] of [
          [
            "preview_navigate",
            { url: "https://example.com" },
            "navigate",
            { url: "https://example.com" },
          ],
          ["preview_dialog", { accept: true }, "dialog", { accept: true }],
        ] as const) {
          const { result, sent } = yield* step(bridge, [
            { result: { tabId: TAB, generation: 1 } },
            statusReply("agent", 1),
          ])(tool, input);
          // preview_dialog adds its own background status read after these two.
          expect(invokeParams(sent).slice(0, 2)).toEqual([
            {
              op: "invokePreview",
              params: { threadId, tabId: TAB, expectedGeneration: 1, operation, params },
            },
            {
              op: "invokePreview",
              params: { threadId, tabId: TAB, operation: "status", params: {} },
            },
          ]);
          expect(result).toMatchObject({ tabId: TAB, backend: "wsurf-micro", title: "App" });
        }

        const unsupported = yield* step(bridge, [])("preview_act", {
          action: "click",
          x: 10,
          y: 20,
        });
        expect(unsupported.sent).toEqual([]);
        expect(String(unsupported.result.message)).toContain("needs a locator or selector");

        // A WSurf tab is not in the preview manager; t3_preview_close still reaches WSurf.
        const before = bridge.requests.length;
        bridge.reply({ result: { closed: true, windowClosed: true } });
        const layerManager = Layer.mock(Preview.PreviewManager)({
          list: () => Effect.succeed({ sessions: [], serverEpoch: "epoch-1", revision: 0 }),
        });
        const controls = yield* PreviewControlsToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
              Layer.provide(layerManager),
            ),
          ),
        );
        const closed = yield* controls
          .handle("t3_preview_close", { tabId: PreviewTabId.make(TAB) })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerManager));
        expect(closed.at(-1)?.result).toEqual({});
        expect(invokeParams(bridge.requests.slice(before))).toEqual([
          {
            op: "invokePreview",
            params: { threadId, tabId: TAB, operation: "close", params: {} },
          },
        ]);
        expect(yield* (yield* WsurfPreviewHost.WsurfPreviewHost).ownsTab(threadId, TAB)).toBe(
          false,
        );
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("follows Take Over, Hand Back and window closes from WSurf", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        yield* step(bridge, [opened()])("preview_open", {});

        bridge.push("ownerChanged", {
          windowId: WINDOW,
          tabId: TAB,
          threadId,
          owner: "human",
          generation: 2,
        });
        // Events and replies share the socket, so this read sees the Take Over first.
        const taken = yield* step(bridge, [statusReply("human", 2)])("preview_status", {});
        expect(taken.result.control).toEqual({
          owner: "human",
          ownedByCaller: false,
          generation: 2,
        });
        const blocked = yield* step(bridge, [])("preview_act", { action: "click", locator: "e3" });
        expect(blocked.sent).toEqual([]);
        expect(blocked.result).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });

        bridge.push("ownerChanged", {
          windowId: WINDOW,
          tabId: TAB,
          threadId,
          owner: "agent",
          generation: 3,
        });
        yield* processedEvents(bridge);
        // The agent last saw generation 2, so WSurf refuses its old refs once.
        const stale = yield* step(bridge, [
          {
            error: {
              code: "staleGeneration",
              message: "Tab generation 3 does not match expected 2.",
            },
          },
        ])("preview_act", { action: "click", locator: "e3" });
        expect(stale.sent[0]?.params).toMatchObject({ expectedGeneration: 2, operation: "act" });
        expect(stale.result).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "interrupted",
        });
        yield* step(bridge, [{ result: { tabId: TAB, page: "", generation: 3, viewport: {} } }])(
          "preview_snapshot",
          {},
        );
        const resumed = yield* step(bridge, [{ result: { ok: true, tabId: TAB, generation: 3 } }])(
          "preview_act",
          { action: "click", locator: "e3" },
        );
        expect(resumed.sent[0]?.params).toMatchObject({ expectedGeneration: 3 });

        const refused = yield* step(bridge, [
          { error: { code: "humanControl", message: "Tab is under human control." } },
        ])("preview_act", { action: "click", locator: "e3" });
        expect(refused.result).toMatchObject({ reason: "humanControl" });

        bridge.push("windowClosed", { windowId: WINDOW, threadId });
        const gone = {
          error: { code: "notFound", message: "No active Agent Micro Window for thread." },
        };
        // The remembered tab is gone, so status asks again for the thread's window, then reports none.
        const closed = yield* step(bridge, [gone, gone])("preview_status", {});
        expect(closed.result).toMatchObject({ tabId: null, backend: "wsurf-micro" });
        expect(invokeParams(closed.sent)).toEqual([
          {
            op: "invokePreview",
            params: { threadId, tabId: TAB, operation: "status", params: {} },
          },
          { op: "invokePreview", params: { threadId, operation: "status", params: {} } },
        ]);
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("closes the thread's window on teardown and leaves a taken-over window alone", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        const host = yield* WsurfPreviewHost.WsurfPreviewHost;
        bridge.reply(
          { result: { closed: true } },
          { error: { code: "notFound", message: "No matching Agent Micro Window found." } },
          { error: { code: "humanControl", message: "Window is under user control." } },
        );
        yield* host.closeThread(threadId);
        yield* host.closeThread(threadId);
        yield* host.closeThread(threadId);
        expect(invokeParams(bridge.requests)).toEqual(
          Array.from({ length: 3 }, () => ({ op: "closeAgentWindow", params: { threadId } })),
        );
        // Anything else may pass, so cleanup fails and runs again.
        bridge.reply({ error: { code: "internalError", message: "Could not close." } });
        const transient = yield* host.closeThread(threadId).pipe(Effect.flip);
        expect(transient.code).toBe("internalError");
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("still closes a thread's window after WSurf is turned off", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        yield* (yield* WsurfPreviewHost.WsurfPreviewHost).closeThread(threadId);
        expect(invokeParams(bridge.requests)).toEqual([
          { op: "closeAgentWindow", params: { threadId } },
        ]);
      }).pipe(
        Effect.provide(
          layerFor({ enabled: false, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("loads a URL into the named tab instead of the window's active tab", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        yield* step(bridge, [opened()])("preview_open", {});
        const other = "11111111-2222-4333-8444-555555555555";
        const reopened = yield* step(bridge, [
          { result: { tabId: other, generation: 1 } },
          { result: { ...statusReply("agent", 1).result, tabId: other } },
        ])("preview_open", { tabId: other, url: "http://localhost:3000/b" });
        expect(invokeParams(reopened.sent)).toEqual([
          {
            op: "invokePreview",
            params: {
              threadId,
              tabId: other,
              expectedGeneration: 1,
              operation: "navigate",
              params: { url: "http://localhost:3000/b" },
            },
          },
          {
            op: "invokePreview",
            params: { threadId, tabId: other, operation: "status", params: {} },
          },
        ]);
        expect(reopened.result).toMatchObject({ tabId: other });
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("asks WSurf for the access tier chosen in Settings", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        const open = yield* step(bridge, [opened()])("preview_open", {});
        expect(open.sent[0]?.params).toMatchObject({ params: { access: "developer" } });
        const forbidden = yield* step(bridge, [
          { error: { code: "forbidden", message: "Assistant access is off for this website." } },
        ])("preview_evaluate", { expression: "1" });
        expect(String(forbidden.result.message)).toContain("WSurf access tier in T3 Settings");
      }).pipe(
        Effect.provide(
          layerFor({
            enabled: true,
            socketPath: bridge.socketPath,
            pairingToken: MOCK_TOKEN,
            access: "developer",
          }),
        ),
      ),
    ),
  );

  it.live("keeps the agent's generation guard across reconnects and background reads", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        yield* step(bridge, [opened()])("preview_open", {});
        // WSurf keeps its windows when the bridge drops, so T3 keeps what the agent last saw.
        const dropped = yield* step(bridge, [{ drop: true }])("preview_status", {});
        expect(dropped).toMatchObject({ result: { _tag: "PreviewAutomationExecutionError" } });
        // The activity-icon status read sees a newer generation the agent never looked at.
        const acted = yield* step(bridge, [
          { result: { ok: true, tabId: TAB, generation: 1 } },
          statusReply("agent", 3),
        ])("preview_act", { action: "click", locator: "e3" });
        expect(bridge.hellos).toHaveLength(2);
        expect(acted.sent[0]?.params).toMatchObject({ expectedGeneration: 1 });
        expect(acted.sent[1]?.params).toMatchObject({ operation: "status" });
        const next = yield* step(bridge, [
          { error: { code: "staleGeneration", message: "Tab generation 3 does not match." } },
        ])("preview_act", { action: "click", locator: "e3" });
        expect(next.sent[0]?.params).toMatchObject({ expectedGeneration: 1 });
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("does not let an older reply undo a newer Take Over", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        yield* step(bridge, [opened()])("preview_open", {});
        bridge.push("ownerChanged", {
          windowId: WINDOW,
          tabId: TAB,
          threadId,
          owner: "human",
          generation: 2,
        });
        const late = yield* step(bridge, [statusReply("agent", 1)])("preview_status", {});
        expect(late.result.control).toEqual({
          owner: "human",
          ownedByCaller: false,
          generation: 2,
        });
        const blocked = yield* step(bridge, [])("preview_act", { action: "click", locator: "e3" });
        expect(blocked.sent).toEqual([]);
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live(
    "reports pending dialogs, refuses combined waits, and keeps a missing named tab an error",
    () =>
      withBridge((bridge) =>
        Effect.gen(function* () {
          yield* step(bridge, [opened()])("preview_open", {});
          const prompted = yield* step(bridge, [
            {
              result: {
                ...statusReply("agent", 1).result,
                pendingDialog: { dialogID: "d1", type: "prompt", message: "Name?" },
              },
            },
          ])("preview_status", {});
          expect(prompted.result.dialog).toEqual({
            type: "prompt",
            message: "Name?",
            defaultValue: "",
          });
          const combined = yield* step(bridge, [])("preview_wait_for", {
            urlIncludes: "/done",
            text: "Saved",
          });
          expect(combined.sent).toEqual([]);
          expect(String(combined.result.message)).toContain("one condition at a time");
          const missing = "99999999-2222-4333-8444-555555555555";
          const named = yield* step(bridge, [
            { error: { code: "notFound", message: "Tab not found." } },
          ])("preview_status", { tabId: missing });
          expect(named.result).toMatchObject({ _tag: "PreviewAutomationTabNotFoundError" });
          expect(named.sent).toHaveLength(1);
          expect(yield* (yield* WsurfPreviewHost.WsurfPreviewHost).ownsTab(threadId, TAB)).toBe(
            true,
          );
        }).pipe(
          Effect.provide(
            layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
          ),
        ),
      ),
  );

  it.live("finds a WSurf tab T3 has not seen yet before closing it", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        const host = yield* WsurfPreviewHost.WsurfPreviewHost;
        bridge.reply({
          result: {
            tabs: [
              {
                tabId: TAB,
                windowId: WINDOW,
                threadId,
                owner: "agent",
                generation: 4,
                active: true,
              },
            ],
          },
        });
        expect(yield* host.ownsTab(threadId, TAB)).toBe(true);
        expect(yield* host.ownsTab(threadId, "not-a-wsurf-tab")).toBe(false);
        expect(invokeParams(bridge.requests).map(({ op }) => op)).toEqual(["listTabs", "listTabs"]);
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("never opens the old socket when settings change while the token is read", () =>
    withBridge((bridge) =>
      Effect.promise(async () => {
        let release: (config: {
          socketPath: string;
          token: string;
          access: "control";
        }) => void = () => {};
        const adapter = new WsurfPreviewAdapter({
          config: () =>
            new Promise((resolve) => {
              release = resolve;
            }),
        });
        const pending = adapter.handle({
          requestId: "r1",
          threadId,
          operation: "status",
          input: {},
          timeoutMs: 1_000,
        });
        adapter.reset();
        release({ socketPath: bridge.socketPath, token: MOCK_TOKEN, access: "control" });
        expect(await pending).toMatchObject({ ok: false, error: { _tag: "WsurfUnavailable" } });
        expect(bridge.hellos).toEqual([]);
      }),
    ),
  );

  it.live("counts only what the agent was shown as its last look", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        const unseen = yield* step(bridge, [])("preview_act", { action: "click", locator: "e3" });
        expect(unseen.sent).toEqual([]);
        expect(unseen.result).toMatchObject({ reason: "interrupted" });

        yield* step(bridge, [opened()])("preview_open", {});
        for (const [owner, generation] of [
          ["human", 2],
          ["agent", 3],
        ] as const) {
          bridge.push("ownerChanged", {
            windowId: WINDOW,
            tabId: TAB,
            threadId,
            owner,
            generation,
          });
        }
        yield* processedEvents(bridge);
        // A snapshot taken before the handoff shows generation-1 refs.
        yield* step(bridge, [{ result: { tabId: TAB, page: "", generation: 1, viewport: {} } }])(
          "preview_snapshot",
          {},
        );
        // preview_open with a port target reads the named tab internally before navigating.
        const portOpen = yield* step(bridge, [
          statusReply("agent", 3),
          { result: { tabId: TAB, generation: 3 } },
        ])("preview_open", {
          tabId: TAB,
          target: { kind: "environment-port", port: 3000 },
        });
        expect(portOpen.sent[1]?.params).toMatchObject({
          operation: "navigate",
          expectedGeneration: 1,
        });
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("keeps a closed window closed and reports an applied navigation", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        yield* step(bridge, [opened()])("preview_open", {});
        const navigated = yield* step(bridge, [
          { result: { tabId: TAB, url: "https://example.com/", generation: 1 } },
          { drop: true },
        ])("preview_navigate", { url: "https://example.com" });
        expect(navigated.result).toMatchObject({ tabId: TAB, url: "https://example.com/" });

        const shown = yield* step(bridge, [])("preview_open", { tabId: TAB, open: true });
        expect(shown.sent).toEqual([]);
        expect(String(shown.result.message)).toContain("Omit tabId to show it");

        bridge.push("windowClosed", { windowId: WINDOW, threadId });
        // A status answered before the close must not bring the window back.
        yield* step(bridge, [statusReply("agent", 1)])("preview_status", {});
        const after = yield* step(bridge, [])("preview_act", { action: "click", locator: "e3" });
        expect(after.sent).toEqual([]);
        bridge.reply({ result: { tabs: [] } });
        expect(yield* (yield* WsurfPreviewHost.WsurfPreviewHost).ownsTab(threadId, TAB)).toBe(
          false,
        );
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("sends a close for a tab it cannot look up to WSurf instead of reporting success", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        bridge.reply({ drop: true });
        expect(yield* (yield* WsurfPreviewHost.WsurfPreviewHost).ownsTab(threadId, TAB)).toBe(true);
      }).pipe(
        Effect.provide(
          layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
        ),
      ),
    ),
  );

  it.live("reports an unpaired WSurf without falling back to another host", () =>
    withBridge(
      (bridge) =>
        Effect.gen(function* () {
          const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
          const otherHost: PreviewAutomationRequest[] = [];
          const events = yield* broker.connect(
            { clientId: SERVER_BROWSER_AUTOMATION_CLIENT_ID, environmentId },
            { preferred: true },
          );
          yield* Stream.runForEach(events, (event) =>
            Effect.sync(() => {
              if (event.type === "request") otherHost.push(event.request);
            }),
          ).pipe(Effect.forkScoped);
          const unpaired = yield* callTool("preview_status", {});
          expect(unpaired).toMatchObject({ _tag: "PreviewAutomationExecutionError" });
          expect(String(unpaired.message)).toContain("WSurf rejected the pairing token.");
          expect(JSON.stringify(unpaired)).not.toContain(MOCK_TOKEN);
          expect(otherHost).toEqual([]);
          expect(bridge.requests).toEqual([]);
        }).pipe(
          Effect.provide(
            layerFor({ enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
          ),
        ),
      { token: "a-different-paired-token-0000" },
    ),
  );

  it.live("never reaches WSurf when Agent browser access is off or WSurf is not selected", () =>
    withBridge((bridge) =>
      Effect.gen(function* () {
        const denied = yield* callTool("preview_status", {}).pipe(
          Effect.provide(
            layerFor(
              { enabled: true, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN },
              [],
            ),
          ),
        );
        expect(denied).toMatchObject({ _tag: "PreviewAutomationUnavailableError" });
        const status = yield* callTool("preview_status", {}).pipe(
          Effect.provide(
            layerFor({ enabled: false, socketPath: bridge.socketPath, pairingToken: MOCK_TOKEN }),
          ),
        );
        expect(status).toMatchObject({ _tag: "PreviewAutomationNoAvailableHostError" });
        expect(bridge.hellos).toEqual([]);
        expect(bridge.requests).toEqual([]);
      }),
    ),
  );
});
