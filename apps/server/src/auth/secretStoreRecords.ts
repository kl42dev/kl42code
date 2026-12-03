import { isSkillTreeNativeError } from "../skills/skillTreeNative.ts";
import { isRecordBasename, SecretStoreFormatError } from "./SecretStoreFormat.ts";
import { recordTempMeaning } from "./secretStoreEntries.ts";
import {
  isSecretStoreDiskError,
  SecretStoreDiskError,
  type StoreDirectory,
  type StoreFile,
} from "./secretStoreFiles.ts";
import { RECORD_HEADER_BYTES, RECORD_TEMP_NAME } from "./secretStoreTemp.ts";

export function openSealedStoreRecord(
  directory: StoreDirectory,
  basename: string,
  stat: NonNullable<ReturnType<StoreDirectory["statAt"]>>,
) {
  if (!isRecordBasename(basename)) throw new SecretStoreFormatError({ reason: "invalid_name" });
  return directory.file(basename, stat);
}

export function openSealedRecordTemp(directory: StoreDirectory, name: string, keyId: string) {
  if (!RECORD_TEMP_NAME.test(name))
    throw new SecretStoreDiskError({ reason: "unexpected_artifact" });
  const stat = directory.statAt(name);
  if (stat === null) return undefined;
  let file: StoreFile;
  try {
    directory.requireExactName(name);
    file = directory.file(name, stat);
  } catch (cause) {
    if (isSkillTreeNativeError(cause) && cause.reason === "missing") return undefined;
    if (
      isSecretStoreDiskError(cause) &&
      cause.reason === "unexpected_artifact" &&
      directory.statAt(name) === null
    )
      return undefined;
    throw cause;
  }
  try {
    const meaning = recordTempMeaning(
      name,
      { kind: "file", exactName: true, stat: file.stat },
      file.readBounded(RECORD_HEADER_BYTES, "prefix"),
      directory.stat.uid,
      keyId,
    );
    if (meaning !== "owned") throw new SecretStoreDiskError({ reason: "unexpected_artifact" });
    return file;
  } catch (cause) {
    file[Symbol.dispose]();
    throw cause;
  }
}
