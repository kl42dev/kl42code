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
import { readVerifiedLibrarySkillManifest } from "./librarySkillManifest.ts";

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
