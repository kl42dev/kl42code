import {
  GatewayConfigurationError,
  MODEL_GATEWAY_INSTANCE_PREFIX,
  ProviderInstanceId,
  type GatewayMutation,
  type GatewayPreset,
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
  const revokeVendor = (vendor: GatewayPreset) =>
    gateway.revokeRoutes(
      gatewayRoutes.filter((route) => route.vendor === vendor).map((route) => route.id),
    );
  if (mutation.operation === "replaceVendorKey" || mutation.operation === "clearVendorKey") {
    yield* settings
      .withSettingsSnapshot(() => credentials.update(mutation, revokeVendor(mutation.vendor)))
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
  const afterCommit =
    mutation.operation === "removePreset" ||
    (mutation.operation === "setPresetEnabled" && !mutation.enabled)
      ? gateway.revokeInstance(instanceId)
      : Effect.void;
  const initialKey = mutation.operation === "createPreset" ? mutation.key : undefined;
  yield* settings
    .updateGatewayPreset(instanceId, mutation, {
      afterCommit,
      ...(mutation.operation === "createPreset" && initialKey !== undefined
        ? {
            commitWithKey: (commit) =>
              credentials.setInitialKey(
                mutation.preset,
                initialKey,
                commit,
                revokeVendor(mutation.preset),
              ),
          }
        : {}),
    })
    .pipe(
      Effect.catchTags({
        ServerSettingsError: ({ operation }) =>
          new GatewayConfigurationError({
            reason:
              operation === "gateway-preset-not-found"
                ? "preset-not-found"
                : operation === "use-disallowed-provider" || operation === "write-managed-setting"
                  ? "preset-policy-blocked"
                  : operation === "read-secret"
                    ? "credential-store-unavailable"
                    : operation === "write-secret"
                      ? "credential-write-failed"
                      : "settings-unavailable",
          }),
      }),
    );
  return { instanceId };
});
