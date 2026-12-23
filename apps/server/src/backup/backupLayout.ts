// @effect-diagnostics nodeBuiltinImport:off -- Restore containment needs native physical path resolution.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isPortablePackagePath, LIBRARY_MAX_DIRECTORY_DEPTH } from "@t3tools/contracts/library";

import { SERVICE_ENV_FILE } from "../cloud/serviceProtocol.ts";

export const BACKUP_DATABASE = "userdata/statev2.sqlite";
export const BACKUP_IDENTITY = "userdata/environment-id";
export const BACKUP_RECOVERY_IDENTITY = "userdata/environment-id.recovery";
export const BACKUP_ANONYMOUS_ID = "userdata/anonymous-id";
export type BackupArchiveVersion = 1 | 2;

export function supportsPortableBackup(platform: NodeJS.Platform) {
  return platform === "darwin" || platform === "linux";
}

export const BACKUP_FILES = [
  BACKUP_DATABASE,
  BACKUP_IDENTITY,
  BACKUP_RECOVERY_IDENTITY,
  BACKUP_ANONYMOUS_ID,
  "userdata/settings.json",
  "userdata/keybindings.json",
  "userdata/desktop-settings.json",
  SERVICE_ENV_FILE,
] as const;

export const BACKUP_ATTACHMENTS = "userdata/attachments";
export const BACKUP_SECRETS = "userdata/secrets";
export const BACKUP_PORTABLE_SECRETS = "userdata/secrets-v2";
const BACKUP_LIBRARY = "userdata/library";

export const BACKUP_DIRECTORIES = [
  BACKUP_SECRETS,
  `${BACKUP_LIBRARY}/blobs`,
  `${BACKUP_LIBRARY}/revisions`,
  `${BACKUP_LIBRARY}/selections`,
  "userdata/themes",
  BACKUP_ATTACHMENTS,
] as const;

export const BACKUP_SQLITE_SIDECARS = ["-wal", "-shm", "-journal"] as const;
export const LEGACY_DATABASE = "userdata/state.sqlite";

export const REPLACED_BACKUP_PATHS = [
  ...BACKUP_FILES,
  ...BACKUP_DIRECTORIES,
  LEGACY_DATABASE,
  ...BACKUP_SQLITE_SIDECARS.map((suffix) => BACKUP_DATABASE + suffix),
  ...BACKUP_SQLITE_SIDECARS.map((suffix) => LEGACY_DATABASE + suffix),
];

export const REPLACED_BACKUP_PATHS_V2 = REPLACED_BACKUP_PATHS.map((member) =>
  member === BACKUP_SECRETS ? BACKUP_PORTABLE_SECRETS : member,
);

export const RESTORE_DIRECTORY_MEMBERS: ReadonlyArray<string> = [
  BACKUP_PORTABLE_SECRETS,
  ...BACKUP_DIRECTORIES.filter((member) => member !== BACKUP_SECRETS),
];

export const restoreParkOrder = () => [
  ...REPLACED_BACKUP_PATHS_V2.filter((member) => member !== BACKUP_DATABASE),
  BACKUP_DATABASE,
];

export const restoreInstallOrder = (originalLayout: "empty" | "v2") => [
  ...(originalLayout === "empty" ? [BACKUP_SECRETS] : []),
  ...BACKUP_FILES.filter((member) => member !== BACKUP_DATABASE),
  ...RESTORE_DIRECTORY_MEMBERS,
  BACKUP_DATABASE,
];

function canonicalPath(path: string): string {
  try {
    return NodeFS.realpathSync.native(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    const parent = NodePath.dirname(path);
    if (parent === path) throw cause;
    return NodePath.join(canonicalPath(parent), NodePath.basename(path));
  }
}

function inside(path: string, root: string): boolean {
  const relative = NodePath.relative(root, path);
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative)
  );
}

export function isPathInsideHome(
  candidatePath: string,
  baseDir: string,
  stateDir?: string,
): boolean {
  const roots = [baseDir, `${baseDir}${NodePath.sep}userdata`];
  if (stateDir !== undefined) roots.push(stateDir);
  if (roots.some((root) => inside(candidatePath, root))) return true;
  const physical = canonicalPath(candidatePath);
  return roots.some((root) => inside(physical, canonicalPath(root)));
}

