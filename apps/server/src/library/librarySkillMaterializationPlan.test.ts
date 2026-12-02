import { describe, expect, it } from "@effect/vitest";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryPackageRevision,
  LibraryRevisionFile,
} from "@t3tools/contracts/library";

import { buildRevision, sha256Digest } from "./libraryRevision.ts";
import {
  REJECTED_SKILL_ACTIVATION_SEGMENTS,
  SKILL_MATERIALIZATION_LIMITS,
  planSkillMaterialization,
} from "./librarySkillMaterializationPlan.ts";

const PACKAGE_ID = "acme.skills-pack" as LibraryPackageId;
const encoder = new TextEncoder();

const VALID_SKILL_MD =
  "---\nname: review\ndescription: Review code carefully.\ndisable-model-invocation: true\n---\nCheck every branch.\n";

type TreeEntry =
  | string
  | {
      readonly contents?: string;
      readonly size?: number;
      readonly executable?: boolean;
      readonly sha256?: string;
    };

function makeFixture(input: {
  readonly packageId?: string;
  readonly components: ReadonlyArray<Record<string, unknown>>;
  readonly files: Readonly<Record<string, TreeEntry>>;
}): { readonly revision: LibraryPackageRevision; readonly skillMdText: string } {
  const manifestBytes = encoder.encode(
    JSON.stringify({
      schemaVersion: 1,
      packageId: input.packageId ?? PACKAGE_ID,
      version: "1.0.0",
      components: input.components,
    }),
  );
  const revisionFiles: Array<LibraryRevisionFile> = [
    {
      path: "t3-package.json",
      size: manifestBytes.byteLength,
      executable: false,
      sha256: sha256Digest(manifestBytes),
    },
  ];
  let skillMdText = VALID_SKILL_MD;
  for (const [filePath, entry] of Object.entries(input.files)) {
    if (typeof entry === "string") {
      const bytes = encoder.encode(entry);
      if (filePath.endsWith("/SKILL.md")) skillMdText = entry;
      revisionFiles.push({
        path: filePath,
        size: bytes.byteLength,
        executable: false,
        sha256: sha256Digest(bytes),
      });
      continue;
    }
    const bytes = encoder.encode(entry.contents ?? "");
    if (filePath.endsWith("/SKILL.md") && entry.contents !== undefined) {
      skillMdText = entry.contents;
    }
    revisionFiles.push({
      path: filePath,
      size: entry.size ?? bytes.byteLength,
      executable: entry.executable ?? false,
      sha256: entry.sha256 ?? sha256Digest(bytes),
    });
  }
  const built = buildRevision({ files: revisionFiles, manifestBytes });
  if (!built.ok) {
    throw new Error(`fixture manifest rejected: ${built.problem.reason}`);
  }
  return { revision: built.revision, skillMdText };
}

