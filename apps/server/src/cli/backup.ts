import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import { FetchHttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import { isPathInsideHome, supportsPortableBackup } from "../backup/backupLayout.ts";
import * as BootService from "../cloud/bootService.ts";
import { deriveServerPaths } from "../config.ts";

import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { baseDirFlag } from "./config.ts";
import { hostShellWord } from "./invocation.ts";

const archiveOptions = {
  archive: Argument.String("archive").pipe(
    Argument.withDescription("Path to the .t3backup archive."),
  ),
  passphraseFile: Flag.String("passphrase-file").pipe(
    Flag.withDescription("Read the passphrase from a file. Without it, prompt in the terminal."),
    Flag.optional,
  ),
};

const cliError = (message: string) =>
  new CliError.UserError({ cause: message, userMessage: message });

export const readPassphrase = Effect.fn("cli.backup.readPassphrase")(function* (
  passphraseFile: Option.Option<string>,
  confirm: boolean,
) {
  if (Option.isSome(passphraseFile)) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* expandHomePath(passphraseFile.value);
    const bytes = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(path, { flag: "r" });
        return yield* file.readAlloc(4097);
      }),
    ).pipe(
      Effect.catchTags({ PlatformError: () => cliError("Could not read the passphrase file.") }),
    );
    if (Option.isNone(bytes) || bytes.value.length > 4096) {
      return yield* cliError("The passphrase file must contain 1 to 4096 bytes.");
    }
    const value = new TextDecoder().decode(bytes.value).replace(/\r?\n$/, "");
    bytes.value.fill(0);
    if (value.length === 0) return yield* cliError("The passphrase file is empty.");
    return Redacted.make(value);
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return yield* cliError("Use --passphrase-file when running without a terminal.");
  }
  const passphrase = yield* Prompt.run(Prompt.Hidden({ message: "Backup passphrase" }));
  if (Redacted.value(passphrase).length === 0)
    return yield* cliError("Enter a non-empty passphrase.");
  if (confirm) {
    const repeated = yield* Prompt.run(Prompt.Hidden({ message: "Confirm backup passphrase" }));
    if (Redacted.value(passphrase) !== Redacted.value(repeated)) {
      return yield* cliError("The passphrases did not match.");
    }
  }
  return passphrase;
});

const archiveInput = Effect.fn("cli.backup.archiveInput")(function* (
  flags: { readonly archive: string; readonly passphraseFile: Option.Option<string> },
  confirm = false,
) {
  return {
    archivePath: yield* expandHomePath(flags.archive),
    passphrase: yield* readPassphrase(flags.passphraseFile, confirm),
  };
});

const resolveBackupBaseDir = Effect.fn("cli.backup.resolveBaseDir")(function* (
  explicit: Option.Option<string>,
) {
  const configured = yield* Config.String("T3CODE_HOME").pipe(Config.option);
  return yield* resolveBaseDir(Option.getOrUndefined(Option.orElse(explicit, () => configured)));
});

const createCommand = Command.make("create", {
  ...archiveOptions,
  baseDir: baseDirFlag,
  attachments: Flag.Boolean("attachments").pipe(
    Flag.withDescription("Include uploaded attachments. Pass --no-attachments to omit them."),
    Flag.withDefault(true),
  ),
}).pipe(
  Command.withDescription("Create an encrypted backup while T3 Code may be running."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* archiveInput(flags, true);
      const baseDir = yield* resolveBackupBaseDir(flags.baseDir);
      const Backup = yield* Effect.promise(() => import("../backup/EnvironmentBackup.ts"));
      const version = yield* Backup.EnvironmentBackup.use((backup) =>
        backup.create({ ...input, baseDir, includeAttachments: flags.attachments }),
      ).pipe(
        Effect.provide(Backup.layer),
        Effect.mapError((error) =>
          cliError(
            error._tag === "SecretStoreAdmissionError" && error.reason === "busy"
              ? "The T3 home is busy with maintenance. Wait for it to finish, then rerun `t3 backup create`."
              : error.message,
          ),
        ),
      );
      yield* Console.log(`Created V${version} backup at ${input.archivePath}.`);
    }),
  ),
);

const verifyCommand = Command.make("verify", { ...archiveOptions, baseDir: baseDirFlag }).pipe(
  Command.withDescription("Check a backup archive without opening a T3 home."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* archiveInput(flags);
      const Backup = yield* Effect.promise(() => import("../backup/EnvironmentBackup.ts"));
      const manifest = yield* Backup.EnvironmentBackup.use((backup) => backup.verify(input)).pipe(
        Effect.provide(Backup.layer),
        Effect.mapError((error) => cliError(error.message)),
      );
      yield* Console.log(`Verified V${manifest.formatVersion} backup at ${input.archivePath}.`);
    }),
  ),
);

