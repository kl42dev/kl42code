/**
 * kl42 Code brand identity, kept in one place so upstream files need only thin hooks.
 * Platform neutral and dependency free: web, mobile and the service launcher all load it.
 * `@public` marks names whose readers are the desktop, mobile and icon builds.
 */

/** @public */
export const PRODUCT_FAMILY = "kl42";
export const PRODUCT_NAME = "kl42 Code";
export const PRODUCT_ENDORSEMENT = "by Noscode";
export const PRODUCT_PUBLISHER = "Nosco d.o.o.";

/** Never `kl42`: that name belongs to the product family. */
export const CLI_NAME = "kl42code";
export const LEGACY_CLI_NAME = "t3";

export const APP_ID = "dev.kl42.code";
export const URL_SCHEME = "kl42code";
export const LEGACY_URL_SCHEME = "t3code";

export type IconTreatment = "light" | "dark" | "colour" | "metal" | "glass";
/** @public */
export const DEFAULT_ICON_TREATMENT: IconTreatment = "light";
export const LIGHT_ICON_COLORS = {
  tile: "#24150F",
  chevron: "#FFECCF",
  upperTriangle: "#FFB700",
  lowerTriangle: "#FF4B0B",
} as const;

export const DEFAULT_HOME_DIRNAME = ".kl42code";
export const LEGACY_HOME_DIRNAME = ".t3";
/**
 * The separate macOS desktop home under Application Support. Renaming it orphans existing profiles.
 * @public
 */
export const DESKTOP_PROFILE_DIRNAME = "kl42 Code Desktop";

export interface BootServiceIdentity {
  /** Windows task-name prefix and `%LOCALAPPDATA%` folder. */
  readonly name: string;
  readonly launchdLabel: string;
  readonly launchdPlist: string;
  readonly systemdUnit: string;
  readonly windowsTaskFile: string;
  readonly description: string;
  /** File name of the stable macOS launcher under `<home>/runtime/launcher`. */
  readonly launcherName: string;
}

/** @public */
export const BOOT_SERVICE_NAME = "kl42code";
/** @public */
export const BOOT_SERVICE_LAUNCHD_LABEL = "dev.kl42.code.service";
export const BOOT_SERVICE_SYSTEMD_UNIT = "kl42code.service";
/** @public */
export const BOOT_SERVICE_WINDOWS_TASK_FILE = "kl42code-task.xml";

export const BOOT_SERVICE: BootServiceIdentity = {
  name: BOOT_SERVICE_NAME,
  launchdLabel: BOOT_SERVICE_LAUNCHD_LABEL,
  launchdPlist: `${BOOT_SERVICE_LAUNCHD_LABEL}.plist`,
  systemdUnit: BOOT_SERVICE_SYSTEMD_UNIT,
  windowsTaskFile: BOOT_SERVICE_WINDOWS_TASK_FILE,
  description: `${PRODUCT_NAME} server`,
  launcherName: CLI_NAME,
};

/** What T3 Code and WS builds installed. Still managed in place until the home is migrated. */
export const LEGACY_BOOT_SERVICE: BootServiceIdentity = {
  name: "t3code",
  launchdLabel: "com.t3tools.t3code.service",
  launchdPlist: "com.t3tools.t3code.service.plist",
  systemdUnit: "t3code.service",
  windowsTaskFile: "t3code-task.xml",
  description: "T3 Code server",
  launcherName: LEGACY_CLI_NAME,
};

/** The identity a unit, plist or task file name belongs to. */
export function bootServiceIdentityOf(unitFile: string): BootServiceIdentity {
  return [
    LEGACY_BOOT_SERVICE.systemdUnit,
    LEGACY_BOOT_SERVICE.launchdPlist,
    LEGACY_BOOT_SERVICE.windowsTaskFile,
  ].includes(unitFile)
    ? LEGACY_BOOT_SERVICE
    : BOOT_SERVICE;
}

type Environment = Readonly<Record<string, string | undefined>>;

/** Settings with a `KL42CODE_*` name that wins over the `T3CODE_*` one. */
export const BRAND_ENV_SETTINGS = ["HOME", "LAN", "HOST", "PORT", "RELEASE_BASE_URL"] as const;
export type BrandEnvSetting = (typeof BRAND_ENV_SETTINGS)[number];

export const brandEnvName = (setting: BrandEnvSetting) => `KL42CODE_${setting}` as const;
const legacyEnvName = (setting: BrandEnvSetting) => `T3CODE_${setting}` as const;

/** Blank counts as unset, so an empty `KL42CODE_*` never hides a `T3CODE_*` value. */
export function resolveBrandEnv(env: Environment, setting: BrandEnvSetting): string | undefined {
  return [env[brandEnvName(setting)], env[legacyEnvName(setting)]].find(
    (value) => value !== undefined && value.trim() !== "",
  );
}

/** The `T3CODE_*` name code reads for a `KL42CODE_*` one; any other name is returned as is. */
export function canonicalEnvName(name: string): string {
  const setting = BRAND_ENV_SETTINGS.find((candidate) => brandEnvName(candidate) === name);
  return setting === undefined ? name : legacyEnvName(setting);
}

/**
 * Moves `KL42CODE_*` settings onto the `T3CODE_*` names, in place. Run once where a process starts:
 * everything after it reads one name, and a child given its own `T3CODE_HOME` cannot be redirected
 * by an inherited `KL42CODE_HOME`.
 */
