import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  BrandConfigurationError,
  CLI_NAME,
  isMalformedPrivateVersion,
  LEGACY_CLI_NAME,
  malformedPrivateVersionMessage,
  RELEASES_REPOSITORY_ENV,
  resolveReleasesRepository,
} from "./brand.ts";
import { compareSemverVersions } from "./semver.ts";

const CLI_RELEASE_REPOSITORY = "pingdotgg/t3code";
export const CLI_RELEASES_PAGE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases`;
export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
export const CLI_RELEASE_BASE_URL_ENV = "T3CODE_RELEASE_BASE_URL";

// Keep archive keys aligned with the Linux matrix, Windows ARM64 build, and cli_archive rows in release.yml,
// and with the SSH runner's host check in packages/ssh/src/tunnel.ts.
// Node single-executables do not support darwin-x64 and segfault at startup.
const CLI_ARCHIVE_PLATFORM_KEYS = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;
export type CliArchivePlatformKey = (typeof CLI_ARCHIVE_PLATFORM_KEYS)[number];

export function cliArchivePlatformKey(
  platform: NodeJS.Platform,
  arch: string,
): CliArchivePlatformKey | undefined {
  const key = `${platform}-${arch}`;
  return CLI_ARCHIVE_PLATFORM_KEYS.find((candidate) => candidate === key);
}

/** Use System32 bsdtar on Windows; Git-for-Windows GNU tar cannot open zip archives. */
export function cliArchiveTarCommand(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
  return `${systemRoot}\\System32\\tar.exe`;
}

/**
 * The archive's name up to its version. T3 Code and WS releases keep `t3`, which installed hosts
 * request. Throws for a malformed private version.
 */
export function cliArchivePrefix(version: string) {
  if (isMalformedPrivateVersion(version)) {
    throw new BrandConfigurationError(malformedPrivateVersionMessage(version));
  }
  return isKl42CodeReleaseVersion(version) ? CLI_NAME : LEGACY_CLI_NAME;
}

export function cliArchiveFileName(version: string, platformKey: CliArchivePlatformKey): string {
  return `${cliArchivePrefix(version)}-${version}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}`;
}

const CLI_RELEASE_DEFAULT_BASE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;

export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return `${(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL).replace(/\/+$/, "")}/v${version}`;
}

/** `segments` added to `baseUrl`'s path, keeping its query, such as a signed mirror URL's token. */
export function releaseAssetUrl(baseUrl: string, ...segments: ReadonlyArray<string>): string {
  const url = new URL(baseUrl);
  url.pathname = [url.pathname.replace(/\/+$/, ""), ...segments.map(encodeURIComponent)].join("/");
  return url.toString();
}

/** A file of release `version`, from `baseUrl` laid out as GitHub's release downloads. */
export function cliReleaseAssetUrl(
  version: string,
  fileName: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return releaseAssetUrl(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL, `v${version}`, fileName);
}

export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      checksums.set(match[2], match[1].toLowerCase());
    }
  }
  return checksums;
}

export type CliReleaseChannel = "stable" | "nightly" | "preview";
export const CLI_RELEASE_CHANNELS: ReadonlyArray<CliReleaseChannel> = [
  "stable",
  "nightly",
  "preview",
];

export const WS_APP_NAME = "t3code-ws";
/** WS builds are published only here, tagged with the full version and no `v` prefix. */
export const WS_RELEASES_REPOSITORY = "klukacin/t3code-ws-releases";
export const WS_PUBLIC_RELEASE_CHECK_MESSAGE = `WS builds are published only to the private ${WS_RELEASES_REPOSITORY} repository, which public release checks cannot read. Install an exact WS version instead.`;

export function isWsReleaseVersion(version: string): boolean {
  return (
    version === "0.1.8-nightly.20261109.900002" ||
    /^\d+\.\d+\.\d+-nightly\.\d{8}\.ws-\d{6}\.[1-9]\d*$/.test(version)
  );
}

/** `<base>-nightly.<date>.kl42-<series>.<revision>`, the WS version policy under the new name. */
export function isKl42CodeReleaseVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+-nightly\.\d{8}\.kl42-\d{6}\.[1-9]\d*$/.test(version);
}

/**
 * Builds that come only from a private repository and never from public upstream releases. A
 * malformed private version counts, so callers fail on it instead of using the public releases.
 */
export const isPrivateReleaseVersion = (version: string) =>
  isWsReleaseVersion(version) ||
  isKl42CodeReleaseVersion(version) ||
  isMalformedPrivateVersion(version);

export type ReleaseLine = "kl42" | "ws" | "public";

export const releaseLineOf = (version: string): ReleaseLine =>
  isKl42CodeReleaseVersion(version) ? "kl42" : isPrivateReleaseVersion(version) ? "ws" : "public";

/** Public and WS builds predate the later lines' names and sources, and a private build refuses
 * public releases. Such a host needs one install by hand before remote updates work. */
export const canInstallReleaseLine = (from: ReleaseLine, to: ReleaseLine): boolean =>
  from === to || (from === "kl42" && to === "ws");

export const KL42CODE_RELEASES_REPOSITORY_MISSING_MESSAGE = `Set ${RELEASES_REPOSITORY_ENV} to the owner/repo that publishes kl42 Code releases, then retry.`;

/**
 * The private repository that publishes `version`; undefined when kl42 Code's is not configured.
 * Throws for any other version, so none is looked up in a repository that does not publish it.
 */
export function privateReleasesRepository(
  version: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (isKl42CodeReleaseVersion(version)) return resolveReleasesRepository(env);
  if (isWsReleaseVersion(version)) return WS_RELEASES_REPOSITORY;
  throw new BrandConfigurationError(
    isMalformedPrivateVersion(version)
      ? malformedPrivateVersionMessage(version)
      : `${version} is not a WS or kl42 Code release, and private builds install only those.`,
  );
}

export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  if (isPrivateReleaseVersion(version)) return "nightly";
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

/** Whether updating between these versions crosses Stable and Nightly. Preview builds cross nothing.
 * Hosts refuse a crossing outside a track switch, which checks the database first. */
export function crossesReleaseTrack(fromVersion: string, toVersion: string): boolean {
  const from = cliReleaseChannelOf(fromVersion);
  const to = cliReleaseChannelOf(toVersion);
  return from !== to && from !== "preview" && to !== "preview";
}

/** The desktop update track a build belongs to. Preview builds have no feed and read as Stable. */
export function desktopUpdateChannelOf(version: string): "latest" | "nightly" {
  return cliReleaseChannelOf(version) === "nightly" ? "nightly" : "latest";
}

/**
 * The update feed file a desktop app on this platform reads, which an update mirror publishes at
 * its root beside the release's CLI archives.
 */
export function updateFeedFileName(
  channel: "latest" | "nightly",
  platform: NodeJS.Platform,
  arch: string,
): string {
  if (platform === "darwin") return `${channel}-mac.yml`;
  if (platform === "linux")
    return arch === "arm64" ? `${channel}-linux-arm64.yml` : `${channel}-linux.yml`;
  return `${channel}.yml`;
}

/** Whether a track switch may install `found` after its database check cleared `checked`: any build
 * on the switch's track at least as new, since later releases only add migrations. */
export function acceptsTrackSwitchRelease(
  found: string,
  channel: "latest" | "nightly",
  checked: string,
): boolean {
  return (
    cliReleaseChannelOf(found) === (channel === "nightly" ? "nightly" : "stable") &&
    compareSemverVersions(found, checked) >= 0
  );
}

/** Page until the channel matches; nightlies can push preview/stable releases past the first page. */
export function cliReleaseIndexPageUrl(page: number): string {
  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=${page}`;
}

/** Draft assets are not downloadable. */
export function newestCliReleaseVersion(
  releases: ReadonlyArray<{
    readonly tag_name: string;
    readonly draft?: boolean | undefined;
  }>,
  channel: CliReleaseChannel,
): string | undefined {
  for (const release of releases) {
    if (release.draft) continue;
    const version = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(release.tag_name)?.[1];
    if (version === undefined || isMalformedPrivateVersion(version)) continue;
    if (cliReleaseChannelOf(version) === channel) return version;
  }
  return undefined;
}

const NpmReleaseMigrationManifest = Schema.Struct({
  t3code: Schema.Struct({ databaseMigration: Schema.Int }),
});
const decodeNpmReleaseMigrationManifest = Schema.decodeUnknownOption(NpmReleaseMigrationManifest);

/** Highest database migration a release's server knows, from its npm `t3` manifest. */
export function npmReleaseDatabaseMigration(manifest: unknown): number | undefined {
  return Option.getOrUndefined(decodeNpmReleaseMigrationManifest(manifest))?.t3code
    .databaseMigration;
}
