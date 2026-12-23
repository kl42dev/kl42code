import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";
import { resolveSpawnCommand, runsGitWithoutConsole } from "./shell.ts";

export type GitExecutionClass = "automatic" | "explicit";

export interface GitProcessSpawnInput {
  readonly operation: string;
  readonly executionClass: GitExecutionClass;
  readonly fsmonitor?: "off" | "builtin" | "read-config" | undefined;
  readonly checkout: string | undefined;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly forceKillAfter?: Duration.Input | undefined;
  /** Resolve the git executable via `resolveSpawnCommand` (default true). */
  readonly resolveExecutable?: boolean | undefined;
  /** Keep `"git"` when `resolveSpawnCommand` selects a shell wrapper (cmd truncates multiline args). */
  readonly shellFallbackToGit?: boolean | undefined;
  /** Pass `detached`/`windowsHide` when `runsGitWithoutConsole` applies on Windows. */
  readonly hideConsoleOnWindows?: boolean | undefined;
}

export interface PreparedGitSpawn {
  readonly command: "git";
  readonly resolvedCommand: string;
  readonly resolvedArgs: ReadonlyArray<string>;
  readonly shell: boolean;
  /**
   * Invokes `ChildProcessSpawner.spawn` eagerly before returning the annotated Effect so
   * direct synchronous throws from `spawner.spawn` remain defects outside caller mappers,
   * while typed `PlatformError` failures and defects inside the returned Effect reach them.
   */
  readonly spawn: () => Effect.Effect<
    ChildProcessSpawner.ChildProcessHandle,
    PlatformError.PlatformError,
    Scope.Scope
  >;
}

export interface GitProcessShape {
  /**
   * Resolve the Git executable and return a scoped spawn callback that records
   * `git.execution_class` on the active span and starts the child process.
   * Separating resolution from `spawn()` preserves each caller's error/defect mapping boundary.
   */
  readonly prepare: (input: GitProcessSpawnInput) => Effect.Effect<PreparedGitSpawn>;
  readonly spawn: (
    input: GitProcessSpawnInput,
  ) => Effect.Effect<
    ChildProcessSpawner.ChildProcessHandle,
    PlatformError.PlatformError,
    Scope.Scope
  >;
}

export class GitProcess extends Context.Service<GitProcess, GitProcessShape>()(
  "@t3tools/shared/GitProcess",
) {}

export const isGitExecutable = (command: string): boolean => {
  const base = command
    .trim()
    .replace(/^.*[\\/]/, "")
    .toLowerCase();
  return base === "git" || base === "git.exe";
};

/**
 * Append after inherited entries without changing argv or the user's config.
 * Windows env keys ignore case: read the last spelling of the count so command overrides win,
 * then update every spelling because Node may keep any one.
 * Leave invalid counts untouched so Git reports them.
 */
export const gitConfigEnv = (
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const countKeys = Object.keys(env).filter((name) =>
    platform === "win32" ? name.toUpperCase() === "GIT_CONFIG_COUNT" : name === "GIT_CONFIG_COUNT",
  );
  const countKey = countKeys.at(-1) ?? "GIT_CONFIG_COUNT";
  const inherited = env[countKey];
  if (
    inherited !== undefined &&
    inherited !== "" &&
    // Match Git's strtoul count syntax, including whitespace, signs and non-negative -0.
    /^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited
  ) {
    return {};
  }
  const count = inherited === undefined || inherited === "" ? 0 : Number.parseInt(inherited, 10);
  return {
    ...Object.fromEntries([...countKeys, countKey].map((name) => [name, String(count + 1)])),
    [`GIT_CONFIG_KEY_${count}`]: key,
    [`GIT_CONFIG_VALUE_${count}`]: value,
  };
};

// Failed auto-GC can leave a new full-size temporary pack after every fetch.
export const gitMaintenanceEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => {
  const maintenance = gitConfigEnv(env, "maintenance.auto", "false", platform);
  return { ...maintenance, ...gitConfigEnv({ ...env, ...maintenance }, "gc.auto", "0", platform) };
};

/**
 * A project can contain a fake bare repository whose config runs commands such as `core.fsmonitor`.
 * Require `--git-dir` or `GIT_DIR` to open bare repositories; Git before 2.38 ignores this setting.
 */
export const explicitBareRepositoryEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  gitConfigEnv(env, "safe.bareRepository", "explicit", platform);

const REPOSITORY_SELECTORS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]);

