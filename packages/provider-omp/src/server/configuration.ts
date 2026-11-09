import {
  OmpConfigOperationError,
  OmpModelRolesState,
  type OmpModelRoleScope,
  OmpSettingEntry,
  OmpSettingsState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { OmpSettings } from "../settings.ts";
import { resolveOmpLaunchArgs } from "./mcpInjection.ts";
import { OmpRpcError, type OmpRpcRecord, OmpRpcTimeoutError } from "./rpc.ts";
import { makeOmpDiscoveryConnection } from "./status.ts";

const OMP_CONFIGURATION_TIMEOUT_MS = 30_000;

const unsupported = (command: string) =>
  new OmpConfigOperationError({
    reason: "unsupported",
    message: `This OMP runtime does not support ${command}. Update OMP to a build with settings RPC support.`,
  });

/** Each call runs its own short-lived OMP: settings belong to the config files, not to a session. */
const request = Effect.fn("OmpConfiguration.request")(
  function* (input: {
    readonly settings: OmpSettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | undefined;
    readonly record: OmpRpcRecord;
  }) {
    const launchArgs = resolveOmpLaunchArgs(input.settings.launchArgs);
    if (!launchArgs.ok) {
      return yield* new OmpConfigOperationError({ reason: "failed", message: launchArgs.message });
    }
    const connection = yield* makeOmpDiscoveryConnection(
      input.settings,
      input.environment,
      launchArgs.args,
      input.cwd,
    );
    yield* connection.ready;
    return yield* connection.request(input.record);
  },
  (effect, input) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: OMP_CONFIGURATION_TIMEOUT_MS,
        orElse: () =>
          Effect.fail(
            new OmpRpcTimeoutError({
              operation: String(input.record["type"]),
              timeoutMs: OMP_CONFIGURATION_TIMEOUT_MS,
            }),
          ),
      }),
      Effect.catchTags({
        OmpRpcError: (cause: OmpRpcError) =>
          Effect.fail(
            cause.detail?.startsWith("Unknown command") === true
              ? unsupported(String(input.record["type"]))
              : new OmpConfigOperationError({
                  reason: "failed",
                  message: cause.detail ?? cause.message,
                  cause,
                }),
          ),
        OmpRpcTimeoutError: (cause: OmpRpcTimeoutError) =>
          Effect.fail(
            new OmpConfigOperationError({ reason: "failed", message: cause.message, cause }),
          ),
      }),
    ),
);

const unexpected = (cause: unknown) =>
  new OmpConfigOperationError({
    reason: "failed",
    message: "OMP returned an unexpected configuration result.",
    cause,
  });
const decodeSettings = Schema.decodeUnknownEffect(OmpSettingsState);
const decodeSetting = Schema.decodeUnknownEffect(OmpSettingEntry);
const decodeRoles = Schema.decodeUnknownEffect(OmpModelRolesState);

export function makeOmpConfiguration(settings: OmpSettings, environment: NodeJS.ProcessEnv) {
  const target = (cwd: string | undefined) => ({ settings, environment, cwd });
  return {
    getSettings: (cwd: string | undefined) =>
      request({ ...target(cwd), record: { type: "get_settings" } }).pipe(
        Effect.flatMap((data) => decodeSettings(data).pipe(Effect.mapError(unexpected))),
      ),
    setSetting: (input: {
      readonly cwd: string | undefined;
      readonly path: string;
      readonly value?: unknown;
    }) =>
      request({
        ...target(input.cwd),
        record:
          "value" in input
            ? { type: "set_setting", path: input.path, value: input.value }
            : { type: "unset_setting", path: input.path },
      }).pipe(Effect.flatMap((data) => decodeSetting(data).pipe(Effect.mapError(unexpected)))),
    getModelRoles: (cwd: string | undefined) =>
      request({ ...target(cwd), record: { type: "get_model_roles" } }).pipe(
        Effect.flatMap((data) => decodeRoles(data).pipe(Effect.mapError(unexpected))),
      ),
    setModelRole: (input: {
      readonly cwd: string | undefined;
      readonly role: string;
      readonly model: string | null;
      readonly scope?: OmpModelRoleScope;
    }) =>
      request({
        ...target(input.cwd),
        record: {
          type: "set_model_role",
          role: input.role,
          model: input.model,
          ...(input.scope === undefined ? {} : { scope: input.scope }),
        },
      }).pipe(Effect.flatMap((data) => decodeRoles(data).pipe(Effect.mapError(unexpected)))),
  };
}
