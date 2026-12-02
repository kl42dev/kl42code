import { SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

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