const backupFiles: ReadonlySet<string> = new Set(BACKUP_FILES);
const extraWindowsDevice = /^(?:(?:com|lpt)[¹²³]|conin\$|conout\$)(?:\..*)?$/i;

export function isBackupSecretMember(name: string, version: BackupArchiveVersion): boolean {
  const directory = version === 1 ? BACKUP_SECRETS : BACKUP_PORTABLE_SECRETS;
  return name.startsWith(`${directory}/`);
}

export function isBackupMemberName(name: string, version: BackupArchiveVersion = 1): boolean {
  if (
    !isPortablePackagePath(name) ||
    name.split("/").some((part) => extraWindowsDevice.test(part))
  ) {
    return false;
  }
  if (backupFiles.has(name)) return true;
  if (isBackupSecretMember(name, version)) {
    const basename = name.slice(name.lastIndexOf("/") + 1);
    const directory = version === 1 ? BACKUP_SECRETS : BACKUP_PORTABLE_SECRETS;
    return basename !== ".bin" && basename.endsWith(".bin") && name === `${directory}/${basename}`;
  }
  return BACKUP_DIRECTORIES.some(
    (directory) => directory !== BACKUP_SECRETS && name.startsWith(`${directory}/`),
  );
}

export function makeBackupNamespace(version: BackupArchiveVersion) {
  const entries = new Map<string, { readonly directory: boolean; readonly spelling: string }>();
  const fold = (path: string) => path.toLowerCase().toUpperCase().normalize("NFC").toLowerCase();
  return (name: string): boolean => {
    if (!isBackupMemberName(name, version)) return false;
    let depth = 0;
    for (let slash = name.indexOf("/"); slash !== -1; slash = name.indexOf("/", slash + 1)) {
      if (++depth > LIBRARY_MAX_DIRECTORY_DEPTH) return false;
      const spelling = name.slice(0, slash);
      const key = fold(spelling);
      const existing = entries.get(key);
      if (existing !== undefined && (!existing.directory || existing.spelling !== spelling)) {
        return false;
      }
      if (existing === undefined) entries.set(key, { directory: true, spelling });
    }
    const key = fold(name);
    if (entries.has(key)) return false;
    entries.set(key, { directory: false, spelling: name });
    return true;
  };
}

const KiB = 1024;
const MiB = KiB * 1024;
const GiB = MiB * 1024;
export const MAX_BACKUP_IDENTITY_BYTES = 4 * KiB; // Identity readers already use this bound.
const MAX_CONFIG_BYTES = 16 * MiB; // Config, themes, and individual secrets are small records.
export const MAX_BACKUP_RECORD_BYTES = MAX_CONFIG_BYTES;
export const PORTABLE_BACKUP_RECORD_OVERHEAD = 41;
const MAX_BULK_BYTES = 32 * GiB; // Databases, attachments, and Library data can be large.
export const MAX_CONTENT_BYTES = 64 * GiB; // Bound the combined disk use of extracted members.
export const MAX_MANIFEST_BYTES = 32 * MiB;

export function backupMemberTotal(
  name: string,
  size: number,
  total: number,
  version: BackupArchiveVersion = 1,
): number | undefined {
  const overhead =
    version === 2 && isBackupSecretMember(name, version) ? PORTABLE_BACKUP_RECORD_OVERHEAD : 0;
  const identity =
    name === BACKUP_IDENTITY || name === BACKUP_RECOVERY_IDENTITY || name === BACKUP_ANONYMOUS_ID;
  const bulk =
    name === BACKUP_DATABASE ||
    name.startsWith(`${BACKUP_ATTACHMENTS}/`) ||
    name.startsWith(`${BACKUP_LIBRARY}/`);
  const limit = identity ? MAX_BACKUP_IDENTITY_BYTES : bulk ? MAX_BULK_BYTES : MAX_CONFIG_BYTES;
  const next = total + size;
  return Number.isSafeInteger(size) &&
    size >= overhead &&
    size <= limit + overhead &&
    next <= MAX_CONTENT_BYTES
    ? next
    : undefined;
}
