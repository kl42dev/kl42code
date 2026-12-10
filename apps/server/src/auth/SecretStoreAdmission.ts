// @effect-diagnostics-next-line nodeBuiltinImport:off -- Interprets an auxiliary SQLite file alias separately from the configured home.
import * as NodePath from "node:path";

import { SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import { ensureMinimalStateDirectory } from "../config.ts";
import { hostShellWord } from "../cli/invocation.ts";
import {
  readServiceUpdateFence,
  resolveServiceDatabaseDirectories,
  serviceDatabaseDirectories,
  serviceUpdateFencePath,
} from "../cloud/serviceUpdateFence.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import {
  acquireLayoutLocks,
  SecretStoreLockError,
  type LayoutLockMode,
} from "./SecretStoreLock.ts";
import {
  classifySecretStoreLayout,
  probeStateDirectoryStatus,
  probeUntouchedSecretStore,
  type SecretStoreLayoutClassification,
} from "./secretStoreLayout.ts";

export { probeStateDirectoryStatus };

export const SecretStoreAdmissionReason = Schema.Literals([
  "busy",
  "lock_missing",
  "unsafe_lock",
  "lock_io",
  "restore_journal",
  "layout_recovery",
  "unsupported_layout",
  "key_missing",
  "key_mismatch",
  "key_unavailable",
  "identity_mismatch",
  "record_corrupt",
  "manifest_mismatch",
  "unexpected_artifact",
  "unexpected_key_temp",
  "unexpected_marker_temp",
  "unexpected_layout",
  "missing_image",
  "proof_missing",
  "conflicting_paths",
  "unreadable_image",
  "invalid_journal",
  "unsafe_home",
  "unsupported_filesystem",
  "disk_io",
  "disk_full",
  "unsafe_layout",
  "service_update_pending",
]);
export type SecretStoreAdmissionReason = typeof SecretStoreAdmissionReason.Type;

function formatSecretStoreAdmissionMessage(
  reason: SecretStoreAdmissionReason,
  baseDir: string,
  stateDir: string,
  launcherBaseDir?: string,
): string {
  switch (reason) {
    case "service_update_pending": {
      const state =
        launcherBaseDir === undefined
          ? `The service update fence at ${serviceUpdateFencePath(stateDir)} is unreadable (update-fence-unreadable).`
          : "A service update of this T3 home is in progress.";
      return `${state} Run \`t3 service status --base-dir ${hostShellWord(HostProcess.Platform.defaultValue(), launcherBaseDir ?? baseDir)}\` to see its state and recovery steps.`;
    }
    case "busy":
      return `The T3 home at ${baseDir} is busy with maintenance or another exclusive secret-store operation. Wait for it to finish, then retry.`;
    case "restore_journal":
      return `The T3 home at ${baseDir} has an unfinished backup restore. Run \`t3 backup recover --base-dir ${hostShellWord(HostProcess.Platform.defaultValue(), baseDir)}\` with a compatible maintenance build while T3 Code is stopped. Do not start an older build against this home during restore or recovery.`;
    case "layout_recovery":
      return `The T3 home at ${baseDir} has an unfinished secret-store transition. Run \`t3 secrets-store recover --base-dir ${baseDir}\` with a compatible maintenance build before accessing it.`;
    case "unsupported_layout":
      return `The T3 home at ${baseDir} uses a newer secret-store layout that this build cannot read. Use a compatible T3 Code build to open or downgrade it.`;
    case "unsafe_layout":
      return `The T3 home at ${baseDir} has an unsafe or incoherent secret-store layout. Keep the server stopped and inspect ${stateDir} with a compatible maintenance build.`;
    case "lock_missing":
      return `The T3 home at ${baseDir} has no secret-store coordination lock yet. Pass \`--base-dir ${baseDir}\` explicitly or start T3 Code to initialize it.`;
    case "unsafe_lock":
      return `The secret-store coordination lock for ${baseDir} has unsafe permissions, ownership, or changed identity. Keep the server stopped and inspect ${stateDir}.`;
    case "lock_io":
      return `Could not access the secret-store coordination lock for ${baseDir}. Check permissions and disk health, then retry.`;
    default:
      return `Secret-store admission for ${baseDir} failed (${reason}). Keep the server stopped. Run \`t3 secrets-store status --base-dir ${hostShellWord(HostProcess.Platform.defaultValue(), baseDir)}\` to see the recovery action.`;
  }
}

export class SecretStoreAdmissionError extends Schema.TaggedError<SecretStoreAdmissionError>()(
  "SecretStoreAdmissionError",
  {
    reason: SecretStoreAdmissionReason,
    baseDir: Schema.String,
    stateDir: Schema.String,
    launcherBaseDir: Schema.optional(Schema.String),
    pendingUpdateId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return formatSecretStoreAdmissionMessage(
      this.reason,
      this.baseDir,
      this.stateDir,
      this.launcherBaseDir,
    );
  }
}

