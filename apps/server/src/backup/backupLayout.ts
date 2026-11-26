import { isPortablePackagePath } from "@t3tools/contracts/library";

import { SERVICE_ENV_FILE } from "../cloud/serviceProtocol.ts";

export const BACKUP_DATABASE = "userdata/statev2.sqlite";
export const BACKUP_IDENTITY = "userdata/environment-id";
export const BACKUP_RECOVERY_IDENTITY = "userdata/environment-id.recovery";
export const BACKUP_ANONYMOUS_ID = "userdata/anonymous-id";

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
const LEGACY_DATABASE = "userdata/state.sqlite";

export const REPLACED_BACKUP_PATHS = [
  ...BACKUP_FILES,
  ...BACKUP_DIRECTORIES,
  LEGACY_DATABASE,
  ...BACKUP_SQLITE_SIDECARS.map((suffix) => BACKUP_DATABASE + suffix),
  ...BACKUP_SQLITE_SIDECARS.map((suffix) => LEGACY_DATABASE + suffix),
];

const backupFiles: ReadonlySet<string> = new Set(BACKUP_FILES);
const extraWindowsDevice = /^(?:(?:com|lpt)[¹²³]|conin\$|conout\$)(?:\..*)?$/i;

export function isBackupMemberName(name: string): boolean {
  if (
    !isPortablePackagePath(name) ||
    name.split("/").some((part) => extraWindowsDevice.test(part))
  ) {
    return false;
  }
  if (backupFiles.has(name)) return true;
  if (name.startsWith("userdata/secrets/")) return /^userdata\/secrets\/[^/]+\.bin$/.test(name);
  return BACKUP_DIRECTORIES.some((directory) => name.startsWith(`${directory}/`));
}

const KiB = 1024;
const MiB = KiB * 1024;
const GiB = MiB * 1024;
export const MAX_BACKUP_IDENTITY_BYTES = 4 * KiB; // Identity readers already use this bound.
const MAX_CONFIG_BYTES = 16 * MiB; // Config, themes, and individual secrets are small records.
const MAX_BULK_BYTES = 32 * GiB; // Databases, attachments, and Library data can be large.
const MAX_CONTENT_BYTES = 64 * GiB; // Bound the combined disk use of extracted members.

export function backupMemberTotal(name: string, size: number, total: number): number | undefined {
  const identity =
    name === BACKUP_IDENTITY || name === BACKUP_RECOVERY_IDENTITY || name === BACKUP_ANONYMOUS_ID;
  const bulk =
    name === BACKUP_DATABASE ||
    name.startsWith(`${BACKUP_ATTACHMENTS}/`) ||
    name.startsWith(`${BACKUP_LIBRARY}/`);
  const limit = identity ? MAX_BACKUP_IDENTITY_BYTES : bulk ? MAX_BULK_BYTES : MAX_CONFIG_BYTES;
  const next = total + size;
  return size <= limit && next <= MAX_CONTENT_BYTES ? next : undefined;
}
