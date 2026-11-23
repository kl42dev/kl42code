import {
  GatewayConfigurationError,
  MODEL_GATEWAY_INSTANCE_PREFIX,
  ProviderInstanceId,
  type GatewayMutation,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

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
  if (mutation.operation === "replaceVendorKey" || mutation.operation === "clearVendorKey") {
    yield* settings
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
    return {};
  }

  const instanceId =
    mutation.operation === "createPreset"
      ? ProviderInstanceId.make(`${MODEL_GATEWAY_INSTANCE_PREFIX}${SecureRandom.uuidV4Unsafe()}`)
      : mutation.instanceId;
  const revoke =
    mutation.operation === "removePreset" ||
    (mutation.operation === "setPresetEnabled" && !mutation.enabled)
      ? gateway.revokeInstance(instanceId)
      : Effect.void;
  const afterCommit =
    mutation.operation === "createPreset" && mutation.key !== undefined
      ? credentials.vendorChanged(mutation.preset)
      : revoke;
  yield* settings.updateGatewayPreset(instanceId, mutation, afterCommit).pipe(
    Effect.mapError(
      ({ operation }) =>
        new GatewayConfigurationError({
          reason:
            operation === "gateway-key-already-configured"
              ? "key-already-configured"
              : operation === "gateway-preset-not-found"
                ? "preset-not-found"
                : operation === "use-disallowed-provider" || operation === "write-managed-setting"
                  ? "preset-policy-blocked"
                  : operation === "read-secret"
                    ? "credential-store-unavailable"
                    : operation === "write-secret"
                      ? "credential-write-failed"
                      : "settings-unavailable",
        }),
    ),
  );
  return { instanceId };
});
