// WS server releases live only in the private release repository and are fetched with the
// host's authenticated GitHub CLI, like the WS SSH launcher. kl42 Code releases work the same way
// from their own repository. pinnedRuntime.ts and cli/update.ts
// call these hooks; a WS install never falls back to public upstream releases.
import {
  isKl42CodeReleaseVersion,
  isPrivateReleaseVersion,
  isWsReleaseVersion,
  KL42CODE_RELEASES_REPOSITORY_MISSING_MESSAGE,
  privateReleasesRepository,
  WS_RELEASES_REPOSITORY,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
  {
    reason: Schema.String,
    /** `missing`: gh saw no such release or asset. `transient`: it got no usable answer. Absent when
     * this host needs setup first. */
    failure: Schema.optional(Schema.Literals(["missing", "transient"])),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

/** A WS or kl42 Code build, or such a target, installs only from its private releases. */
export function usesWsReleaseSource(
  targetVersion: string,
  runningVersion: string = packageJson.version,
): boolean {
  return isPrivateReleaseVersion(targetVersion) || isPrivateReleaseVersion(runningVersion);
}

export type GhOutcome =
  | { readonly kind: "spawn-failed" }
  | { readonly kind: "timed-out" }
  | { readonly kind: "exited"; readonly code: number; readonly stderr: string };

const labelOf = (version: string) => (isKl42CodeReleaseVersion(version) ? "kl42 Code" : "WS");

/** The repository `version` is published to; it never falls back to another one. */
const repositoryFor = Effect.fn("cloud.ws_release.repository")(function* (version: string) {
  const env = yield* HostProcess.Environment;
  const repository = yield* Effect.try({
    try: () => privateReleasesRepository(version, env),
    catch: (cause) =>
      new WsReleaseSourceError({
        reason: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });
  return (
    repository ??
    (yield* new WsReleaseSourceError({ reason: KL42CODE_RELEASES_REPOSITORY_MISSING_MESSAGE }))
  );
});

const setupFor = (repository: string, label: string) =>
  `Install GitHub CLI on this host and run \`gh auth login\` with an account that can read ${repository}, then retry. ${label} builds are never downloaded from public upstream.`;

interface ReleaseSubject {
  readonly version?: string;
  readonly asset?: string;
  readonly repository?: string;
  readonly label?: string;
}

const isGhSetupFailure = (outcome: Extract<GhOutcome, { kind: "exited" }>) =>
  outcome.code === 4 ||
  /gh auth login|HTTP 401|HTTP 403|Bad credentials|authentication/i.test(outcome.stderr);

const releaseFailureKind = (outcome: GhOutcome): "missing" | "transient" | undefined => {
  if (outcome.kind === "timed-out") return "transient";
  if (outcome.kind === "spawn-failed" || isGhSetupFailure(outcome)) return undefined;
  return /release not found|Could not resolve to a Repository|no assets match/i.test(outcome.stderr)
    ? "missing"
    : "transient";
};

/** Setup instructions for a failed `gh release` call; `asset` names the file being downloaded. */
export function wsReleaseFailureReason(outcome: GhOutcome, subject: ReleaseSubject): string {
  const { repository = WS_RELEASES_REPOSITORY, label = "WS" } = subject;
  const setup = setupFor(repository, label);
  const what =
    subject.version === undefined ? `${label} releases` : `${label} release ${subject.version}`;
  if (outcome.kind === "spawn-failed") {
    return `Could not run GitHub CLI (gh), which downloads ${what} from ${repository}. ${setup}`;
  }
  if (outcome.kind === "timed-out") {
    return `GitHub CLI timed out downloading ${what} from ${repository}. Check this host's connection to GitHub, then retry.`;
  }
  const stderr = outcome.stderr;
  if (isGhSetupFailure(outcome)) {
    return `GitHub CLI on this host is not authenticated for ${repository}. ${setup}`;
  }
  // gh reports an unreadable repository's release exactly like a missing one.
  if (/release not found|Could not resolve to a Repository/i.test(stderr)) {
    const check = `check that gh on this host can read that repository (\`gh auth status\`)`;
    return subject.version === undefined
      ? `GitHub CLI could not read ${repository}; ${check}.`
      : `${label} release ${subject.version} was not found in ${repository}. Publish it there with the full version as its tag, or ${check}.`;
  }
  if (/no assets match/i.test(stderr) && subject.asset !== undefined) {
    return `${what} in ${repository} has no ${subject.asset}. Publish it with the release, then retry.`;
  }
  return `GitHub CLI could not read ${what} from ${repository} (exit code ${outcome.code}). ${setup}`;
}

const runGh = Effect.fn("cloud.ws_release.gh")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  args: ReadonlyArray<string>,
  timeout: Duration.Input,
  subject: ReleaseSubject,
) {
  const fail = (outcome: GhOutcome, cause?: unknown) =>
    new WsReleaseSourceError({
      reason: wsReleaseFailureReason(outcome, subject),
      failure: releaseFailureKind(outcome),
      cause,
    });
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
    readonly timeout?: Duration.Input | undefined;
  }) {
    const { fs, path } = input;
    const repository = yield* repositoryFor(input.version);
    const label = labelOf(input.version);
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
        repository,
        "--pattern",
        input.fileName,
        "--dir",
        directory,
      ],
      input.timeout ?? GH_DOWNLOAD_TIMEOUT,
      { version: input.version, asset: input.fileName, repository, label },
    );
    return yield* fs.readFile(path.join(directory, input.fileName)).pipe(
      Effect.mapError(
        (cause) =>
          new WsReleaseSourceError({
            reason: `GitHub CLI did not save ${input.fileName} from ${label} release ${input.version}.`,
            cause,
          }),
      ),
    );
  },
  Effect.scoped,
);

