import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeReadGitEntry } from "./mainCheckout.ts";

export const makeReadGitOperation = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readGitEntry = yield* makeReadGitEntry;
  return Effect.fn("GitOperation.read")(function* (cwd: string) {
    const gitDir = yield* readGitEntry(cwd);
    if (gitDir === null) return null;
    const markers = [
      "rebase-merge",
      "rebase-apply",
      "BISECT_START",
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "sequencer",
    ];
    const present = yield* Effect.filter(
      markers,
      (marker) => fs.exists(path.join(gitDir, marker)).pipe(Effect.orElseSucceed(() => true)),
      { concurrency: 6 },
    );
    if (present.length === 0) return null;
    const read = Effect.fn("GitOperation.readRef")((file: string) =>
      fs.readFileString(path.join(gitDir, file)).pipe(
        Effect.map((value) => value.trim()),
        Effect.orElseSucceed(() => ""),
      ),
    );
    for (const marker of ["rebase-merge", "rebase-apply"]) {
      if (!present.includes(marker)) continue;
      const head = yield* read(`${marker}/head-name`);
      return { branch: head.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null };
    }
    if (present.includes("BISECT_START")) {
      const start = yield* read("BISECT_START");
      return {
        branch:
          start && !/^[0-9a-f]{40,64}$/i.test(start) && start !== "HEAD"
            ? start.replace(/^refs\/heads\//, "")
            : null,
      };
    }
    const head = yield* read("HEAD");
    return {
      branch: head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : null,
    };
  });
});
