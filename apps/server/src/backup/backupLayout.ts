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

export const BACKUP_DIRECTORIES = [
  BACKUP_SECRETS,
  "userdata/library/blobs",
  "userdata/library/revisions",
  "userdata/library/selections",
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
