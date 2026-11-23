import { GatewayConfigurationError, type GatewayMutation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ServerSettingsService } from "../serverSettings.ts";
import { gatewayRoutes } from "./catalog.ts";
import * as GatewayCredentials from "./GatewayCredentials.ts";
import * as ModelGateway from "./ModelGateway.ts";

export const configure = Effect.fn("ModelGatewayConfiguration.configure")(function* (
  mutation: GatewayMutation,
) {
  const settings = yield* ServerSettingsService;
  const credentials = yield* GatewayCredentials.GatewayCredentials;
  const gateway = yield* ModelGateway.ModelGateway;
  return yield* settings
    .withSettingsSnapshot(() =>
      credentials.update(
        mutation,
        gateway.revokeRoutes(
          gatewayRoutes
            .filter((route) => route.vendor === mutation.vendor)
            .map((route) => route.id),
        ),
      ),
    )
    .pipe(
      Effect.catchTags({
        ServerSettingsError: () =>
          new GatewayConfigurationError({ reason: "settings-unavailable" }),
      }),
    );
});
