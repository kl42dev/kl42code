import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinResolvedRoot, realPathThroughExisting } from "../workspace/resolvedPaths.ts";

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const ignoreMissingCase = platform === "darwin" || platform === "win32";
  const resolve = (value: string) =>
    realPathThroughExisting(path, value).pipe(
      Effect.map((resolved) => {
        if (resolved !== null) return resolved;
        const lexical = path.resolve(value);
        return { path: lexical, missing: lexical.split(path.sep).length };
      }),
    );
  const fileDescriptors = { path: path.resolve("/dev/fd"), missing: 0 };
  return Effect.fn("ServerInternalPaths.isServerInternalPath")(function* (filePath: string) {
    const [file, stateDir, secretsDir] = yield* Effect.all(
      [resolve(filePath), resolve(config.stateDir), resolve(config.secretsDir)],
      { concurrency: "unbounded" },
    );
    return (
      isWithinResolvedRoot(path, file, secretsDir, ignoreMissingCase) ||
      (path.dirname(file.path) === stateDir.path && path.basename(file.path).includes(".sqlite")) ||
      // macOS does not resolve `/dev/fd/N` to the open file's path.
      isWithinResolvedRoot(path, file, fileDescriptors, ignoreMissingCase)
    );
  });
});
