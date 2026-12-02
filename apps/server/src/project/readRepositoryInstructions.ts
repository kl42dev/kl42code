import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { openMediaFile, readMediaFileBytes } from "../assets/MediaFile.ts";
import {
  makeServerInternalPathGuardForConfig,
  makeServerInternalPathGuardForDirs,
} from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { nativeRealPath } from "../workspace/resolvedPaths.ts";

const REPOSITORY_INSTRUCTIONS_MAX_BYTES = 20_000;

export const readRepositoryInstructions = Effect.fn("readRepositoryInstructions")(
  function* (
    cwd: string,
    fileName: "AGENTS.md" | "CLAUDE.md",
    serverDirs?: { readonly baseDir: string; readonly stateDir: string } | undefined,
  ) {
    const path = yield* Path.Path;
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const guard =
      serverDirs !== undefined
        ? yield* makeServerInternalPathGuardForDirs(serverDirs)
        : Option.isSome(serverConfig)
          ? yield* makeServerInternalPathGuardForConfig(serverConfig.value)
          : undefined;
    if (guard !== undefined && guard.isProtectedCanonicalPath(path.resolve(cwd))) return "";
    const root = yield* nativeRealPath(cwd);
    if (guard !== undefined && guard.isProtectedCanonicalPath(root)) return "";
    const instructionPath = yield* nativeRealPath(path.join(root, fileName));
    const relative = path.relative(root, instructionPath);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return "";
    if (guard !== undefined && guard.isProtectedCanonicalPath(instructionPath)) return "";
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
