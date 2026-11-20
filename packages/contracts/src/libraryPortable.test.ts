// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import type { LibraryRevisionFile } from "./library.ts";
import {
  LIBRARY_PORTABLE_MAX_DECODED_BYTES,
  LibraryPortableRevision,
  checkLibraryPortableFileTable,
  libraryTreeDigestInput,
} from "./libraryPortable.ts";

const digest = (value: string) =>
  `sha256:${NodeCrypto.createHash("sha256").update(value).digest("hex")}`;

const file = (path: string, content: string, executable = false): LibraryRevisionFile => ({
  path,
  size: Buffer.byteLength(content),
  executable,
  sha256: digest(content),
});

const manifest = JSON.stringify({
  schemaVersion: 1,
  packageId: "demo-pack",
  version: "1.0.0",
  components: [{ id: "hello", kind: "skill", path: "skills/hello" }],
});

const files = [
  file("t3-package.json", manifest),
  file("skills/hello/SKILL.md", "# Hello\n"),
  file("skills/hello/run.sh", "echo hi\n", true),
];

describe("libraryTreeDigestInput", () => {
  it("hashes to the revision ID the local library computes for the same files", () => {
    // Golden value from apps/server/src/library/libraryRevision.ts#computeRevisionId.
    expect(digest(libraryTreeDigestInput(files))).toBe(
      "sha256:82730b72698cd4d8853df638af6f405b8402c5457f6048432011bfb8b382c35c",
    );
    expect(libraryTreeDigestInput(files.toReversed())).toBe(libraryTreeDigestInput(files));
  });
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
      table: [...files, file("skills/hello/skill.md", "x")],
      problem: { reason: "path-collision", path: "skills/hello/skill.md" },
    },
    {
      name: "rejects a file that names another file's directory",
      table: [...files, file("skills/hello/run.sh/extra", "x")],
      problem: { reason: "path-collision", path: "skills/hello/run.sh/extra" },
    },
    {
      name: "requires the manifest",
      table: files.slice(1),
      problem: { reason: "manifest-missing" },
    },
    {
      name: "bounds the declared bytes",
      table: [...files, { ...file("big.bin", ""), size: LIBRARY_PORTABLE_MAX_DECODED_BYTES }],
      problem: { reason: "too-many-bytes" },
    },
  ])("$name", ({ table, problem }) => {
    expect(checkLibraryPortableFileTable(table)).toEqual(problem);
  });
});

describe("LibraryPortableRevision", () => {
  const envelope = (contentBase64: string) => ({
    schemaVersion: 1,
    packageId: "demo-pack",
    revisionId: digest(libraryTreeDigestInput(files)),
    files: [{ file: files[0], contentBase64 }],
  });

  it("accepts only canonical padded base64", () => {
    const decode = Schema.decodeUnknownOption(LibraryPortableRevision);
    expect(decode(envelope(Buffer.from(manifest).toString("base64")))._tag).toBe("Some");
    expect(decode(envelope("aGk"))._tag).toBe("None");
    expect(decode(envelope("aG k="))._tag).toBe("None");
    expect(decode(envelope("aGk_"))._tag).toBe("None");
  });
});
