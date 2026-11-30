import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Schema from "effect/Schema";

import {
  type LibraryComponentId,
  type LibraryPackageId,
  type LibraryRevisionFile,
  buildAuthoredMcpPackageFiles,
} from "./library.ts";
import {
  LIBRARY_PORTABLE_MAX_DECODED_BYTES,
  LibraryPortableRevision,
  checkLibraryPortableFileTable,
  isCanonicalBase64,
  libraryTreeDigestInput,
} from "./libraryPortable.ts";

const encoder = new TextEncoder();

const sha256 = (value: string) =>
  Digest.Digest.pipe(
    Effect.flatMap((digest) => digest.digestHex(Digest.sha256, encoder.encode(value))),
    Effect.map((hex) => `sha256:${hex}`),
    Effect.provide(Digest.layerWebCrypto),
  );

// Table checks never read digests, so these descriptors carry a placeholder one.
const file = (path: string, size: number, executable = false): LibraryRevisionFile => ({
  path,
  size,
  executable,
  sha256: `sha256:${"0".repeat(64)}`,
});

const manifest = JSON.stringify({
  schemaVersion: 1,
  packageId: "demo-pack",
  version: "1.0.0",
  components: [{ id: "hello", kind: "skill", path: "skills/hello" }],
});

const contents: ReadonlyArray<readonly [string, string, boolean]> = [
  ["t3-package.json", manifest, false],
  ["skills/hello/SKILL.md", "# Hello\n", false],
  ["skills/hello/run.sh", "echo hi\n", true],
];

const files = [
  file("t3-package.json", 1),
  file("skills/hello/SKILL.md", 1),
  file("skills/hello/run.sh", 1, true),
];

describe("libraryTreeDigestInput", () => {
  it.effect("hashes to the revision ID the local library computes for the same files", () =>
    Effect.gen(function* () {
      const described = yield* Effect.forEach(contents, ([path, content, executable]) =>
        sha256(content).pipe(
          Effect.map((digest) => ({
            path,
            size: encoder.encode(content).byteLength,
            executable,
            sha256: digest,
          })),
        ),
      );
      // Golden value from apps/server/src/library/libraryRevision.ts#computeRevisionId.
      expect(yield* sha256(libraryTreeDigestInput(described))).toBe(
        "sha256:82730b72698cd4d8853df638af6f405b8402c5457f6048432011bfb8b382c35c",
      );
      expect(libraryTreeDigestInput(described.toReversed())).toBe(
        libraryTreeDigestInput(described),
      );
    }),
  );
});

describe("checkLibraryPortableFileTable", () => {
  it.each([
    { name: "accepts a valid table", table: files, problem: null },
    {
      name: "rejects a repeated path",
      table: [...files, files[1]!],
      problem: { reason: "duplicate-path", path: "skills/hello/SKILL.md" },
    },
    {
      name: "rejects paths that fold together",
      table: [...files, file("skills/hello/skill.md", 1)],
      problem: { reason: "path-collision", path: "skills/hello/skill.md" },
    },
    {
      name: "rejects a file that names another file's directory",
      table: [...files, file("skills/hello/run.sh/extra", 1)],
      problem: { reason: "path-collision", path: "skills/hello/run.sh/extra" },
    },
    {
      name: "rejects one directory under two spellings",
      table: [...files, file("Docs/a.md", 1), file("docs/b.md", 1)],
      problem: { reason: "path-collision", path: "docs/b.md" },
    },
    {
      name: "accepts the local scan's directory depth",
      table: [...files, file(`${"d/".repeat(32)}x.md`, 1)],
      problem: null,
    },
    {
      name: "rejects nesting deeper than the local scan reads",
      table: [...files, file(`${"d/".repeat(33)}x.md`, 1)],
      problem: { reason: "too-deep", path: `${"d/".repeat(33)}x.md` },
    },
    ...[".env.local", "keys/ID_ED25519", ".aws/config", "skills/.DS_Store", "auth.json"].map(
      (path) => ({
        name: `rejects the credential-like name ${path}`,
        table: [...files, file(path, 1)],
        problem: { reason: "credential-name", path },
      }),
    ),
    {
      name: "accepts example environment files",
      table: [...files, file(".env.example", 1)],
      problem: null,
    },
    {
      name: "requires the manifest",
      table: files.slice(1),
      problem: { reason: "manifest-missing" },
    },
    {
      name: "bounds the declared bytes",
      table: [...files, file("big.bin", LIBRARY_PORTABLE_MAX_DECODED_BYTES)],
      problem: { reason: "too-many-bytes" },
    },
  ])("$name", ({ table, problem }) => {
    expect(checkLibraryPortableFileTable(table)).toEqual(problem);
  });
});

