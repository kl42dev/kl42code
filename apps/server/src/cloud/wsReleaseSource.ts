// WS server releases live only in the private release repository and are fetched with the
// host's authenticated GitHub CLI, like the WS SSH launcher. pinnedRuntime.ts and cli/update.ts
// call these hooks; a WS install never falls back to public upstream releases.
import { isWsReleaseVersion, WS_RELEASES_REPOSITORY } from "@t3tools/shared/cliRelease";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as ProcessRunner from "../processRunner.ts";
import { compareExactServiceVersions } from "./serviceProtocol.ts";

const GH_DOWNLOAD_TIMEOUT = Duration.minutes(10);
const GH_LIST_TIMEOUT = Duration.seconds(30);
const GH_ENV = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };

export class WsReleaseSourceError extends Schema.TaggedError<WsReleaseSourceError>()(
  "WsReleaseSourceError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

/** A WS build, or a WS target, installs only from the private WS releases. */
export function usesWsReleaseSource(
  targetVersion: string,
  runningVersion: string = packageJson.version,
): boolean {
  return isWsReleaseVersion(targetVersion) || isWsReleaseVersion(runningVersion);
}

export type GhOutcome =
  | { readonly kind: "spawn-failed" }
  | { readonly kind: "timed-out" }
  | { readonly kind: "exited"; readonly code: number; readonly stderr: string };

const SETUP = `Install GitHub CLI on this host and run \`gh auth login\` with an account that can read ${WS_RELEASES_REPOSITORY}, then retry. WS builds are never downloaded from public upstream.`;

/** Setup instructions for a failed `gh release` call; `asset` names the file being downloaded. */
export function wsReleaseFailureReason(
  outcome: GhOutcome,
  subject: { readonly version?: string; readonly asset?: string },
): string {
  const what = subject.version === undefined ? "WS releases" : `WS release ${subject.version}`;
  if (outcome.kind === "spawn-failed") {
    return `Could not run GitHub CLI (gh), which downloads ${what} from ${WS_RELEASES_REPOSITORY}. ${SETUP}`;
  }
  if (outcome.kind === "timed-out") {
    return `GitHub CLI timed out downloading ${what} from ${WS_RELEASES_REPOSITORY}. Check this host's connection to GitHub, then retry.`;
  }
  const stderr = outcome.stderr;
  if (
    outcome.code === 4 ||
    /gh auth login|HTTP 401|HTTP 403|Bad credentials|authentication/i.test(stderr)
  ) {
    return `GitHub CLI on this host is not authenticated for ${WS_RELEASES_REPOSITORY}. ${SETUP}`;
  }
  // gh reports an unreadable repository's release exactly like a missing one.
  if (/release not found|Could not resolve to a Repository/i.test(stderr)) {
    const check = `check that gh on this host can read that repository (\`gh auth status\`)`;
    return subject.version === undefined
      ? `GitHub CLI could not read ${WS_RELEASES_REPOSITORY}; ${check}.`
      : `WS release ${subject.version} was not found in ${WS_RELEASES_REPOSITORY}. Publish it there with the full version as its tag, or ${check}.`;
  }
  if (/no assets match/i.test(stderr) && subject.asset !== undefined) {
    return `${what} in ${WS_RELEASES_REPOSITORY} has no ${subject.asset}. Publish it with the release, then retry.`;
  }
  const detail = stderr.trim().split(/\r?\n/, 1)[0]?.slice(0, 200);
  return `GitHub CLI could not read ${what} from ${WS_RELEASES_REPOSITORY} (exit code ${outcome.code})${detail ? `: ${detail}` : "."}`;
}

const runGh = Effect.fn("cloud.ws_release.gh")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  args: ReadonlyArray<string>,
  timeout: Duration.Input,
  subject: { readonly version?: string; readonly asset?: string },
) {
  const fail = (outcome: GhOutcome, cause?: unknown) =>
    new WsReleaseSourceError({ reason: wsReleaseFailureReason(outcome, subject), cause });
  const result = yield* runner
    .run({ command: "gh", args, timeout, env: GH_ENV })
    .pipe(
      Effect.mapError((cause) =>
        fail({ kind: cause._tag === "ProcessTimeoutError" ? "timed-out" : "spawn-failed" }, cause),
      ),
    );
  if (result.timedOut) return yield* fail({ kind: "timed-out" });
  if (result.code !== 0) {
    return yield* fail({ kind: "exited", code: Number(result.code), stderr: result.stderr });
  }
  return result.stdout;
});

/** One asset of a WS release, downloaded with `gh release download <version>`. */
export const downloadWsReleaseAsset = Effect.fn("cloud.ws_release.download_asset")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly version: string;
    readonly fileName: string;
  }) {
    const { fs, path } = input;
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-ws-release-" })
      .pipe(
        Effect.mapError(
          (cause) =>
            new WsReleaseSourceError({ reason: "Could not prepare a download directory.", cause }),
        ),
      );
    yield* runGh(
      input.runner,
      [
        "release",
        "download",
        input.version,
        "--repo",
        WS_RELEASES_REPOSITORY,
        "--pattern",
        input.fileName,
        "--dir",
        directory,
      ],
      GH_DOWNLOAD_TIMEOUT,
      { version: input.version, asset: input.fileName },
    );
    return yield* fs.readFile(path.join(directory, input.fileName)).pipe(
      Effect.mapError(
        (cause) =>
          new WsReleaseSourceError({
            reason: `GitHub CLI did not save ${input.fileName} from WS release ${input.version}.`,
            cause,
          }),
      ),
    );
  },
  Effect.scoped,
);

const ReleaseList = Schema.Array(
  Schema.Struct({ tagName: Schema.String, isDraft: Schema.optional(Schema.Boolean) }),
);
const decodeReleaseList = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseList));

/** The newest published WS release, in place of the public release index. */
export const newestWsReleaseVersion = Effect.fn("cloud.ws_release.newest")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
) {
  const stdout = yield* runGh(
    runner,
    [
      "release",
      "list",
      "--repo",
      WS_RELEASES_REPOSITORY,
      "--exclude-drafts",
      "--limit",
      "100",
      "--json",
      "tagName,isDraft",
    ],
    GH_LIST_TIMEOUT,
    {},
  );
  const releases = yield* decodeReleaseList(stdout).pipe(
    Effect.mapError(
      (cause) =>
        new WsReleaseSourceError({
          reason: `GitHub CLI listed ${WS_RELEASES_REPOSITORY} releases in an unexpected shape.`,
          cause,
        }),
    ),
  );
  const newest = releases
    .filter((release) => release.isDraft !== true && isWsReleaseVersion(release.tagName))
    .map((release) => release.tagName)
    .toSorted(compareExactServiceVersions)
    .at(-1);
  if (newest === undefined) {
    return yield* new WsReleaseSourceError({
      reason: `No WS release is published in ${WS_RELEASES_REPOSITORY}.`,
    });
  }
  return newest;
});
