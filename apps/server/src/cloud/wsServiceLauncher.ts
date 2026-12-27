// WS: stable macOS service launcher and rollback-version retention for the boot service.
import { LEGACY_CLI_NAME } from "@t3tools/shared/brand";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import {
  inspectPinnedServiceExecutable,
  inspectServiceExecutable,
  serviceExecutableDigest,
  serviceExecutableMatches,
} from "./serviceArtifactProbe.ts";
import {
  isExactServiceVersion,
  parseServiceState,
  serviceStateActiveVersion,
} from "./serviceProtocol.ts";

/**
 * macOS keys TCC and Local Network grants for a bare executable on its path, and the launcher is
 * the process they are attributed to. A fixed path keeps them across updates.
 */
export function serviceLauncherPaths(
  path: Path.Path,
  baseDir: string,
  launcherName = LEGACY_CLI_NAME as string,
) {
  const directory = path.join(baseDir, "runtime", "launcher");
  return {
    directory,
    entryPath: path.join(directory, launcherName),
    versionPath: path.join(directory, "version"),
  };
}

export function makeWsServiceLauncher(input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: string;
  readonly baseDir: string;
  readonly cliVersion: string;
  readonly runtimeEntryPath: string;
  /** Installed units name this path, so a legacy unit keeps `t3`. */
  readonly launcherName?: string;
}) {
  const { fs } = input;
  // Linux keeps the versioned path: its runtime loads bundled libraries relative to itself.
  const launcher =
    input.platform === "darwin"
      ? serviceLauncherPaths(input.path, input.baseDir, input.launcherName)
      : undefined;
  return {
    /** The program the unit starts, when it is not the versioned runtime. */
    entryPath: launcher?.entryPath,
    install: <E>(writeDurably: (filePath: string, contents: string) => Effect.Effect<void, E>) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (launcher === undefined) return;
          yield* fs.makeDirectory(launcher.directory, { recursive: true });
          const tempPath = yield* fs.makeTempFileScoped({
            directory: launcher.directory,
            prefix: ".launcher-",
          });
          yield* fs.copyFile(input.runtimeEntryPath, tempPath);
          yield* fs.chmod(tempPath, 0o755);
          yield* (yield* fs.open(tempPath, { flag: "r+" })).sync;
          // Replace by rename: rewriting a running signed executable in place gets it killed.
          yield* fs.rename(tempPath, launcher.entryPath);
          yield* writeDurably(launcher.versionPath, `${input.cliVersion}\n`);
        }),
      ),
    verifyInstallWitness: Effect.fn("cloud.ws_service_launcher.verify_install_witness")(
      function* (
        executable: Awaited<ReturnType<typeof inspectServiceExecutable>>,
        pinned: (version: string) => {
          readonly versionDir: string;
          readonly entryPath: string;
          readonly sentinelPath: string;
        },
      ) {
        if (launcher === undefined) return true;
        const version = (yield* fs.readFileString(launcher.versionPath)).trim();
        if (
          !isExactServiceVersion(version) ||
          (yield* fs.realPath(launcher.entryPath)) !== executable.path
        )
          return false;
        const runtime = pinned(version);
        if ((yield* fs.readFileString(runtime.sentinelPath)).trim() !== version) return false;
        const matching = yield* Effect.tryPromise({
          try: async () => {
            const pinnedRuntime = await inspectPinnedServiceExecutable(runtime);
            const [installedDigest, pinnedDigest] = await Promise.all([
              serviceExecutableDigest(executable.path),
              serviceExecutableDigest(pinnedRuntime.path),
            ]);
            return (
              installedDigest === pinnedDigest &&
              (await serviceExecutableMatches(launcher.entryPath, executable)) &&
              (await serviceExecutableMatches(runtime.entryPath, pinnedRuntime))
            );
          },
          catch: () => false,
        });
        return matching && (yield* fs.readFileString(launcher.versionPath)).trim() === version;
      },
      Effect.orElseSucceed(() => false),
    ),
    remove:
      launcher === undefined
        ? Effect.void
        : fs.remove(launcher.directory, { recursive: true, force: true }),
    /** A remote update activates a version without replacing the launcher it runs under. */
    isCurrent:
      launcher === undefined
        ? Effect.succeed(true)
        : fs.readFileString(launcher.versionPath).pipe(
            Effect.map((text) => text.trim() === input.cliVersion),
            Effect.orElseSucceed(() => false),
          ),
  };
}

/** The version a reinstall replaces, retained so runtime pruning keeps a rollback target. */
export function retainedPreviousVersion(
  previousStateText: Option.Option<string>,
  cliVersion: string,
): { readonly previousVersion?: string } {
  if (Option.isNone(previousStateText)) return {};
  const installedVersion = serviceStateActiveVersion(previousStateText.value);
  const previousVersion =
    installedVersion !== cliVersion
      ? installedVersion
      : parseServiceState(previousStateText.value)?.previousVersion;
  return previousVersion === undefined ? {} : { previousVersion };
}
