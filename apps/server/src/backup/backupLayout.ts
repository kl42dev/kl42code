import { isPortablePackagePath } from "@t3tools/contracts/library";

export const BACKUP_DATABASE = "userdata/statev2.sqlite";
export const BACKUP_IDENTITY = "userdata/environment-id";
const BACKUP_RECOVERY_IDENTITY = "userdata/environment-id.recovery";

const BACKUP_FILES = [
  BACKUP_DATABASE,
  BACKUP_IDENTITY,
  BACKUP_RECOVERY_IDENTITY,
  "userdata/anonymous-id",
  "userdata/settings.json",
  "userdata/keybindings.json",
  "userdata/desktop-settings.json",
  "service.env",
] as const;

const BACKUP_ATTACHMENTS = "userdata/attachments";

const BACKUP_DIRECTORIES = [
  "userdata/secrets",
  "userdata/library/blobs",
  "userdata/library/revisions",
  "userdata/library/selections",
  "userdata/themes",
  BACKUP_ATTACHMENTS,
] as const;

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