describe("planSkillMaterialization", () => {
  it("plans a valid skill tree with internal support dependencies and ordinary support folders", () => {
    const ordinaryFolders = [
      "agents",
      "bin",
      "commands",
      "extensions",
      "hooks",
      "monitors",
      "prompts",
      "rules",
      "tools",
    ];
    const files: Record<string, TreeEntry> = {
      "skills/review/SKILL.md": VALID_SKILL_MD,
      "skills/review/references/checklist.md": "- verify modes\n",
      "skills/review/scripts/run.sh": { contents: "#!/bin/sh\necho ok\n", executable: true },
      "skills/review/.env.example": "API_KEY=\n",
      "skills/review/.env.sample": "API_KEY=\n",
      "skills/review/.env.template": "API_KEY=\n",
      "other/mcp.json": '{"command":"node"}',
      "other/hook.sh": { contents: "#!/bin/sh\n", executable: true },
      "skills/other-skill/SKILL.md": VALID_SKILL_MD,
    };
    for (const folder of ordinaryFolders) {
      files[`skills/review/${folder}/note.txt`] = `inside ${folder}\n`;
    }

    const { revision, skillMdText } = makeFixture({
      components: [
        {
          id: "review.v1",
          kind: "skill",
          path: "skills/review",
          dependsOn: ["internal-refs"],
        },
        {
          id: "internal-refs",
          kind: "support",
          path: "skills/review/references",
          dependsOn: ["internal-scripts"],
        },
        { id: "internal-scripts", kind: "support", path: "skills/review/scripts" },
        { id: "other-skill", kind: "skill", path: "skills/other-skill" },
        { id: "unrelated-mcp", kind: "mcp-server", path: "other/mcp.json" },
        { id: "unrelated-hook", kind: "hook", path: "other/hook.sh" },
      ],
      files,
    });

    const result = planSkillMaterialization({
      revision,
      componentId: "review.v1" as LibraryComponentId,
      skillMdText,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.plan.ref).toEqual({
      packageId: PACKAGE_ID,
      revisionId: revision.revisionId,
      componentId: "review.v1",
    });
    expect(result.plan.fileCount).toBe(6 + ordinaryFolders.length);
    expect(result.plan.files.map((entry) => entry.relativePath)).toEqual(
      [
        ".env.example",
        ".env.sample",
        ".env.template",
        "SKILL.md",
        "references/checklist.md",
        "scripts/run.sh",
        ...ordinaryFolders.map((folder) => `${folder}/note.txt`),
      ].toSorted(),
    );

    const expectedDigest = sha256Digest(
      JSON.stringify(
        result.plan.files.map(({ relativePath, descriptor }) => [
          relativePath,
          descriptor.sha256,
          descriptor.size,
          descriptor.executable,
        ]),
      ),
    );
    expect(result.plan.treeDigest).toBe(expectedDigest);
    expect(result.plan.treeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("computes a deterministic treeDigest independent of input order and base prefix, sensitive to mode and bytes", () => {
    const base = makeFixture({
      components: [{ id: "alpha", kind: "skill", path: "skills/alpha" }],
      files: {
        "skills/alpha/z.txt": "last",
        "skills/alpha/SKILL.md": VALID_SKILL_MD,
        "skills/alpha/A.txt": "first",
        "skills/alpha/run.sh": { contents: "#!/bin/sh\n", executable: true },
      },
    });
    const rebased = makeFixture({
      components: [{ id: "alpha", kind: "skill", path: "nested/dir/other-name" }],
      files: {
        "nested/dir/other-name/A.txt": "first",
        "nested/dir/other-name/run.sh": { contents: "#!/bin/sh\n", executable: true },
        "nested/dir/other-name/SKILL.md": VALID_SKILL_MD,
        "nested/dir/other-name/z.txt": "last",
      },
    });
    const nonExec = makeFixture({
      components: [{ id: "alpha", kind: "skill", path: "skills/alpha" }],
      files: {
        "skills/alpha/z.txt": "last",
        "skills/alpha/SKILL.md": VALID_SKILL_MD,
        "skills/alpha/A.txt": "first",
        "skills/alpha/run.sh": { contents: "#!/bin/sh\n", executable: false },
      },
    });

    const reversedFilesRevision: LibraryPackageRevision = {
      ...base.revision,
      files: [...base.revision.files].toReversed(),
    };
    const planA = planSkillMaterialization({
      revision: base.revision,
      componentId: "alpha" as LibraryComponentId,
      skillMdText: base.skillMdText,
    });
    const planReversed = planSkillMaterialization({
      revision: reversedFilesRevision,
      componentId: "alpha" as LibraryComponentId,
      skillMdText: base.skillMdText,
    });
    const planRebased = planSkillMaterialization({
      revision: rebased.revision,
      componentId: "alpha" as LibraryComponentId,
      skillMdText: rebased.skillMdText,
    });
    const planNonExec = planSkillMaterialization({
      revision: nonExec.revision,
      componentId: "alpha" as LibraryComponentId,
      skillMdText: nonExec.skillMdText,
    });

    expect(planA.ok && planReversed.ok && planRebased.ok && planNonExec.ok).toBe(true);
    if (!planA.ok || !planReversed.ok || !planRebased.ok || !planNonExec.ok) return;

    // UTF-16 code-unit order places uppercase 'A.txt' and 'SKILL.md' ahead of lowercase 'run.sh'/'z.txt'.
    expect(planA.plan.files.map((file) => file.relativePath)).toEqual([
      "A.txt",
      "SKILL.md",
      "run.sh",
      "z.txt",
    ]);
    expect(planReversed.plan.treeDigest).toBe(planA.plan.treeDigest);
    expect(planRebased.plan.treeDigest).toBe(planA.plan.treeDigest);
    expect(planNonExec.plan.treeDigest).not.toBe(planA.plan.treeDigest);
  });

  it("rejects missing components and non-skill component kinds", () => {
    const { revision } = makeFixture({
      components: [
        { id: "review", kind: "skill", path: "skills/review" },
        { id: "shared", kind: "support", path: "shared" },
        { id: "mcp", kind: "mcp-server", path: "mcp/server.json" },
        { id: "hook", kind: "hook", path: "hooks/run.sh" },
        { id: "agent", kind: "agent", path: "agents/helper.md" },
      ],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "shared/ref.md": "ref",
        "mcp/server.json": '{"command":"node"}',
        "hooks/run.sh": "#!/bin/sh\n",
        "agents/helper.md": "helper",
      },
    });

    expect(
      planSkillMaterialization({
        revision,
        componentId: "missing" as LibraryComponentId,
        skillMdText: VALID_SKILL_MD,
      }),
    ).toMatchObject({ ok: false, reason: "component-not-found" });

    for (const nonSkillId of ["shared", "mcp", "hook", "agent"]) {
      expect(
        planSkillMaterialization({
          revision,
          componentId: nonSkillId as LibraryComponentId,
          skillMdText: VALID_SKILL_MD,
        }),
        nonSkillId,
      ).toMatchObject({ ok: false, reason: "not-skill" });
    }
  });

  it.each([
    {
      label: "skill requires a secret",
      components: [
        {
          id: "review",
          kind: "skill",
          path: "skills/review",
          requires: { secrets: ["API_TOKEN"] },
        },
      ],
      files: { "skills/review/SKILL.md": VALID_SKILL_MD },
    },
    {
      label: "internal support dependency requires a secret",
      components: [
        { id: "review", kind: "skill", path: "skills/review", dependsOn: ["refs"] },
        {
          id: "refs",
          kind: "support",
          path: "skills/review/refs",
          requires: { secrets: ["API_TOKEN"] },
        },
      ],
      files: { "skills/review/SKILL.md": VALID_SKILL_MD, "skills/review/refs/a.md": "a" },
    },
    {
      label: "sibling support dependency outside skill directory",
      components: [
        { id: "review", kind: "skill", path: "skills/review", dependsOn: ["shared"] },
        { id: "shared", kind: "support", path: "shared" },
      ],
      files: { "skills/review/SKILL.md": VALID_SKILL_MD, "shared/checklist.md": "x" },
    },
    {
      label: "ancestor support dependency",
      components: [
        { id: "review", kind: "skill", path: "skills/review", dependsOn: ["parent"] },
        { id: "parent", kind: "support", path: "skills" },
      ],
      files: { "skills/review/SKILL.md": VALID_SKILL_MD, "skills/shared.md": "x" },
    },
    {
      label: "transitive support dependency outside skill directory",
      components: [
        { id: "review", kind: "skill", path: "skills/review", dependsOn: ["inner"] },
        { id: "inner", kind: "support", path: "skills/review/inner", dependsOn: ["outer"] },
        { id: "outer", kind: "support", path: "outer" },
      ],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/inner/a.md": "a",
        "outer/b.md": "b",
      },
    },
    {
      label: "closure includes another skill",
      components: [
        { id: "review", kind: "skill", path: "skills/review", dependsOn: ["other"] },
        { id: "other", kind: "skill", path: "skills/other" },
      ],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/other/SKILL.md": VALID_SKILL_MD,
      },
    },
    {
      label: "closure includes an mcp-server component",
      components: [
        { id: "review", kind: "skill", path: "skills/review", dependsOn: ["srv"] },
        { id: "srv", kind: "mcp-server", path: "skills/review/server-def.json" },
      ],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/server-def.json": '{"command":"node"}',
      },
    },
    {
      label: "closure includes a hook component",
      components: [
        { id: "review", kind: "skill", path: "skills/review", dependsOn: ["hk"] },
        { id: "hk", kind: "hook", path: "skills/review/run-hook.sh" },
      ],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/run-hook.sh": "#!/bin/sh\n",
      },
    },
    {
      label: "embedded mcp-server inside skill directory even when omitted from dependsOn",
      components: [
        { id: "review", kind: "skill", path: "skills/review" },
        { id: "embedded-mcp", kind: "mcp-server", path: "skills/review/srv.json" },
      ],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/srv.json": '{"command":"node"}',
      },
    },
    {
      label: "embedded hook inside skill directory even when omitted from dependsOn",
      components: [
        { id: "review", kind: "skill", path: "skills/review" },
        { id: "embedded-hook", kind: "hook", path: "skills/review/hooks/on-load.sh" },
      ],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/hooks/on-load.sh": "#!/bin/sh\n",
      },
    },
    {
      label: "embedded agent inside skill directory even when omitted from dependsOn",
      components: [
        { id: "review", kind: "skill", path: "skills/review" },
        { id: "embedded-agent", kind: "agent", path: "skills/review/agents/sub.md" },
      ],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/agents/sub.md": "agent",
      },
    },
  ])("rejects disallowed closure/layout: $label", ({ components, files }) => {
    const { revision, skillMdText } = makeFixture({ components, files });
    expect(
      planSkillMaterialization({
        revision,
        componentId: "review" as LibraryComponentId,
        skillMdText,
      }),
    ).toMatchObject({ ok: false, reason: "unsupported-layout" });
  });

  it.each([
    { label: "missing frontmatter", text: "# No frontmatter\nBody text.\n" },
    { label: "malformed YAML frontmatter", text: "---\nname: [unterminated\n---\nBody.\n" },
    { label: "non-object YAML frontmatter", text: "---\n- list\n- item\n---\nBody.\n" },
    {
      label: "embedded hooks object in frontmatter",
      text: "---\nname: review\nhooks:\n  PreToolUse:\n    - command: echo hi\n---\nBody.\n",
    },
    {
      label: "embedded hooks null in frontmatter",
      text: "---\nname: review\nhooks: null\n---\nBody.\n",
    },
  ])("rejects invalid SKILL.md frontmatter: $label", ({ text }) => {
    const { revision } = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: { "skills/review/SKILL.md": text },
    });
    expect(
      planSkillMaterialization({
        revision,
        componentId: "review" as LibraryComponentId,
        skillMdText: text,
      }),
    ).toMatchObject({ ok: false, reason: "unsupported-layout" });
  });

  it("rejects missing root SKILL.md and lowercase-only root skill.md", () => {
    const { revision } = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/notes.md": "notes",
      },
    });
    const withoutSkillMd: LibraryPackageRevision = {
      ...revision,
      files: revision.files.filter((file) => file.path !== "skills/review/SKILL.md"),
    };
    expect(
      planSkillMaterialization({
        revision: withoutSkillMd,
        componentId: "review" as LibraryComponentId,
        skillMdText: VALID_SKILL_MD,
      }),
    ).toMatchObject({ ok: false, reason: "unsupported-layout" });

    const lowercaseOnly: LibraryPackageRevision = {
      ...revision,
      files: revision.files.map((file) =>
        file.path === "skills/review/SKILL.md" ? { ...file, path: "skills/review/skill.md" } : file,
      ),
    };
    expect(
      planSkillMaterialization({
        revision: lowercaseOnly,
        componentId: "review" as LibraryComponentId,
        skillMdText: VALID_SKILL_MD,
      }),
    ).toMatchObject({ ok: false, reason: "unsupported-layout" });
  });

  it("rejects every frozen activation/config dotfile and manifest anywhere in the skill tree", () => {
    const expectedFrozenSegments = [
      ".agents",
      ".app.json",
      ".claude",
      ".claude-plugin",
      ".codex",
      ".codex-plugin",
      ".cursor",
      ".cursor-plugin",
      ".dap.json",
      ".dap.yaml",
      ".dap.yml",
      ".gemini",
      ".lsp.json",
      ".lsp.yaml",
      ".lsp.yml",
      ".mcp.json",
      ".mcp.yaml",
      ".mcp.yml",
      ".omp",
      ".omp-plugin",
      "dap.json",
      "dap.yaml",
      "dap.yml",
      "lsp.json",
      "lsp.yaml",
      "lsp.yml",
      "marketplace.json",
      "mcp.json",
      "mcp.yaml",
      "mcp.yml",
      "plugin.json",
      "settings.json",
      "t3-mcp.json",
      "t3-package.json",
    ];
    expect(expectedFrozenSegments).toHaveLength(34);
    expect([...REJECTED_SKILL_ACTIVATION_SEGMENTS].toSorted()).toEqual(expectedFrozenSegments);

    for (const segment of expectedFrozenSegments) {
      const upper = segment.toUpperCase();
      for (const relativePath of [`${segment}`, `nested/dir/${upper}`, `${segment}/inside.txt`]) {
        const { revision, skillMdText } = makeFixture({
          components: [{ id: "review", kind: "skill", path: "skills/review" }],
          files: {
            "skills/review/SKILL.md": VALID_SKILL_MD,
            [`skills/review/${relativePath}`]: "inert",
          },
        });
        expect(
          planSkillMaterialization({
            revision,
            componentId: "review" as LibraryComponentId,
            skillMdText,
          }),
          relativePath,
        ).toMatchObject({ ok: false, reason: "unsafe-path" });
      }
    }
  });

  it.each([
    { label: "nested SKILL.md", extraPath: "sub/SKILL.md" },
    { label: "nested lowercase skill.md", extraPath: "a/b/skill.md" },
    { label: "nested directory named SKILL.md", extraPath: "sub/Skill.MD/doc.txt" },
    { label: "sensitive .env", extraPath: ".env" },
    { label: "sensitive .ENV uppercase", extraPath: "nested/.ENV" },
    { label: "sensitive .env.local", extraPath: ".env.local" },
    { label: "sensitive pem file", extraPath: "certs/server.PEM" },
    { label: "sensitive key file", extraPath: "private.key" },
    { label: "sensitive id_rsa", extraPath: "keys/id_rsa" },
    { label: "sensitive id_ed25519", extraPath: "keys/id_ed25519" },
    { label: "sensitive .npmrc", extraPath: ".npmrc" },
    { label: "sensitive .netrc", extraPath: ".netrc" },
    { label: "sensitive .pypirc", extraPath: ".pypirc" },
  ])("rejects forbidden file path: $label", ({ extraPath }) => {
    const { revision, skillMdText } = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        [`skills/review/${extraPath}`]: "inert",
      },
    });
    expect(
      planSkillMaterialization({
        revision,
        componentId: "review" as LibraryComponentId,
        skillMdText,
      }),
    ).toMatchObject({ ok: false, reason: "unsafe-path" });
  });

  it("rejects non-portable IDs, unsafe segments, case/NFKC collisions, duplicates, and file/dir aliases", () => {
    const { revision, skillMdText } = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/refs/guide.md": "guide",
      },
    });
    const dummyFile = (filePath: string): LibraryRevisionFile => ({
      path: filePath,
      size: 4,
      executable: false,
      sha256: sha256Digest("test"),
    });

    expect(
      planSkillMaterialization({
        revision: { ...revision, packageId: "../bad" as LibraryPackageId },
        componentId: "review" as LibraryComponentId,
        skillMdText,
      }),
    ).toMatchObject({ ok: false, reason: "unsafe-path" });

    expect(
      planSkillMaterialization({
        revision,
        componentId: "../escape" as LibraryComponentId,
        skillMdText,
      }),
    ).toMatchObject({ ok: false, reason: "unsafe-path" });

    const collisionCases: ReadonlyArray<readonly [string, ReadonlyArray<LibraryRevisionFile>]> = [
      ["traversal segment", [...revision.files, dummyFile("skills/review/sub/../escape.txt")]],
      ["Windows reserved name", [...revision.files, dummyFile("skills/review/CON.txt")]],
      ["NFD non-NFC name", [...revision.files, dummyFile("skills/review/cafe\u0301.md")]],
      [
        "duplicate exact path",
        [
          ...revision.files,
          revision.files.find((file) => file.path === "skills/review/refs/guide.md")!,
        ],
      ],
      ["case-fold file collision", [...revision.files, dummyFile("skills/review/refs/GUIDE.MD")]],
      ["root SKILL.md case collision", [...revision.files, dummyFile("skills/review/skill.md")]],
      [
        "case-fold directory spelling",
        [...revision.files, dummyFile("skills/review/Refs/other.md")],
      ],
      [
        "NFKC ligature collision",
        [
          ...revision.files,
          dummyFile("skills/review/file.md"),
          dummyFile("skills/review/\ufb01le.md"),
        ],
      ],
      [
        "sharp s beside ss, one entry on APFS",
        [
          ...revision.files,
          dummyFile("skills/review/strasse.md"),
          dummyFile("skills/review/stra\u00dfe.md"),
        ],
      ],
      ["file/directory alias", [...revision.files, dummyFile("skills/review/refs")]],
      ["file collides with skill root", [...revision.files, dummyFile("skills/review")]],
      [
        "case-fold skill prefix collision",
        [...revision.files, dummyFile("Skills/review/extra.md")],
      ],
    ];

    for (const [label, files] of collisionCases) {
      expect(
        planSkillMaterialization({
          revision: { ...revision, files },
          componentId: "review" as LibraryComponentId,
          skillMdText,
        }),
        label,
      ).toMatchObject({ ok: false, reason: "unsafe-path" });
    }
  });

  it("enforces exact depth, file count, per-file byte, and total byte limits", () => {
    const deepSegments = (depth: number) =>
      Array.from({ length: depth }, (_, index) => `d${index + 1}`).join("/");

    // Depth 16 accepted, depth 17 rejected.
    const depth16 = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        [`skills/review/${deepSegments(SKILL_MATERIALIZATION_LIMITS.maxDepth)}/leaf.txt`]: "ok",
      },
    });
    expect(
      planSkillMaterialization({
        revision: depth16.revision,
        componentId: "review" as LibraryComponentId,
        skillMdText: depth16.skillMdText,
      }).ok,
    ).toBe(true);

    const depth17 = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        [`skills/review/${deepSegments(SKILL_MATERIALIZATION_LIMITS.maxDepth + 1)}/leaf.txt`]: "no",
      },
    });
    expect(
      planSkillMaterialization({
        revision: depth17.revision,
        componentId: "review" as LibraryComponentId,
        skillMdText: depth17.skillMdText,
      }),
    ).toMatchObject({ ok: false, reason: "limit" });

    // 512 files accepted, 513 rejected.
    const files512: Record<string, TreeEntry> = { "skills/review/SKILL.md": VALID_SKILL_MD };
    for (let index = 1; index < SKILL_MATERIALIZATION_LIMITS.maxFiles; index += 1) {
      files512[`skills/review/f${index}.txt`] = "x";
    }
    const atFileCap = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: files512,
    });
    expect(
      planSkillMaterialization({
        revision: atFileCap.revision,
        componentId: "review" as LibraryComponentId,
        skillMdText: atFileCap.skillMdText,
      }).ok,
    ).toBe(true);

    const overFileCap = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: { ...files512, "skills/review/f512.txt": "x" },
    });
    expect(
      planSkillMaterialization({
        revision: overFileCap.revision,
        componentId: "review" as LibraryComponentId,
        skillMdText: overFileCap.skillMdText,
      }),
    ).toMatchObject({ ok: false, reason: "limit" });

    // 8 MiB single file accepted, 8 MiB + 1 rejected.
    const atSingleFileCap = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/big.bin": { size: SKILL_MATERIALIZATION_LIMITS.maxFileBytes },
      },
    });
    expect(
      planSkillMaterialization({
        revision: atSingleFileCap.revision,
        componentId: "review" as LibraryComponentId,
        skillMdText: atSingleFileCap.skillMdText,
      }).ok,
    ).toBe(true);

    const overSingleFileCap = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/big.bin": { size: SKILL_MATERIALIZATION_LIMITS.maxFileBytes + 1 },
      },
    });
    expect(
      planSkillMaterialization({
        revision: overSingleFileCap.revision,
        componentId: "review" as LibraryComponentId,
        skillMdText: overSingleFileCap.skillMdText,
      }),
    ).toMatchObject({ ok: false, reason: "limit" });

    // 32 MiB total accepted, 32 MiB + 1 rejected.
    const skillBytes = encoder.encode(VALID_SKILL_MD).byteLength;
    const chunk = 8 * 1024 * 1024;
    const atTotalCap = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/p1.bin": { size: chunk },
        "skills/review/p2.bin": { size: chunk },
        "skills/review/p3.bin": { size: chunk },
        "skills/review/p4.bin": { size: chunk - skillBytes },
      },
    });
    const atTotalResult = planSkillMaterialization({
      revision: atTotalCap.revision,
      componentId: "review" as LibraryComponentId,
      skillMdText: atTotalCap.skillMdText,
    });
    expect(atTotalResult.ok).toBe(true);
    if (atTotalResult.ok) {
      expect(atTotalResult.plan.totalBytes).toBe(SKILL_MATERIALIZATION_LIMITS.maxTotalBytes);
    }

    const overTotalCap = makeFixture({
      components: [{ id: "review", kind: "skill", path: "skills/review" }],
      files: {
        "skills/review/SKILL.md": VALID_SKILL_MD,
        "skills/review/p1.bin": { size: chunk },
        "skills/review/p2.bin": { size: chunk },
        "skills/review/p3.bin": { size: chunk },
        "skills/review/p4.bin": { size: chunk - skillBytes + 1 },
      },
    });
    expect(
      planSkillMaterialization({
        revision: overTotalCap.revision,
        componentId: "review" as LibraryComponentId,
        skillMdText: overTotalCap.skillMdText,
      }),
    ).toMatchObject({ ok: false, reason: "limit" });
  });
});
