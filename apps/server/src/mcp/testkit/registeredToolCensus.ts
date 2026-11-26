import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- Wrap the real registration service in the census fixture.
import { McpServer } from "effect/ai";

import * as McpHttpServer from "../McpHttpServer.ts";
import { toolHandlerServices } from "./toolRegistrationServices.ts";

type Registration = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

export const registeredToolCensus = Effect.fn("registeredToolCensus")(function* () {
  const attempts: Registration[] = [];
  const observed = McpServer.McpServer.layer.pipe(
    Layer.tap((context) =>
      Effect.sync(() => {
        const server = Context.get(context, McpServer.McpServer);
        // oxlint-disable-next-line t3code/no-raw-mcp-registration -- Count attempts before the real server overwrites duplicates.
        const addTool = server.addTool;
        Object.defineProperty(server, "addTool", {
          value: (registration: Registration) =>
            Effect.sync(() => attempts.push(registration)).pipe(
              Effect.andThen(addTool(registration)),
            ),
        });
      }),
    ),
  );
  const context = yield* Layer.mergeAll(
    McpHttpServer.layerTools,
    McpHttpServer.layerToolSearch,
  ).pipe(
    Layer.provideMerge(observed),
    Layer.provide(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(toolHandlerServices),
    Layer.build,
  );
  return { attempts, server: Context.get(context, McpServer.McpServer) };
});
