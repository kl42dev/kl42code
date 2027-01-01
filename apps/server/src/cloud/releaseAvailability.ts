import type { ServerUpdateCheckResult } from "@t3tools/contracts";
import { cliArchivePlatformKey } from "@t3tools/shared/cliRelease";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  isUnpublishedRelease,
  type PinnedRuntimeInstallError,
  publishedArchive,
  requireReleaseFile,
} from "./pinnedRuntime.ts";
import { canReadWsReleases, WsReleaseSourceError } from "./wsReleaseSource.ts";

const CHECK_TIMEOUT = Duration.seconds(20);

const isWsReleaseSourceError = Schema.is(WsReleaseSourceError);

/** Asks the release source this host installs from whether it has the archive of `version` for this
 * machine, without downloading it. */
export const checkReleaseAvailability = Effect.fn("cloud.release_availability.check")(function* (
  input: Omit<Parameters<typeof publishedArchive>[0], "downloadTimeout"> & {
    readonly platform: NodeJS.Platform;
    readonly arch: string;
  },
) {
  const { version, runner, platform, arch } = input;
  const platformKey = cliArchivePlatformKey(platform, arch);
  if (platformKey === undefined) {
    return {
      status: "unpublished",
      reason: `There is no release archive for ${platform}-${arch}.`,
    } satisfies ServerUpdateCheckResult;
  }
  const classify = Effect.fnUntraced(function* (
    error: PinnedRuntimeInstallError,
  ): Effect.fn.Return<ServerUpdateCheckResult> {
    const reason = error.message;
    if (isWsReleaseSourceError(error.cause)) {
      if (error.cause.failure === "transient") return { status: "unknown", reason };
      const unpublished =
        error.cause.failure === "missing" && (yield* canReadWsReleases(runner, version));
      return { status: unpublished ? "unpublished" : "blocked", reason };
    }
    return { status: isUnpublishedRelease(error) ? "unpublished" : "unknown", reason };
  });
  return yield* publishedArchive({ ...input, downloadTimeout: CHECK_TIMEOUT }, platformKey).pipe(
    Effect.flatMap(({ fileName }) => requireReleaseFile(input, fileName)),
    Effect.as<ServerUpdateCheckResult>({ status: "available" }),
    Effect.catchTags({ PinnedRuntimeInstallError: classify }),
    Effect.timeoutOrElse({
      duration: CHECK_TIMEOUT,
      orElse: () =>
        Effect.succeed<ServerUpdateCheckResult>({
          status: "unknown",
          reason: "The release source did not answer in time.",
        }),
    }),
  );
});
