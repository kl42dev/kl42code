import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Console from "effect/Console";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import { FetchHttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as Admission from "../auth/SecretStoreAdmission.ts";
import {
  runAdmittedSecretStoreTransition,
  statusSecretStore,
} from "../auth/SecretStoreMigration.ts";
import { openSecretStoreHome } from "../auth/secretStoreFiles.ts";
import { probeStateDirectoryStatus } from "../auth/secretStoreLayout.ts";
import * as BootService from "../cloud/bootService.ts";
import { proveSecretStoreRollback } from "../cloud/secretStoreRollback.ts";
import { isExactServiceVersion } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { baseDirFlag } from "./config.ts";
import { hostShellWord } from "./invocation.ts";

const userError = (message: string) =>
  new CliError.UserError({ cause: message, userMessage: message });

const maintenanceFlags = {
  baseDir: baseDirFlag,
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
  },
  baseDir: string,
) {
  const platform = yield* HostProcess.Platform;
  const argument = hostShellWord(platform, baseDir);
  const { keyId, phase, action, recordTemp } = result;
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
          ? "No recovery is needed."
          : `Run \`t3 secrets-store recover --base-dir ${argument}\` with the server stopped (${action}).`
      : action.refuse === "restore_journal"
        ? `Run \`t3 backup recover --base-dir ${argument}\` with a compatible build.`
        : `Keep the server stopped. Use a matching disk and key backup to resolve ${action.refuse}, then run \`t3 secrets-store recover --base-dir ${argument}\`.`;
  yield* Console.log(
    `Secret store: ${layout}. Phase: ${phase}.${keyId === undefined ? "" : ` Key ID: ${keyId}.`}\n${next}`,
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
  const retryCommand = `t3 secrets-store ${operation} --base-dir ${argument}`;
  const fail = (reason: string, next: string) =>
    userError(
      `Secret-store ${operation} refused (${reason}). Keep the server stopped. Run \`${next}\`.`,
    );
  const observed = yield* Effect.promise(() =>
    statusSecretStore({ ...paths, platform, architecture }),
  );
  if (typeof observed.action !== "string") {
    return yield* fail(
      observed.action.refuse,
      observed.action.refuse === "restore_journal"
        ? `t3 backup recover --base-dir ${argument}`
        : statusCommand,
    );
  }
  if (
    operation === "recover" &&
    observed.phase === "absent" &&
    observed.action === "legacy" &&
    probeStateDirectoryStatus(paths.stateDir) === "absent"
  ) {
    return observed;
  }
  if (operation === "downgrade" && observed.action === "legacy") {
    return yield* fail("already_legacy", statusCommand);
  }
  if (operation === "upgrade" && observed.action === "v2") {
    return yield* fail("already_sealed", statusCommand);
  }
  if (operation !== "recover" && observed.action !== "legacy" && observed.action !== "v2") {
    return yield* fail("layout_recovery", recoverCommand);
  }
  if (platform !== "darwin" && platform !== "linux") {
    return yield* fail("unsupported_filesystem", statusCommand);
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
  yield* Effect.try({
    try: () => {
      using home = openSecretStoreHome(
        paths.baseDir,
        paths.stateDir,
        platform,
        architecture,
        operation === "upgrade",
      );
      home.state.assertAttached();
    },
    catch: () => fail("unsafe_home_or_filesystem", statusCommand),
  });
  yield* ServerOwnership.acquireMaintenanceOwnership(paths.serverRuntimeStatePath, {
    fileMode: 0o600,
  });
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
  const current = yield* Effect.promise(() =>
    statusSecretStore({ ...paths, platform, architecture }),
  );
  if (typeof current.action !== "string") {
    return yield* fail(current.action.refuse, statusCommand);
  }
  if (current.phase !== observed.phase || current.action !== observed.action) {
    return yield* fail("layout_changed", statusCommand);
  }
  if (operation !== "recover" && stopped.kind === "managed" && stopped.secretStoreGuard !== 2) {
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
          stopped,
          operation,
        }).pipe(
          Effect.mapError((cause) =>
            userError(`${cause.message} Run \`${statusCommand}\` to check the current store.`),
          ),
        );
  if (operation === "upgrade") {
    const { cleanLegacySecretsDirectory } = yield* Effect.promise(
      () => import("../secrets/SecretRequests.ts"),
    );
    const cleaned = yield* cleanLegacySecretsDirectory({
      stateDir: paths.stateDir,
      secretsDir: paths.secretsDir,
      owner: "secrets-store-upgrade",
      layoutLease: lease,
    }).pipe(Effect.mapError(() => fail("legacy_preflight_failed", statusCommand)));
    if (cleaned.status === "blocked") {
      const categories = [...new Set(cleaned.blockers.map((blocker) => blocker.reason))].join(", ");
      return yield* fail(categories, statusCommand);
    }
  }
  return yield* runAdmittedSecretStoreTransition({
    ...paths,
    platform,
    architecture,
    lease,
    command: operation,
    ...(previousBuild === undefined ? {} : { previousBuild }),
  }).pipe(
    Effect.mapError((cause) => {
      const { reason } = cause;
      return fail(
        reason,
        reason === "layout_recovery" || reason === "disk_io" || reason === "disk_full"
          ? recoverCommand
          : statusCommand,
      );
    }),
  );
}, Effect.scoped);

export const runSecretsStore = Effect.fn("cli.secretsStore.run")(function* (
  operation: StoreCommand,
  flags: {
    readonly baseDir: Option.Option<string>;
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
