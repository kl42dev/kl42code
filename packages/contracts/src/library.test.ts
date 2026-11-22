import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  LibraryComponentId,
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
