// @effect-diagnostics nodeBuiltinImport:off - compiles real source files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { transform } from "oxc-transform-react";
import { describe, expect, it } from "vite-plus/test";

const settingsDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

async function compileSettingsFile(fileName: string) {
  const absolute = NodePath.join(settingsDir, fileName);
  const result = await transform(absolute, NodeFS.readFileSync(absolute, "utf8"), {
    jsx: { runtime: "automatic", development: false, refresh: false },
    reactCompiler: { reportDiagnostics: true },
  });
  expect(result.errors.map((error) => error.codeframe ?? error.message)).toEqual([]);
  return result.code;
}

describe("ConnectRegistry React Compiler prop narrowing", () => {
  it("does not pass the whole workflow state into RegistrySpacePicker, list components, or SelectionEntries", async () => {
    const [partsCode, settingsCode, projectCode, publishCode] = await Promise.all([
      compileSettingsFile("ConnectRegistryParts.tsx"),
      compileSettingsFile("ConnectRegistrySettings.tsx"),
      compileSettingsFile("ProjectRegistry.tsx"),
      compileSettingsFile("RegistryPublish.tsx"),
    ]);

    const bareStateProp = (component: string) =>
      new RegExp(`_jsx\\(${component},\\s*\\{[^}]*\\bstate\\s*(?:,|\\})`);

    for (const code of [settingsCode, projectCode, publishCode]) {
      expect(code).not.toMatch(bareStateProp("RegistrySpacePicker"));
      // The memo guard for RegistrySpacePicker must compare narrow fields, never the full state object.
      expect(code).not.toMatch(
        /if \([^)]*!== state(?:\s*\|\||\s*\))[^)]*\)\s*\{\s*\w+ = \/\* @__PURE__ \*\/ _jsx\(RegistrySpacePicker/,
      );
    }
    expect(settingsCode).not.toMatch(bareStateProp("PublishedPackagesList"));
    expect(settingsCode).not.toMatch(bareStateProp("RegisteredProjectsList"));
    expect(settingsCode).not.toMatch(bareStateProp("RevisionList"));
    expect(settingsCode).not.toMatch(bareStateProp("SelectionEntries"));
    expect(settingsCode).not.toMatch(
      /if \([^)]*!== state(?:\s*\|\||\s*\))[^)]*\)\s*\{\s*\w+ = [^;]*_jsx\((?:PublishedPackagesList|RegisteredProjectsList|RevisionList)/,
    );
    expect(projectCode).not.toMatch(bareStateProp("SelectionEntries"));
    expect(partsCode).not.toMatch(/props\.state\.teamChoices/);
  });
});
