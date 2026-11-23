import type { LibraryPortableFile } from "@t3tools/contracts/libraryPortable";
import { decodeFilePreviewText } from "@t3tools/shared/filePreview";
import { Base64 } from "effect/encoding";
import * as Result from "effect/Result";

export function wsConnectLibraryFilePreview(file: LibraryPortableFile) {
  const limit = 64 * 1024;
  const bytes = Base64.decode(file.contentBase64.slice(0, Math.ceil((limit + 1) / 3) * 4));
  if (Result.isFailure(bytes)) return null;
  try {
    return decodeFilePreviewText(bytes.success.subarray(0, limit), bytes.success.length > limit);
  } catch {
    return null;
  }
}