const ReleaseAssets = Schema.Struct({
  assets: Schema.Array(Schema.Struct({ name: Schema.String })),
});
const decodeReleaseAssets = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseAssets));

/** The files attached to `version`'s release, which can lack one its checksum list names. */
export const listWsReleaseAssets = Effect.fn("cloud.ws_release.list_assets")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  version: string,
) {
  const repository = yield* repositoryFor(version);
  const stdout = yield* runGh(
    runner,
    ["release", "view", version, "--repo", repository, "--json", "assets"],
    GH_LIST_TIMEOUT,
    { version, repository, label: labelOf(version) },
  );
  const { assets } = yield* decodeReleaseAssets(stdout).pipe(
    Effect.mapError(
      (cause) =>
        new WsReleaseSourceError({
          reason: `GitHub CLI described ${repository} release ${version} in an unexpected shape.`,
          failure: "transient",
          cause,
        }),
    ),
  );
  return assets.map((asset) => asset.name);
});

/** Whether gh here can read the repository `version` is published to. It reports a release in an
 * unreadable repository as missing, so this tells the two apart. */
export const canReadWsReleases = Effect.fn("cloud.ws_release.can_read")(
  function* (runner: ProcessRunner.ProcessRunner["Service"], version: string) {
    const repository = yield* repositoryFor(version);
    yield* runGh(
      runner,
      ["release", "list", "--repo", repository, "--limit", "1", "--json", "tagName"],
      GH_LIST_TIMEOUT,
      { repository, label: labelOf(version) },
    );
    return true;
  },
  Effect.orElseSucceed(() => false),
);

const ReleaseList = Schema.Array(
  Schema.Struct({ tagName: Schema.String, isDraft: Schema.optional(Schema.Boolean) }),
);
const decodeReleaseList = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseList));

/** The newest published release of the running distribution, in place of the public index. */
export const newestWsReleaseVersion = Effect.fn("cloud.ws_release.newest")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  runningVersion: string = packageJson.version,
) {
  const repository = yield* repositoryFor(runningVersion);
  const label = labelOf(runningVersion);
  const stdout = yield* runGh(
    runner,
    [
      "release",
      "list",
      "--repo",
      repository,
      "--exclude-drafts",
      "--limit",
      "100",
      "--json",
      "tagName,isDraft",
    ],
    GH_LIST_TIMEOUT,
    { repository, label },
  );
  const releases = yield* decodeReleaseList(stdout).pipe(
    Effect.mapError(
      (cause) =>
        new WsReleaseSourceError({
          reason: `GitHub CLI listed ${repository} releases in an unexpected shape.`,
          cause,
        }),
    ),
  );
  const newest = releases
    .filter(
      (release) =>
        release.isDraft !== true &&
        (isWsReleaseVersion(release.tagName) || isKl42CodeReleaseVersion(release.tagName)) &&
        labelOf(release.tagName) === label,
    )
    .map((release) => release.tagName)
    .toSorted(compareExactServiceVersions)
    .at(-1);
  if (newest === undefined) {
    return yield* new WsReleaseSourceError({
      reason: `No ${label} release is published in ${repository}.`,
    });
  }
  return newest;
});
