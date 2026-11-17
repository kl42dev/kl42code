import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

/** Names the file a generated extension reads at each agent start for Labs Active prompts. */
export const T3_ACTIVE_PROMPTS_PATH_ENV = "T3_ACTIVE_PROMPTS_PATH";

/**
 * A per-process file for agents whose instructions come from an extension hook: the server
 * rewrites it before each prompt and the hook reads it, so a change applies without a restart.
 * Removed with the session's scope.
 */
export const makeActivePromptsFile = Effect.fn("makeActivePromptsFile")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-active-prompts-" });
  const file = `${directory.replace(/\\/g, "/")}/active-prompts.md`;
  yield* fileSystem.writeFileString(file, "");
  let written = "";
  return {
    path: file,
    /** Absent text empties the file, so the hook adds nothing. */
    write: (text: string | undefined) =>
      text === written || (text === undefined && written === "")
        ? Effect.void
        : fileSystem
            .writeFileString(file, text ?? "")
            .pipe(Effect.tap(() => Effect.sync(() => (written = text ?? "")))),
  };
});
