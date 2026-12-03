import { isRecordBasename, SecretStoreFormatError } from "./SecretStoreFormat.ts";
import { recordTempMeaning } from "./secretStoreEntries.ts";
import { SecretStoreDiskError, type StoreDirectory } from "./secretStoreFiles.ts";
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
  for (const file of temps) {
    file.assertUnchanged();
    directory.native.unlink(directory.fd, file.name, "file");
  }
  if (temps.length > 0) directory.sync("record-temp-parent", () => {});
}
