import { describe, expect, it } from "@effect/vitest";

import {
  expandCheckIgnorePaths,
  isReservedDirectorySlotPath,
  isValidExcludeEnvironmentId,
  isValidExcludeVerifyPath,
  parseSkillExcludeFile,
  planSkillExcludeEdit,
  renderManagedLinkExcludeRule,
  SKILL_EXCLUDE_MAX_BYTES,
  SKILL_EXCLUDE_TEMP_PREFIX,
  SKILL_RESERVED_EXCLUDE_LINES,
} from "./skillGitPaths.ts";

const utf8 = (text: string) => Buffer.from(text, "utf8");
const decode = (bytes: Uint8Array | null) =>
  bytes === null ? null : Buffer.from(bytes).toString("utf8");

describe("skillGitPaths", () => {
  it("renders and escapes literal anchored managed Link rules", () => {
    expect(SKILL_EXCLUDE_TEMP_PREFIX).toBe(".t3-skills-exclude.tmp-");
    expect(SKILL_RESERVED_EXCLUDE_LINES).toEqual([
      "/.t3-skill-stage-*",
      "/.t3-skill-quarantine-*",
      "/.agents/skills/.t3-skill-swap-*",
    ]);

    const cases: ReadonlyArray<readonly [leaf: string, expected: string]> = [
      ["review", "/.agents/skills/review"],
      ["my skill", "/.agents/skills/my\\ skill"],
      [" leading", "/.agents/skills/\\ leading"],
      ["trailing ", "/.agents/skills/trailing\\ "],
      ["two  spaces  ", "/.agents/skills/two\\ \\ spaces\\ \\ "],
      ["#hash", "/.agents/skills/\\#hash"],
      ["!bang", "/.agents/skills/\\!bang"],
      ["a*b", "/.agents/skills/a\\*b"],
      ["a?b", "/.agents/skills/a\\?b"],
      ["a[0-9]b", "/.agents/skills/a\\[0-9\\]b"],
      ["a\\b", "/.agents/skills/a\\\\b"],
      ["end\\", "/.agents/skills/end\\\\"],
      ["café", "/.agents/skills/café"],
      ["日本語 スキル ", "/.agents/skills/日本語\\ スキル\\ "],
      ["combo #!*?[]\\ ", "/.agents/skills/combo\\ \\#\\!\\*\\?\\[\\]\\\\\\ "],
      ["é".repeat(127), `/.agents/skills/${"é".repeat(127)}`],
    ];
    for (const [leaf, expected] of cases) {
      expect(renderManagedLinkExcludeRule(leaf)).toBe(expected);
    }
  });

  it("refuses unrepresentable leaves, environment ids and verify paths", () => {
    const invalidLeaves = [
      "",
      ".",
      "..",
      "nested/leaf",
      "../escape",
      "/absolute",
      "line\nbreak",
      "carriage\rreturn",
      "nul\0byte",
      "tab\tchar",
      "ctrl\x1fchar",
      "del\x7fchar",
      "lone\ud800high",
      "lone\udfffLow",
      "a".repeat(256),
      "é".repeat(128),
      "cafe\u0301",
    ];
    for (const leaf of invalidLeaves) {
      expect(renderManagedLinkExcludeRule(leaf)).toBeNull();
      expect(
        planSkillExcludeEdit({
          existing: null,
          environmentId: "env-a",
          rules: { managedLinkLeaves: [leaf], slotsInUse: true },
        }),
      ).toEqual({ ok: false, reason: "invalid-leaf" });
    }

    const invalidEnvIds = [
      "",
      "env a",
      "env\ta",
      "env\na",
      "env\ra",
      "env\0a",
      "env\ud800",
      "e".repeat(257),
    ];
    for (const id of invalidEnvIds) {
      expect(isValidExcludeEnvironmentId(id)).toBe(false);
      expect(parseSkillExcludeFile(utf8(""), id)).toEqual({
        ok: false,
        reason: "invalid-environment-id",
      });
    }
    expect(isValidExcludeEnvironmentId("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isValidExcludeEnvironmentId("env:alpha_1.2")).toBe(true);

    const invalidVerifyPaths = [
      "",
      "/",
      "/leading",
      "trailing/",
      "double//slash",
      ".",
      "..",
      ".agents/../secret",
      ".agents/./skills",
      "a\nb",
      "a\rb",
      "a\0b",
      "a\ud800b",
      ".agents/skills/cafe\u0301",
      "cafe\u0301/SKILL.md",
      "a".repeat(256),
      `${"a".repeat(200)}/`.repeat(21) + "end",
    ];
    for (const candidate of invalidVerifyPaths) {
      expect(isValidExcludeVerifyPath(candidate)).toBe(false);
    }
    expect(isValidExcludeVerifyPath(".t3-skill-stage-abc")).toBe(true);
    expect(isValidExcludeVerifyPath(".t3-skill-stage-abc/SKILL.md")).toBe(true);
    expect(isValidExcludeVerifyPath(".agents/skills/my skill ")).toBe(true);
    expect(isValidExcludeVerifyPath(".agents/skills/caf\u00e9")).toBe(true);
  });

  it("parses surrounding user rules, another environment block, CRLF and missing final newline", () => {
    const before =
      "# user before\r\n*.tmp\r\n# BEGIN T3-SKILLS env-10\r\n/.t3-skill-stage-*\r\n# END T3-SKILLS env-10\r\n";
    const block =
      "# BEGIN T3-SKILLS env-1\r\n" +
      "/.t3-skill-stage-*\r\n" +
      "/.t3-skill-quarantine-*\r\n" +
      "/.agents/skills/.t3-skill-swap-*\r\n" +
      "/.agents/skills/alpha\r\n" +
      "# END T3-SKILLS env-1\r\n";
    const after = "# user after without newline";
    const file = utf8(before + block + after);

    const parsed = parseSkillExcludeFile(file, "env-1");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(decode(parsed.before)).toBe(before);
    expect(decode(parsed.after)).toBe(after);
    expect(parsed.block?.crlf).toBe(true);
    expect(parsed.block?.ruleLines).toEqual([
      ...SKILL_RESERVED_EXCLUDE_LINES,
      "/.agents/skills/alpha",
    ]);

    // Round-trip update keeps every byte outside env-1's block identical, including CRLF and no final newline.
    const updated = planSkillExcludeEdit({
      existing: file,
      environmentId: "env-1",
      rules: { managedLinkLeaves: ["beta", "alpha"], slotsInUse: true },
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.changed).toBe(true);
    expect(updated.blockPresent).toBe(true);
    expect(updated.blockDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(decode(updated.nextBytes)).toBe(
      before +
        "# BEGIN T3-SKILLS env-1\r\n" +
        "/.t3-skill-stage-*\r\n" +
        "/.t3-skill-quarantine-*\r\n" +
        "/.agents/skills/.t3-skill-swap-*\r\n" +
        "/.agents/skills/alpha\r\n" +
        "/.agents/skills/beta\r\n" +
        "# END T3-SKILLS env-1\r\n" +
        after,
    );

    // Removing the block restores outside bytes byte-for-byte.
    const removed = planSkillExcludeEdit({
      existing: updated.nextBytes,
      environmentId: "env-1",
      rules: { managedLinkLeaves: [], slotsInUse: false },
    });
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.changed).toBe(true);
    expect(removed.blockPresent).toBe(false);
    expect(removed.blockDigest).toBeNull();
    expect(decode(removed.nextBytes)).toBe(before + after);
  });

  it("preserves arbitrary non-UTF-8 bytes outside this environment's block", () => {
    const before = Uint8Array.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
    const after = Uint8Array.from([0x80, 0x81, 0x2a]);
    const initial = Buffer.concat([before, after]);

    const added = planSkillExcludeEdit({
      existing: initial,
      environmentId: "env-raw",
      rules: { managedLinkLeaves: ["review"], slotsInUse: false },
    });
    expect(added.ok).toBe(true);
    if (!added.ok || added.nextBytes === null) return;
    expect(Buffer.from(added.nextBytes.subarray(0, initial.length))).toEqual(initial);

    // Block in the middle of raw bytes round-trips identically on removal.
    const blockBytes = utf8(
      "# BEGIN T3-SKILLS env-raw\n" +
        "/.t3-skill-stage-*\n" +
        "/.t3-skill-quarantine-*\n" +
        "/.agents/skills/.t3-skill-swap-*\n" +
        "# END T3-SKILLS env-raw\n",
    );
    const middle = Buffer.concat([before, blockBytes, after]);
    const removed = planSkillExcludeEdit({
      existing: middle,
      environmentId: "env-raw",
      rules: { managedLinkLeaves: [], slotsInUse: false },
    });
    expect(removed.ok).toBe(true);
    if (!removed.ok || removed.nextBytes === null) return;
    expect(Buffer.from(removed.nextBytes)).toEqual(Buffer.concat([before, after]));
  });

  it("handles unchanged rules, leaf removal, slot retention and missing final newline before append", () => {
    const userNoNewline = utf8("*.log");
    const first = planSkillExcludeEdit({
      existing: userNoNewline,
      environmentId: "env-a",
      rules: { managedLinkLeaves: ["z", "a", "z"], slotsInUse: true },
    });
    expect(first.ok).toBe(true);
    if (!first.ok || first.nextBytes === null) return;
    expect(first.changed).toBe(true);
    expect(decode(first.nextBytes)).toBe(
      "*.log\n" +
        "# BEGIN T3-SKILLS env-a\n" +
        "/.t3-skill-stage-*\n" +
        "/.t3-skill-quarantine-*\n" +
        "/.agents/skills/.t3-skill-swap-*\n" +
        "/.agents/skills/a\n" +
        "/.agents/skills/z\n" +
        "# END T3-SKILLS env-a",
    );

    // Reordered / deduplicated identical set writes nothing.
    const same = planSkillExcludeEdit({
      existing: first.nextBytes,
      environmentId: "env-a",
      rules: { managedLinkLeaves: ["a", "z"], slotsInUse: false },
    });
    expect(same).toEqual({
      ok: true,
      changed: false,
      nextBytes: null,
      blockPresent: true,
      blockDigest: first.blockDigest,
      managedLeaves: ["a", "z"],
    });

    // Removing one leaf removes only that leaf.
    const dropZ = planSkillExcludeEdit({
      existing: first.nextBytes,
      environmentId: "env-a",
      rules: { managedLinkLeaves: ["a"], slotsInUse: false },
    });
    expect(dropZ.ok).toBe(true);
    if (!dropZ.ok || dropZ.nextBytes === null) return;
    expect(dropZ.changed).toBe(true);
    expect(decode(dropZ.nextBytes)).not.toContain("/.agents/skills/z");
    expect(decode(dropZ.nextBytes)).toContain("/.agents/skills/a");

    // Empty leaves with slotsInUse: true keeps the reserved block.
    const slotsOnly = planSkillExcludeEdit({
      existing: dropZ.nextBytes,
      environmentId: "env-a",
      rules: { managedLinkLeaves: [], slotsInUse: true },
    });
    expect(slotsOnly.ok).toBe(true);
    if (!slotsOnly.ok || slotsOnly.nextBytes === null) return;
    expect(slotsOnly.blockPresent).toBe(true);
    expect(decode(slotsOnly.nextBytes)).toBe(
      "*.log\n" +
        "# BEGIN T3-SKILLS env-a\n" +
        "/.t3-skill-stage-*\n" +
        "/.t3-skill-quarantine-*\n" +
        "/.agents/skills/.t3-skill-swap-*\n" +
        "# END T3-SKILLS env-a",
    );

    // Empty leaves with slotsInUse: false removes the block and separator, restoring exact bytes.
    const gone = planSkillExcludeEdit({
      existing: slotsOnly.nextBytes,
      environmentId: "env-a",
      rules: { managedLinkLeaves: [], slotsInUse: false },
    });
    expect(gone.ok).toBe(true);
    if (!gone.ok || gone.nextBytes === null) return;
    expect(gone.changed).toBe(true);
    expect(gone.blockPresent).toBe(false);
    expect(decode(gone.nextBytes)).toBe("*.log");

    // Terminated LF, unterminated CRLF, and two-environment interleaving (both removal orders)
    // all round-trip byte-identically.
    for (const original of ["*.log\n", "a\r\nb", "foo\r", "*.backup"]) {
      const addA = planSkillExcludeEdit({
        existing: utf8(original),
        environmentId: "env-a",
        rules: { managedLinkLeaves: ["one"], slotsInUse: true },
      });
      expect(addA.ok).toBe(true);
      if (!addA.ok || addA.nextBytes === null) return;
      const addB = planSkillExcludeEdit({
        existing: addA.nextBytes,
        environmentId: "env-b",
        rules: { managedLinkLeaves: ["two"], slotsInUse: true },
      });
      expect(addB.ok).toBe(true);
      if (!addB.ok || addB.nextBytes === null) return;

      for (const order of [
        ["env-b", "env-a"],
        ["env-a", "env-b"],
      ] as const) {
        const step1 = planSkillExcludeEdit({
          existing: addB.nextBytes,
          environmentId: order[0],
          rules: { managedLinkLeaves: [], slotsInUse: false },
        });
        expect(step1.ok).toBe(true);
        if (!step1.ok || step1.nextBytes === null) return;
        const step2 = planSkillExcludeEdit({
          existing: step1.nextBytes,
          environmentId: order[1],
          rules: { managedLinkLeaves: [], slotsInUse: false },
        });
        expect(step2.ok).toBe(true);
        if (!step2.ok || step2.nextBytes === null) return;
        expect(decode(step2.nextBytes)).toBe(original);
      }
    }

    const alreadyGone = planSkillExcludeEdit({
      existing: gone.nextBytes,
      environmentId: "env-a",
      rules: { managedLinkLeaves: [], slotsInUse: false },
    });
    expect(alreadyGone).toEqual({
      ok: true,
      changed: false,
      nextBytes: null,
      blockPresent: false,
      blockDigest: null,
      managedLeaves: [],
    });

    // Absent file with no block desired does nothing.
    expect(
      planSkillExcludeEdit({
        existing: null,
        environmentId: "env-a",
        rules: { managedLinkLeaves: [], slotsInUse: false },
      }),
    ).toEqual({
      ok: true,
      changed: false,
      nextBytes: null,
      blockPresent: false,
      blockDigest: null,
      managedLeaves: [],
    });
  });

  it("refuses duplicate, unbalanced, malformed, overlapping delimiters and oversize results", () => {
    const invalidBodies: ReadonlyArray<readonly [content: string, reason: string]> = [
      ["# BEGIN T3-SKILLS env-a\n/.t3-skill-stage-*\n", "duplicate-or-unbalanced"],
      ["# END T3-SKILLS env-a\n", "duplicate-or-unbalanced"],
      [
        "# BEGIN T3-SKILLS env-a\n# BEGIN T3-SKILLS env-a\n# END T3-SKILLS env-a\n",
        "duplicate-or-unbalanced",
      ],
      [
        "# BEGIN T3-SKILLS env-a\n# END T3-SKILLS env-a\n# BEGIN T3-SKILLS env-a\n# END T3-SKILLS env-a\n",
        "duplicate-or-unbalanced",
      ],
      [
        "# BEGIN T3-SKILLS env-a\n# END T3-SKILLS env-a\n# END T3-SKILLS env-a\n",
        "duplicate-or-unbalanced",
      ],
      ["# BEGIN T3-SKILLS env-a   \n# END T3-SKILLS env-a\n", "malformed-delimiter"],
      ["# BEGIN T3-SKILLS env-a\n# END T3-SKILLS env-a\t\n", "malformed-delimiter"],
      [
        "# BEGIN T3-SKILLS env-a\n# BEGIN T3-SKILLS env-b\n# END T3-SKILLS env-a\n# END T3-SKILLS env-b\n",
        "overlapping-delimiter",
      ],
      [
        "# BEGIN T3-SKILLS env-a\n# END T3-SKILLS env-b\n# END T3-SKILLS env-a\n",
        "overlapping-delimiter",
      ],
    ];
    for (const [content, reason] of invalidBodies) {
      expect(parseSkillExcludeFile(utf8(content), "env-a")).toEqual({ ok: false, reason });
    }

    const huge = Buffer.alloc(SKILL_EXCLUDE_MAX_BYTES, 0x61);
    expect(
      planSkillExcludeEdit({
        existing: huge,
        environmentId: "env-a",
        rules: { managedLinkLeaves: [], slotsInUse: true },
      }),
    ).toEqual({ ok: false, reason: "too-large" });
  });

  it("expands check-ignore probes for reserved directory slots", () => {
    expect(isReservedDirectorySlotPath(".t3-skill-stage-abc")).toBe(true);
    expect(isReservedDirectorySlotPath(".t3-skill-quarantine-abc")).toBe(true);
    expect(isReservedDirectorySlotPath(".t3-skill-stage-abc/SKILL.md")).toBe(false);
    expect(isReservedDirectorySlotPath(".agents/skills/.t3-skill-swap-abc")).toBe(false);

    expect(
      expandCheckIgnorePaths([
        ".t3-skill-stage-abc",
        ".agents/skills/review",
        ".t3-skill-stage-abc",
      ]),
    ).toEqual([".t3-skill-stage-abc", ".t3-skill-stage-abc/SKILL.md", ".agents/skills/review"]);
  });
});
