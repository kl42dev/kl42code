import { assert, describe, it } from "@effect/vitest";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";

import {
  prepareCopyProvenance,
  readCopyLineageHint,
  verifyCopyProvenance,
  type CopyProvenanceFileInput,
} from "./skillCopyProvenance.ts";
import { digestSkillFileDescriptors } from "../library/librarySkillMaterializationPlan.ts";
import { sha256Digest } from "../library/libraryRevision.ts";

const packageId = "ws-tools" as LibraryPackageId;
const revisionId = `sha256:${"1".repeat(64)}` as LibraryRevisionId;
const componentId = "code-review" as LibraryComponentId;

const bytesOf = (text: string): Uint8Array => Buffer.from(text, "utf8");

describe("skillCopyProvenance", () => {
  it("computes exact frontmatter byte offset with multi-byte Unicode before t3_tree_sha256 and leaves repeated digest text in body untouched", () => {
    const zeroDigest = "0".repeat(64);
    const body = [
      "# Review Skill 🚀",
      "",
      `Placeholder text: t3_tree_sha256: "${zeroDigest}"`,
      `Repeated zeros: ${zeroDigest}`,
      "Trailing unicode: café 日本語 🧪\n",
    ].join("\n");
    const skillMd = [
      "---",
      'name: "code-review"',
      'description: "Ünicode 日本語 🚀 description before metadata"',
      "metadata:",
      '  author: "Kršimir 🚀"',
      '  t3_space_hint: "forged-untrusted-hint"',
      "---",
      body,
    ].join("\n");

    const files: ReadonlyArray<CopyProvenanceFileInput> = [
      { path: "SKILL.md", bytes: bytesOf(skillMd), executable: false },
      { path: "scripts/check.sh", bytes: bytesOf("#!/bin/sh\necho ok\n"), executable: true },
    ];
    const unmodifiedTreeDigest = digestSkillFileDescriptors(
      files.map((file) => [
        file.path,
        sha256Digest(file.bytes),
        file.bytes.byteLength,
        file.executable,
      ]),
    );

    const prepared = prepareCopyProvenance({
      packageId,
      revisionId,
      componentId,
      files,
    });
    assert.strictEqual(prepared.ok, true);
    if (!prepared.ok) return;

    assert.strictEqual(prepared.provenanceKind, "frontmatter");
    assert.isNotNull(prepared.portableDigest);
    assert.match(prepared.portableDigest!, /^[0-9a-f]{64}$/u);
    assert.notStrictEqual(prepared.descriptorDigest, unmodifiedTreeDigest);
    assert.notStrictEqual(`sha256:${prepared.portableDigest}`, unmodifiedTreeDigest);
    assert.notStrictEqual(`sha256:${prepared.portableDigest}`, prepared.descriptorDigest);

    const outputText = Buffer.from(prepared.skillMdBytes).toString("utf8");
    // Forged untrusted space hint from package was stripped when no authorized spaceHint was supplied.
    assert.notInclude(outputText, "forged-untrusted-hint");
    assert.notInclude(outputText, "t3_space_hint");
    // Existing flat string user metadata survived.
    assert.include(outputText, 'author: "Kršimir 🚀"');
    assert.include(outputText, 't3_origin_version: "1"');
    // Body bytes including repeated zero-digest text remained byte-identical.
    assert.isTrue(outputText.endsWith(body));

    // Also test a body that literally contains the computed portableDigest itself.
    const bodyWithRealDigest = `Body cites ${prepared.portableDigest} and t3_tree_sha256: "${prepared.portableDigest}"\n`;
    const withEchoBody = prepareCopyProvenance({
      packageId,
      revisionId,
      componentId,
      spaceHint: "team:alpha",
      files: [
        {
          path: "SKILL.md",
          bytes: bytesOf(
            `---\nname: code-review\ndescription: "café 日本語 🚀"\n---\n${bodyWithRealDigest}`,
          ),
          executable: false,
        },
        files[1]!,
      ],
    });
    assert.strictEqual(withEchoBody.ok, true);
    if (!withEchoBody.ok) return;
    const echoText = Buffer.from(withEchoBody.skillMdBytes).toString("utf8");
    assert.include(echoText, 't3_space_hint: "team:alpha"');
    assert.isTrue(echoText.endsWith(bodyWithRealDigest));
    const frontmatter = withEchoBody.skillMdBytes.subarray(
      0,
      withEchoBody.skillMdBytes.byteLength - Buffer.byteLength(bodyWithRealDigest),
    );
    assert.deepEqual(readCopyLineageHint(frontmatter, false), {
      packageId,
      revisionId,
      componentId,
    });
    assert.isNull(readCopyLineageHint(frontmatter.subarray(0, -1), false));

    const verified = verifyCopyProvenance([
      { path: "SKILL.md", bytes: withEchoBody.skillMdBytes, executable: false },
      files[1]!,
    ]);
    assert.strictEqual(verified.kind, "verified");
    if (verified.kind === "verified") {
      assert.strictEqual(verified.authority, "match-candidate-only");
      assert.strictEqual(verified.portableDigest, withEchoBody.portableDigest);
      assert.strictEqual(verified.provenance.spaceHint, "team:alpha");
      assert.strictEqual(verified.provenance.originVersion, "1");
    }
  });

  it("preserves LF and CRLF line endings and invalidates provenance on CRLF/LF conversion or executable mode change", () => {
    const crlfBody = "# CRLF body\r\nLine two\r\n";
    const crlfSkillMd = `---\r\nname: crlf-skill\r\ndescription: Handles CRLF\r\n---\r\n${crlfBody}`;
    const supportFile: CopyProvenanceFileInput = {
      path: "bin/run.sh",
      bytes: bytesOf("#!/bin/sh\nexit 0\n"),
      executable: true,
    };

    const prepared = prepareCopyProvenance({
      packageId,
      revisionId,
      componentId,
      files: [{ path: "SKILL.md", bytes: bytesOf(crlfSkillMd), executable: false }, supportFile],
    });
    assert.strictEqual(prepared.ok, true);
    if (!prepared.ok) return;

    const rendered = Buffer.from(prepared.skillMdBytes).toString("utf8");
    assert.isTrue(rendered.startsWith("---\r\n"));
    assert.isTrue(rendered.endsWith(crlfBody));
    // Every newline in the frontmatter uses CRLF, never bare LF.
    const frontmatterEnd = rendered.indexOf(`\r\n---\r\n`);
    assert.isAbove(frontmatterEnd, 0);
    const frontmatterSection = rendered.slice(0, frontmatterEnd);
    assert.isFalse(/(?<!\r)\n/.test(frontmatterSection));

    const verified = verifyCopyProvenance([
      { path: "SKILL.md", bytes: prepared.skillMdBytes, executable: false },
      supportFile,
    ]);
    assert.strictEqual(verified.kind, "verified");

    // Converting CRLF to LF invalidates the portable digest.
    const lfConverted = bytesOf(rendered.replaceAll("\r\n", "\n"));
    const afterLineEndingFilter = verifyCopyProvenance([
      { path: "SKILL.md", bytes: lfConverted, executable: false },
      supportFile,
    ]);
    assert.strictEqual(afterLineEndingFilter.kind, "mismatch");

    // Flipping executable mode invalidates the portable digest.
    const afterModeFlip = verifyCopyProvenance([
      { path: "SKILL.md", bytes: prepared.skillMdBytes, executable: false },
      { ...supportFile, executable: false },
    ]);
    assert.strictEqual(afterModeFlip.kind, "mismatch");
  });

  it("keeps SKILL.md byte-identical with db-only provenance when existing metadata is non-flat or ambiguous", () => {
    const cases = [
      "---\nname: a\ndescription: b\nmetadata:\n  count: 42\n---\nBody\n",
      "---\nname: a\ndescription: b\nmetadata:\n  flag: true\n---\nBody\n",
      "---\nname: a\ndescription: b\nmetadata:\n  nested:\n    inner: x\n---\nBody\n",
      "---\nname: a\ndescription: b\nmetadata:\n  tags:\n    - one\n---\nBody\n",
      "---\nname: a\ndescription: b\nmetadata: null\n---\nBody\n",
      "---\nname: a\ndescription: b\nmetadata: plain-scalar\n---\nBody\n",
      "---\nbase: &b\n  k: v\nname: a\ndescription: b\nmetadata:\n  <<: *b\n  extra: y\n---\nBody\n",
      "---\nname: a\ndescription: b\nmetadata: &anchor\n  k: v\n---\nBody\n",
    ];

    for (const source of cases) {
      const originalBytes = bytesOf(source);
      const prepared = prepareCopyProvenance({
        packageId,
        revisionId,
        componentId,
        files: [{ path: "SKILL.md", bytes: originalBytes, executable: false }],
      });
      assert.strictEqual(prepared.ok, true);
      if (!prepared.ok) continue;
      assert.strictEqual(prepared.provenanceKind, "db-only");
      assert.isNull(prepared.portableDigest);
      assert.strictEqual(Buffer.compare(prepared.skillMdBytes, originalBytes), 0);
    }
  });

  it("merges flow-style flat string metadata cleanly into canonical block-style metadata", () => {
    const source =
      '---\nname: flow\ndescription: test\nmetadata: { team: "ops", version: "2" }\n---\nBody\n';
    const prepared = prepareCopyProvenance({
      packageId,
      revisionId,
      componentId,
      files: [{ path: "SKILL.md", bytes: bytesOf(source), executable: false }],
    });
    assert.strictEqual(prepared.ok, true);
    if (!prepared.ok) return;
    assert.strictEqual(prepared.provenanceKind, "frontmatter");
    const output = Buffer.from(prepared.skillMdBytes).toString("utf8");
    assert.include(output, 'team: "ops"');
    assert.include(output, 'version: "2"');
    assert.include(output, `t3_package: "${packageId}"`);
    const verified = verifyCopyProvenance([
      { path: "SKILL.md", bytes: prepared.skillMdBytes, executable: false },
    ]);
    assert.strictEqual(verified.kind, "verified");
  });

  it("rejects absent/malformed frontmatter, hooks, and duplicate YAML or reserved keys", () => {
    const invalidCases = [
      "No frontmatter here\n",
      "---\nname: [unterminated\n---\nBody\n",
      "---\nname: a\ndescription: b\nmetadata:\n  k: x\nmetadata:\n  k: y\n---\nBody\n",
      "---\nname: a\ndescription: b\nmetadata:\n  t3_package: a\n  t3_package: b\n---\nBody\n",
      "---\nname: a\ndescription: b\nmetadata:\n  t3_tree_sha256: a\n  t3_tree_sha256: b\n---\nBody\n",
      "---\nname: a\ndescription: b\nhooks:\n  pre: echo hi\n---\nBody\n",
    ];
    for (const source of invalidCases) {
      const prepared = prepareCopyProvenance({
        packageId,
        revisionId,
        componentId,
        files: [{ path: "SKILL.md", bytes: bytesOf(source), executable: false }],
      });
      assert.strictEqual(prepared.ok, false);
    }

    // verifyCopyProvenance also refuses duplicate reserved keys in an externally edited file.
    const dupDigest = "a".repeat(64);
    const dupFile = bytesOf(
      `---\nname: a\ndescription: b\nmetadata:\n  t3_package: "${packageId}"\n  t3_revision: "${revisionId}"\n  t3_component: "${componentId}"\n  t3_origin_version: "1"\n  t3_tree_sha256: "${dupDigest}"\n  t3_tree_sha256: "${dupDigest}"\n---\nBody\n`,
    );
    const verifiedDup = verifyCopyProvenance([
      { path: "SKILL.md", bytes: dupFile, executable: false },
    ]);
    assert.strictEqual(verifiedDup.kind, "unverified");
  });

  it("preserves leading UTF-8 BOM and exact Markdown body bytes on both LF and CRLF inputs (P2-4)", () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    for (const [label, eol] of [
      ["LF", "\n"],
      ["CRLF", "\r\n"],
    ] as const) {
      const bodyText = `BODY line 1${eol}BODY line 2 — čćžšđ${eol}`;
      const raw = Buffer.concat([
        bom,
        Buffer.from(
          `---${eol}name: bom-skill${eol}description: BOM ${label}${eol}---${eol}${bodyText}`,
          "utf8",
        ),
      ]);
      const prepared = prepareCopyProvenance({
        packageId,
        revisionId,
        componentId,
        files: [{ path: "SKILL.md", bytes: raw, executable: false }],
      });
      assert.strictEqual(prepared.ok, true, `${label} should prepare cleanly`);
      if (!prepared.ok) continue;
      assert.strictEqual(prepared.provenanceKind, "frontmatter");

      const out = Buffer.from(prepared.skillMdBytes);
      // Independently scan raw bytes past the opening and closing delimiters to extract the body.
      const closeNeedle = Buffer.from(`${eol}---${eol}`, "utf8");
      const closeIndex = out.indexOf(closeNeedle, 3);
      assert.isAbove(closeIndex, 3, `${label} closing delimiter found`);
      const actualBody = out.subarray(closeIndex + closeNeedle.byteLength);
      assert.strictEqual(
        actualBody.toString("utf8"),
        bodyText,
        `${label} body must be byte-identical without stolen delimiter bytes`,
      );
      // Preserves exact 3-byte UTF-8 BOM at offset 0.
      assert.strictEqual(Buffer.compare(out.subarray(0, 3), bom), 0, `${label} keeps BOM`);

      const verified = verifyCopyProvenance([
        { path: "SKILL.md", bytes: prepared.skillMdBytes, executable: false },
      ]);
      assert.strictEqual(verified.kind, "verified", `${label} provenance verifies cleanly`);
      if (verified.kind === "verified") {
        assert.strictEqual(verified.portableDigest, prepared.portableDigest);
      }
    }
  });
});
