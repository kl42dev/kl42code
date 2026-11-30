import { describe, expect, it } from "vite-plus/test";
import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryPackageId,
  type LibraryRevisionFile,
} from "@t3tools/contracts/library";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Result from "effect/Result";
import libraryFixture from "../../contracts/src/__fixtures__/skillsS1Library.json" with { type: "json" };
import {
  isLibrarySummaryIsoDateTime,
  librarySkillDescriptionExcerpt,
  readVerifiedLibrarySkillManifest,
} from "./librarySkillManifest.ts";

const packageId = LibraryPackageId.make(libraryFixture.limit.packageId);
const manifest = {
  schemaVersion: 1,
  packageId,
  components: [{ id: "review", kind: "skill", path: "skills/review" }],
};
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const descriptorFor = (bytes: Uint8Array): LibraryRevisionFile => ({
  path: LIBRARY_PACKAGE_MANIFEST_FILE,
  size: bytes.byteLength,
  sha256: `sha256:${bytesToHex(sha256(bytes))}`,
  executable: false,
});

describe("readVerifiedLibrarySkillManifest", () => {
  const bytes = encode(manifest);
  const descriptor = descriptorFor(bytes);
  const paths = [descriptor.path, "skills/review/SKILL.md"];
  const input = { packageId, bytes, descriptor, paths };

  it("returns the verified manifest without opening component files", () => {
    expect(readVerifiedLibrarySkillManifest(input)).toEqual(Result.succeed(manifest));
  });

  const cases: ReadonlyArray<{
    readonly name: string;
    readonly change: Partial<Parameters<typeof readVerifiedLibrarySkillManifest>[0]>;
    readonly status?: "manifest-missing";
  }> = [
    { name: "missing descriptor", change: { descriptor: undefined }, status: "manifest-missing" },
    { name: "missing bytes", change: { bytes: undefined }, status: "manifest-missing" },
    { name: "wrong descriptor", change: { descriptor: { ...descriptor, path: paths[1]! } } },
    { name: "wrong length", change: { descriptor: { ...descriptor, size: descriptor.size + 1 } } },
    {
      name: "wrong digest",
      change: { descriptor: { ...descriptor, sha256: `sha256:${"0".repeat(64)}` } },
    },
    { name: "wrong identity", change: { packageId: LibraryPackageId.make("different") } },
    { name: "missing skill file", change: { paths: [descriptor.path, "skills/review/README.md"] } },
    ...(
      [
        ["invalid UTF-8", Uint8Array.of(0xff)],
        ["invalid JSON", new TextEncoder().encode("{")],
        [
          "nested component extra property",
          encode({ ...manifest, components: [{ ...manifest.components[0], extra: true }] }),
        ],
        [
          "nested requirements extra property",
          encode({
            ...manifest,
            components: [{ ...manifest.components[0], requires: { secrets: [], extra: true } }],
          }),
        ],
        [
          "unknown dependency",
          encode({
            ...manifest,
            components: [{ ...manifest.components[0], dependsOn: ["missing"] }],
          }),
        ],
        ["empty components", encode({ ...manifest, components: [] })],
        [
          "excess components",
          encode({
            ...manifest,
            components: Array.from({ length: 1025 }, (_, index) => ({
              ...manifest.components[0],
              id: `s${index}`,
            })),
          }),
        ],
        ["unexpected fields", encode({ ...manifest, extra: true })],
        [
          "duplicate IDs",
          encode({ ...manifest, components: [...manifest.components, ...manifest.components] }),
        ],
      ] as const
    ).map(([name, invalidBytes]) => ({
      name,
      change: {
        bytes: invalidBytes,
        descriptor: descriptorFor(invalidBytes),
      },
    })),
  ];
  it.each(cases)("reports $name explicitly", ({ change, status }) => {
    expect(readVerifiedLibrarySkillManifest({ ...input, ...change })).toEqual(
      Result.fail(status ?? "manifest-invalid"),
    );
  });
});

describe("Library skill summary metadata", () => {
  it.each([
    { input: undefined, excerpt: undefined },
    { input: "   ", excerpt: undefined },
    { input: "  Review  ", excerpt: "Review" },
    { input: "x".repeat(255) + "😀", excerpt: "x".repeat(255) },
    { input: "x".repeat(254) + "😀", excerpt: "x".repeat(254) + "😀" },
  ])("excerpts a description with expected output $excerpt", ({ input, excerpt }) => {
    expect(librarySkillDescriptionExcerpt(input)).toBe(excerpt);
  });

  it.each([
    { value: "2026-11-30T12:00:00.000Z", valid: true },
    { value: "2026-11-30T12:00:00Z", valid: false },
    { value: "2026-02-30T12:00:00.000Z", valid: false },
    { value: " ".repeat(65), valid: false },
    { value: null, valid: false },
  ])("validates canonical ISO value $value", ({ value, valid }) => {
    expect(isLibrarySummaryIsoDateTime(value)).toBe(valid);
  });
});
