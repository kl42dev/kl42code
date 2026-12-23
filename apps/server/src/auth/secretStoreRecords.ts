import { isSkillTreeNativeError } from "../skills/skillTreeNative.ts";
import { isRecordBasename, SecretStoreFormatError } from "./SecretStoreFormat.ts";
import { recordTempMeaning } from "./secretStoreEntries.ts";
import { SecretStoreDiskError, type StoreDirectory, StoreFile } from "./secretStoreFiles.ts";
import { RECORD_HEADER_BYTES, RECORD_TEMP_NAME } from "./secretStoreTemp.ts";

export function openSealedStoreRecord(
  directory: StoreDirectory,
  basename: string,
  stat: NonNullable<ReturnType<StoreDirectory["statAt"]>>,
) {
  if (!isRecordBasename(basename)) throw new SecretStoreFormatError({ reason: "invalid_name" });
  return directory.file(basename, stat);
}

export function openCommittedStoreRecord(directory: StoreDirectory, basename: string) {
  for (;;) {
    let fd: number;
    try {
      fd = directory.native.openFile(directory.fd, basename);
    } catch (cause) {
      if (isSkillTreeNativeError(cause) && cause.code === "ENOENT") return undefined;
      throw cause;
    }
    const file = new StoreFile(directory, basename, fd, undefined, "private", 1);
    if (file.stat.nlink === 1n) return file;
    // A rename or deletion between open and fstat may leave the descriptor unlinked.
    file[Symbol.dispose]();
  }
}

export function openSealedRecordTemp(directory: StoreDirectory, name: string, keyId: string) {
  if (!RECORD_TEMP_NAME.test(name))
    throw new SecretStoreDiskError({ reason: "unexpected_artifact" });
  const stat = directory.statAt(name);
  if (stat === null) return undefined;
  directory.requireExactName(name);
  const file = directory.file(name, stat);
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

export function sweepSealedRecordTemps(directory: StoreDirectory, keyId: string) {
  using scope = new DisposableStack();
  const temps = directory
    .names()
    .filter((name) => !isRecordBasename(name))
    .flatMap((name) => {
      const file = scope.use(openSealedRecordTemp(directory, name, keyId));
      return file === undefined ? [] : [file];
    });
  const fault = directory.maintenance ?? (() => {});
  for (const file of temps) {
    fault("record-temp:before-unlink");
    file.assertUnchanged();
    directory.native.unlink(directory.fd, file.name, "file");
    fault("record-temp:after-unlink");
  }
  if (temps.length > 0) directory.sync("record-temp-parent", fault);
}