/**
 * Unsets repository selectors the server inherited, such as a Git hook's `GIT_DIR`, so Git finds
 * the repository from cwd. Spread it before a command's own env, which may still set them.
 */
export const unsetInheritedRepositoryEnv = (
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.keys(inherited)
      .filter((name) => REPOSITORY_SELECTORS.has(platform === "win32" ? name.toUpperCase() : name))
      .map((name) => [name, undefined]),
  );

export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostPlatform = yield* HostProcess.Platform;

  const prepare: GitProcessShape["prepare"] = Effect.fnUntraced(function* (input) {
    let executable = "git";
    let resolvedArgs: ReadonlyArray<string> = input.args;
    let shell: boolean | undefined;
    if (input.resolveExecutable !== false) {
      const resolveOptions =
        input.env === undefined && input.extendEnv !== false
          ? {}
          : {
              ...(input.env !== undefined ? { env: input.env } : {}),
              ...(input.extendEnv !== undefined ? { extendEnv: input.extendEnv } : {}),
            };
      if (input.shellFallbackToGit) {
        const resolved = yield* resolveSpawnCommand("git", [], resolveOptions);
        executable = resolved.shell ? "git" : resolved.command;
      } else {
        const resolved = yield* resolveSpawnCommand("git", input.args, resolveOptions);
        executable = resolved.command;
        resolvedArgs = resolved.args;
        shell = resolved.shell;
      }
    }
    const noConsole =
      input.hideConsoleOnWindows === true &&
      runsGitWithoutConsole(hostPlatform, executable, resolvedArgs);
    // A caller without an env overlay previously inherited the process environment.
    const extendEnv = input.env === undefined ? true : input.extendEnv;
    const baseEnv = extendEnv ? { ...globalThis.process.env, ...input.env } : (input.env ?? {});
    const config = gitMaintenanceEnv(baseEnv, hostPlatform);
    // An invalid inherited count leaves the overlay empty so Git can diagnose it.
    // Git before 2.31 ignores these entries; Git 2.54 still runs hooks defined in config.
    if (input.executionClass === "automatic" && Object.keys(config).length > 0) {
      const readConfig = input.fsmonitor === "read-config" && resolvedArgs[0] === "config";
      for (const [key, value] of [
        ["core.hooksPath", hostPlatform === "win32" ? "NUL" : "/dev/null"],
        ["core.fsmonitor", input.fsmonitor === "builtin" ? "true" : "false"],
        ["log.showSignature", "false"],
      ] as const) {
        if (key === "core.fsmonitor" && readConfig) continue;
        Object.assign(config, gitConfigEnv(config, key, value, hostPlatform));
      }
    }
    const command = ChildProcess.make(executable, resolvedArgs, {
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      env: { ...input.env, ...config },
      ...(extendEnv !== undefined ? { extendEnv } : {}),
      ...(shell !== undefined ? { shell } : {}),
      ...(input.forceKillAfter !== undefined ? { forceKillAfter: input.forceKillAfter } : {}),
      ...(noConsole ? { detached: true, windowsHide: true } : {}),
    });
    const spanAttributes = {
      "git.execution_class": input.executionClass,
      "git.operation": input.operation,
      ...(input.checkout === undefined ? {} : { "git.checkout": input.checkout }),
    };
    return {
      command: "git",
      resolvedCommand: executable,
      resolvedArgs,
      shell: shell ?? false,
      spawn: () => {
        const spawnEffect = spawner.spawn(command);
        return Effect.andThen(Effect.annotateCurrentSpan(spanAttributes), spawnEffect);
      },
    } satisfies PreparedGitSpawn;
  });

  const spawn: GitProcessShape["spawn"] = Effect.fnUntraced(function* (input) {
    const prepared = yield* prepare(input);
    return yield* prepared.spawn();
  });

  return GitProcess.of({ prepare, spawn });
});

export const layer = Layer.effect(GitProcess, make);

/** Reuses a provided `GitProcess` service or constructs one from the ambient `ChildProcessSpawner`. */
export const resolveOrMake = Effect.serviceOption(GitProcess).pipe(
  Effect.flatMap(
    Option.match({
      onSome: Effect.succeed,
      onNone: () => make,
    }),
  ),
);

export const layerDefault = Layer.unwrap(
  Effect.serviceOption(GitProcess).pipe(
    Effect.map(
      Option.match({
        onNone: () => layer,
        onSome: (service) => Layer.succeed(GitProcess, service),
      }),
    ),
  ),
);
