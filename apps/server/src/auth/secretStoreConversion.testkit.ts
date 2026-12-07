import { vi } from "@effect/vitest";

import { runSecretStoreTransition } from "./SecretStoreMigration.ts";
import { assertDisposableCanonicalPath } from "../config.ts";
import * as Storage from "./secretStoreConversionStorage.ts";

export function admitFixtureConversion(baseDir: string) {
  const disposable = assertDisposableCanonicalPath(baseDir, "conversion fixture");
  return vi.spyOn(Storage, "qualifyConversionVolume").mockImplementation((native, fd, path) => {
    if (
      path !== baseDir ||
      assertDisposableCanonicalPath(path, "conversion fixture") !== disposable
    )
      throw new Error("Conversion qualification requires the selected fixture.");
    return native.storeMount(fd).id;
  });
}

export async function runFixtureTransition(input: Parameters<typeof runSecretStoreTransition>[0]) {
  if (input.command === "recover" || input.command === "startup-cleanup")
    return runSecretStoreTransition(input);
  using _profile = admitFixtureConversion(input.baseDir);
  return await runSecretStoreTransition(input);
}