describe("LibraryPortableRevision", () => {
  const decode = Schema.decodeUnknownOption(LibraryPortableRevision);
  const envelope = (contentBase64: string) => ({
    schemaVersion: 1,
    packageId: "demo-pack",
    revisionId: `sha256:${"0".repeat(64)}`,
    files: [{ file: files[0], contentBase64 }],
  });
  const maxLength = Math.ceil(LIBRARY_PORTABLE_MAX_DECODED_BYTES / 3) * 4;

  it.each([
    { name: "padded standard base64", value: Base64.encode(manifest), valid: true },
    { name: "two padding characters", value: Base64.encode("h"), valid: true },
    { name: "empty content", value: "", valid: true },
    { name: "missing padding", value: "aGk", valid: false },
    { name: "whitespace", value: "aG k", valid: false },
    { name: "the URL-safe alphabet", value: "aGk_", valid: false },
    { name: "padding in the middle", value: "aA==aGk=", valid: false },
    { name: "nonzero unused bits", value: "aGl=", valid: false },
    { name: "nonzero unused bits before two pads", value: "aB==", valid: false },
  ])("canonical base64: $name", ({ value, valid }) => {
    expect(isCanonicalBase64(value)).toBe(valid);
    expect(decode(envelope(value))._tag).toBe(valid ? "Some" : "None");
  });

  it("validates a maximum-size file in one linear pass", () => {
    expect(decode(envelope("A".repeat(maxLength)))._tag).toBe("Some");
    expect(decode(envelope("A".repeat(maxLength + 4)))._tag).toBe("None");
  });

  it.effect(
    "produces identical portable tree digests for authored broker MCP packages regardless of header order",
    () =>
      Effect.gen(function* () {
        const first = buildAuthoredMcpPackageFiles({
          packageId: "acme.docs-mcp" as LibraryPackageId,
          componentId: "docs" as LibraryComponentId,
          name: "Docs MCP",
          version: "1.0.0",
          definition: {
            type: "http",
            url: "https://mcp.example.com/v1" as never,
            auth: "secret",
            headers: {
              "x-api-key": { secret: "DOCS_KEY" },
              authorization: { secret: "DOCS_AUTH" },
            },
          },
        });
        const second = buildAuthoredMcpPackageFiles({
          packageId: "acme.docs-mcp" as LibraryPackageId,
          componentId: "docs" as LibraryComponentId,
          name: "Docs MCP",
          version: "1.0.0",
          definition: {
            type: "http",
            url: "https://mcp.example.com/v1" as never,
            auth: "secret",
            headers: {
              authorization: { secret: "DOCS_AUTH" },
              "x-api-key": { secret: "DOCS_KEY" },
            },
          },
        });
        expect(first.ok).toBe(true);
        expect(second.ok).toBe(true);
        if (!first.ok || !second.ok) return;
        expect(first.files).toEqual(second.files);

        const describeFiles = (entries: typeof first.files) =>
          Effect.forEach(entries, (entry) =>
            sha256(entry.contents).pipe(
              Effect.map((digest) => ({
                file: {
                  path: entry.path,
                  size: encoder.encode(entry.contents).byteLength,
                  executable: false,
                  sha256: digest,
                },
                contentBase64: Base64.encode(entry.contents),
              })),
            ),
          );

        const portableA = yield* describeFiles(first.files);
        const portableB = yield* describeFiles(second.files);
        const table = portableA.map((entry) => entry.file);
        expect(checkLibraryPortableFileTable(table)).toBeNull();
        const revisionA = yield* sha256(libraryTreeDigestInput(table));
        const revisionB = yield* sha256(
          libraryTreeDigestInput(portableB.map((entry) => entry.file)),
        );
        expect(revisionA).toBe(revisionB);
        expect(
          decode({
            schemaVersion: 1,
            packageId: "acme.docs-mcp",
            revisionId: revisionA,
            files: portableA,
          })._tag,
        ).toBe("Some");
      }),
  );
});
