import {
  OmpConfigOperationError,
  OmpModelRolesState,
  type OmpModelRoleScope,
  OmpSettingEntry,
  OmpSettingsState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { OmpSettings } from "../settings.ts";
import { resolveOmpLaunchArgs } from "./mcpInjection.ts";
import { OmpRpcError, type OmpRpcRecord, OmpRpcTimeoutError } from "./rpc.ts";
import { makeOmpDiscoveryConnection } from "./status.ts";

const OMP_CONFIGURATION_TIMEOUT_MS = 30_000;
// Reads hold one permit and writes all of them: at most two OMP processes per instance, and a
// write never races another process's read-modify-write of the same config file.
const OMP_CONFIGURATION_PERMITS = 2;

const unsupported = (command: string) =>
  new OmpConfigOperationError({
    reason: "unsupported",
    message: `This OMP runtime does not support ${command}. Update OMP to a build with settings RPC support.`,
  });

/**
 * Each call runs its own short-lived OMP: settings belong to the config files, not to a session.
 * Without a project OMP runs in an empty temporary directory, so no project layer applies.
 */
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
    const cwd =
      input.cwd ??
      (yield* (yield* FileSystem.FileSystem)
        .makeTempDirectoryScoped({ prefix: "t3-omp-config-" })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OmpConfigOperationError({
                reason: "failed",
                message: "Could not create a working directory for OMP.",
                cause,
              }),
          ),
        ));
    const connection = yield* makeOmpDiscoveryConnection(
      input.settings,
      input.environment,
      launchArgs.args,
      cwd,
    );
    yield* connection.ready;
    return yield* connection.request(input.record);
  },
  (effect, input) =>
    effect.pipe(
      Effect.scoped,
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
  const permits = Semaphore.makeUnsafe(OMP_CONFIGURATION_PERMITS);
  // A semaphore wakes the first waiter that fits, so reads would overtake a waiting write.
  // Callers take their permits one at a time, in arrival order.
  const admission = Semaphore.makeUnsafe(1);
  const holding =
    (held: number) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) =>
        restore(admission.withPermit(Semaphore.take(permits, held))).pipe(
          Effect.andThen(restore(effect).pipe(Effect.ensuring(Semaphore.release(permits, held)))),
        ),
      );
  // The deadline includes queueing, so a hung OMP cannot keep later callers waiting unanswered.
  const run = (cwd: string | undefined, record: OmpRpcRecord, held: number) =>
    request({ settings, environment, cwd, record }).pipe(
      holding(held),
      Effect.timeoutOrElse({
        duration: OMP_CONFIGURATION_TIMEOUT_MS,
        orElse: () => {
          const cause = new OmpRpcTimeoutError({
            operation: String(record["type"]),
            timeoutMs: OMP_CONFIGURATION_TIMEOUT_MS,
          });
          return Effect.fail(
            new OmpConfigOperationError({ reason: "failed", message: cause.message, cause }),
          );
        },
      }),
    );
  const read = (cwd: string | undefined, record: OmpRpcRecord) => run(cwd, record, 1);
  const write = (cwd: string | undefined, record: OmpRpcRecord) =>
    run(cwd, record, OMP_CONFIGURATION_PERMITS);
  return {
    getSettings: (cwd: string | undefined) =>
      read(cwd, { type: "get_settings" }).pipe(
        Effect.flatMap((data) => decodeSettings(data).pipe(Effect.mapError(unexpected))),
      ),
    setSetting: (input: {
      readonly cwd: string | undefined;
      readonly path: string;
      readonly value?: unknown;
    }) =>
      write(
        input.cwd,
        "value" in input
          ? { type: "set_setting", path: input.path, value: input.value }
          : { type: "unset_setting", path: input.path },
      ).pipe(Effect.flatMap((data) => decodeSetting(data).pipe(Effect.mapError(unexpected)))),
    getModelRoles: (cwd: string | undefined) =>
      read(cwd, { type: "get_model_roles" }).pipe(
        Effect.flatMap((data) => decodeRoles(data).pipe(Effect.mapError(unexpected))),
      ),
    setModelRole: (input: {
      readonly cwd: string | undefined;
      readonly role: string;
      readonly model: string | null;
      readonly scope?: OmpModelRoleScope;
    }) => {
      if (input.cwd === undefined && input.scope === "project") {
        return Effect.fail(
          new OmpConfigOperationError({
            reason: "project_required",
            message: "Project model roles need a project.",
          }),
        );
      }
      // Without a project only the machine layer exists, whatever modelRoleStorage says.
      const scope = input.cwd === undefined ? "global" : input.scope;
      return write(input.cwd, {
        type: "set_model_role",
        role: input.role,
        model: input.model,
        ...(scope === undefined ? {} : { scope }),
      }).pipe(Effect.flatMap((data) => decodeRoles(data).pipe(Effect.mapError(unexpected))));
    },
  };
}
