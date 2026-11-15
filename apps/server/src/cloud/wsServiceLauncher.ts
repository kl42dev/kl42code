// WS: stable macOS service launcher and rollback-version retention for the boot service.
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { parseServiceState, serviceStateActiveVersion } from "./serviceProtocol.ts";

/**
 * macOS keys TCC and Local Network grants for a bare executable on its path, and the launcher is
 * the process they are attributed to. A fixed path keeps them across updates.
 */
export function serviceLauncherPaths(path: Path.Path, baseDir: string) {
  const directory = path.join(baseDir, "runtime", "launcher");
  return {
    directory,
    entryPath: path.join(directory, "t3"),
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
}) {
  const { fs } = input;
  // Linux keeps the versioned path: its runtime loads bundled libraries relative to itself.
  const launcher =
    input.platform === "darwin" ? serviceLauncherPaths(input.path, input.baseDir) : undefined;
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
          // Replace by rename: rewriting a running signed executable in place gets it killed.
          yield* fs.rename(tempPath, launcher.entryPath);
          yield* writeDurably(launcher.versionPath, `${input.cliVersion}\n`);
        }),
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
