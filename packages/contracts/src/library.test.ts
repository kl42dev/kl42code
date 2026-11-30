import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  LibraryComponentId,
  LibraryPackageManifest,
  checkLibraryManifestComponents,
  LibraryPackageId,
  isPortablePackagePath,
  isPortablePathSegment,
} from "./library.ts";

const isPackageId = Schema.is(LibraryPackageId);
const isComponentId = Schema.is(LibraryComponentId);

describe("library identities and package paths", () => {
  it.each([
    { name: "ASCII at the 255-byte bound", segment: "a".repeat(255), portable: true },
    { name: "85 three-byte characters (255 bytes)", segment: "字".repeat(85), portable: true },
    { name: "100 three-byte characters (300 bytes)", segment: "字".repeat(100), portable: false },
    { name: "64 four-byte characters (256 bytes)", segment: "😀".repeat(64), portable: false },
    { name: "a lone surrogate", segment: "a\ud800", portable: false },
    { name: "a Windows device name", segment: "aux.plugin", portable: false },
  ])("segment: $name", ({ segment, portable }) => {
    expect(isPortablePathSegment(segment)).toBe(portable);
  });

  it("bounds a package path by UTF-8 bytes", () => {
    const segment = "字".repeat(85);
    expect(isPortablePackagePath([segment, segment, segment, segment].join("/"))).toBe(true);
    expect(isPortablePackagePath([segment, segment, segment, segment, "x"].join("/"))).toBe(false);
  });

  it.each(["con", "aux.plugin", "lpt1", "nul.kit"])(
    "rejects %s as a package or component identity",
    (id) => {
      expect(isPackageId(id)).toBe(false);
      expect(isComponentId(id)).toBe(false);
    },
  );
});

const decodeManifest = Schema.decodeUnknownSync(LibraryPackageManifest);
const supportManifest = (path: string) =>
  decodeManifest({
    schemaVersion: 1,
    packageId: "kit",
    components: [{ id: "component", kind: "support", path }],
  });

describe("manifest component paths", () => {
  it.each([
    { path: "skills/a", paths: ["skills/a/deep/x"], reason: undefined },
    { path: "README.md", paths: ["README.md"], reason: undefined },
    { path: "skills/a", paths: ["skills/ab/x"], reason: "missing-path" },
    { path: "skills/a", paths: [], reason: "missing-path" },
  ])("checks file and directory boundaries for $path with $paths", ({ path, paths, reason }) => {
    expect(checkLibraryManifestComponents(supportManifest(path), paths)?.reason).toBe(reason);
  });

  it("indexes the file table with linear path visits", () => {
    const components = Array.from({ length: 100 }, (_, index) => ({
      id: `s${index}`,
      kind: "skill",
      path: `skills/s${index}`,
    }));
    const manifest = decodeManifest({ schemaVersion: 1, packageId: "kit", components });
    const files = components.map(({ path }) => `${path}/SKILL.md`);
    let reads = 0;
    for (const [index] of components.entries()) {
      Object.defineProperty(files, index, {
        get: () => {
          reads++;
          return `skills/s${index}/SKILL.md`;
        },
      });
    }
    expect(checkLibraryManifestComponents(manifest, files)).toBeNull();
    expect(reads).toBeLessThanOrEqual(2 * files.length);
  });
});