export const isSecretStoreAdmissionError = Schema.is(SecretStoreAdmissionError);

export class ServerSecretStoreMaintenanceError extends Schema.TaggedError<ServerSecretStoreMaintenanceError>()(
  "ServerSecretStoreMaintenanceError",
  {
    reason: SecretStoreAdmissionReason,
    baseDir: Schema.String,
    stateDir: Schema.String,
    launcherBaseDir: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE;

  override get message(): string {
    return formatSecretStoreAdmissionMessage(
      this.reason,
      this.baseDir,
      this.stateDir,
      this.launcherBaseDir,
    );
  }
}

export const toServerMaintenanceError = (
  error: SecretStoreAdmissionError,
): ServerSecretStoreMaintenanceError =>
  new ServerSecretStoreMaintenanceError({
    reason: error.reason,
    baseDir: error.baseDir,
    stateDir: error.stateDir,
    ...(error.launcherBaseDir === undefined ? {} : { launcherBaseDir: error.launcherBaseDir }),
    ...(error.cause === undefined ? {} : { cause: error.cause }),
  });

export interface SecretStoreLayoutLeaseWitness {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly mode: LayoutLockMode;
  readonly assertHeld: (stateDir: string) => void;
}

export class SecretStoreLayoutLease extends Context.Service<
  SecretStoreLayoutLease,
  SecretStoreLayoutLeaseWitness
>()("t3/auth/SecretStoreAdmission/SecretStoreLayoutLease") {}

const mapLockError = (
  error: unknown,
  baseDir: string,
  stateDir: string,
): SecretStoreAdmissionError =>
  error instanceof SecretStoreLockError
    ? new SecretStoreAdmissionError({
        reason: error.reason,
        baseDir,
        stateDir: error.stateDir,
        cause: error,
      })
    : new SecretStoreAdmissionError({
        reason: "lock_io",
        baseDir,
        stateDir,
        cause: error,
      });

type RestorePurpose = "restore" | "restore_recover";
type LayoutPurpose = "legacy" | "stable" | "startup" | "maintenance";
type AdmissionPurpose = LayoutPurpose | RestorePurpose;

const isRestorePurpose = (purpose: AdmissionPurpose | undefined): purpose is RestorePurpose =>
  purpose === "restore" || purpose === "restore_recover";

export function layoutAdmissionRefusal(
  layout: SecretStoreLayoutClassification,
  purpose: LayoutPurpose,
): SecretStoreAdmissionReason | undefined {
  if (layout.status === "restore_journal") return layout.status;
  if (purpose === "maintenance" || layout.status === "legacy") return undefined;
  if (layout.status === "legacy_cleanup" || layout.status === "v2_cleanup") {
    return purpose === "startup" ? undefined : "layout_recovery";
  }
  if (layout.status === "v2") {
    if (purpose === "legacy") return "unsupported_layout";
    return layout.keyId === undefined ? "layout_recovery" : undefined;
  }
  return layout.reason ?? layout.status;
}

const checkLayoutClassification = Effect.fn("SecretStoreAdmission.checkLayoutClassification")(
  function* (baseDir: string, stateDir: string, purpose: AdmissionPurpose) {
    if (isRestorePurpose(purpose)) {
      const probe = probeUntouchedSecretStore(stateDir, baseDir);
      if (probe === "unsafe_layout" || (probe === "restore_journal" && purpose === "restore"))
        return yield* new SecretStoreAdmissionError({ reason: probe, baseDir, stateDir });
      return;
    }
    const reason = layoutAdmissionRefusal(classifySecretStoreLayout(stateDir, baseDir), purpose);
    if (reason !== undefined)
      return yield* new SecretStoreAdmissionError({ reason, baseDir, stateDir });
  },
);

const checkDatabaseAliasLayouts = Effect.fn("SecretStoreAdmission.checkDatabaseAliasLayouts")(
  function* (
    baseDir: string,
    canonical: string | undefined,
    directories: ReadonlyArray<string>,
    purpose: LayoutPurpose,
  ) {
    for (const directory of directories) {
      if (directory === canonical) continue;
      if (NodePath.basename(directory) === "userdata") {
        yield* checkLayoutClassification(NodePath.dirname(directory), directory, purpose);
        continue;
      }
      // A file-only SQLite alias can land outside any T3 home.
      const quick = probeUntouchedSecretStore(directory);
      if (quick !== "legacy" && quick !== "absent") {
        return yield* new SecretStoreAdmissionError({
          baseDir,
          stateDir: directory,
          reason: quick ?? "unsupported_layout",
        });
      }
    }
  },
);

export const checkServiceUpdateAdmission = Effect.fn(
  "SecretStoreAdmission.checkServiceUpdateAdmission",
)(function* (
  baseDir: string,
  stateDir: string,
  trialUpdateId?: string,
  purpose?: AdmissionPurpose,
) {
  const targets = yield* Effect.try({
    try: () => resolveServiceDatabaseDirectories(stateDir),
    catch: (cause) =>
      new SecretStoreAdmissionError({
        reason: isRestorePurpose(purpose)
          ? "unsafe_layout"
          : (classifySecretStoreLayout(stateDir, baseDir).reason ?? "unsafe_layout"),
        baseDir,
        stateDir,
        cause,
      }),
  });
  for (const directory of targets.directories) {
    const fence = yield* Effect.try({
      try: () => readServiceUpdateFence(directory),
      catch: (cause) =>
        new SecretStoreAdmissionError({
          reason: "service_update_pending",
          baseDir,
          stateDir: directory,
          cause,
        }),
    });
    if (fence !== undefined && fence.updateId !== trialUpdateId) {
      return yield* new SecretStoreAdmissionError({
        reason: "service_update_pending",
        baseDir,
        stateDir: directory,
        launcherBaseDir: fence.launcherBaseDir,
        pendingUpdateId: fence.updateId,
      });
    }
  }
  return targets;
});

const checkLayoutReadOnly = Effect.fn("SecretStoreAdmission.checkLayoutReadOnly")(function* (
  baseDir: string,
  stateDir: string,
  purpose: LayoutPurpose,
  trialUpdateId?: string,
) {
  const { canonical, directories } = yield* checkServiceUpdateAdmission(
    baseDir,
    stateDir,
    trialUpdateId,
  );
  yield* checkLayoutClassification(baseDir, stateDir, purpose);
  // Startup can finish cleanup only in the home whose ownership it acquires.
  yield* checkDatabaseAliasLayouts(
    baseDir,
    canonical,
    directories,
    purpose === "startup" ? "stable" : purpose,
  );
});

export const checkLegacyLayoutReadOnly = (baseDir: string, stateDir: string) =>
  checkLayoutReadOnly(baseDir, stateDir, "legacy");

export const checkStableLayoutReadOnly = (baseDir: string, stateDir: string) =>
  checkLayoutReadOnly(baseDir, stateDir, "stable");

export const checkStartupLayoutReadOnly = (
  baseDir: string,
  stateDir: string,
  trialUpdateId?: string,
) => checkLayoutReadOnly(baseDir, stateDir, "startup", trialUpdateId);

export const acquireLayoutAdmission = Effect.fn("SecretStoreAdmission.acquireLayoutAdmission")(
  function* (input: {
    readonly baseDir: string;
    readonly stateDir: string;
    readonly mode: LayoutLockMode;
    readonly busyTimeoutMs: 0 | 250;
    readonly createIfMissing?: boolean;
    readonly trialUpdateId?: string | undefined;
    readonly purpose?: Exclude<AdmissionPurpose, "startup">;
  }) {
    const purpose = input.purpose ?? "stable";
    const { directories } = yield* checkServiceUpdateAdmission(
      input.baseDir,
      input.stateDir,
      input.trialUpdateId,
      purpose,
    );
    yield* checkLayoutClassification(input.baseDir, input.stateDir, purpose);
    const lease = yield* Effect.acquireRelease(
      Effect.try({
        try: () => acquireLayoutLocks(input.stateDir, directories, input),
        catch: (cause) => mapLockError(cause, input.baseDir, input.stateDir),
      }),
      (lease) => Effect.sync(lease.release),
    );
    const { directories: checked } = yield* checkServiceUpdateAdmission(
      input.baseDir,
      input.stateDir,
      input.trialUpdateId,
      purpose,
    );
    const assertHeld = (stateDir: string) => {
      lease.assertHeld(stateDir);
      if (checked.join("\0") !== serviceDatabaseDirectories(stateDir).join("\0")) {
        throw new Error("The physical database directory changed.");
      }
    };
    if (checked.join("\0") !== lease.directories.join("\0")) {
      return yield* new SecretStoreAdmissionError({
        reason: "unsafe_layout",
        baseDir: input.baseDir,
        stateDir: input.stateDir,
      });
    }
    if (
      (purpose === "maintenance" || isRestorePurpose(purpose)) &&
      (input.mode !== "exclusive" || checked.some((directory) => directory !== lease.stateDir))
    ) {
      return yield* new SecretStoreAdmissionError({
        reason: "unsafe_home",
        baseDir: input.baseDir,
        stateDir: input.stateDir,
      });
    }
    yield* checkLayoutClassification(input.baseDir, input.stateDir, purpose);
    if (!isRestorePurpose(purpose))
      yield* checkDatabaseAliasLayouts(input.baseDir, lease.stateDir, checked, purpose);

    return {
      baseDir: input.baseDir,
      stateDir: lease.stateDir,
      mode: lease.mode,
      assertHeld,
    } satisfies SecretStoreLayoutLeaseWitness;
  },
);

export const assertInheritedLayoutAdmission = Effect.fn(
  "SecretStoreAdmission.assertInheritedLayoutAdmission",
)(function* (
  witness: SecretStoreLayoutLeaseWitness,
  input: { readonly baseDir: string; readonly stateDir: string },
) {
  yield* Effect.try({
    try: () => witness.assertHeld(input.stateDir),
    catch: (cause) => mapLockError(cause, input.baseDir, input.stateDir),
  });
  yield* checkLayoutClassification(input.baseDir, input.stateDir, "stable");
});

/**
 * Runs a short managed-file read or write under layout admission, closing the
 * lease before returning. Handles absent state directories either via `onAbsent`
 * (read-only defaults) or closed-scope owner-then-layout bootstrap when
 * `bootstrapRuntimeStatePath` is provided.
 */
export const withManagedHomeAdmission = Effect.fn("SecretStoreAdmission.withManagedHomeAdmission")(
  function* <A, E, R, E2 = never, R2 = never, E3 = never, R3 = never>(
    input: {
      readonly baseDir: string;
      readonly stateDir: string;
      readonly mode?: LayoutLockMode;
      readonly busyTimeoutMs: 0 | 250;
      readonly createIfMissing?: boolean;
      readonly bootstrapRuntimeStatePath?: string;
      readonly onAbsent?: Effect.Effect<A, E2, R2>;
      readonly onLockMissing?: Effect.Effect<A, E3, R3>;
      readonly trialUpdateId?: string | undefined;
    },
    use: (lease: SecretStoreLayoutLeaseWitness) => Effect.Effect<A, E, R>,
  ): Effect.fn.Return<
    A,
    E | E2 | E3 | SecretStoreAdmissionError,
    R | R2 | R3 | FileSystem.FileSystem
  > {
    const stateStatus = probeStateDirectoryStatus(input.stateDir);
    if (stateStatus === "not_directory") {
      return yield* new SecretStoreAdmissionError({
        reason: "unsafe_layout",
        baseDir: input.baseDir,
        stateDir: input.stateDir,
      });
    }
    if (stateStatus === "error") {
      return yield* new SecretStoreAdmissionError({
        reason: "lock_io",
        baseDir: input.baseDir,
        stateDir: input.stateDir,
      });
    }
    if (stateStatus === "absent") {
      if (input.onAbsent !== undefined) {
        return yield* checkStableLayoutReadOnly(input.baseDir, input.stateDir).pipe(
          Effect.andThen(input.onAbsent),
        );
      }
      if (input.bootstrapRuntimeStatePath !== undefined) {
        const runtimePath = input.bootstrapRuntimeStatePath;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* ensureMinimalStateDirectory(input.stateDir).pipe(
              Effect.mapError(
                (cause) =>
                  new SecretStoreAdmissionError({
                    reason: "unsafe_layout",
                    baseDir: input.baseDir,
                    stateDir: input.stateDir,
                    cause,
                  }),
              ),
            );
            yield* holdServerOwnershipLock(runtimePath).pipe(
              Effect.mapError(
                (cause) =>
                  new SecretStoreAdmissionError({
                    reason: cause._tag === "ServerAlreadyRunningError" ? "busy" : "lock_io",
                    baseDir: input.baseDir,
                    stateDir: input.stateDir,
                    cause,
                  }),
              ),
            );
            yield* acquireLayoutAdmission({
              baseDir: input.baseDir,
              stateDir: input.stateDir,
              mode: "shared",
              busyTimeoutMs: input.busyTimeoutMs,
              createIfMissing: true,
            });
          }),
        );
      }
    }

    return yield* Effect.scoped(
      acquireLayoutAdmission({
        baseDir: input.baseDir,
        stateDir: input.stateDir,
        mode: input.mode ?? "shared",
        busyTimeoutMs: input.busyTimeoutMs,
        trialUpdateId: input.trialUpdateId,
        ...(input.createIfMissing === undefined ? {} : { createIfMissing: input.createIfMissing }),
      }).pipe(Effect.flatMap(use)),
    ).pipe(
      Effect.catchIf(
        (error): error is SecretStoreAdmissionError =>
          input.onLockMissing !== undefined &&
          isSecretStoreAdmissionError(error) &&
          error.reason === "lock_missing",
        () =>
          checkStableLayoutReadOnly(input.baseDir, input.stateDir).pipe(
            Effect.andThen(input.onLockMissing!),
          ),
      ),
    );
  },
);
