import { SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import { ensureMinimalStateDirectory } from "../config.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import {
  acquireLayoutLock,
  SecretStoreLockError,
  type LayoutLockLease,
  type LayoutLockMode,
} from "./SecretStoreLock.ts";
import { classifySecretStoreLayout, probeStateDirectoryStatus } from "./secretStoreLayout.ts";

export { probeStateDirectoryStatus };

export const SecretStoreAdmissionReason = Schema.Literals([
  "busy",
  "lock_missing",
  "unsafe_lock",
  "lock_io",
  "restore_journal",
  "layout_recovery",
  "unsupported_layout",
  "unsafe_layout",
]);
export type SecretStoreAdmissionReason = typeof SecretStoreAdmissionReason.Type;

function formatSecretStoreAdmissionMessage(
  reason: SecretStoreAdmissionReason,
  baseDir: string,
  stateDir: string,
): string {
  switch (reason) {
    case "busy":
      return `The T3 home at ${baseDir} is busy with maintenance or another exclusive secret-store operation. Wait for it to finish, then retry.`;
    case "restore_journal":
      return `The T3 home at ${baseDir} has an unfinished backup restore. Run \`t3 backup recover --base-dir ${baseDir}\` with a compatible maintenance build before accessing it.`;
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
  }
}

export class SecretStoreAdmissionError extends Schema.TaggedError<SecretStoreAdmissionError>()(
  "SecretStoreAdmissionError",
  {
    reason: SecretStoreAdmissionReason,
    baseDir: Schema.String,
    stateDir: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return formatSecretStoreAdmissionMessage(this.reason, this.baseDir, this.stateDir);
  }
}

export const isSecretStoreAdmissionError = Schema.is(SecretStoreAdmissionError);

export class ServerSecretStoreMaintenanceError extends Schema.TaggedError<ServerSecretStoreMaintenanceError>()(
  "ServerSecretStoreMaintenanceError",
  {
    reason: SecretStoreAdmissionReason,
    baseDir: Schema.String,
    stateDir: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE;

  override get message(): string {
    return formatSecretStoreAdmissionMessage(this.reason, this.baseDir, this.stateDir);
  }
}

export const toServerMaintenanceError = (
  error: SecretStoreAdmissionError,
): ServerSecretStoreMaintenanceError =>
  new ServerSecretStoreMaintenanceError({
    reason: error.reason,
    baseDir: error.baseDir,
    stateDir: error.stateDir,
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

const checkLegacyClassification = (baseDir: string, canonicalStateDir: string) =>
  Effect.suspend(() => {
    const classification = classifySecretStoreLayout(canonicalStateDir);
    if (classification.status === "legacy") {
      return Effect.void;
    }
    return Effect.fail(
      new SecretStoreAdmissionError({
        reason: classification.status,
        baseDir,
        stateDir: canonicalStateDir,
      }),
    );
  });

export const checkLegacyLayoutReadOnly = (baseDir: string, stateDir: string) =>
  checkLegacyClassification(baseDir, stateDir);

export const acquireLayoutAdmission = Effect.fn("SecretStoreAdmission.acquireLayoutAdmission")(
  function* (input: {
    readonly baseDir: string;
    readonly stateDir: string;
    readonly mode: LayoutLockMode;
    readonly busyTimeoutMs: 0 | 250;
    readonly createIfMissing?: boolean;
  }) {
    const lease: LayoutLockLease = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          acquireLayoutLock(input.stateDir, {
            mode: input.mode,
            busyTimeoutMs: input.busyTimeoutMs,
            ...(input.createIfMissing === undefined
              ? {}
              : { createIfMissing: input.createIfMissing }),
          }),
        catch: (cause) => mapLockError(cause, input.baseDir, input.stateDir),
      }),
      (acquired) => Effect.sync(() => acquired.release()),
    );

    yield* checkLegacyClassification(input.baseDir, lease.stateDir);

    return {
      baseDir: input.baseDir,
      stateDir: lease.stateDir,
      mode: lease.mode,
      assertHeld: (stateDir: string) => lease.assertHeld(stateDir),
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
  yield* checkLegacyClassification(input.baseDir, witness.stateDir);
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
        return yield* input.onAbsent;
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
        ...(input.createIfMissing === undefined ? {} : { createIfMissing: input.createIfMissing }),
      }).pipe(Effect.flatMap(use)),
    ).pipe(
      Effect.catchIf(
        (error): error is SecretStoreAdmissionError =>
          input.onLockMissing !== undefined &&
          error instanceof SecretStoreAdmissionError &&
          error.reason === "lock_missing",
        () =>
          checkLegacyLayoutReadOnly(input.baseDir, input.stateDir).pipe(
            Effect.andThen(input.onLockMissing!),
          ),
      ),
    );
  },
);
