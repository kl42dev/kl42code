import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  DEFAULT_HOME_DIRNAME,
  HOME_DATABASE_PATHS,
  HOME_IN_USE_PATHS,
  LEGACY_HOME_DIRNAME,
  selectDefaultHomeDirname,
} from "./brand.ts";

/**
 * The data directory used when none is named: see `selectDefaultHomeDirname`.
 * `packages/ssh/src/wsLaunch.ts` repeats these rules in shell; change both together.
 */
export const resolveDefaultBaseDir = Effect.fn("defaultHome.resolveDefaultBaseDir")(function* (
  homeDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const isLink = (target: string) =>
    fs.readLink(target).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  // Only a proved absence counts: a dangling link or an unreadable home may hold the data.
  const present = (target: string) =>
    fs.exists(target).pipe(
      Effect.flatMap((exists) => (exists ? Effect.succeed(true) : isLink(target))),
      Effect.orElseSucceed(() => true),
    );
  const fileSize = (target: string) =>
    fs
      .stat(target)
      .pipe(Effect.map((info) => (info.type === "File" ? Number(info.size) : undefined)));
  // Only a file with data may hide the legacy home. SQLite keeps the first writes in the WAL, so
  // an empty main file beside a filled one is a database. A home this user may not search is not
  // proved empty, so it stays selected and its server reports the permission problem.
  const hasDatabase = Effect.fnUntraced(
    function* (relative: string) {
      const target = join(homeDirectory, DEFAULT_HOME_DIRNAME, relative);
      const size = yield* fileSize(target);
      return size === 0 ? ((yield* fileSize(`${target}-wal`)) ?? 0) > 0 : size !== undefined;
    },
    Effect.catch((error) => Effect.succeed(error.reason._tag === "PermissionDenied")),
  );
  const brand = yield* Effect.forEach(HOME_DATABASE_PATHS, hasDatabase);
  const legacy = yield* Effect.forEach(HOME_IN_USE_PATHS, (relative) =>
    present(join(homeDirectory, LEGACY_HOME_DIRNAME, relative)),
  );
  return join(
    homeDirectory,
    selectDefaultHomeDirname({
      brandHasDatabase: brand.includes(true),
      legacyInUse: legacy.includes(true),
    }),
  );
});
