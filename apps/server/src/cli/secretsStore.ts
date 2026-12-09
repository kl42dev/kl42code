import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Console from "effect/Console";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import { FetchHttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as Admission from "../auth/SecretStoreAdmission.ts";
import {
  diskReason,
  checkCoordinationBirth,
  holdConversionStorage,
  runAdmittedSecretStoreTransition,
  statusSecretStore,
  SecretStoreTransitionError,
} from "../auth/SecretStoreMigration.ts";
import {
  openSecretStoreForObservation,
  openSecretStoreHome,
  SecretStoreDiskError,
} from "../auth/secretStoreFiles.ts";
import { classifySecretStoreLayout, probeUntouchedSecretStore } from "../auth/secretStoreLayout.ts";
import { homeFailureReason, observeSecretStoreStatus } from "../auth/secretStoreObserver.ts";
import * as BootService from "../cloud/bootService.ts";
import { proveSecretStoreRollback } from "../cloud/secretStoreRollback.ts";
import { isExactServiceVersion } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { readPassphrase } from "./backup.ts";
import { baseDirFlag } from "./config.ts";
import { hostShellWord } from "./invocation.ts";

const userError = (message: string) =>
  new CliError.UserError({ cause: message, userMessage: message });

const maintenanceFlags = {
  baseDir: baseDirFlag,
  backup: Flag.String("backup").pipe(Flag.optional),
  passphraseFile: Flag.String("passphrase-file").pipe(Flag.optional),
  previousBuild: Flag.String("previous-build").pipe(Flag.optional),
  desktopRollback: Flag.String("desktop-rollback").pipe(Flag.optional),
};

type StoreCommand = "status" | "upgrade" | "recover" | "downgrade";

export const renderSecretStoreStatus = Effect.fn("cli.secretsStore.renderStatus")(function* (
  result: {
    readonly phase: string;
    readonly action: string | { readonly refuse: string };
    readonly keyId?: string | undefined;
    readonly recordTemp?: "owned";
    readonly recordsUnchecked?: boolean;
    readonly upgradeRefusal?: string | undefined;
  },
  baseDir: string,
) {
  const platform = yield* HostProcess.Platform;
  const argument = hostShellWord(platform, baseDir);
  const { keyId, phase, action, recordTemp, recordsUnchecked, upgradeRefusal } = result;
  const layout = phase.startsWith("upgrade_")
    ? "legacy (V1) to sealed (V2)"
    : phase.startsWith("downgrade_")
      ? "sealed (V2) to legacy (V1)"
      : phase === "v2" || phase === "v2_cleanup"
        ? "sealed (V2)"
        : phase === "unavailable"
          ? "unavailable"
          : "legacy (V1)";
  const next =
    typeof action === "string"
      ? action === "v2" && recordTemp === "owned"
        ? `An unfinished secret-record write is waiting for cleanup. Start the server or run \`t3 secrets-store recover --base-dir ${argument}\`.`
        : action === "legacy" || action === "v2"
          ? recordsUnchecked
            ? "Records were not checked."
            : "No recovery is needed."
          : `Run \`t3 secrets-store recover --base-dir ${argument}\` with the server stopped (${action}).`
      : action.refuse === "restore_journal"
        ? `Run \`t3 backup recover --base-dir ${argument}\` with a compatible build.`
        : `Keep the server stopped. Use a matching disk and key backup to resolve ${action.refuse}, then run \`t3 secrets-store recover --base-dir ${argument}\`.`;
  yield* Console.log(
    `Secret store: ${layout}. Phase: ${phase}.${keyId === undefined ? "" : ` Key ID: ${keyId}.`}\n${next}${upgradeRefusal === undefined ? "" : `\nUpgrade is blocked (${upgradeRefusal}).`}`,
  );
});

const runMaintenance = Effect.fn("cli.secretsStore.runMaintenance")(function* (
  operation: Exclude<StoreCommand, "status">,
  paths: ServerConfig.ServerDerivedPaths & { readonly baseDir: string },
  overrides: { readonly previousBuild?: string; readonly desktopRollback?: string },
) {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const argument = hostShellWord(platform, paths.baseDir);
  const statusCommand = `t3 secrets-store status --base-dir ${argument}`;
  const recoverCommand = `t3 secrets-store recover --base-dir ${argument}`;
  const retryCommand = `t3 secrets-store ${operation} --base-dir ${argument}${operation === "recover" ? "" : " --backup <archive>"}`;
  const fail = (reason: string, next: string) =>
    userError(
      `Secret-store ${operation} refused (${reason}). Keep the server stopped. Run \`${next}\`.`,
    );
  const pathsOnHost = { ...paths, platform, architecture };
  const storageRequirement =
    "Conversion requires a writable local filesystem supporting atomic exchange.";
  const stoppedConversion = (reason: string) =>
    userError(
      `Conversion stopped (${reason}). ${reason === "unsupported_filesystem" ? storageRequirement + " " : ""}Keep the server stopped. Run \`${statusCommand}\`.`,
    );
  const explainHomeError = (cause: unknown, underLease = false) => {
    const reason = homeFailureReason(cause);
    if (reason === "restore_journal")
      return fail(reason, `t3 backup recover --base-dir ${argument}`);
    if (underLease) return stoppedConversion(reason);
    if (operation !== "recover" && reason === "unsupported_filesystem")
      return userError(
        `Conversion refused (${reason}). ${storageRequirement} Leave the home as it is. Run \`${statusCommand}\`.`,
      );
    if (reason === "legacy_store_uninitialized")
      return userError(
        `Upgrade refused (${reason}). Start the released V1 runtime once, stop it, then retry \`${retryCommand}\`.`,
      );
    return fail(reason, statusCommand);
  };
  const quick = probeUntouchedSecretStore(paths.stateDir, paths.baseDir);
  if (quick === "restore_journal")
    return yield* fail("restore_journal", `t3 backup recover --base-dir ${argument}`);
  const preflight = (prior?: ReturnType<typeof holdConversionStorage>) =>
    operation === "recover"
      ? Effect.undefined
      : Effect.acquireDisposable(
          Effect.try({
            try: () => holdConversionStorage(pathsOnHost, operation, prior?.proof),
            catch: (cause) => explainHomeError(cause, prior !== undefined),
          }),
        );
  const storage = yield* preflight();
  const untouched = operation === "recover" && quick === "legacy";
  const stateExists =
    untouched ||
    (yield* Effect.try({
      try: () => {
        using home = openSecretStoreForObservation(
          paths.baseDir,
          paths.stateDir,
          platform,
          architecture,
        );
        if (home === undefined && operation !== "recover") {
          throw new SecretStoreDiskError({ reason: "unsafe_home" });
        }
        return home?.state !== undefined;
      },
      catch: explainHomeError,
    }));
  if (!stateExists && operation === "downgrade")
    return yield* fail("already_legacy", statusCommand);
  if (!stateExists && operation === "recover") {
    const absent = yield* Effect.promise(() => statusSecretStore(pathsOnHost));
    if (typeof absent.action === "object") return yield* fail(absent.action.refuse, statusCommand);
    if (absent.phase === "absent" && absent.action === "legacy") return absent;
  }
  if (
    operation === "upgrade" &&
    classifySecretStoreLayout(paths.stateDir, paths.baseDir).status === "legacy"
  ) {
    const status = yield* Effect.promise(() => statusSecretStore(pathsOnHost));
    if (status.upgradeRefusal !== undefined)
      return yield* fail(status.upgradeRefusal, statusCommand);
  }

  const runner = yield* ProcessRunner.ProcessRunner;
  const service = yield* BootService.make({ ...paths, cliVersion: packageJson.version });
  const proveStopped = (
    operation === "recover" ? service.assertStoppedForRecovery : service.assertStoppedForMaintenance
  ).pipe(
    Effect.mapError((cause) =>
      userError(`${cause.message} Run \`t3 service status --base-dir ${argument}\`.`),
    ),
  );
  const initial = yield* proveStopped;
  if (operation !== "recover" && initial.kind === "managed" && initial.secretStoreGuard !== 2) {
    return yield* userError(
      `The installed launcher cannot start a sealed secret store. Install a compatible launcher while the home is legacy. Run \`t3 service status --base-dir ${argument}\`.`,
    );
  }
  const previousBuild =
    operation === "recover"
      ? undefined
      : yield* proveSecretStoreRollback({
          ...paths,
          ...overrides,
          platform,
          runner,
          stopped: initial,
          operation,
        }).pipe(
          Effect.mapError((cause) =>
            userError(`${cause.message} Run \`${statusCommand}\` to check the current store.`),
          ),
        );
  yield* Effect.try({
    try: () => checkCoordinationBirth(paths.stateDir),
    catch: explainHomeError,
  });
  if (!stateExists) {
    yield* Effect.try({
      try: () => {
        using home = openSecretStoreHome(
          paths.baseDir,
          paths.stateDir,
          platform,
          architecture,
          true,
        );
        home.state.assertAttached();
      },
      catch: explainHomeError,
    });
  }
  yield* ServerOwnership.acquireMaintenanceOwnership(paths.serverRuntimeStatePath, {
    fileMode: 0o600,
  }).pipe(
    Effect.mapError((cause) =>
      cause._tag === "ServerAlreadyRunningError"
        ? new ServerOwnership.ServerAlreadyRunningError({
            stateDir: cause.stateDir,
            maintenance: true,
          })
        : cause,
    ),
  );
  const lease = yield* Admission.acquireLayoutAdmission({
    ...paths,
    mode: "exclusive",
    busyTimeoutMs: 250,
    createIfMissing: true,
    purpose: "maintenance",
  }).pipe(
    Effect.mapError((cause) =>
      fail(
        cause.reason,
        cause.reason === "restore_journal"
          ? `t3 backup recover --base-dir ${argument}`
          : cause.reason === "service_update_pending"
            ? `t3 service status --base-dir ${argument}`
            : cause.reason === "busy"
              ? retryCommand
              : statusCommand,
      ),
    ),
  );
  if (storage) yield* preflight(storage);
  const stopped = yield* proveStopped;
  if (
    stopped.kind !== initial.kind ||
    (stopped.kind === "managed" &&
      initial.kind === "managed" &&
      (stopped.activeVersion !== initial.activeVersion ||
        stopped.rollbackVersion !== initial.rollbackVersion ||
        stopped.launcherPath !== initial.launcherPath ||
        stopped.secretStoreGuard !== initial.secretStoreGuard))
  ) {
    return yield* fail("service_selection_changed", retryCommand);
  }
  if (
    operation === "recover" &&
    probeUntouchedSecretStore(paths.stateDir, paths.baseDir) === "legacy"
  ) {
    const current = yield* Effect.promise(() => statusSecretStore(pathsOnHost));
    if (current.action === "legacy") return current;
  }
  let swept = false;
  let prepared = false;
  const beforePrepare = Effect.gen(function* () {
    if (operation !== "recover")
      yield* Console.log(
        `Warning: Do not power off while conversion runs; if interrupted, run \`${recoverCommand}\`.`,
      );
    prepared = true;
    if (operation !== "upgrade") return;
    const current = yield* Effect.promise(() => observeSecretStoreStatus(pathsOnHost, lease));
    if (current.upgradeRefusal !== undefined)
      return yield* fail(current.upgradeRefusal, statusCommand);
    if (current.action === "legacy") {
      const { cleanLegacySecretsDirectory } = yield* Effect.promise(
        () => import("../secrets/SecretRequests.ts"),
      );
      const cleaned = yield* cleanLegacySecretsDirectory({
        stateDir: paths.stateDir,
        secretsDir: paths.secretsDir,
        owner: "secrets-store-upgrade",
        layoutLease: lease,
      }).pipe(
        Effect.mapError((cause) =>
          fail(cause.cause === undefined ? cause.reason : diskReason(cause.cause), statusCommand),
        ),
      );
      if (cleaned.status === "blocked") {
        const categories = [...new Set(cleaned.blockers.map((blocker) => blocker.reason))].join(
          ", ",
        );
        return yield* fail(categories, statusCommand);
      }
      swept =
        cleaned.removedFilesDir ||
        [cleaned.retiredExpiredFiles, cleaned.removedStaleTemps, cleaned.removedStaleLocks].some(
          (files) => files.length > 0,
        );
    }
  });
  return yield* runAdmittedSecretStoreTransition({
    ...pathsOnHost,
    lease,
    command: operation,
    beforePrepare,
    ...(storage && { storage: storage.proof }),
    ...(previousBuild === undefined ? {} : { previousBuild }),
  }).pipe(
    Effect.mapError((cause) => {
      if (!(cause instanceof SecretStoreTransitionError)) return cause;
      const { reason } = cause;
      if (reason === "restore_journal") return explainHomeError(cause);
      if (cause.outcome === "aborted")
        return userError(
          `Prepare aborted (${reason}). ${cause.detail} Original ${operation === "upgrade" ? "V1" : "V2"} store is stable. Run \`${statusCommand}\`. Correct the cause before retrying \`${retryCommand}\`.`,
        );
      if (cause.outcome)
        return userError(
          `${operation === "recover" ? "Maintenance" : "Conversion"} stopped (${reason}). ${cause.detail} Outcome ${cause.outcome}. Keep the server stopped and preserve this home and key. Correct the cause, then run \`${recoverCommand}\`. Check \`${statusCommand}\`.`,
        );
      if (!prepared && reason === "unsupported_filesystem") return explainHomeError(cause);
      const stoppedReasons = ["unsupported_filesystem", "identity_mismatch", "unreadable_image"];
      if (storage && stoppedReasons.includes(reason)) return stoppedConversion(reason);
      return fail(
        reason,
        reason === "layout_recovery" || reason === "disk_io" || reason === "disk_full"
          ? recoverCommand
          : statusCommand,
      );
    }),
    Effect.mapError((error) =>
      swept ? userError(`${error.message} Owned scratch sweep completed.`) : error,
    ),
  );
}, Effect.scoped);

export const runSecretsStore = Effect.fn("cli.secretsStore.run")(function* (
  operation: StoreCommand,
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly backup?: Option.Option<string>;
    readonly passphraseFile?: Option.Option<string>;
    readonly previousBuild?: Option.Option<string>;
    readonly desktopRollback?: Option.Option<string>;
  },
) {
  if (Option.isNone(flags.baseDir) || flags.baseDir.value.trim().length === 0) {
    return yield* userError(`Pass an explicit --base-dir <dir> to t3 secrets-store ${operation}.`);
  }
  const previousBuild = Option.getOrUndefined(flags.previousBuild ?? Option.none());
  const desktopRollback = Option.getOrUndefined(flags.desktopRollback ?? Option.none());
  if (operation === "recover" && (previousBuild !== undefined || desktopRollback !== undefined)) {
    return yield* userError("t3 secrets-store recover accepts only --base-dir.");
  }
  if (previousBuild !== undefined && !isExactServiceVersion(previousBuild)) {
    return yield* userError("Pass an exact installed version to --previous-build.");
  }
  if (previousBuild !== undefined && desktopRollback !== undefined) {
    return yield* userError(
      "Choose one rollback artifact with --previous-build or --desktop-rollback.",
    );
  }
  const baseDir = yield* resolveBaseDir(flags.baseDir.value);
  const paths = {
    baseDir,
    ...(yield* ServerConfig.deriveServerPaths(baseDir, undefined, { baseDirIsExplicit: true })),
  };
  if (operation === "status") {
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    return yield* renderSecretStoreStatus(
      yield* Effect.promise(() => statusSecretStore({ ...paths, platform, architecture })),
      baseDir,
    );
  }
  if (operation !== "recover") {
    const backup = Option.getOrUndefined(flags.backup ?? Option.none());
    const argument = hostShellWord(yield* HostProcess.Platform, baseDir);
    const createBackup = `Create a backup with \`t3 backup create <archive> --base-dir ${argument}\` and pass \`--backup <archive>\`.`;
    if (!backup?.trim()) return yield* userError(createBackup);
    const Backup = yield* Effect.promise(() => import("../backup/EnvironmentBackup.ts"));
    const archivePath = yield* expandHomePath(backup);
    const passphrase = yield* readPassphrase(flags.passphraseFile ?? Option.none(), false);
    const existing = yield* Effect.serviceOption(Backup.EnvironmentBackup);
    const service = Option.isSome(existing)
      ? existing.value
      : yield* Backup.EnvironmentBackup.pipe(Effect.provide(Backup.layer));
    const verifyError =
      "Could not verify the backup. Check the archive and passphrase, or create a fresh backup.";
    const manifest = yield* service
      .verify({ archivePath, passphrase })
      .pipe(Effect.mapError(() => userError(verifyError)));
    const fs = yield* FileSystem.FileSystem;
    const identityError =
      "Could not read the T3 home's environment-id. Check --base-dir and verify the home before retrying.";
    const id = yield* fs
      .readFileString(paths.environmentIdPath)
      .pipe(Effect.mapError(() => userError(identityError)));
    if (manifest.environmentId !== id.trim())
      return yield* userError(`The backup belongs to a different T3 environment. ${createBackup}`);
    const version = operation === "upgrade" ? 1 : 2;
    if (manifest.formatVersion !== version)
      return yield* userError(`A V${version} backup is required for ${operation}. ${createBackup}`);
  }
  const existingRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const result = yield* runMaintenance(operation, paths, {
    ...(previousBuild === undefined ? {} : { previousBuild }),
    ...(desktopRollback === undefined ? {} : { desktopRollback }),
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Option.isSome(existingRunner)
          ? Layer.succeed(ProcessRunner.ProcessRunner, existingRunner.value)
          : ProcessRunner.layer,
        FetchHttpClient.layer,
      ),
    ),
  );
  yield* renderSecretStoreStatus(result, baseDir);
  if (operation === "downgrade") {
    yield* Console.log(
      "The legacy store contains the current records. The prior build cannot retry relocated secret-file deliveries. Already issued paths stay usable until their existing leases expire.",
    );
  }
});

export const secretsStoreCommand = Command.make("secrets-store").pipe(
  Command.withDescription("Inspect or convert this T3 home's local secret store."),
  Command.withSubcommands([
    Command.make("status", { baseDir: baseDirFlag }).pipe(
      Command.withDescription("Show the store layout and any recovery action."),
      Command.withHandler((flags) => runSecretsStore("status", flags)),
    ),
    Command.make("recover", { baseDir: baseDirFlag }).pipe(
      Command.withHandler((flags) => runSecretsStore("recover", flags)),
    ),
    ...(["upgrade", "downgrade"] as const).map((operation) =>
      Command.make(operation, maintenanceFlags).pipe(
        Command.withHandler((flags) => runSecretsStore(operation, flags)),
      ),
    ),
  ]),
);