const stoppedCheck = Effect.fn("cli.backup.stoppedCheck")(function* (
  baseDir: string,
  paths: Effect.Success<ReturnType<typeof deriveServerPaths>>,
  operation: "restore" | "recover",
) {
  const platform = yield* HostProcess.Platform;
  if (operation === "restore" && !supportsPortableBackup(platform)) return undefined;
  const Backup = yield* Effect.promise(() => import("../backup/EnvironmentBackup.ts"));
  const runner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const service = yield* BootService.make({
    ...paths,
    baseDir,
    cliVersion: packageJson.version,
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Option.isSome(runner)
      ? Effect.provideService(ProcessRunner.ProcessRunner, runner.value)
      : Effect.provide(ProcessRunner.layer),
  );
  const status = `Run \`t3 service status --base-dir ${hostShellWord(platform, baseDir)}\`.`;
  const refusal = (message: string) =>
    new Backup.EnvironmentBackupError({
      reason: "live",
      maintenanceMessage: `${message} ${status}`,
    });
  return () =>
    (operation === "recover"
      ? service.assertStoppedForRecovery
      : service.assertStoppedForMaintenance
    ).pipe(
      Effect.mapError((cause) => refusal(cause.message)),
      Effect.flatMap((stopped) =>
        operation === "restore" && stopped.kind === "managed" && stopped.secretStoreGuard !== 2
          ? refusal(
              "The installed launcher cannot start a sealed secret store. Install a compatible launcher while the home is legacy.",
            )
          : Effect.void,
      ),
    );
});

const backupMaintenanceError = (
  error: { message: string; _tag: string },
  recover: string,
  clone: boolean,
) =>
  cliError(
    error._tag === "EnvironmentBackupError" &&
      "reason" in error &&
      error.reason === "restore_conflict"
      ? `Could not recover the restore safely. Keep the server stopped and preserve the journal and staged state. Run \`${recover}\` with a compatible maintenance build.${clone ? " Keep --new-identity if you need to retry the clone restore." : ""}`
      : error.message,
  );

const restoreCommand = Command.make("restore", {
  ...archiveOptions,
  baseDir: baseDirFlag,
  replace: Flag.Boolean("replace").pipe(
    Flag.withDescription(
      "Move managed state into a private rollback folder. Create and verify a separate backup first if you need a complete copy of the previous home.",
    ),
    Flag.withDefault(false),
  ),
  newIdentity: Flag.Boolean("new-identity").pipe(
    Flag.withDescription(
      "Give the clone a new identity and clear its links, enrollment, and client access. Keep provider sign-ins in their existing provider homes.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Restore a backup to a stopped T3 Code environment."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const explicitBaseDir = Option.filter(flags.baseDir, (raw) => raw.trim().length > 0);
      if (Option.isNone(explicitBaseDir)) {
        return yield* cliError(
          "Refusing to restore without an explicit --base-dir. Pass --base-dir <path> to run `t3 backup restore`.",
        );
      }
      const baseDir = yield* resolveBaseDir(explicitBaseDir.value);
      const paths = yield* deriveServerPaths(baseDir, undefined);
      const archivePath = yield* expandHomePath(flags.archive);
      const inside = yield* Effect.try({
        try: () => isPathInsideHome(archivePath, baseDir, paths.stateDir),
        catch: () => cliError("Could not read the backup archive."),
      });
      if (inside)
        return yield* cliError(
          "Move the backup archive outside the restore target before restoring.",
        );
      const assertStopped = yield* stoppedCheck(baseDir, paths, "restore");
      if (assertStopped)
        yield* assertStopped().pipe(Effect.mapError((error) => cliError(error.message)));
      const passphrase = yield* readPassphrase(flags.passphraseFile, false);
      const recover = `t3 backup recover --base-dir ${hostShellWord(yield* HostProcess.Platform, baseDir)}`;
      const Backup = yield* Effect.promise(() => import("../backup/EnvironmentBackup.ts"));
      const restored = yield* Backup.EnvironmentBackup.use((backup) =>
        backup.restore({
          archivePath,
          passphrase,
          ...(assertStopped === undefined ? {} : { assertStopped }),
          baseDir,
          replace: flags.replace,
          newIdentity: flags.newIdentity,
        }),
      ).pipe(
        Effect.provide(Backup.layer),
        Effect.mapError((error) => backupMaintenanceError(error, recover, flags.newIdentity)),
      );
      yield* Console.log(`Restored backup to ${baseDir}.`);
      if (restored.rollbackPath !== undefined) {
        yield* Console.log(`Previous state moved to ${restored.rollbackPath}.`);
      }
      if (!flags.newIdentity) {
        yield* Console.warn("Warning: Two live T3 Code environments must never share an identity.");
      }
    }),
  ),
);

const recoverCommand = Command.make("recover", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Recover an interrupted backup restore while T3 Code is stopped."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (Option.isNone(flags.baseDir) || !flags.baseDir.value.trim()) {
        return yield* cliError("Pass an explicit --base-dir <dir> to t3 backup recover.");
      }
      const platform = yield* HostProcess.Platform;
      if (!supportsPortableBackup(platform))
        return yield* Console.log("No pending backup restore found.");
      const baseDir = yield* resolveBaseDir(flags.baseDir.value);
      const paths = yield* deriveServerPaths(baseDir, undefined);
      const assertStopped = yield* stoppedCheck(baseDir, paths, "recover");
      const recover = `t3 backup recover --base-dir ${hostShellWord(platform, baseDir)}`;
      const Backup = yield* Effect.promise(() => import("../backup/EnvironmentBackup.ts"));
      const result = yield* Backup.EnvironmentBackup.use((backup) =>
        backup.recover({ baseDir, ...(assertStopped === undefined ? {} : { assertStopped }) }),
      ).pipe(
        Effect.provide(Backup.layer),
        Effect.mapError((error) =>
          backupMaintenanceError(
            error,
            recover,
            "newIdentity" in error && error.newIdentity === true,
          ),
        ),
      );
      if (result.status === "none") return yield* Console.log("No pending backup restore found.");
      yield* Console.log(
        result.status === "aborted"
          ? "Aborted the unfinished backup restore."
          : "Recovered the backup restore.",
      );
      if (result.rollbackPath !== undefined)
        yield* Console.log(`Previous state moved to ${result.rollbackPath}.`);
    }),
  ),
);

export const backupCommand = Command.make("backup").pipe(
  Command.withDescription(
    "Create, verify, restore, or recover encrypted backups of the T3 Code environment.",
  ),
  Command.withSubcommands([createCommand, verifyCommand, restoreCommand, recoverCommand]),
);
