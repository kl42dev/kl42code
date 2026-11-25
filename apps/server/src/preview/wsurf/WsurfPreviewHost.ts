import {
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  WSURF_MICRO_AUTOMATION_CLIENT_ID,
  type PreviewAutomationRequest,
  type WsurfPreviewHostSettings,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  bridgeError,
  type HostBridgeError,
  isHostBridgeError,
  resolveHostBridgeSocketPath,
} from "./HostBridgeClient.ts";
import { WsurfPreviewAdapter } from "./WsurfPreviewAdapter.ts";

const RECONNECT_DELAY = "1 second";
const CLOSE_DEADLINE = "15 seconds";

/** Routes agent preview tools to WSurf Agent Micro Windows while the user selects WSurf as the host. */
export class WsurfPreviewHost extends Context.Reference<{
  readonly ownsTab: (threadId: string, tabId: string) => Effect.Effect<boolean>;
  /** Closes the thread's Agent Micro Window; a window the user took over stays open. */
  readonly closeThread: (threadId: string) => Effect.Effect<void, HostBridgeError>;
}>("t3/preview/wsurf/WsurfPreviewHost", {
  // Without the layer, WSurf is never selected.
  defaultValue: () => ({
    ownsTab: () => Effect.succeed(false),
    closeThread: () => Effect.void,
  }),
}) {}

const configKey = (settings: WsurfPreviewHostSettings) => JSON.stringify(settings);

const make = Effect.gen(function* () {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const environment = yield* ServerEnvironment;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const readConfig = Effect.gen(function* () {
    const { socketPath, pairingToken, access } = (yield* settings.getSettings).wsurfPreviewHost;
    const token = yield* requireSettingsSecret(resolver, pairingToken);
    if (token === "") {
      return yield* bridgeError("unauthorized", "No WSurf pairing token is saved in Settings.");
    }
    return { socketPath: resolveHostBridgeSocketPath(socketPath), token, access };
  }).pipe(
    Effect.mapError((cause) =>
      isHostBridgeError(cause)
        ? cause
        : bridgeError("unauthorized", "The WSurf pairing token could not be read."),
    ),
  );

  const adapter = new WsurfPreviewAdapter({
    config: async () => {
      const config = await runPromise(Effect.result(readConfig));
      if (Result.isFailure(config)) throw config.failure;
      return config.success;
    },
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => adapter.reset()));

  const handleRequest = (connectionId: string, request: PreviewAutomationRequest) =>
    Effect.promise(() => adapter.handle(request)).pipe(
      Effect.flatMap((outcome) =>
        broker.respond({
          clientId: WSURF_MICRO_AUTOMATION_CLIENT_ID,
          connectionId,
          requestId: request.requestId,
          ...outcome,
        }),
      ),
      Effect.ignore,
    );

  const environmentId = yield* environment.getEnvironmentId;
  const hostSession = broker
    .connect(
      {
        clientId: WSURF_MICRO_AUTOMATION_CLIENT_ID,
        environmentId,
        supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
      },
      { preferred: true, selected: true },
    )
    .pipe(
      Effect.flatMap((events) =>
        events.pipe(
          Stream.runForEach((event) =>
            event.type === "connected"
              ? Effect.void
              : handleRequest(event.connectionId, event.request).pipe(
                  Effect.forkScoped,
                  Effect.asVoid,
                ),
          ),
        ),
      ),
    );
  const serveWhileSelected = hostSession.pipe(
    Effect.exit,
    Effect.andThen(Effect.sleep(RECONNECT_DELAY)),
    Effect.forever,
  );

  const layerScope = yield* Effect.scope;
  let serving: Fiber.Fiber<never> | undefined;
  // Starting at once registers the host before this layer, or the settings change, completes.
  const apply = Effect.fnUntraced(function* (config: WsurfPreviewHostSettings) {
    adapter.reset();
    if (serving) yield* Fiber.interrupt(serving);
    serving = config.enabled
      ? yield* Effect.forkIn(serveWhileSelected, layerScope, { startImmediately: true })
      : undefined;
  });
  const changes = yield* settings.subscribeChanges;
  const initial = (yield* settings.getSettings.pipe(Effect.orDie)).wsurfPreviewHost;
  yield* apply(initial);
  // Any change reconnects, so a new token or socket path never reuses the old connection.
  yield* Stream.concat(
    Stream.make(initial),
    changes.pipe(Stream.map((value) => value.wsurfPreviewHost)),
  ).pipe(
    Stream.changesWith((left, right) => configKey(left) === configKey(right)),
    Stream.drop(1),
    Stream.runForEach(apply),
    Effect.forkScoped,
  );

  return {
    // Only a selected WSurf host can be asked, and answer, about a tab.
    ownsTab: (threadId: string, tabId: string) =>
      settings.getSettings.pipe(
        Effect.map((value) => value.wsurfPreviewHost.enabled),
        Effect.orElseSucceed(() => false),
        Effect.flatMap((enabled) =>
          enabled ? Effect.promise(() => adapter.ownsTab(threadId, tabId)) : Effect.succeed(false),
        ),
      ),
    // Runs even after WSurf is turned off: its windows outlive the setting.
    closeThread: Effect.fn("WsurfPreviewHost.closeThread")(function* (threadId: string) {
      yield* Effect.tryPromise({
        try: () => adapter.closeThread(threadId),
        catch: (cause) =>
          isHostBridgeError(cause)
            ? cause
            : bridgeError("internalError", "The WSurf window could not be closed."),
      }).pipe(
        // Bounds the token read and socket checks too, so cleanup never waits on a stuck step.
        Effect.timeoutOrElse({
          duration: CLOSE_DEADLINE,
          orElse: () => Effect.fail(bridgeError("timedOut", "Closing the WSurf window timed out.")),
        }),
      );
    }),
  } satisfies typeof WsurfPreviewHost.Service;
});

export const layer = Layer.effect(WsurfPreviewHost, make);
