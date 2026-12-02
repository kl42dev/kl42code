import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { openMediaFile, readMediaFileBytes } from "../assets/MediaFile.ts";
import { makeServerInternalPathGuardForDirs } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";

const REPOSITORY_INSTRUCTIONS_MAX_BYTES = 20_000;

export const readRepositoryInstructions = Effect.fn("readRepositoryInstructions")(
  function* (
    cwd: string,
    fileName: "AGENTS.md" | "CLAUDE.md",
    serverDirs?: { readonly baseDir: string; readonly stateDir: string } | undefined,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const guardDirs =
      serverDirs ??
      (Option.isSome(serverConfig)
        ? {
            baseDir: serverConfig.value.baseDir,
            stateDir: serverConfig.value.stateDir,
            secretsDir: serverConfig.value.secretsDir,
          }
        : undefined);
    const guard =
      guardDirs === undefined ? undefined : yield* makeServerInternalPathGuardForDirs(guardDirs);
    if (guard !== undefined && (yield* guard.isProtectedPath(cwd))) return "";
    const root = yield* fileSystem.realPath(cwd);
    if (guard !== undefined && (yield* guard.isProtectedPath(root))) return "";
    const instructionPath = yield* fileSystem.realPath(path.join(root, fileName));
    const relative = path.relative(root, instructionPath);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return "";
    if (guard !== undefined && (yield* guard.isProtectedPath(instructionPath))) return "";
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* openMediaFile(
          instructionPath,
          guard === undefined ? undefined : { guard },
        );
        if (
          opened === null ||
          opened.info.size < 0n ||
          opened.info.size > BigInt(REPOSITORY_INSTRUCTIONS_MAX_BYTES)
        ) {
          return "";
        }
        const bytes = yield* readMediaFileBytes(instructionPath, opened, Number(opened.info.size));
        return new TextDecoder("utf-8").decode(bytes).trim();
      }),
    );
  },
  Effect.orElseSucceed(() => ""),
);