export function applyBrandEnvironment<E extends Record<string, string | undefined>>(
  env: E,
  options?: {
    /** A service unit chose `T3CODE_HOME`; the manager's own `KL42CODE_HOME` must not replace it. */
    readonly managedHome?: boolean;
  },
): E {
  const target: Record<string, string | undefined> = env;
  if (options?.managedHome && target.T3CODE_HOME?.trim()) delete target[brandEnvName("HOME")];
  for (const setting of BRAND_ENV_SETTINGS) {
    const name = brandEnvName(setting);
    const value = target[name];
    if (value !== undefined && value.trim() !== "") target[legacyEnvName(setting)] = value;
    delete target[name];
  }
  return env;
}

/** Any of these under a home means it holds data or an installation. */
export const HOME_DATABASE_PATHS = ["userdata/statev2.sqlite", "userdata/state.sqlite"] as const;
export const HOME_IN_USE_PATHS = ["userdata", "runtime/service-state.json"] as const;

/**
 * The home to use when none was named. An unmigrated `~/.t3` stays in use, so an upgraded host
 * never starts on an empty database.
 */
export function selectDefaultHomeDirname(state: {
  /** The kl42 Code home has one of {@link HOME_DATABASE_PATHS}. */
  readonly brandHasDatabase: boolean;
  /** The legacy home has one of {@link HOME_IN_USE_PATHS}. */
  readonly legacyInUse: boolean;
}): typeof DEFAULT_HOME_DIRNAME | typeof LEGACY_HOME_DIRNAME {
  return !state.brandHasDatabase && state.legacyInUse ? LEGACY_HOME_DIRNAME : DEFAULT_HOME_DIRNAME;
}

/** `ws-900011` and `kl42-900011` are one series line; plain SemVer sorts every `kl42-` first. */
export const canonicalReleaseIdentifier = (identifier: string) =>
  identifier.replace(/^kl42-(?=\d{6}$)/, "ws-");

const RESERVED_RELEASE_TAG = /[-+.](?:kl42|ws(?=[-+.]|$))/i;
const PRIVATE_RELEASE_TAG = /^\d+\.\d+\.\d+-nightly\.\d{8}\.(?:ws|kl42)-\d{6}\.[1-9]\d*$/;

/** Uses a private release's tag but is not one, so no distribution may name, fetch or sign it. */
export const isMalformedPrivateVersion = (version: string): boolean =>
  RESERVED_RELEASE_TAG.test(version) && !PRIVATE_RELEASE_TAG.test(version);

export const malformedPrivateVersionMessage = (version: string) =>
  `'${version}' is not a valid private release version. Use <base>-nightly.<date>.kl42-<6-digit series>.<revision>, without build metadata.`;

export const RELEASES_REPOSITORY_ENV = "KL42CODE_RELEASES_REPOSITORY";
const APPLE_TEAM_ID_ENV = "KL42CODE_APPLE_TEAM_ID";
/** WEB rjesenja d.o.o., which signed the WS builds. Never valid for a kl42 Code release. */
export const LEGACY_APPLE_TEAM_ID = "5X68L55TNU";
/** Signs the upstream T3 Code releases. */
const UPSTREAM_APPLE_TEAM_ID = "ARK85ZXQ4Z";

// @effect-diagnostics-next-line extendsNativeError:off -- Build scripts and the service launcher read this without Effect.
export class BrandConfigurationError extends Error {
  override readonly name = "BrandConfigurationError";
}

/** The `owner/repo` kl42 Code releases are published to, or undefined while none is configured. */
export function resolveReleasesRepository(env: Environment): string | undefined {
  const repository = env[RELEASES_REPOSITORY_ENV]?.trim();
  if (!repository) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new BrandConfigurationError(`${RELEASES_REPOSITORY_ENV} must be an owner/repo name.`);
  }
  return repository;
}

/** The team that must sign a kl42 Code release. Throws instead of falling back to another team. */
export function requireAppleTeamId(env: Environment): string {
  const teamId = env[APPLE_TEAM_ID_ENV]?.trim().toUpperCase() ?? "";
  if (teamId === "") {
    throw new BrandConfigurationError(
      `Set ${APPLE_TEAM_ID_ENV} to the ${PRODUCT_PUBLISHER} Apple Team ID before signing a ${PRODUCT_NAME} release. There is no default team.`,
    );
  }
  if (!/^[A-Z0-9]{10}$/.test(teamId)) {
    throw new BrandConfigurationError(`${APPLE_TEAM_ID_ENV} must be a 10-character Apple Team ID.`);
  }
  if (teamId === LEGACY_APPLE_TEAM_ID || teamId === UPSTREAM_APPLE_TEAM_ID) {
    throw new BrandConfigurationError(
      `${APPLE_TEAM_ID_ENV} names the ${teamId === LEGACY_APPLE_TEAM_ID ? "legacy WS" : "upstream T3 Code"} team. ${PRODUCT_NAME} releases are signed by ${PRODUCT_PUBLISHER}.`,
    );
  }
  return teamId;
}

/** Checks `codesign -dvv` output against the required team. */
export function assertSignedByTeam(codesignOutput: string, teamId: string): void {
  const signedBy = /^TeamIdentifier=(.+)$/m.exec(codesignOutput)?.[1]?.trim();
  if (signedBy !== teamId) {
    throw new BrandConfigurationError(
      `The signature is from team ${signedBy ?? "(none)"}, not ${teamId}.`,
    );
  }
}
